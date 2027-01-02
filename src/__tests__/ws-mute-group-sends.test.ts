/**
 * Issue #730 (OL-104): a muted channel was still heard in the program when it
 * was assigned to a group.
 *
 * Strom's mixer sends each channel to MAIN (`ch{N}_to_main`) and to each group
 * bus (`ch{N}_to_grp{G}`), and every group bus feeds MAIN. A mute, and AFV
 * taking a channel off air, only closed `ch{N}_to_main`, so a channel in G1
 * kept reaching the program through GRP 1.
 *
 * Fix: the effective group send is `assigned && routed`. A mute/unmute, AFV_SET
 * and an AFV cut write the channel's assigned group sends in the same update as
 * `ch{N}_to_main`; GRP_SEND_SET sends `enabled && routed` to Strom but keeps and
 * broadcasts the operator's assignment unchanged.
 *
 * Uses the REAL controller plugin against a listening Fastify server with live
 * `ws` clients. CouchDB is mocked; a throwaway HTTP server stands in for Strom
 * and keeps the mixer block's properties, so each test can check both the exact
 * property map of each write and whether a channel still reaches the program.
 */

import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { WebSocket } from 'ws';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';

const productionDocs = new Map<string, Record<string, unknown>>();

vi.mock('../db/index.js', () => ({
  getDb: () => ({
    get: vi.fn(async (id: string) => {
      const doc = productionDocs.get(id);
      if (!doc) throw new Error('not_found');
      return doc;
    }),
    insert: vi.fn().mockResolvedValue({ ok: true }),
    find: vi.fn().mockResolvedValue({ docs: [] }),
  }),
  getSourcesDb: () => ({
    get: vi.fn(async () => { throw new Error('not_found'); }),
    insert: vi.fn(),
    find: vi.fn().mockResolvedValue({ docs: [] }),
  }),
  getOutputsDb: () => ({ get: vi.fn(), find: vi.fn().mockResolvedValue({ docs: [] }) }),
  connectDb: vi.fn().mockResolvedValue(undefined),
  isDbReady: vi.fn().mockResolvedValue(true),
  isDbConnected: vi.fn().mockReturnValue(true),
}));

vi.mock('../lib/flow-generator.js', () => ({
  activateStromFlow: vi.fn(),
  deactivateStromFlow: vi.fn(),
}));

vi.mock('../lib/strom-token.js', () => ({
  getStromToken: vi.fn().mockResolvedValue(undefined),
}));

// ---------------------------------------------------------------------------
// Throwaway Strom: one builtin.mixer block with 3 channels and 2 group buses.
// PATCHes are recorded and merged into `mixerState`, which GET serves back.
// ---------------------------------------------------------------------------

const FLOW = 'flow-mute-groups';
// A rebuilt pipeline; the fake Strom serves it from the same mixer state.
const NEXT_FLOW = `${FLOW}-next`;
const AUDIO_BLOCK = 'b-audio-mixer-0';
const NUM_CHANNELS = 3;
const NUM_GROUPS = 2;
const PROPS_PATH = `/api/flows/${FLOW}/blocks/${AUDIO_BLOCK}/properties`;

let mixerState: Record<string, unknown> = {};
// Keys Strom refuses to change, keeping its current value.
const refusedKeys = new Set<string>();
// Group buses the mixer was built with. Strom refuses a write to any other and
// leaves it out of reads.
let groupsBuilt = 2;
const missingBus = (key: string) => Number(/_to_grp(\d+)$/.exec(key)?.[1] ?? 0) > groupsBuilt;
// How long a property read takes, and whether it comes back with nothing.
let readDelayMs = 0;
let readsEmpty = false;
const patches: Array<{ properties: Record<string, unknown>; ramp_ms_overrides?: Record<string, number> }> = [];

