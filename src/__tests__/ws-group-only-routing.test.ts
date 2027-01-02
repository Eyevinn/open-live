/**
 * Issue #733 (OL-119): a channel in a group reaches the program only through
 * the group.
 *
 * Before, a live channel went to MAIN (`ch{N}_to_main`) AND to each group it was
 * in (`ch{N}_to_grp{G}`), and every group feeds MAIN, so turning a group off did
 * not silence its channels. Now "routed" (not muted / on PGM for AFV) is split
 * from `ch{N}_to_main`:
 *   to_main   = routed && no group assigned
 *   to_grp{G} = routed && assigned to G
 * written in ONE update at every routing site (AUDIO_SET mute, AFV_SET, AFV cut,
 * GRP_SEND_SET), and every read-back derives mute as "reaches MAIN neither
 * directly nor through a group".
 *
 * Same harness as ws-mute-group-sends.test.ts: the REAL controller plugin with
 * live `ws` clients, CouchDB mocked, and a throwaway Strom HTTP server that keeps
 * the mixer block's properties.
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

const FLOW = 'flow-group-only-routing';
const AUDIO_BLOCK = 'b-audio-mixer-0';
const NUM_CHANNELS = 3;
const NUM_GROUPS = 2;
const PROPS_PATH = `/api/flows/${FLOW}/blocks/${AUDIO_BLOCK}/properties`;

let mixerState: Record<string, unknown> = {};
// Keys Strom refuses to change, keeping its current value.
const refusedKeys = new Set<string>();
const patches: Array<{ properties: Record<string, unknown>; ramp_ms_overrides?: Record<string, number> }> = [];

const stromServer: Server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const url = req.url ?? '';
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
        if (refusedKeys.has(key)) rejected[key] = 'guarded';
        else mixerState[key] = value;
      }
      const current = Object.fromEntries(Object.keys(properties).map((key) => [key, mixerState[key]]));
      res.end(JSON.stringify({ block_id: AUDIO_BLOCK, properties: current, rejected }));
      return;
    }
    if (req.method === 'GET' && url === PROPS_PATH) {
      res.end(JSON.stringify({ block_id: AUDIO_BLOCK, properties: { ...mixerState }, rejected: {} }));
      return;
    }
    res.end(JSON.stringify({ success: true }));
  });
});

await new Promise<void>((resolve) => stromServer.listen(0, '127.0.0.1', () => resolve()));
process.env['STROM_URL'] = `http://127.0.0.1:${(stromServer.address() as AddressInfo).port}`;
afterAll(() => stromServer.close());

const { buildServer } = await import('../server.js');
const { clearAudioState } = await import('../ws/controller.js');
const { setTally } = await import('../services/tally.service.js');
const { RETURN_SEND_OPEN, RETURN_SEND_CLOSED } = await import('../lib/return-feeds.js');

const PROD = 'prod-group-only-routing';

// Three virtual test sources: video_in_1..3 take audio channels ch1..ch3.
function makeProductionDoc() {
  return {
    _id: PROD,
    _rev: '1-abc',
    type: 'production',
    name: 'Group-only Routing Test',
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
    // A guest return on aux bus 1 whose own channel is ch3 (0-based 2), in
    // program mode: every other channel's send follows that channel's routing.
    returnBuses: [{ mixerInput: 'video_in_3', auxBus: 1, ownChannel: 2, mode: 'program' }],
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
    for (let grp = 1; grp <= NUM_GROUPS; grp++) props[`ch${ch}_to_grp${grp}`] = false;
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

async function openSocket(mode?: 'watch'): Promise<Live> {
  const { port } = app.server.address() as AddressInfo;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/productions/${PROD}/controller${mode ? `?mode=${mode}` : ''}`);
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
  await live.waitFor((m) => m['type'] === 'SNAPSHOT_END');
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
  mixerState = builtMixer();
  refusedKeys.clear();
  patches.length = 0;
  productionDocs.clear();
  productionDocs.set(PROD, makeProductionDoc());
  app = await buildServer();
  await app.listen({ port: 0, host: '127.0.0.1' });
});

afterEach(async () => {
  for (const s of sockets.splice(0)) s.ws.close();
  await app.close();
});

/** Whether channel `ch` reaches MAIN only through group buses (never directly). */
function heardOnlyThroughGroups(ch: number): boolean {
  return mixerState[`ch${ch}_to_main`] === false && heardInProgram(ch);
}

