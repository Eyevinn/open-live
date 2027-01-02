/**
 * The first operator connect after a restart of this server, while Strom kept
 * running with the crew's settings: the mixer is read and no level or routing is
 * written, also when the read fails at first.
 *
 * Uses the real controller plugin over a live socket. CouchDB is mocked; a
 * throwaway HTTP server stands in for Strom and records every write. A new
 * production id per test stands for the restart, as the registries are empty.
 */

import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { WebSocket } from 'ws';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';

const docs = new Map<string, Record<string, unknown>>();

vi.mock('../db/index.js', () => {
  const get = vi.fn(async (id: string) => {
    const doc = docs.get(id);
    if (!doc) throw new Error('not_found');
    return doc;
  });
  const insert = vi.fn(async (doc: Record<string, unknown>) => {
    docs.set(doc['_id'] as string, doc);
    return { ok: true, rev: '2-abc' };
  });
  const empty = () => ({ get, insert, find: vi.fn().mockResolvedValue({ docs: [] }) });
  return {
    getDb: empty,
    getSourcesDb: empty,
    getOutputsDb: empty,
    getGuestSessionsDb: empty,
    getGuestInvitesDb: empty,
    connectDb: vi.fn().mockResolvedValue(undefined),
    isDbReady: vi.fn().mockResolvedValue(true),
    isDbConnected: vi.fn().mockReturnValue(true),
  };
});

vi.mock('../lib/flow-generator.js', () => ({ activateStromFlow: vi.fn(), deactivateStromFlow: vi.fn() }));
vi.mock('../lib/strom-token.js', () => ({ getStromToken: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../services/meter-relay.js', () => ({
  startMeterRelay: vi.fn(),
  stopMeterRelay: vi.fn(),
  forceStopMeterRelay: vi.fn(),
  reconcileMeterRelay: vi.fn(),
}));

const FLOW = 'flow-restart';
const BLOCK = 'mixer1';
const CREW = { ch1_fader: 0.4, ch2_fader: 0.7, main_fader: 0.9, main_mute: false, ch1_to_main: false, ch2_to_main: true };

let mixer: Record<string, unknown> = {};
/** 'down' fails every request; 'stopped' answers a mixer read with no properties. */
let strom: 'up' | 'down' | 'stopped' = 'up';
let holdRead = false;
let holdFlow = false;
let readFails = false;
let holdPip = false;
let releasePip: (() => void) | null = null;
let releaseRead: (() => void) | null = null;
let propertyReads = 0;
const patches: Array<Record<string, unknown>> = [];

const stromServer: Server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    const url = req.url ?? '';
    const send = (status: number, json: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(json));
    };
    const isProps = /^\/api\/flows\/flow-[^/]+\/blocks\/mixer1\/properties$/.test(url);
    if (url.includes('/pip/')) {
      const reply = () => send(200, {});
      if (holdPip) {
        holdPip = false;
        releasePip = reply;
        return;
      }
      return reply();
    }
    if (req.method !== 'GET') {
      const { properties } = JSON.parse(Buffer.concat(chunks).toString() || '{}') as { properties?: Record<string, unknown> };
      patches.push(properties ?? {});
      if (strom === 'down') return send(500, { error: 'down' });
      Object.assign(mixer, properties);
      return send(200, { block_id: BLOCK, properties: { ...mixer }, rejected: {} });
    }
    if (strom === 'down') return send(500, { error: 'down' });
    if (url.startsWith('/api/flows/flow-') && !isProps) {
      if (holdFlow) {
        holdFlow = false;
        return;
      }
      return send(200, { flow: { id: FLOW, blocks: [{ id: BLOCK, block_definition_id: 'builtin.mixer', properties: { num_channels: 2 } }] } });
    }
    if (isProps) {
      propertyReads++;
      if (readFails) return send(500, { error: 'unreadable' });
      const properties = strom === 'stopped' ? {} : { ...mixer };
      const reply = () => send(200, { block_id: BLOCK, properties, rejected: {} });
      if (holdRead) {
        holdRead = false;
        releaseRead = reply;
        return;
      }
      return reply();
    }
    send(200, {});
  });
});