const stromServer: Server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const url = (req.url ?? '').replace(NEXT_FLOW, FLOW);
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.method === 'GET' && url === `/api/flows/${FLOW}`) {
      res.end(JSON.stringify({
        flow: {
          id: FLOW,
          blocks: [{
            id: AUDIO_BLOCK,
            block_definition_id: 'builtin.mixer',
            properties: { num_channels: NUM_CHANNELS, num_groups: NUM_GROUPS },
          }],
        },
      }));
      return;
    }
    if (req.method === 'PATCH' && url === PROPS_PATH) {
      const properties = (body['properties'] as Record<string, unknown>) ?? {};
      patches.push({
        properties,
        ...(body['ramp_ms_overrides'] ? { ramp_ms_overrides: body['ramp_ms_overrides'] as Record<string, number> } : {}),
      });
      const rejected: Record<string, string> = {};
      for (const [key, value] of Object.entries(properties)) {
        if (missingBus(key)) rejected[key] = 'element not found';
        else if (refusedKeys.has(key)) rejected[key] = 'guarded';
        else mixerState[key] = value;
      }
      const current = Object.fromEntries(Object.keys(properties).filter((key) => !missingBus(key)).map((key) => [key, mixerState[key]]));
      res.end(JSON.stringify({ block_id: AUDIO_BLOCK, properties: current, rejected }));
      return;
    }
    if (req.method === 'GET' && url === PROPS_PATH) {
      const properties = readsEmpty ? {} : { ...mixerState };
      setTimeout(() => res.end(JSON.stringify({ block_id: AUDIO_BLOCK, properties, rejected: {} })), readDelayMs);
      return;
    }
    res.end(JSON.stringify({ success: true }));
  });
});

await new Promise<void>((resolve) => stromServer.listen(0, '127.0.0.1', () => resolve()));
process.env['STROM_URL'] = `http://127.0.0.1:${(stromServer.address() as AddressInfo).port}`;
afterAll(() => stromServer.close());

const { buildServer } = await import('../server.js');
const { clearAudioState, reinitConnectedControllers } = await import('../ws/controller.js');
const { setTally } = await import('../services/tally.service.js');

const PROD = 'prod-mute-groups';