/** Whether channel `ch` stays heard when group `grp` is turned off (its send ignored). */
function heardWithGroupOff(ch: number, grp: number): boolean {
  if (mixerState[`ch${ch}_to_main`] === true) return true;
  for (let g = 1; g <= NUM_GROUPS; g++) {
    if (g !== grp && mixerState[`ch${ch}_to_grp${g}`] === true) return true;
  }
  return false;
}

describe('a channel in a group reaches the program only through the group (#733)', () => {
  it('in G1: assigning moves the channel from MAIN to G1 in one update, so G1 off silences it', async () => {
    const s = await openSocket();
    const write = await setGroup(s, 1, 1, true);
    expect(write).toEqual({ properties: { ch1_to_grp1: true, ch1_to_main: false } });
    expect(patches.filter((p) => Object.hasOwn(p.properties, 'ch1_to_main')).at(-1)).toBe(write);
    expect(heardOnlyThroughGroups(1)).toBe(true);
    expect(heardWithGroupOff(1, 1)).toBe(false);
  });

  it('in G1 and G2: heard through both; unassigning one keeps it on the other, unassigning both returns it to MAIN', async () => {
    const s = await openSocket();
    await setGroup(s, 1, 1, true);
    expect(await setGroup(s, 1, 2, true)).toEqual({ properties: { ch1_to_grp2: true, ch1_to_main: false, ch1_to_grp1: true } });
    expect(heardOnlyThroughGroups(1)).toBe(true);
    expect(heardWithGroupOff(1, 1)).toBe(true);
    expect(heardWithGroupOff(1, 2)).toBe(true);

    expect(await setGroup(s, 1, 1, false)).toEqual({ properties: { ch1_to_grp1: false, ch1_to_main: false, ch1_to_grp2: true } });
    expect(heardOnlyThroughGroups(1)).toBe(true);
    expect(heardWithGroupOff(1, 2)).toBe(false);

    expect(await setGroup(s, 1, 2, false)).toEqual({ properties: { ch1_to_grp2: false, ch1_to_main: true } });
    expect(mixerState).toMatchObject({ ch1_to_main: true, ch1_to_grp1: false, ch1_to_grp2: false });
  });

  it('in no group: mute and unmute write only ch{N}_to_main, as before', async () => {
    const s = await openSocket();
    await setGroup(s, 1, 1, true);
    expect((await setMute(s, 2, true)).properties).toEqual({ ch2_to_main: false, ch2_aux1_level: RETURN_SEND_CLOSED });
    expect((await setMute(s, 2, false)).properties).toEqual({ ch2_to_main: true, ch2_aux1_level: RETURN_SEND_OPEN });
  });

  it('assigning two groups inside one debounce window lands on the same consistent routing', async () => {
    const s = await openSocket();
    const before = patches.length;
    s.send({ type: 'GRP_SEND_SET', elementId: 'ch1', grpBus: 1, level: 1, enabled: true });
    s.send({ type: 'GRP_SEND_SET', elementId: 'ch1', grpBus: 2, level: 1, enabled: true });
    await vi.waitFor(() => expect(patches.length).toBe(before + 2));
    // Both writes are computed from the cache when their timer fires, so each
    // carries the full routing and neither ever opens MAIN alongside a group.
    for (const p of patches.slice(before)) {
      expect(p.properties).toMatchObject({ ch1_to_main: false, ch1_to_grp1: true, ch1_to_grp2: true });
    }
    expect(heardOnlyThroughGroups(1)).toBe(true);
  });

  it('a muted channel in a group stays silent: assigning or unassigning never opens a path', async () => {
    const s = await openSocket();
    await setMute(s, 1, true);
    expect(await setGroup(s, 1, 1, true)).toEqual({ properties: { ch1_to_grp1: false, ch1_to_main: false } });
    expect(heardInProgram(1)).toBe(false);
    expect(await setGroup(s, 1, 1, false)).toEqual({ properties: { ch1_to_grp1: false, ch1_to_main: false } });
    expect(heardInProgram(1)).toBe(false);

    // Unmuting while grouped opens only the group send.
    await setGroup(s, 1, 2, true);
    expect((await setMute(s, 1, false)).properties).toMatchObject({ ch1_to_main: false, ch1_to_grp2: true });
    expect(heardOnlyThroughGroups(1)).toBe(true);
  });

  it('an AFV channel in a group follows its source through the group, and clients are told it is live', async () => {
    const s = await openSocket();
    await setMute(s, 2, true);
    await setGroup(s, 1, 1, true);
    setTally(PROD, { pgm: 'video_in_2', pvw: 'video_in_1' });

    const before = patches.length;
    s.send({ type: 'AFV_SET', mixerInput: 'video_in_1', enabled: true });
    await vi.waitFor(() => expect(patches.length).toBeGreaterThan(before));
    expect(patches[before]!.properties).toMatchObject({ ch1_to_main: false, ch1_to_grp1: false });
    expect(heardInProgram(1)).toBe(false);

    const seen = s.messages.length;
    const beforeOn = patches.length;
    s.send({ type: 'CUT', mixerInput: 'video_in_1', afvRampUpMs: 200, afvRampDownMs: 40 });
    await vi.waitFor(() => expect(patches.length > beforeOn && lastPatchWith('ch1_to_grp1') !== patches[before]).toBe(true));
    const on = lastPatchWith('ch1_to_grp1')!;
    expect(on.properties).toMatchObject({ ch1_to_main: false, ch1_to_grp1: true });
    expect(on.ramp_ms_overrides).toEqual({ ch1_to_main: 200, ch1_to_grp1: 200 });
    expect(heardOnlyThroughGroups(1)).toBe(true);
    // The post-cut AUDIO_STATE derives mute from main OR group, not from to_main alone.
    await vi.waitFor(() => expect(s.messages.slice(seen).some(muteState(1, false))).toBe(true));
    expect(s.messages.slice(seen).some(muteState(1, true))).toBe(false);

    const seenOff = s.messages.length;
    s.send({ type: 'CUT', mixerInput: 'video_in_2', afvRampUpMs: 200, afvRampDownMs: 40 });
    await vi.waitFor(() => expect(s.messages.slice(seenOff).some(muteState(1, true))).toBe(true));
    const off = lastPatchWith('ch1_to_grp1')!;
    expect(off.properties).toMatchObject({ ch1_to_main: false, ch1_to_grp1: false });
    expect(off.ramp_ms_overrides).toEqual({ ch1_to_main: 40, ch1_to_grp1: 40 });
    expect(heardInProgram(1)).toBe(false);
  });

  it('the guest-return mirror follows "routed", not the grouped channel\'s closed to_main', async () => {
    const s = await openSocket();
    await setGroup(s, 1, 1, true);
    expect((await setMute(s, 1, true)).properties).toEqual({ ch1_to_main: false, ch1_to_grp1: false, ch1_aux1_level: RETURN_SEND_CLOSED });
    expect((await setMute(s, 1, false)).properties).toEqual({ ch1_to_main: false, ch1_to_grp1: true, ch1_aux1_level: RETURN_SEND_OPEN });

    // AFV cut: the return reopens with the channel even though to_main stays closed.
    setTally(PROD, { pgm: 'video_in_2', pvw: 'video_in_1' });
    const before = patches.length;
    s.send({ type: 'AFV_SET', mixerInput: 'video_in_1', enabled: true });
    await vi.waitFor(() => expect(patches.length).toBeGreaterThan(before));
    expect(patches[before]!.properties).toMatchObject({ ch1_to_grp1: false, ch1_aux1_level: RETURN_SEND_CLOSED });
    const beforeOn = patches.length;
    s.send({ type: 'CUT', mixerInput: 'video_in_1', afvRampUpMs: 200, afvRampDownMs: 40 });
    await vi.waitFor(() => expect(patches.length).toBeGreaterThan(beforeOn));
    expect(lastPatchWith('ch1_to_grp1')!.properties).toMatchObject({ ch1_to_main: false, ch1_to_grp1: true, ch1_aux1_level: RETURN_SEND_OPEN });
  });

  it('an operator reload shows a live grouped channel as on, and writes nothing', async () => {
    const s = await openSocket();
    await setGroup(s, 1, 1, true);
    const before = patches.length;
    const reloaded = await openSocket();
    expect(reloaded.messages.filter((m) => m['type'] === 'AUDIO_STATE' && m['elementId'] === 'ch1' && m['property'] === 'mute'))
      .toEqual([expect.objectContaining({ value: false })]);
    expect(reloaded.messages).toContainEqual(expect.objectContaining({ type: 'GRP_SEND_STATE', elementId: 'ch1', grpBus: 1, enabled: true }));
    expect(patches.length).toBe(before);
    expect(heardOnlyThroughGroups(1)).toBe(true);
  });

  it('a watcher-only connect derives mute from MAIN or any group send in Strom', async () => {
    // Strom state left by an earlier session: ch1 live through G1, ch2 silent, ch3 direct.
    mixerState = {
      ch1_to_main: false, ch1_to_grp1: true, ch1_to_grp2: false,
      ch2_to_main: false, ch2_to_grp1: false, ch2_to_grp2: false,
      ch3_to_main: true, ch3_to_grp1: false, ch3_to_grp2: false,
    };
    const watcher = await openSocket('watch');
    expect(patches).toHaveLength(0);
    const mute = (ch: number) => watcher.messages.find((m) => m['type'] === 'AUDIO_STATE' && m['elementId'] === `ch${ch}` && m['property'] === 'mute')?.['value'];
    expect(mute(1)).toBe(false);
    expect(mute(2)).toBe(true);
    expect(mute(3)).toBe(false);
  });

  it('an AUDIO_SET read-back counts the group send: a grouped unmute whose to_main write is refused is still live', async () => {
    const s = await openSocket();
    await setGroup(s, 1, 1, true);
    await setMute(s, 1, true);
    refusedKeys.add('ch1_to_main');

    const seen = s.messages.length;
    s.send({ type: 'AUDIO_SET', elementId: 'ch1', property: 'mute', value: false, cmdId: 'u2' });
    await s.waitFor((m) => m['type'] === 'NACK');
    // Strom kept to_main closed (as wanted for a grouped channel) and opened G1,
    // so the channel is live and must not be reported or recorded as muted.
    expect(heardOnlyThroughGroups(1)).toBe(true);
    expect(s.messages.slice(seen).some(muteState(1, true))).toBe(false);
    const reloaded = await openSocket();
    expect(reloaded.messages.filter((m) => m['type'] === 'AUDIO_STATE' && m['elementId'] === 'ch1' && m['property'] === 'mute'))
      .toEqual([expect.objectContaining({ value: false })]);
  });

  it('after a restart, a live grouped channel stays in its group and shows as on', async () => {
    Object.assign(mixerState, { ch1_to_main: false, ch1_to_grp1: true });
    const s = await openSocket();

    expect(patches).toEqual([]);
    expect(s.messages).toContainEqual(expect.objectContaining({ type: 'GRP_SEND_STATE', elementId: 'ch1', grpBus: 1, enabled: true }));
    expect(s.messages).toContainEqual(expect.objectContaining({ type: 'AUDIO_STATE', elementId: 'ch1', property: 'mute', value: false }));
    expect(heardInProgram(1)).toBe(true);
  });
});
