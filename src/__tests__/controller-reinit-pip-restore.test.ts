/**
 * Restoring a saved PiP layout into a new flow, for controller sockets that
 * stayed open across a deactivate→reactivate and for later connects. Uses real
 * controller sockets against the built server and a fake Strom over HTTP.
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';

const productionDocs = new Map<string, Record<string, unknown>>();

vi.mock('../db/index.js', () => {
  const empty = () => ({ get: vi.fn().mockRejectedValue(new Error('not_found')), insert: vi.fn(), find: vi.fn().mockResolvedValue({ docs: [] }) });
  return {
    getDb: () => ({
      get: vi.fn(async (id: string) => {
        const doc = productionDocs.get(id);
        if (!doc) throw new Error('not_found');
        return structuredClone(doc);
      }),
      insert: vi.fn(async (doc: Record<string, unknown>) => {
        productionDocs.set(doc['_id'] as string, doc);
        return { ok: true, rev: '2-x' };
      }),
      find: vi.fn().mockResolvedValue({ docs: [] }),
    }),
    getSourcesDb: empty,
    getOutputsDb: empty,
    getRecordingsDb: empty,
    getGuestInvitesDb: empty,
    getGuestSessionsDb: empty,
    connectDb: vi.fn().mockResolvedValue(undefined),
    isDbReady: vi.fn().mockResolvedValue(true),
    isDbConnected: vi.fn().mockReturnValue(true),
  };
});

vi.mock('../lib/flow-generator.js', () => ({
  activateStromFlow: vi.fn(),
  deactivateStromFlow: vi.fn(),
}));

vi.mock('../lib/strom-token.js', () => ({
  getStromToken: vi.fn().mockResolvedValue(undefined),
}));

interface Req { method: string; url: string; body?: any; at: number }
const reqs: Req[] = [];
const goneFlows = new Set<string>();
/** Answers for PUT /pip/N: how long to wait, and the status. */
let pipDelay: (url: string) => number = () => 0;
let pipStatus = 200;

const stromServer: Server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : undefined;
    const url = req.url ?? '';
    const send = (status: number, payload: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(payload)); };
    reqs.push({ method: req.method ?? '', url, body, at: Date.now() });
    if (/\/pip\/\d+$/.test(url)) {
      const status = pipStatus;
      setTimeout(() => send(status, status === 200 ? { success: true } : { error: 'mixer not ready' }), pipDelay(url));
      return;
    }
    const m = /^\/api\/flows\/([^/]+)$/.exec(url);
    if (req.method === 'GET' && m) {
      if (goneFlows.has(m[1])) return send(404, { error: 'no flow' });
      return send(200, { flow: { id: m[1], blocks: [{ id: 'amix', block_definition_id: 'builtin.mixer', properties: { num_channels: 2 } }] } });
    }
    if (url.endsWith('/properties')) return send(200, { block_id: 'amix', properties: body?.properties ?? { main_fader: 1 }, rejected: {} });
    send(200, { success: true });
  });
});
const stromEvents = new WebSocketServer({ server: stromServer, path: '/api/ws' });
await new Promise<void>((r) => stromServer.listen(0, '127.0.0.1', () => r()));
process.env['STROM_URL'] = `http://127.0.0.1:${(stromServer.address() as AddressInfo).port}`;
afterAll(() => { stromEvents.close(); stromServer.closeAllConnections(); stromServer.close(); });

const { buildServer } = await import('../server.js');
const { reinitConnectedControllers, clearAudioState, clearPipState } = await import('../ws/controller.js');
const { setTally } = await import('../services/tally.service.js');
const { forceStopMeterRelay, getMeterRelayRefCount } = await import('../services/meter-relay.js');
const { forceStopClipRelay } = await import('../services/clip-relay.js');

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 2000) { const end = Date.now() + ms; while (!cond() && Date.now() < end) await sleep(5); return cond(); }

let PROD = '';
// Unique per test so module-level controller state does not carry over.
let n = 0;
let app: FastifyInstance;
const open: WebSocket[] = [];

const SAVED = [
  { bg: 0, zones: [{ rect: { x: 0, y: 0, w: 0.5, h: 0.5 }, sources: [2] }], transforms: {} },
  { bg: 2, zones: [], transforms: {} },
];
const base = () => ({
  _id: PROD, _rev: '1-a', type: 'production', name: 'x', sources: [], graphics: [], macros: [],
  tally: { pgm: null, pvw: null }, pipeline: { stromConfig: null, status: 'running' },
  pipConfigs: SAVED, values: { num_pips: 2 }, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
});
const stoppedDoc = () => ({ ...base(), status: 'inactive' });
// video_in_1 has no source, so stored pad 2 is compact Strom pad 1.
const activeDoc = (flow: string) => ({ ...base(), status: 'active', stromFlowId: flow, mixerBlockId: 'vmix', audioMixerBlockId: 'amix', clipPlayerBlockIds: { video_in_0: 'clip' }, mixerInputMap: { video_in_0: 0, video_in_2: 1 }, tally: { pgm: 'video_in_0', pvw: 'video_in_2' } });