await new Promise<void>((resolve) => stromServer.listen(0, '127.0.0.1', () => resolve()));
process.env['STROM_URL'] = `http://127.0.0.1:${(stromServer.address() as AddressInfo).port}`;
afterAll(() => stromServer.close());

const { buildServer } = await import('../server.js');
const { getDb } = await import('../db/index.js');
const { applyReturnMode, reinitConnectedControllers, clearAudioState } = await import('../ws/controller.js');

let app: FastifyInstance;
let seq = 0;
const sockets: WebSocket[] = [];

function newProduction(overrides: Record<string, unknown> = {}): string {
  const id = `prod-restart-${++seq}`;
  docs.set(id, {
    _id: id,
    _rev: '1-abc',
    type: 'production',
    name: 'Restart',
    status: 'active',
    stromFlowId: FLOW,
    audioMixerBlockId: BLOCK,
    sources: [],
    graphics: [],
    macros: [],
    tally: { pgm: null, pvw: null },
    pipeline: { stromConfig: null, status: 'running' },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  });
  return id;
}

type Frame = Record<string, unknown>;

/** `early` is sent as soon as the socket opens, ahead of the connect sync. */
async function connect(id: string, { watch = false, early }: { watch?: boolean; early?: Frame } = {}): Promise<{ ws: WebSocket; frames: Frame[] }> {
  const { port } = app.server.address() as AddressInfo;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/productions/${id}/controller${watch ? '?mode=watch' : ''}`);
  sockets.push(ws);
  const frames: Frame[] = [];
  await new Promise<void>((resolve, reject) => {
    ws.on('error', reject);
    if (early) ws.on('open', () => ws.send(JSON.stringify(early)));
    ws.on('message', (data) => {
      const frame = JSON.parse(data.toString()) as Frame;
      frames.push(frame);
      if (frame.type === 'SNAPSHOT_END') resolve();
    });
  });
  return { ws, frames };
}

/** The last value sent for each `element.property`. */
function shown(frames: Frame[]): Record<string, unknown> {
  return Object.fromEntries(frames
    .filter((f) => f.type === 'AUDIO_STATE')
    .map((f) => [`${String(f.elementId)}.${String(f.property)}`, f.value]));
}

const CREW_SHOWN = {
  'ch1.volume': 0.4, 'ch1.mute': true,
  'ch2.volume': 0.7, 'ch2.mute': false,
  'main.volume': 0.9, 'main.mute': false,
};

async function waitFor(cond: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

beforeEach(async () => {
  mixer = { ...CREW };
  strom = 'up';
  holdRead = false;
  holdFlow = false;
  readFails = false;
  holdPip = false;
  releasePip = null;
  releaseRead = null;
  propertyReads = 0;
  patches.length = 0;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  app = await buildServer();
  await app.listen({ port: 0, host: '127.0.0.1' });
});

afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.close();
  await app.close();
  vi.restoreAllMocks();
});

describe('first operator connect with no audio state in memory', () => {
  it('writes nothing and shows the levels and mutes Strom holds, also to the next operator', async () => {
    const id = newProduction();
    const first = await connect(id);
    const second = await connect(id);
    expect(shown(first.frames)).toEqual(CREW_SHOWN);
    expect(shown(second.frames)).toEqual(CREW_SHOWN);
    expect(patches).toEqual([]);
    expect(mixer).toEqual(CREW);
  });

  it('shows a new flow at full level and unmuted', async () => {
    mixer = { ch1_fader: 1, ch2_fader: 1, main_fader: 1, main_mute: false, ch1_to_main: true, ch2_to_main: true };
    const client = await connect(newProduction());
    expect(shown(client.frames)).toEqual({
      'ch1.volume': 1, 'ch1.mute': false, 'ch2.volume': 1, 'ch2.mute': false, 'main.volume': 1, 'main.mute': false,
    });
    expect(patches).toEqual([]);
  });

  it.each(['down', 'stopped'] as const)('with Strom %s: makes no value up, and reads again without a reconnect', async (state) => {
    strom = state;
    const client = await connect(newProduction());
    expect(shown(client.frames)).toEqual({});
    expect(patches).toEqual([]);

    strom = 'up';
    await waitFor(() => Object.keys(shown(client.frames)).length === 6);
    expect(shown(client.frames)).toEqual(CREW_SHOWN);
    expect(patches).toEqual([]);
    expect(mixer).toEqual(CREW);
  });

  it('sends commands to the mixer from a socket that connected while Strom was down', async () => {
    strom = 'down';
    const client = await connect(newProduction({ sources: [{ sourceId: '__test2__', mixerInput: 'video_in_1' }] }));
    strom = 'up';
    await waitFor(() => Object.keys(shown(client.frames)).length === 6);

    client.ws.send(JSON.stringify({ type: 'AFV_SET', mixerInput: 'video_in_1', enabled: true }));
    // Off program, so following takes the input's channel off the mix.
    await waitFor(() => patches.some((p) => p['ch1_to_main'] === false));
  });

  it('reads the new flow after a connect that read the one being torn down', async () => {
    const id = newProduction();
    await connect(id);
    // As after a deactivation that the connect above slipped into: a new flow, state held from the old.
    docs.set(id, { ...docs.get(id)!, stromFlowId: 'flow-next' });
    mixer = { ch1_fader: 1, ch2_fader: 1, main_fader: 1, main_mute: false, ch1_to_main: true, ch2_to_main: true };
    await reinitConnectedControllers(id);
    const client = await connect(id);
    expect(shown(client.frames)).toMatchObject({ 'ch1.mute': false, 'ch1.volume': 1, 'main.volume': 1 });
  });

  it('does not let one unanswered flow read hold up a later operator', { timeout: 15000 }, async () => {
    const id = newProduction();
    holdFlow = true;
    const first = connect(id);
    await waitFor(() => !holdFlow);
    const [, second] = await Promise.all([first, connect(id)]);
    expect(shown(second.frames)).toEqual(CREW_SHOWN);
  });

  it('does not record a channel as muted when follow closed it before the read', async () => {
    readFails = true;
    const id = newProduction({ sources: [{ sourceId: '__test2__', mixerInput: 'video_in_1' }] });
    const client = await connect(id);
    client.ws.send(JSON.stringify({ type: 'AFV_SET', mixerInput: 'video_in_1', enabled: true }));
    await waitFor(() => mixer['ch1_to_main'] === false);
    mixer['ch1_to_main'] = false;
    readFails = false;
    await waitFor(() => 'ch1.volume' in shown(client.frames));
    const later = await connect(id);
    expect(shown(later.frames)['ch1.mute']).toBe(false);
  });

  it('writes only the guest\'s own send for a return changed before any operator connects', async () => {
    const id = newProduction({
      sources: [
        { sourceId: '__test1__', mixerInput: 'video_in_0', returnFeed: { synced: 'program' } },
        { sourceId: '__test2__', mixerInput: 'video_in_1' },
      ],
      returnBuses: [{ mixerInput: 'video_in_0', auxBus: 1, ownChannel: 0, mode: 'program' }],
    });
    await applyReturnMode(id, 'video_in_0', 'program-minus');
    expect(patches).toEqual([{ ch1_aux1_level: 0 }]);
  });

  it('drops a torn-down flow read by a connect the deactivation overtook', async () => {
    const id = newProduction({ mixerBlockId: 'vision', pipConfigs: [{ bg: 0, zones: [], transforms: {} }] });
    holdPip = true;
    const first = connect(id);
    await waitFor(() => releasePip !== null);
    // The deactivation clears while that connect is still restoring the PiP layout.
    clearAudioState(id);
    releasePip!();
    await first;
    docs.set(id, { ...docs.get(id)!, stromFlowId: 'flow-next' });
    mixer = { ch1_fader: 1, ch2_fader: 1, main_fader: 1, main_mute: false, ch1_to_main: true, ch2_to_main: true };
    await reinitConnectedControllers(id);
    const client = await connect(id);
    expect(shown(client.frames)).toMatchObject({ 'ch1.mute': false, 'ch1.volume': 1 });
  });

  it('stops trying once no operator is connected', async () => {
    strom = 'stopped';
    const client = await connect(newProduction());
    client.ws.close();
    await new Promise((r) => setTimeout(r, 100));
    const reads = propertyReads;
    await new Promise((r) => setTimeout(r, 1500));
    expect(propertyReads).toBe(reads);
  });

  it('keeps a fader moved while the read was in flight', async () => {
    const id = newProduction();
    holdRead = true;
    const first = connect(id);
    await waitFor(() => releaseRead !== null);
    const { port } = app.server.address() as AddressInfo;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/productions/${id}/controller`);
    sockets.push(ws);
    await new Promise((resolve) => ws.on('open', resolve));
    ws.send(JSON.stringify({ type: 'AUDIO_SET', elementId: 'ch2', property: 'volume', value: 0.2 }));
    await waitFor(() => mixer['ch2_fader'] === 0.2);
    releaseRead!();
    expect(shown((await first).frames)['ch2.volume']).toBe(0.2);
  });

  it('reads again when routing was written during the read', async () => {
    const id = newProduction();
    holdRead = true;
    const first = connect(id);
    await waitFor(() => releaseRead !== null);
    const { port } = app.server.address() as AddressInfo;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/productions/${id}/controller`);
    sockets.push(ws);
    await new Promise((resolve) => ws.on('open', resolve));
    ws.send(JSON.stringify({ type: 'AUDIO_SET', elementId: 'ch2', property: 'mute', value: true }));
    await waitFor(() => mixer['ch2_to_main'] === false);
    releaseRead!();
    const client = await first;
    await waitFor(() => shown(client.frames)['ch1.volume'] === 0.4 && shown(client.frames)['ch2.mute'] === true);
    const third = await connect(id);
    expect(shown(third.frames)['ch2.mute']).toBe(true);
  });

});

describe('inputs that follow the picture, after a restart', () => {
  // ch1 is video_in_1 and ch2 is video_in_2.
  const sources = [
    { sourceId: '__test1__', mixerInput: 'video_in_1' },
    { sourceId: '__test2__', mixerInput: 'video_in_2' },
  ];
  const saved = { flowId: FLOW, inputs: ['video_in_1', 'video_in_2'] };
  const following = (frames: Frame[]) =>
    [...new Set(frames.filter((f) => f.type === 'AFV_STATE' && f.enabled).map((f) => f.mixerInput))].sort();
  const send = (ws: WebSocket, message: Frame) => ws.send(JSON.stringify(message));

  it('saves each change, and reads it back once memory is gone', async () => {
    const id = newProduction({ sources });
    const { ws } = await connect(id);
    send(ws, { type: 'AFV_SET', mixerInput: 'video_in_1', enabled: true });
    send(ws, { type: 'AFV_SET', mixerInput: 'video_in_2', enabled: true });
    await waitFor(() => JSON.stringify(docs.get(id)!['audioFollow']) === JSON.stringify(saved));
    send(ws, { type: 'AFV_SET', mixerInput: 'video_in_2', enabled: false });
    await waitFor(() => (docs.get(id)!['audioFollow'] as typeof saved).inputs.length === 1);
    clearAudioState(id);
    expect(following((await connect(id)).frames)).toEqual(['video_in_1']);
  });

  it('moves the sound on the next cut, having written nothing on connecting', async () => {
    mixer = { ...CREW, ch1_to_main: true, ch2_to_main: false };
    const id = newProduction({ sources, audioFollow: saved, tally: { pgm: 'video_in_1', pvw: null } });
    const { ws, frames } = await connect(id);
    expect(following(frames)).toEqual(saved.inputs);
    expect(shown(frames)).toMatchObject({ 'ch1.mute': false, 'ch2.mute': false });
    expect(patches).toEqual([]);
    send(ws, { type: 'CUT', mixerInput: 'video_in_2' });
    await waitFor(() => mixer['ch2_to_main'] === true && mixer['ch1_to_main'] === false);
  });

  it('keeps the other inputs when a change is the first thing asked of it', async () => {
    const id = newProduction({ sources, audioFollow: saved });
    const { ws } = await connect(id, { early: { type: 'AFV_SET', mixerInput: 'video_in_2', enabled: false } });
    await waitFor(() => (docs.get(id)!['audioFollow'] as typeof saved).inputs.length === 1);
    expect((docs.get(id)!['audioFollow'] as typeof saved).inputs).toEqual(['video_in_1']);
    ws.close();
  });

  it('tells a watcher that connects first', async () => {
    const id = newProduction({ sources, audioFollow: saved });
    expect(following((await connect(id, { watch: true })).frames)).toEqual(saved.inputs);
  });

  it('ignores what was saved for another flow', async () => {
    const id = newProduction({ sources, audioFollow: { ...saved, flowId: 'flow-old' } });
    expect(following((await connect(id)).frames)).toEqual([]);
  });

  it('reports a followed channel closed while on program as muted', async () => {
    mixer = { ...CREW, ch1_to_main: false, ch2_to_main: false };
    const id = newProduction({ sources, audioFollow: saved, tally: { pgm: 'video_in_1', pvw: null } });
    expect(shown((await connect(id)).frames)).toMatchObject({ 'ch1.mute': true, 'ch2.mute': false });
  });

  it('reaches a socket that connected while the mixer could not be read', async () => {
    readFails = true;
    const id = newProduction({ sources, audioFollow: saved });
    const { frames } = await connect(id);
    frames.length = 0;
    readFails = false;
    await waitFor(() => following(frames).length === 2);
  });

  const onAir = { pgm: 'video_in_1', pvw: null };

  it('leaves the sound alone on a TAKE with nothing in preview', async () => {
    mixer = { ...CREW, ch1_to_main: true, ch2_to_main: false };
    const id = newProduction({ sources, audioFollow: saved, tally: onAir });
    const { ws, frames } = await connect(id);
    send(ws, { type: 'TAKE' });
    await waitFor(() => frames.some((f) => f.type === 'TALLY' && f.pgm === null));
    await new Promise((r) => setTimeout(r, 300));
    expect(patches).toEqual([]);
  });

  it('tries a failed save again', async () => {
    const id = newProduction({ sources });
    const { ws } = await connect(id);
    vi.mocked(getDb().insert).mockRejectedValueOnce(new Error('database is away'));
    send(ws, { type: 'AFV_SET', mixerInput: 'video_in_1', enabled: true });
    await waitFor(() => (docs.get(id)!['audioFollow'] as typeof saved | undefined)?.inputs.length === 1);
  });

  it('writes nothing to the production while it has no running flow', async () => {
    const id = newProduction({ sources, status: 'inactive', stromFlowId: undefined });
    const { ws, frames } = await connect(id);
    vi.mocked(getDb().insert).mockClear();
    send(ws, { type: 'AFV_SET', mixerInput: 'video_in_1', enabled: true });
    await waitFor(() => frames.some((f) => f.type === 'AFV_STATE'));
    await new Promise((r) => setTimeout(r, 300));
    expect(getDb().insert).not.toHaveBeenCalled();
  });

  it('renames a show whose doc changed under the rename, and does not return the saved inputs', async () => {
    const id = newProduction({ sources, audioFollow: saved });
    vi.mocked(getDb().insert).mockRejectedValueOnce(Object.assign(new Error('conflict'), { statusCode: 409 }));
    const res = await app.inject({ method: 'PATCH', url: `/api/v1/productions/${id}`, payload: { name: 'Renamed' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).not.toHaveProperty('audioFollow');
    expect(docs.get(id)).toMatchObject({ name: 'Renamed', audioFollow: saved });
  });

});
