/**
 * The tenant PAT and a static TAMS token never leak through an activation
 * (OL-81 ticket 3, issue #647; security consult req. 1, 4, 13, 14).
 *
 * Drives the REAL activate route, flow generator, StromClient and OSC token
 * exchange; only CouchDB (in memory), the WS controller and the network
 * (`fetch`, standing in for Strom and the OSC token service) are mocked.
 * Every server log line (`buildServer({ logStream })`, trace level) and every
 * console line is captured, as are all API responses, and none may contain a
 * sentinel. Scenarios: PAT push ok; push refused (pending); transient
 * `403 not_entitled` then ok; start refused → fallback without TAMS; the PAT
 * DELETE failing on that fallback; a poll failure after the push (the route
 * discards the key); a static connection; and a static connection whose flow
 * create Strom refuses with an error that echoes the token (the route logs it).
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { OutputDoc, ProductionDoc, TamsStorageConnectionDoc } from '../db/types.js';

const PAT = 'pat-SENTINEL-647-e2e-tenant-personal-access-token';
const STATIC_TOKEN = 'tams-SENTINEL-647-e2e-static-token';
const SAT = 'sat-SENTINEL-647-e2e';
const SENTINELS = [PAT, STATIC_TOKEN, SAT];

process.env['LOG_LEVEL'] = 'trace';
process.env['STORAGE_CONNECTION_KEY'] = Buffer.alloc(32, 5).toString('base64');
delete process.env['API_KEY'];
delete process.env['STROM_TOKEN'];
delete process.env['STROM_AUTH_TOKEN'];
process.env['STROM_URL'] = 'http://127.0.0.1:7999';

const PROD_ID = 'prod-5e7c1a2b-0000-4000-8000-000000000647';

// --- CouchDB (in memory) ---------------------------------------------------

const docs = new Map<string, Record<string, unknown>>();
function notFound() {
  return Object.assign(new Error('missing'), { statusCode: 404 });
}
const db = {
  get: vi.fn(async (id: string) => {
    const d = docs.get(id);
    if (!d) throw notFound();
    return structuredClone(d);
  }),
  insert: vi.fn(async (d: Record<string, unknown>) => {
    const rev = `${Number(String(d['_rev'] ?? '0').split('-')[0]) + 1}-x`;
    docs.set(d['_id'] as string, structuredClone({ ...d, _rev: rev }));
    return { ok: true, id: d['_id'], rev };
  }),
  find: vi.fn(async (q: { selector?: { type?: string } }) => ({
    docs: [...docs.values()].filter((d) => !q.selector?.type || d['type'] === q.selector.type).map((d) => structuredClone(d)),
  })),
  findTrusted: vi.fn(async () => ({ docs: [] })),
};

vi.mock('../db/index.js', () => ({
  getDb: () => db,
  getSourcesDb: () => db,
  getOutputsDb: () => db,
  getGraphicsDb: () => db,
  getRecordingsDb: () => db,
  getTamsConnectionsDb: () => db,
  getStorageConnectionsDb: () => db,
  connectDb: vi.fn().mockResolvedValue(undefined),
  isDbReady: vi.fn().mockResolvedValue(true),
  isDbConnected: vi.fn().mockReturnValue(true),
}));

vi.mock('../ws/controller.js', () => ({
  default: async () => {},
  clearAudioState: vi.fn(),
  clearPipState: vi.fn(),
  clearFxState: vi.fn(),
  clearClipStateForProduction: vi.fn(),
  reinitConnectedControllers: vi.fn().mockResolvedValue(undefined),
}));

// --- Network: Strom + OSC token service -------------------------------------

interface Call { method: string; url: string; body: string | undefined }
let calls: Call[] = [];
let scenario: {
  create: Array<{ status: number; body?: unknown }>;
  setPat: Array<{ status: number; body?: unknown }>;
  start: Array<{ status: number; body?: unknown }>;
  deletePat: { status: number; body?: unknown };
  flowGet: { status: number; body?: unknown };
  sat: Array<{ status: number; body?: unknown }>;
};
let flowSeq = 0;

function json(status: number, body: unknown): Response {
  if (status === 204) return new Response(null, { status });
  return new Response(JSON.stringify(body ?? {}), { status, headers: { 'content-type': 'application/json' } });
}

const fakeFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  const method = init?.method ?? 'GET';
  const body = typeof init?.body === 'string' ? init.body : undefined;
  calls.push({ method, url, body });
  const path = new URL(url).pathname;
  if (url.startsWith('https://token.svc.prod.osaas.io/')) {
    const r = scenario.sat.length > 1 ? scenario.sat.shift()! : scenario.sat[0]!;
    return r.status === 200 ? json(200, { token: SAT, expiry: Math.floor(Date.now() / 1000) + 3600 }) : json(r.status, r.body);
  }
  if (method === 'GET' && path === '/api/blocks') {
    return json(200, { blocks: [
      { id: 'builtin.tams_output', exposed_properties: [{ name: 'segment_duration_ms' }, { name: 'tams_key' }] },
      { id: 'builtin.audioenc', exposed_properties: [] },
    ] });
  }
  if (method === 'POST' && path === '/api/flows') {
    const r = scenario.create.length > 1 ? scenario.create.shift()! : scenario.create[0]!;
    if (r.status !== 200) return json(r.status, r.body);
    flowSeq++;
    return json(200, { flow: { id: `0000000${flowSeq}-1111-4111-8111-111111111111` } });
  }
  if (path.startsWith('/api/osc/pat/')) {
    if (method === 'PUT') {
      const r = scenario.setPat.length > 1 ? scenario.setPat.shift()! : scenario.setPat[0]!;
      return json(r.status, r.body);
    }
    if (method === 'DELETE') return json(scenario.deletePat.status, scenario.deletePat.body);
  }
  if (method === 'POST' && path.endsWith('/start')) {
    const r = scenario.start.length > 1 ? scenario.start.shift()! : scenario.start[0]!;
    return json(r.status, r.body ?? { flow: {} });
  }
  if (method === 'GET' && /^\/api\/flows\/[^/]+$/.test(path)) {
    return json(scenario.flowGet.status, scenario.flowGet.body ?? { flow: { id: path.split('/')[3], running: true, blocks: [] } });
  }
  if (method === 'DELETE' || path.endsWith('/stop')) return json(204, undefined);
  return json(200, {});
});

// --- Fixtures ----------------------------------------------------------------

const OSC_URL = 'https://acme-replay.eyevinn-tams-gateway.auto.prod.osaas.io';

function seed(connectionId: 'tamsconn-osc' | 'tamsconn-static', encrypt: (t: string) => string) {
  docs.clear();
  const conn: TamsStorageConnectionDoc[] = [
    { _id: 'tamsconn-osc', type: 'storage-connection', kind: 'tams', name: 'OSC', gatewayUrl: OSC_URL, authMode: 'osc', modeOverridden: false,
      oscServiceId: 'eyevinn-tams-gateway', createdAt: '', updatedAt: '' },
    { _id: 'tamsconn-static', type: 'storage-connection', kind: 'tams', name: 'Static', gatewayUrl: 'https://tams.example.com', authMode: 'static',
      modeOverridden: false, tokenEnc: encrypt(STATIC_TOKEN), createdAt: '', updatedAt: '' },
  ];
  for (const c of conn) docs.set(c._id, { ...c, _rev: '1-a' });
  const output: OutputDoc = {
    _id: 'output-tams-1', type: 'output', name: 'Replay', outputType: 'tams', connectionId, createdAt: '', updatedAt: '',
  };
  docs.set(output._id, { ...output, _rev: '1-a' });
  docs.set('src-cam1', { _id: 'src-cam1', _rev: '1-a', type: 'source', name: 'Camera 1', address: 'srt://10.0.0.1:9001?mode=caller', streamType: 'srt', status: 'active' });
  const prod: ProductionDoc = {
    _id: PROD_ID, _rev: '1-a', type: 'production', name: 'Secrets', status: 'inactive',
    sources: [{ sourceId: 'src-cam1', mixerInput: 'video_in_0' }],
    outputAssignments: [{ outputId: 'output-tams-1', feeds: { program: true, sources: ['src-cam1'] } }],
    tally: { pgm: null, pvw: null },
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  } as unknown as ProductionDoc;
  docs.set(PROD_ID, prod as unknown as Record<string, unknown>);
}

const logLines: string[] = [];
const consoleLines: string[] = [];
const responses: string[] = [];
let mutableConfig: Record<string, unknown>;
let encrypt: (t: string) => string;
let buildServer: typeof import('../server.js').buildServer;
let app: FastifyInstance | undefined;
const realFetch = globalThis.fetch;

beforeAll(async () => {
  const { config } = await import('../config.js');
  mutableConfig = config as unknown as Record<string, unknown>;
  ({ encryptTamsToken: encrypt } = await import('../lib/tams-connection.js'));
  ({ buildServer } = await import('../server.js'));
  const { __setTamsRetrySleepForTests } = await import('../lib/tams-credentials.js');
  __setTamsRetrySleepForTests(() => Promise.resolve());
});

beforeEach(() => {
  calls = [];
  flowSeq = 0;
  scenario = {
    create: [{ status: 200 }],
    setPat: [{ status: 204 }],
    start: [{ status: 200 }],
    deletePat: { status: 204 },
    flowGet: { status: 200 },
    sat: [{ status: 200 }],
  };
  mutableConfig['oscPat'] = PAT;
  mutableConfig['stromUrl'] = 'http://127.0.0.1:7999';
  mutableConfig['tamsMaxInputs'] = 4;
  globalThis.fetch = fakeFetch as unknown as typeof fetch;
  for (const level of ['error', 'warn', 'info', 'log', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      consoleLines.push(args.map((a) => {
        if (typeof a === 'string') return a;
        if (a instanceof Error) return `${a.name}: ${a.message} ${a.stack ?? ''}`;
        try { return JSON.stringify(a); } catch { return String(a); }
      }).join(' '));
    });
  }
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

afterAll(() => {
  expect(logLines.length).toBeGreaterThan(0);
  expect(consoleLines.length).toBeGreaterThan(0);
  // The scenarios really logged what is checked below: the push, its failure,
  // the fallback's first error, and the route's failure log.
  expect(consoleLines.some((l) => l.includes('PAT pushed to Strom'))).toBe(true);
  expect(consoleLines.some((l) => l.includes('PAT push to Strom failed'))).toBe(true);
  expect(consoleLines.some((l) => l.includes('firstErr'))).toBe(true);
  expect(logLines.some((l) => l.includes('Activation flow failed'))).toBe(true);
  for (const text of [...logLines, ...consoleLines, ...responses]) {
    for (const s of SENTINELS) expect(text).not.toContain(s);
  }
  for (const text of responses) {
    expect(text).not.toContain('tamsCredentialKeys');
    expect(text).not.toContain('api_token');
    expect(text).not.toContain('blockId');
  }
});

async function activateAndSettle(): Promise<Record<string, unknown>> {
  app = await buildServer({ logStream: { write: (line: string) => void logLines.push(line) } });
  const res = await app.inject({ method: 'POST', url: `/api/v1/productions/${PROD_ID}/activate` });
  responses.push(res.body);
  expect(res.statusCode).toBe(200);
  for (let i = 0; i < 200; i++) {
    const status = docs.get(PROD_ID)?.['status'];
    if (status === 'active' || status === 'inactive') break;
    await new Promise((r) => setTimeout(r, 10));
  }
  // Let the run's tail (key discard on failure paths) finish.
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5));
  for (const url of [`/api/v1/productions/${PROD_ID}`, '/api/v1/productions', `/api/v1/productions/${PROD_ID}/tams-status`]) {
    const r = await app.inject({ method: 'GET', url });
    expect(r.statusCode).toBe(200);
    responses.push(r.body);
  }
  return docs.get(PROD_ID)!;
}

const patPuts = () => calls.filter((c) => c.method === 'PUT' && c.url.includes('/api/osc/pat/'));
const patDeletes = () => calls.filter((c) => c.method === 'DELETE' && c.url.includes('/api/osc/pat/'));

describe('activation with replay capture never leaks the PAT or a static token', () => {
  it('push ok: PUT body is exactly { pat } and the URL holds only the flow id', async () => {
    seed('tamsconn-osc', encrypt);
    const doc = await activateAndSettle();
    expect(doc['status']).toBe('active');
    const puts = patPuts();
    expect(puts).toHaveLength(1);
    expect(JSON.parse(puts[0]!.body!)).toEqual({ pat: PAT });
    const flowId = doc['stromFlowId'] as string;
    expect(puts[0]!.url).toBe(`http://127.0.0.1:7999/api/osc/pat/${flowId}`);
    // The PAT is nowhere else on the wire to Strom (not in the flow JSON, not in a URL).
    for (const c of calls.filter((x) => x !== puts[0] && !x.url.startsWith('https://token.svc'))) {
      expect(`${c.url} ${c.body ?? ''}`).not.toContain(PAT);
    }
    expect(doc['tamsCredentialKeys']).toEqual([{ stromFlowId: flowId, retireAt: null }]);
    expect((doc['tamsCaptureRun'] as { credential: string }).credential).toBe('pushed');
    expect(JSON.stringify(doc)).not.toContain(PAT);
  });

  it('push refused (401): capture pending, key kept, program on air', async () => {
    seed('tamsconn-osc', encrypt);
    scenario.setPat = [{ status: 401, body: { error: `invalid pat ${PAT}` } }];
    const doc = await activateAndSettle();
    expect(doc['status']).toBe('active');
    expect(patPuts()).toHaveLength(1);
    expect((doc['tamsCaptureRun'] as { credential: string }).credential).toBe('pending');
    expect(doc['tamsCredentialKeys']).toHaveLength(1);
  });

  it('transient 403 not_entitled, then ok', async () => {
    seed('tamsconn-osc', encrypt);
    scenario.setPat = [{ status: 403, body: { error: 'not_entitled' } }, { status: 204 }];
    scenario.sat = [{ status: 403, body: { reason: 'not_entitled', echo: PAT } }, { status: 200 }];
    const doc = await activateAndSettle();
    expect(patPuts()).toHaveLength(2);
    expect((doc['tamsCaptureRun'] as { credential: string }).credential).toBe('pushed');
  });

  it('start refused with TAMS blocks: fallback flow on air, PAT key deleted, warning scrubbed', async () => {
    seed('tamsconn-osc', encrypt);
    scenario.start = [{ status: 500, body: { error: `tams_key claim conflict; got pat ${PAT}` } }, { status: 200 }];
    const doc = await activateAndSettle();
    expect(doc['status']).toBe('active');
    expect(patPuts()).toHaveLength(1);
    expect(patDeletes()).toHaveLength(1);
    expect(doc['tamsCredentialKeys']).toBeUndefined();
    expect(doc['tamsCaptureRun']).toBeUndefined();
    const warnings = doc['activationWarnings'] as Array<{ type: string; reason?: string; message: string }>;
    const w = warnings.find((x) => x.type === 'tams-capture-unavailable')!;
    expect(w.reason).toBe('strom-refused');
    expect(w.message).toContain('[REDACTED]');
  });

  it('the PAT DELETE fails on the fallback: the key is retired now for the sweep', async () => {
    seed('tamsconn-osc', encrypt);
    scenario.start = [{ status: 500, body: { error: 'tams_key claim conflict' } }, { status: 200 }];
    scenario.deletePat = { status: 503, body: { error: 'unavailable' } };
    const doc = await activateAndSettle();
    expect(doc['status']).toBe('active');
    const keys = doc['tamsCredentialKeys'] as Array<{ retireAt: string | null }>;
    expect(keys).toHaveLength(1);
    expect(keys[0]!.retireAt).not.toBeNull();
  });

  it('the activation fails after the push (poll error): the route deletes the PAT key', async () => {
    seed('tamsconn-osc', encrypt);
    scenario.flowGet = { status: 500, body: { error: 'boom' } };
    const doc = await activateAndSettle();
    expect(doc['status']).toBe('inactive');
    expect(patDeletes()).toHaveLength(1);
    expect(doc['tamsCredentialKeys']).toBeUndefined();
    expect(doc['tamsCaptureRun']).toBeUndefined();
  });

  it('static connection: the token is only in the TAMS Output block sent to Strom', async () => {
    seed('tamsconn-static', encrypt);
    const doc = await activateAndSettle();
    expect(doc['status']).toBe('active');
    expect(patPuts()).toHaveLength(0);
    const create = calls.find((c) => c.method === 'POST' && c.url.endsWith('/api/flows'))!;
    const flow = JSON.parse(create.body!) as { blocks: Array<{ block_definition_id: string; properties?: Record<string, unknown> }> };
    const holders = flow.blocks.filter((b) => JSON.stringify(b).includes(STATIC_TOKEN));
    expect(holders.every((b) => b.block_definition_id === 'builtin.tams_output' && b.properties?.['api_token'] === STATIC_TOKEN)).toBe(true);
    expect(holders.length).toBe(2);
    expect(JSON.stringify(doc)).not.toContain(STATIC_TOKEN);
  });

  it('static connection, flow create refused with the token echoed: the route log is scrubbed', async () => {
    seed('tamsconn-static', encrypt);
    // A Strom validation error that echoes block properties (consult req. 3).
    scenario.create = [{
      status: 422,
      body: { error: 'invalid block properties', details: `b-tams-pgm: api_token=${STATIC_TOKEN} rejected` },
    }];
    const before = logLines.length;
    const doc = await activateAndSettle();
    expect(doc['status']).toBe('inactive');
    expect(calls.filter((c) => c.method === 'POST' && c.url.endsWith('/api/flows'))).toHaveLength(1);
    // The failure really reached the route's error log, scrubbed (afterAll
    // checks no line anywhere holds the token).
    const failed = logLines.slice(before).filter((l) => l.includes('Activation flow failed'));
    expect(failed.length).toBeGreaterThan(0);
    expect(failed.some((l) => l.includes('[REDACTED]') && l.includes('invalid block properties'))).toBe(true);
    for (const l of failed) expect(l).not.toContain(STATIC_TOKEN);
  });
});