/** What deactivate does to the in-memory state and doc. */
function stop(flow: string) {
  clearAudioState(PROD); clearPipState(PROD);
  forceStopMeterRelay(PROD, flow); forceStopClipRelay(PROD, flow);
  productionDocs.set(PROD, stoppedDoc());
}
/** What the end of activation does. */
function activate(flow: string): Promise<void> {
  setTally(PROD, { pgm: 'video_in_0', pvw: 'video_in_2' });
  productionDocs.set(PROD, activeDoc(flow));
  return reinitConnectedControllers(PROD);
}
async function connect(query = '') {
  const ws = new WebSocket(`ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/ws/productions/${PROD}/controller${query}`);
  open.push(ws);
  const got: Array<Record<string, any>> = [];
  ws.on('message', (d) => got.push(JSON.parse(d.toString())));
  await new Promise<void>((res, rej) => { ws.on('open', () => res()); ws.on('error', rej); });
  if (!await until(() => got.some((m) => m.type === 'SNAPSHOT_END'))) throw new Error('no snapshot end');
  return { got, send: (m: unknown) => ws.send(JSON.stringify(m)), close: () => new Promise<void>((r) => { ws.once('close', () => r()); ws.close(); }) };
}
const mixerReads = (flow: string) => reqs.filter((r) => r.method === 'GET' && r.url.includes(`/${flow}/`) && r.url.endsWith('/properties'));
const puts = (flow: string, slot?: number) => reqs.filter((r) => r.method === 'PUT' && r.url.includes(`/${flow}/`) && r.url.includes(slot === undefined ? '/pip/' : `/pip/${slot}`));
const last = <T,>(a: T[]) => a[a.length - 1];

beforeEach(async () => {
  PROD = `prod-pip-restore-${++n}`;
  reqs.length = 0; goneFlows.clear(); productionDocs.clear(); pipDelay = () => 0; pipStatus = 200;
  app = await buildServer();
  await app.listen({ port: 0, host: '127.0.0.1' });
});
afterEach(async () => {
  for (const ws of open.splice(0)) ws.terminate();
  await app.close();
  forceStopMeterRelay(PROD); forceStopClipRelay(PROD);
});

/** An operator who was on the previous run and kept the page open. */
async function stayedOpen(query = '') {
  productionDocs.set(PROD, activeDoc('flow-old'));
  const op = await connect(query);
  stop('flow-old');
  await sleep(20);
  op.got.length = 0; reqs.length = 0;
  return op;
}

describe('restoring a saved PiP layout into a new flow', () => {
  it('starts audio and meters while a PiP write is still pending', async () => {
    await stayedOpen();
    pipDelay = () => 1000;
    const run = activate('flow-a');
    await until(() => puts('flow-a').length > 0);
    expect(mixerReads('flow-a')).toHaveLength(1);
    expect(getMeterRelayRefCount(PROD)).toBe(1);
    await run;
  });

  it('retries a failed write on the next operator connect, and only until it succeeds', async () => {
    const op = await stayedOpen();
    pipStatus = 503;
    await activate('flow-a');
    pipStatus = 200;
    await op.close();
    const before = puts('flow-a').length;
    const second = await connect();
    await until(() => puts('flow-a').length === before + 2);
    expect(puts('flow-a')).toHaveLength(before + 2);
    await second.close();
    await connect();
    await sleep(50);
    expect(puts('flow-a')).toHaveLength(before + 2);
  });

  it('keeps a newer flow marked as written when an older write fails late', async () => {
    await stayedOpen();
    pipDelay = (u) => u.includes('flow-a') ? 300 : 0;
    pipStatus = 503;
    const first = activate('flow-a');
    await until(() => puts('flow-a').length > 0);
    pipStatus = 200; // the pending flow-a response keeps its 503
    stop('flow-a');
    await activate('flow-b');
    await first;
    const before = puts('flow-b').length;
    await connect();
    await sleep(50);
    expect(puts('flow-b')).toHaveLength(before);
  });

  it('keeps a layout the operator sets while the restore is running', async () => {
    const op = await stayedOpen();
    pipDelay = (u) => u.endsWith('/pip/0') ? 200 : 0;
    const run = activate('flow-a');
    await until(() => puts('flow-a', 0).length > 0);
    op.send({ type: 'SET_PIP', pip: 1, bg: 0, zones: [] });
    await run;
    await sleep(50);
    expect(last(puts('flow-a', 1))!.body.bg).toBe(0);
  });

  it('writes the layout on a later connect when the cache was filled while stopped', async () => {
    productionDocs.set(PROD, stoppedDoc());
    const op = await connect();
    await op.close();
    await activate('flow-a'); // nobody connected
    await connect();
    await until(() => puts('flow-a').length === 2);
    expect(puts('flow-a')).toHaveLength(2);
  });

  it('does not hold back a connect while the layout write is pending', async () => {
    productionDocs.set(PROD, activeDoc('flow-a'));
    pipDelay = () => 1000;
    await connect(); // resolves at SNAPSHOT_END
    await until(() => mixerReads('flow-a').length > 0, 500);
    expect(mixerReads('flow-a').length).toBeGreaterThan(0);
    expect(getMeterRelayRefCount(PROD)).toBe(1);
  });

  it('writes nothing for a watcher alone, and translates pads for the next operator', async () => {
    const watcher = await stayedOpen('?mode=watch');
    await activate('flow-a');
    await until(() => watcher.got.some((m) => m.type === 'PIP_STATE' && m.pips.length > 0));
    expect(last(watcher.got.filter((m) => m.type === 'PIP_STATE'))!.pips).toEqual(SAVED);
    expect(puts('flow-a')).toHaveLength(0);
    await connect();
    await until(() => puts('flow-a').length === 2);
    expect(puts('flow-a').map((r) => [r.body.bg, r.body.zones[0]?.sources])).toEqual([[0, [1]], [1, undefined]]);
  });
});