// Three virtual test sources: video_in_1..3 take audio channels ch1..ch3.
function makeProductionDoc() {
  return {
    _id: PROD,
    _rev: '1-abc',
    type: 'production',
    name: 'Mute Groups Test',
    status: 'active',
    stromFlowId: FLOW,
    audioMixerBlockId: AUDIO_BLOCK,
    sources: [
      { sourceId: '__test1__', mixerInput: 'video_in_1' },
      { sourceId: '__test2__', mixerInput: 'video_in_2' },
      { sourceId: '__test1__', mixerInput: 'video_in_3' },
    ],
    graphics: [],
    macros: [],
    tally: { pgm: null, pvw: null },
    pipeline: { stromConfig: null, status: 'running' },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

/** The mixer as Strom builds it: full level, every channel on MAIN and in no group. */
function builtMixer(): Record<string, unknown> {
  const props: Record<string, unknown> = { main_fader: 1 };
  for (let ch = 1; ch <= NUM_CHANNELS; ch++) {
    props[`ch${ch}_fader`] = 1;
    props[`ch${ch}_to_main`] = true;
    for (let grp = 1; grp <= groupsBuilt; grp++) props[`ch${ch}_to_grp${grp}`] = false;
  }
  return props;
}

/** Whether channel `ch` reaches MAIN: directly, or through any group bus. */
function heardInProgram(ch: number): boolean {
  if (mixerState[`ch${ch}_to_main`] === true) return true;
  for (let grp = 1; grp <= NUM_GROUPS; grp++) {
    if (mixerState[`ch${ch}_to_grp${grp}`] === true) return true;
  }
  return false;
}

let app: FastifyInstance;
const sockets: Live[] = [];

interface Live {
  ws: WebSocket;
  messages: Array<Record<string, unknown>>;
  waitFor: (pred: (m: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown>>;
  send: (msg: Record<string, unknown>) => void;
}

async function openSocket({ snapshot = true } = {}): Promise<Live> {
  const { port } = app.server.address() as AddressInfo;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/productions/${PROD}/controller`);
  const messages: Array<Record<string, unknown>> = [];
  const waiters: Array<{ pred: (m: Record<string, unknown>) => boolean; resolve: (m: Record<string, unknown>) => void }> = [];
  ws.on('message', (data) => {
    let m: Record<string, unknown>;
    try { m = JSON.parse(data.toString()); } catch { return; }
    messages.push(m);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i]!.pred(m)) {
        waiters[i]!.resolve(m);
        waiters.splice(i, 1);
      }
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.on('open', () => resolve());
    ws.on('error', reject);
  });
  const live: Live = {
    ws,
    messages,
    waitFor: (pred, timeoutMs = 2000) => new Promise<Record<string, unknown>>((resolve, reject) => {
      const existing = messages.find(pred);
      if (existing) { resolve(existing); return; }
      const timer = setTimeout(() => reject(new Error('waitFor timed out')), timeoutMs);
      waiters.push({ pred, resolve: (m) => { clearTimeout(timer); resolve(m); } });
    }),
    send: (msg) => ws.send(JSON.stringify(msg)),
  };
  sockets.push(live);
  if (snapshot) await live.waitFor((m) => m['type'] === 'SNAPSHOT_END');
  return live;
}

const muteState = (ch: number, value: boolean) => (m: Record<string, unknown>) =>
  m['type'] === 'AUDIO_STATE' && m['elementId'] === `ch${ch}` && m['property'] === 'mute' && m['value'] === value;

/** Sends a mute/unmute and waits until it has settled (one PATCH + the broadcast). */
async function setMute(s: Live, ch: number, muted: boolean) {
  const before = patches.length;
  const seen = s.messages.length;
  s.send({ type: 'AUDIO_SET', elementId: `ch${ch}`, property: 'mute', value: muted });
  await vi.waitFor(() => {
    expect(patches.length).toBeGreaterThan(before);
    expect(s.messages.slice(seen).some(muteState(ch, muted))).toBe(true);
  });
  return patches[before]!;
}

/** Sends a group assignment and waits for its debounced write to reach Strom. */
async function setGroup(s: Live, ch: number, grpBus: number, enabled: boolean) {
  const before = patches.length;
  s.send({ type: 'GRP_SEND_SET', elementId: `ch${ch}`, grpBus, level: 1, enabled });
  await vi.waitFor(() => expect(patches.length).toBeGreaterThan(before));
  return patches[before]!;
}

/** The last PATCH that carries `key`. */
function lastPatchWith(key: string) {
  return [...patches].reverse().find((p) => Object.hasOwn(p.properties, key));
}

beforeEach(async () => {
  clearAudioState(PROD);
  setTally(PROD, { pgm: null, pvw: null });
  groupsBuilt = 2;
  mixerState = builtMixer();
  refusedKeys.clear();
  patches.length = 0;
  readDelayMs = 0;
  readsEmpty = false;
  productionDocs.clear();
  productionDocs.set(PROD, makeProductionDoc());
  app = await buildServer();
  await app.listen({ port: 0, host: '127.0.0.1' });
});

afterEach(async () => {
  for (const s of sockets.splice(0)) s.ws.close();
  await app.close();
});

describe('a muted channel in a group is not heard in the program (#730)', () => {
  const groupSendStates = (s: Live) => s.messages
    .filter((m) => m['type'] === 'GRP_SEND_STATE')
    .map((m) => `${m['elementId']}_grp${m['grpBus']}:${m['enabled']}`);

  it('after a restart, reads the open group sends back and writes nothing, so a mute closes them', async () => {
    Object.assign(mixerState, { ch1_to_main: false, ch1_to_grp1: true, ch2_to_main: false, ch2_to_grp2: true });
    const s = await openSocket();

    expect(patches).toEqual([]);
    expect(new Set(groupSendStates(s))).toEqual(new Set(['ch1_grp1:true', 'ch2_grp2:true']));
    expect(s.messages.some((m) => m['type'] === 'GRP_STATE_RESET')).toBe(false);

    expect((await setMute(s, 1, true)).properties).toEqual({ ch1_to_main: false, ch1_to_grp1: false });
    expect(heardInProgram(1)).toBe(false);
  });

  it('a retried read keeps sends set in the meantime, fills in the rest and tells clients', async () => {
    Object.assign(mixerState, { ch1_to_main: false, ch1_to_grp1: true, ch3_to_main: false });
    delete mixerState['main_fader']; // the first read fails
    const s = await openSocket();
    expect(groupSendStates(s)).toEqual([]);

    // ch3 is muted in Strom and no read has said so yet.
    expect(await setGroup(s, 3, 2, true)).toEqual({ properties: { ch3_to_grp2: false, ch3_to_main: false } });
    expect(heardInProgram(3)).toBe(false);

    mixerState['main_fader'] = 1;
    await s.waitFor((m) => m['type'] === 'GRP_SEND_STATE' && m['elementId'] === 'ch1', 4000);
    const reloaded = await openSocket();
    expect(new Set(groupSendStates(reloaded))).toEqual(new Set(['ch1_grp1:true', 'ch3_grp2:true']));
    expect((await setMute(reloaded, 1, true)).properties).toEqual({ ch1_to_main: false, ch1_to_grp1: false });
  });

  it('a group turned off while the mixer is still being read is closed in Strom', async () => {
    Object.assign(mixerState, { ch1_to_main: false, ch1_to_grp1: true });
    readDelayMs = 300;
    const s = await openSocket({ snapshot: false });
    s.send({ type: 'GRP_SEND_SET', elementId: 'ch1', grpBus: 1, level: 1, enabled: false });
    await s.waitFor((m) => m['type'] === 'SNAPSHOT_END', 5000);
    await vi.waitFor(() => expect(mixerState['ch1_to_grp1']).toBe(false), { timeout: 5000 });
    await setMute(s, 1, true);
    expect(heardInProgram(1)).toBe(false);
  });

  it.each([true, false])('a press (enabled %s) that fails before the mixer is read is replaced by what Strom holds', async (enabled) => {
    // The press asks for the opposite of what Strom holds.
    if (!enabled) Object.assign(mixerState, { ch1_to_main: false, ch1_to_grp1: true });
    readsEmpty = true;
    const s = await openSocket();
    const warn = vi.spyOn(console, 'warn');
    s.send({ type: 'GRP_SEND_SET', elementId: 'ch1', grpBus: 1, level: 1, enabled });
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('[controller] GRP_SEND_SET error:', expect.anything()));
    warn.mockRestore();
    readsEmpty = false;
    await s.waitFor((m) => m['type'] === 'AUDIO_STATE' && m['elementId'] === 'main', 5000);
    const reloaded = await openSocket();
    expect(groupSendStates(reloaded)).toEqual(enabled ? [] : ['ch1_grp1:true']);
    if (!enabled) {
      expect(groupSendStates(s).slice(-1)).toEqual(['ch1_grp1:true']);
      await setMute(reloaded, 1, true);
      expect(heardInProgram(1)).toBe(false);
    } else {
      expect(groupSendStates(s).slice(-1)).toEqual(['ch1_grp1:false']);
    }
  });

  it('writes no group send while Strom reports no routing', async () => {
    mixerState = {};
    const s = await openSocket();
    const warn = vi.spyOn(console, 'warn');
    s.send({ type: 'GRP_SEND_SET', elementId: 'ch1', grpBus: 1, level: 1, enabled: true });
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('[controller] GRP_SEND_SET error:', expect.anything()));
    expect(patches).toEqual([]);
    warn.mockRestore();
  });

  it('after a reactivation, a socket that stayed open drops the old groups and gets the new flow\'s', async () => {
    const s = await openSocket();
    await setGroup(s, 1, 1, true);
    // The write reaches the fake Strom before the frame that confirms it arrives.
    await s.waitFor((m) => m['type'] === 'GRP_SEND_STATE' && m['applied'] === true);
    clearAudioState(PROD);
    mixerState = { ...builtMixer(), ch2_to_main: false, ch2_to_grp2: true };
    const seen = s.messages.length;

    await reinitConnectedControllers(PROD);

    await s.waitFor((m) => m['type'] === 'GRP_SEND_STATE' && m['elementId'] === 'ch2');
    const groupFrames = s.messages.slice(seen).filter((m) => String(m['type']).startsWith('GRP_'));
    expect(groupFrames.map((m) => m['type'])).toEqual(['GRP_STATE_RESET', 'GRP_SEND_STATE']);
  });

  it('a group send read from the old flow is not carried to the new one', async () => {
    Object.assign(mixerState, { ch1_to_main: false, ch1_to_grp1: true });
    await openSocket();
    // The pipeline is rebuilt with no clearAudioState after that read, as when a
    // connect reads a flow that is being torn down.
    productionDocs.set(PROD, { ...makeProductionDoc(), stromFlowId: NEXT_FLOW });
    mixerState = builtMixer();

    await reinitConnectedControllers(PROD);

    const reloaded = await openSocket();
    expect(groupSendStates(reloaded)).toEqual([]);
    expect((await setMute(reloaded, 1, true)).properties).toEqual({ ch1_to_main: false });
    expect((await setMute(reloaded, 1, false)).properties).toEqual({ ch1_to_main: true });
  });

  it('a grouped channel muted at the restart has no send to read back: unmute puts it on MAIN', async () => {
    Object.assign(mixerState, { ch1_to_main: false }); // muted, in G1 before the restart
    const s = await openSocket();
    expect(groupSendStates(s)).toEqual([]);
    expect((await setMute(s, 1, false)).properties).toEqual({ ch1_to_main: true });
  });

  it('AC1: muting a channel in G1 closes its G1 send in the same update; unmuting reopens it', async () => {
    const s = await openSocket();
    await setMute(s, 2, true);
    await setMute(s, 3, true);
    // Since #733 a grouped channel reaches MAIN only through its group.
    expect(await setGroup(s, 1, 1, true)).toEqual({ properties: { ch1_to_grp1: true, ch1_to_main: false } });
    expect(heardInProgram(1)).toBe(true);

    expect((await setMute(s, 1, true)).properties).toEqual({ ch1_to_main: false, ch1_to_grp1: false });
    expect([1, 2, 3].some(heardInProgram)).toBe(false);

    expect((await setMute(s, 1, false)).properties).toEqual({ ch1_to_main: false, ch1_to_grp1: true });
    expect(heardInProgram(1)).toBe(true);
  });

  it('AC2: a channel in both G1 and G2 closes and reopens both sends', async () => {
    const s = await openSocket();
    await setGroup(s, 1, 1, true);
    await setGroup(s, 1, 2, true);

    expect((await setMute(s, 1, true)).properties).toEqual({ ch1_to_main: false, ch1_to_grp1: false, ch1_to_grp2: false });
    expect(heardInProgram(1)).toBe(false);

    expect((await setMute(s, 1, false)).properties).toEqual({ ch1_to_main: false, ch1_to_grp1: true, ch1_to_grp2: true });
    expect(heardInProgram(1)).toBe(true);
  });

  it('AC3/AC5: assigning a muted channel keeps the send closed but keeps and broadcasts the assignment', async () => {
    const s = await openSocket();
    await setMute(s, 1, true);

    expect(await setGroup(s, 1, 1, true)).toEqual({ properties: { ch1_to_grp1: false, ch1_to_main: false } });
    expect(heardInProgram(1)).toBe(false);
    // Studio is still told the channel is assigned, both live and once applied.
    await s.waitFor((m) => m['type'] === 'GRP_SEND_STATE' && m['elementId'] === 'ch1' && m['grpBus'] === 1 && m['enabled'] === true && m['applied'] === true);

    // Unmuting opens the assigned send, and the assignment survives a reconnect.
    expect((await setMute(s, 1, false)).properties).toEqual({ ch1_to_main: false, ch1_to_grp1: true });
    const s2 = await openSocket();
    expect(s2.messages).toContainEqual(expect.objectContaining({ type: 'GRP_SEND_STATE', elementId: 'ch1', grpBus: 1, enabled: true }));
  });

  it('unassigning a group closes the send, and a later mute no longer writes it', async () => {
    const s = await openSocket();
    await setGroup(s, 1, 1, true);
    expect(await setGroup(s, 1, 1, false)).toEqual({ properties: { ch1_to_grp1: false, ch1_to_main: true } });
    expect((await setMute(s, 1, true)).properties).toEqual({ ch1_to_main: false });
  });

  it('AC4/AC5: with AFV, the group send follows the source on and off air with the same ramps', async () => {
    const s = await openSocket();
    await setMute(s, 2, true);
    await setMute(s, 3, true);
    await setGroup(s, 1, 1, true);
    setTally(PROD, { pgm: 'video_in_2', pvw: 'video_in_1' });

    // AFV on while the source is off air: main and G1 both close at once.
    const before = patches.length;
    s.send({ type: 'AFV_SET', mixerInput: 'video_in_1', enabled: true });
    await vi.waitFor(() => expect(patches.length).toBeGreaterThan(before));
    expect(patches[before]!.properties).toEqual({ ch1_to_main: false, ch1_to_grp1: false });
    expect([1, 2, 3].some(heardInProgram)).toBe(false);

    // Assigning another group while off air keeps that send closed too.
    expect(await setGroup(s, 1, 2, true)).toEqual({ properties: { ch1_to_grp2: false, ch1_to_main: false, ch1_to_grp1: false } });
    expect(heardInProgram(1)).toBe(false);

    // Cut to the source: main and both groups open with the ramp-up.
    const beforeOn = patches.length;
    s.send({ type: 'CUT', mixerInput: 'video_in_1', afvRampUpMs: 200, afvRampDownMs: 40 });
    await vi.waitFor(() => expect(lastPatchWith('ch1_to_main') && patches.length > beforeOn).toBe(true));
    const on = lastPatchWith('ch1_to_main')!;
    expect(on.properties).toEqual({ ch1_to_main: false, ch1_to_grp1: true, ch1_to_grp2: true });
    expect(on.ramp_ms_overrides).toEqual({ ch1_to_main: 200, ch1_to_grp1: 200, ch1_to_grp2: 200 });
    expect(heardInProgram(1)).toBe(true);

    // Cut away: all close with the ramp-down.
    const beforeOff = patches.length;
    s.send({ type: 'CUT', mixerInput: 'video_in_2', afvRampUpMs: 200, afvRampDownMs: 40 });
    await vi.waitFor(() => expect(patches.length).toBeGreaterThan(beforeOff));
    const off = lastPatchWith('ch1_to_main')!;
    expect(off.properties).toEqual({ ch1_to_main: false, ch1_to_grp1: false, ch1_to_grp2: false });
    expect(off.ramp_ms_overrides).toEqual({ ch1_to_main: 40, ch1_to_grp1: 40, ch1_to_grp2: 40 });
    expect(heardInProgram(1)).toBe(false);

    // The channel is still assigned to both groups in Studio.
    const s2 = await openSocket();
    for (const grpBus of [1, 2]) {
      expect(s2.messages).toContainEqual(expect.objectContaining({ type: 'GRP_SEND_STATE', elementId: 'ch1', grpBus, enabled: true }));
    }
  });

  it('with a PiP on program, assigning an AFV channel to a group keeps it heard', async () => {
    const s = await openSocket();
    setTally(PROD, { pgm: 'video_in_1', pvw: 'video_in_2' });
    let before = patches.length;
    s.send({ type: 'AFV_SET', mixerInput: 'video_in_1', enabled: true });
    await vi.waitFor(() => expect(patches.length).toBeGreaterThan(before));
    before = patches.length;
    s.send({ type: 'TAKE', pip: 0 }); // audio follow opens every AFV channel under a PiP
    await vi.waitFor(() => expect(patches.length).toBeGreaterThan(before));

    expect(await setGroup(s, 1, 1, true)).toEqual({ properties: { ch1_to_grp1: true, ch1_to_main: false } });
    expect(heardInProgram(1)).toBe(true);
  });

  it.each([
    { left: 'open', by: 'a TAKE from an empty preview', take: true },
    { left: 'closed', by: 'AFV_SET', take: false },
  ])('with nothing on program, assigning a group leaves an AFV channel $left, as $by did', async ({ take }) => {
    const s = await openSocket();
    setTally(PROD, { pgm: take ? 'video_in_1' : null, pvw: null });
    let before = patches.length;
    s.send({ type: 'AFV_SET', mixerInput: 'video_in_1', enabled: true });
    await vi.waitFor(() => expect(patches.length).toBeGreaterThan(before));
    if (take) {
      before = patches.length;
      s.send({ type: 'TAKE' }); // audio follow opens every AFV channel
      await vi.waitFor(() => expect(patches.length).toBeGreaterThan(before));
    }
    expect(heardInProgram(1)).toBe(take);

    expect(await setGroup(s, 1, 1, true)).toEqual({ properties: { ch1_to_grp1: take, ch1_to_main: false } });
    expect(heardInProgram(1)).toBe(take);
  });

  const refusedGroup = (bus: number) => (m: Record<string, unknown>) =>
    m['type'] === 'GRP_SEND_STATE' && m['grpBus'] === bus && m['enabled'] === false;

  it('on a mixer with no group buses, assigning one changes nothing and says so', async () => {
    groupsBuilt = 0;
    mixerState = builtMixer();
    const s = await openSocket();
    s.send({ type: 'GRP_SEND_SET', elementId: 'ch1', grpBus: 1, level: 1, enabled: true, cmdId: 'g1' });
    await s.waitFor((m) => m['type'] === 'NACK' && m['cmdId'] === 'g1');
    await s.waitFor(refusedGroup(1));
    expect(patches).toEqual([]);
    expect(heardInProgram(1)).toBe(true);

    await setMute(s, 1, true);
    expect(heardInProgram(1)).toBe(false);
    await setMute(s, 1, false);
    expect(heardInProgram(1)).toBe(true);
    const reloaded = await openSocket();
    expect(reloaded.messages.some((m) => m['type'] === 'GRP_SEND_STATE')).toBe(false);
  });

  it('assigning a bus beyond the mixer\'s leaves the channel in the groups it has', async () => {
    groupsBuilt = 1;
    mixerState = builtMixer();
    const s = await openSocket();
    await setGroup(s, 1, 1, true);
    const before = patches.length;
    s.send({ type: 'GRP_SEND_SET', elementId: 'ch1', grpBus: 2, level: 1, enabled: true });
    await s.waitFor((m) => m['type'] === 'ERROR');
    expect(patches.length).toBe(before);
    expect((await setMute(s, 1, true)).properties).toEqual({ ch1_to_main: false, ch1_to_grp1: false });
  });

  it('asks an unread mixer for its buses before assigning one', async () => {
    groupsBuilt = 0;
    mixerState = builtMixer();
    const fader = mixerState['main_fader'];
    delete mixerState['main_fader']; // the connect read fails
    const s = await openSocket();
    mixerState['main_fader'] = fader;
    s.send({ type: 'GRP_SEND_SET', elementId: 'ch1', grpBus: 1, level: 1, enabled: true });
    await s.waitFor(refusedGroup(1));
    expect(patches).toEqual([]);
    expect(heardInProgram(1)).toBe(true);
  });

  it('turns off an assignment to a missing bus once a read of the mixer succeeds', async () => {
    groupsBuilt = 0;
    mixerState = {}; // every read fails, so the press cannot be checked
    const s = await openSocket();
    const warn = vi.spyOn(console, 'warn');
    s.send({ type: 'GRP_SEND_SET', elementId: 'ch1', grpBus: 1, level: 1, enabled: true });
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('[controller] GRP_SEND_SET error:', expect.anything()));
    warn.mockRestore();

    mixerState = builtMixer();
    await s.waitFor(refusedGroup(1), 4000);
    await setMute(s, 1, true);
    await setMute(s, 1, false);
    expect(heardInProgram(1)).toBe(true);
  });

  it('AC6: with two channels in G1, muting one leaves the other heard', async () => {
    const s = await openSocket();
    await setMute(s, 3, true);
    await setGroup(s, 1, 1, true);
    await setGroup(s, 2, 1, true);

    expect((await setMute(s, 1, true)).properties).toEqual({ ch1_to_main: false, ch1_to_grp1: false });
    expect(heardInProgram(1)).toBe(false);
    expect(heardInProgram(2)).toBe(true);
    expect(mixerState['ch2_to_grp1']).toBe(true);
  });

  it('AC7: after a reload, a muted channel in G1 is still shown muted and assigned, and stays silent', async () => {
    const s = await openSocket();
    await setGroup(s, 1, 1, true);
    await setMute(s, 1, true);
    const before = patches.length;

    const reloaded = await openSocket();
    expect(reloaded.messages.filter((m) => m['type'] === 'AUDIO_STATE' && m['elementId'] === 'ch1' && m['property'] === 'mute'))
      .toEqual([expect.objectContaining({ value: true })]);
    expect(reloaded.messages).toContainEqual(expect.objectContaining({ type: 'GRP_SEND_STATE', elementId: 'ch1', grpBus: 1, enabled: true }));
    // The reconnect writes nothing, so the channel stays off program and off G1.
    expect(patches.length).toBe(before);
    expect(heardInProgram(1)).toBe(false);
  });

  it('when Strom refuses to unmute a grouped channel, its group sends are closed again', async () => {
    const s = await openSocket();
    await setGroup(s, 1, 1, true);
    await setMute(s, 1, true);
    // Since #733 the grouped channel's unmute opens only its group send.
    refusedKeys.add('ch1_to_grp1');

    const before = patches.length;
    s.send({ type: 'AUDIO_SET', elementId: 'ch1', property: 'mute', value: false, cmdId: 'u1' });
    await s.waitFor((m) => m['type'] === 'NACK');
    await vi.waitFor(() => expect(patches.length).toBe(before + 2));
    expect(patches[before]!.properties).toEqual({ ch1_to_main: false, ch1_to_grp1: true });
    expect(patches[before + 1]!.properties).toEqual({ ch1_to_main: false, ch1_to_grp1: false });
    expect(heardInProgram(1)).toBe(false);
  });

  it('AC8: a channel in no group mutes exactly as before', async () => {
    const s = await openSocket();
    await setGroup(s, 1, 1, true);
    expect((await setMute(s, 3, true)).properties).toEqual({ ch3_to_main: false });
    expect((await setMute(s, 3, false)).properties).toEqual({ ch3_to_main: true });
  });
});
