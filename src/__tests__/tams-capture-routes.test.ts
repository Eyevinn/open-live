/**
 * Per-production TAMS capture routes (OL-81 ticket 2, issue #646,
 * `docs/specs/tams-capture.md` §3.2-§3.4). CouchDB and the Strom capability
 * lookup are mocked; the in-memory production store enforces `_rev`.
 *
 * Covers: GET (defaults filled in, defaults block, expected delay, capability,
 * status off/unavailable, 404, 503); PUT (validation ranges, unknown
 * connection 400, enabled without a connection 400, omitted keeps / null
 * resets, appliesFrom, one write per attempt, conflict retry then 409); DELETE;
 * the per-source `capture` route (set/clear, de-duplication via capturedVia,
 * captureEnabled, 400/404, conflict retry); POST /sources `capture`; and the
 * production view (`tamsCaptureState`, internal TAMS fields stripped).
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { ProductionDoc } from '../db/types.js';

const CREW_BEARER = 'test-api-key-646';
process.env['API_KEY'] = CREW_BEARER;

const productions = new Map<string, ProductionDoc>();
const connections = new Set<string>(['tamsconn-1', 'tamsconn-2']);
let dbDown = false;
/** Number of upcoming production inserts to refuse with 409. */
let conflicts = 0;
let revN = 1;

const down = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
const notFound = () => Object.assign(new Error('missing'), { statusCode: 404 });

const prodDb = {
  get: vi.fn(async (id: string) => {
    if (dbDown) throw down();
    const doc = productions.get(id);
    if (!doc) throw notFound();
    return JSON.parse(JSON.stringify(doc)) as ProductionDoc;
  }),
  insert: vi.fn(async (doc: ProductionDoc) => {
    if (dbDown) throw down();
    const prev = productions.get(doc._id);
    if (conflicts > 0) {
      conflicts--;
      throw Object.assign(new Error('conflict'), { statusCode: 409 });
    }
    if (prev && prev._rev !== doc._rev) throw Object.assign(new Error('conflict'), { statusCode: 409 });
    const rev = `${++revN}-x`;
    productions.set(doc._id, { ...doc, _rev: rev });
    return { ok: true, id: doc._id, rev };
  }),
  find: vi.fn(async () => ({ docs: [...productions.values()] })),
  findTrusted: vi.fn(async () => ({ docs: [] })),
};

const tamsDb = {
  get: vi.fn(async (id: string) => {
    if (dbDown) throw down();
    if (!connections.has(id)) throw notFound();
    return { _id: id, type: 'tams-connection' };
  }),
};

vi.mock('../db/index.js', () => ({
  getDb: () => prodDb,
  getTamsConnectionsDb: () => tamsDb,
  getSourcesDb: () => ({ get: vi.fn(async () => ({ streamType: 'srt' })) }),
  getOutputsDb: () => ({ get: vi.fn() }),
  connectDb: vi.fn().mockResolvedValue(undefined),
  isDbReady: vi.fn().mockResolvedValue(true),
  isDbConnected: vi.fn().mockReturnValue(true),
}));

vi.mock('../ws/controller.js', () => ({
  default: async () => {}, clearAudioState: vi.fn(), clearPipState: vi.fn(), clearFxState: vi.fn(),
}));

const capability = vi.fn(async () => ({ state: 'missing', reason: 'This Strom has no TAMS Output' }));
vi.mock('../services/strom-tams-capability.js', () => ({ getTamsCapability: () => capability() }));

const AUTH = { authorization: `Bearer ${CREW_BEARER}` };

function makeProduction(o: Partial<ProductionDoc> = {}): ProductionDoc {
  return {
    _id: 'prod-1', _rev: '1-x', type: 'production', name: 'Match', status: 'inactive',
    sources: [
      { sourceId: 'src-a', mixerInput: 'video_in_0' },
      { sourceId: 'src-b', mixerInput: 'video_in_1', record: 'transcode' },
      { sourceId: 'src-a', mixerInput: 'video_in_2' },
    ],
    pipeline: { stromConfig: null, status: 'stopped' }, graphics: [], macros: [], tally: { pgm: null, pvw: null },
    createdAt: '2026-11-30T00:00:00.000Z', updatedAt: '2026-11-30T00:00:00.000Z',
    ...o,
  };
}

let app: FastifyInstance;
beforeAll(async () => {
  const { buildServer } = await import('../server.js');
  app = await buildServer();
});
afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  vi.clearAllMocks();
  productions.clear();
  productions.set('prod-1', makeProduction());
  dbDown = false;
  conflicts = 0;
});

const stored = () => productions.get('prod-1')!;
const req = (method: 'GET' | 'PUT' | 'DELETE' | 'POST', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: AUTH, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });

describe('GET /api/v1/productions/:id/tams-capture', () => {
  it('requires the API key', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/productions/prod-1/tams-capture' });
    expect(res.statusCode).toBe(401);
  });

  it('returns the instance defaults when nothing is stored', async () => {
    const res = await req('GET', '/api/v1/productions/prod-1/tams-capture');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      settings: { enabled: false, connectionId: null, program: true, segmentMs: 1000, retentionS: 0, container: 'mpegts', videoBitrateKbps: 4000 },
      defaults: { segmentMs: 1000, retentionS: 0, videoBitrateKbps: 4000, maxInputs: 4 },
      expectedDelayMs: { low: 2500, high: 3700 },
      capability: { state: 'missing', reason: 'This Strom has no TAMS Output' },
      status: { state: 'off', reason: null, segmentMs: null, connectionId: null, outputId: null, flows: [] },
    });
  });

  it('reports unavailable for an active production that asked for capture', async () => {
    productions.set('prod-1', makeProduction({
      status: 'active',
      tamsCapture: { enabled: true, connectionId: 'tamsconn-1', segmentMs: 500 },
      activationWarnings: [{ type: 'tams-capture-unavailable', reason: 'connection-invalid', message: 'x' }],
    }));
    const body = (await req('GET', '/api/v1/productions/prod-1/tams-capture')).json();
    expect(body.settings).toMatchObject({ enabled: true, connectionId: 'tamsconn-1', segmentMs: 500 });
    expect(body.expectedDelayMs).toEqual({ low: 1500, high: 2200 });
    expect(body.status).toMatchObject({ state: 'unavailable', reason: 'connection-invalid' });
  });

  it('404 for an unknown production, 503 when the database is down', async () => {
    expect((await req('GET', '/api/v1/productions/prod-x/tams-capture')).statusCode).toBe(404);
    dbDown = true;
    expect((await req('GET', '/api/v1/productions/prod-1/tams-capture')).statusCode).toBe(503);
  });
});

describe('PUT /api/v1/productions/:id/tams-capture', () => {
  it('stores the settings in one write and answers the GET body with appliesFrom now', async () => {
    const res = await req('PUT', '/api/v1/productions/prod-1/tams-capture', {
      enabled: true, connectionId: 'tamsconn-1', segmentMs: 500, retentionS: 14_400, container: 'mpegts', videoBitrateKbps: 6000,
    });
    expect(res.statusCode).toBe(200);
    expect(prodDb.insert).toHaveBeenCalledTimes(1);
    expect(stored().tamsCapture).toEqual({
      enabled: true, connectionId: 'tamsconn-1', segmentMs: 500, retentionS: 14_400, container: 'mpegts', videoBitrateKbps: 6000,
    });
    const body = res.json();
    expect(body.appliesFrom).toBe('now');
    expect(body.settings).toEqual({
      enabled: true, connectionId: 'tamsconn-1', program: true, segmentMs: 500, retentionS: 14_400, container: 'mpegts', videoBitrateKbps: 6000,
    });
    expect(body.expectedDelayMs).toEqual({ low: 1500, high: 2200 });
  });

  it('keeps omitted fields and resets null ones to the instance default', async () => {
    productions.set('prod-1', makeProduction({ tamsCapture: { enabled: true, connectionId: 'tamsconn-1', segmentMs: 500, program: false } }));
    const res = await req('PUT', '/api/v1/productions/prod-1/tams-capture', { enabled: true, segmentMs: null });
    expect(res.statusCode).toBe(200);
    expect(stored().tamsCapture).toEqual({ enabled: true, connectionId: 'tamsconn-1', program: false });
    expect(res.json().settings.segmentMs).toBe(1000);
  });

  it('applies from the next activation while the production is live', async () => {
    productions.set('prod-1', makeProduction({ status: 'active' }));
    const res = await req('PUT', '/api/v1/productions/prod-1/tams-capture', { enabled: false });
    expect(res.json().appliesFrom).toBe('next-activation');
  });

  it.each([
    [{}],
    [{ enabled: 'yes' }],
    [{ enabled: true, connectionId: 'tamsconn-1', segmentMs: 199 }],
    [{ enabled: true, connectionId: 'tamsconn-1', segmentMs: 10_001 }],
    [{ enabled: true, connectionId: 'tamsconn-1', segmentMs: 500.5 }],
    [{ enabled: true, connectionId: 'tamsconn-1', retentionS: 29 }],
    [{ enabled: true, connectionId: 'tamsconn-1', retentionS: 2_592_001 }],
    [{ enabled: true, connectionId: 'tamsconn-1', container: 'mkv' }],
    [{ enabled: true, connectionId: 'tamsconn-1', videoBitrateKbps: 499 }],
    [{ enabled: true, connectionId: 'tamsconn-1', videoBitrateKbps: 50_001 }],
  ])('refuses %j with 400', async (body) => {
    const res = await req('PUT', '/api/v1/productions/prod-1/tams-capture', body);
    expect(res.statusCode).toBe(400);
    expect(prodDb.insert).not.toHaveBeenCalled();
  });

  it('accepts retentionS 0 and 30', async () => {
    for (const retentionS of [0, 30, 2_592_000]) {
      const res = await req('PUT', '/api/v1/productions/prod-1/tams-capture', { enabled: true, connectionId: 'tamsconn-1', retentionS });
      expect(res.statusCode, String(retentionS)).toBe(200);
    }
  });

  it('refuses an unknown connection with 400', async () => {
    const res = await req('PUT', '/api/v1/productions/prod-1/tams-capture', { enabled: true, connectionId: 'tamsconn-nope' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'TAMS connection not found', statusCode: 400 });
    expect(prodDb.insert).not.toHaveBeenCalled();
  });

  it('refuses enabling without a connection (none given, none stored, or cleared)', async () => {
    expect((await req('PUT', '/api/v1/productions/prod-1/tams-capture', { enabled: true })).statusCode).toBe(400);
    productions.set('prod-1', makeProduction({ tamsCapture: { enabled: false, connectionId: 'tamsconn-1' } }));
    expect((await req('PUT', '/api/v1/productions/prod-1/tams-capture', { enabled: true, connectionId: null })).statusCode).toBe(400);
    expect(prodDb.insert).not.toHaveBeenCalled();
    // Disabling without a connection is fine.
    expect((await req('PUT', '/api/v1/productions/prod-1/tams-capture', { enabled: false, connectionId: null })).statusCode).toBe(200);
  });

  it('retries a conflict on the fresh doc, then gives up with 409', async () => {
    conflicts = 1;
    expect((await req('PUT', '/api/v1/productions/prod-1/tams-capture', { enabled: false })).statusCode).toBe(200);
    expect(prodDb.get).toHaveBeenCalledTimes(2);
    conflicts = 3;
    expect((await req('PUT', '/api/v1/productions/prod-1/tams-capture', { enabled: false })).statusCode).toBe(409);
  });

  it('404 for an unknown production; 503 when the database is down', async () => {
    expect((await req('PUT', '/api/v1/productions/prod-x/tams-capture', { enabled: false })).statusCode).toBe(404);
    dbDown = true;
    expect((await req('PUT', '/api/v1/productions/prod-1/tams-capture', { enabled: false })).statusCode).toBe(503);
  });
});

describe('DELETE /api/v1/productions/:id/tams-capture', () => {
  it('removes the stored settings', async () => {
    productions.set('prod-1', makeProduction({ tamsCapture: { enabled: true, connectionId: 'tamsconn-1' } }));
    expect((await req('DELETE', '/api/v1/productions/prod-1/tams-capture')).statusCode).toBe(204);
    expect(stored()).not.toHaveProperty('tamsCapture');
  });

  it('is a no-op 204 when nothing is stored; 404 for an unknown production', async () => {
    expect((await req('DELETE', '/api/v1/productions/prod-1/tams-capture')).statusCode).toBe(204);
    expect(prodDb.insert).not.toHaveBeenCalled();
    expect((await req('DELETE', '/api/v1/productions/prod-x/tams-capture')).statusCode).toBe(404);
  });
});

describe('PUT /api/v1/productions/:id/sources/:mixerInput/capture', () => {
  it('flags one assignment without touching the rest of it', async () => {
    productions.set('prod-1', makeProduction({ tamsCapture: { enabled: true, connectionId: 'tamsconn-1' } }));
    const res = await req('PUT', '/api/v1/productions/prod-1/sources/video_in_1/capture', { capture: true });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      mixerInput: 'video_in_1', sourceId: 'src-b', capture: true, appliesFrom: 'next-activation',
      currentlyCapturing: false, captureEnabled: true, capturedVia: 'video_in_1',
    });
    expect(stored().sources[1]).toEqual({ sourceId: 'src-b', mixerInput: 'video_in_1', record: 'transcode', capture: true });
    expect(prodDb.insert).toHaveBeenCalledTimes(1);
  });

  it('stores false as absent', async () => {
    productions.set('prod-1', makeProduction({ sources: [{ sourceId: 'src-a', mixerInput: 'video_in_0', capture: true }] }));
    const res = await req('PUT', '/api/v1/productions/prod-1/sources/video_in_0/capture', { capture: false });
    expect(res.json()).toMatchObject({ capture: false, captureEnabled: false, capturedVia: null });
    expect(stored().sources[0]).toEqual({ sourceId: 'src-a', mixerInput: 'video_in_0' });
  });

  it('reports the lower stored pad that captures a source on two inputs', async () => {
    productions.set('prod-1', makeProduction({
      sources: [
        { sourceId: 'src-a', mixerInput: 'video_in_0', capture: true },
        { sourceId: 'src-a', mixerInput: 'video_in_2' },
      ],
    }));
    const res = await req('PUT', '/api/v1/productions/prod-1/sources/video_in_2/capture', { capture: true });
    expect(res.json()).toMatchObject({ mixerInput: 'video_in_2', capturedVia: 'video_in_0' });
  });

  it('reports currentlyCapturing from the running capture', async () => {
    productions.set('prod-1', makeProduction({
      status: 'active',
      tamsCaptureRun: {
        connectionId: 'tamsconn-1', segmentMs: 1000, credential: 'n/a',
        flows: [{ role: 'iso', sourceId: 'src-a', mixerInput: 'video_in_0', tamsKey: 'k', label: 'l', blockId: 'b' }],
      },
    }));
    const res = await req('PUT', '/api/v1/productions/prod-1/sources/video_in_0/capture', { capture: true });
    expect(res.json().currentlyCapturing).toBe(true);
  });

  it('400 for a bad mixerInput or body; 404 for an unknown production or assignment', async () => {
    expect((await req('PUT', '/api/v1/productions/prod-1/sources/dsk_in_0/capture', { capture: true })).statusCode).toBe(400);
    expect((await req('PUT', '/api/v1/productions/prod-1/sources/video_in_0/capture', { capture: 'yes' })).statusCode).toBe(400);
    expect((await req('PUT', '/api/v1/productions/prod-x/sources/video_in_0/capture', { capture: true })).statusCode).toBe(404);
    const res = await req('PUT', '/api/v1/productions/prod-1/sources/video_in_9/capture', { capture: true });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe('Source assignment not found');
  });

  it('retries a conflict and 503s when the database is down', async () => {
    conflicts = 1;
    expect((await req('PUT', '/api/v1/productions/prod-1/sources/video_in_0/capture', { capture: true })).statusCode).toBe(200);
    expect(stored().sources[0]).toMatchObject({ capture: true });
    dbDown = true;
    expect((await req('PUT', '/api/v1/productions/prod-1/sources/video_in_0/capture', { capture: true })).statusCode).toBe(503);
  });
});

describe('POST /api/v1/productions/:id/sources — capture', () => {
  it('stores capture: true, and a reassignment without it clears it (replace semantics)', async () => {
    let res = await req('POST', '/api/v1/productions/prod-1/sources', { sourceId: 'src-a', mixerInput: 'video_in_5', capture: true });
    expect(res.statusCode).toBe(201);
    expect(stored().sources.find((s) => s.mixerInput === 'video_in_5')).toEqual({ sourceId: 'src-a', mixerInput: 'video_in_5', capture: true });
    res = await req('POST', '/api/v1/productions/prod-1/sources', { sourceId: 'src-a', mixerInput: 'video_in_5', capture: false });
    expect(stored().sources.find((s) => s.mixerInput === 'video_in_5')).toEqual({ sourceId: 'src-a', mixerInput: 'video_in_5' });
  });
});

describe('production view (spec §3.4)', () => {
  const live = () => makeProduction({
    status: 'active',
    sources: [{ sourceId: 'src-a', mixerInput: 'video_in_0', capture: true }],
    tamsCapture: { enabled: true, connectionId: 'tamsconn-1' },
    tamsCaptureRun: {
      connectionId: 'tamsconn-1', segmentMs: 1000, credential: 'pushed',
      flows: [{ role: 'pgm', sourceId: null, mixerInput: null, tamsKey: 'prod-1/pgm', label: 'Match – PGM', blockId: 'b-tams-pgm-SECRET' }],
    },
    tamsCredentialKeys: [{ stromFlowId: 'flow-KEY-SECRET', retireAt: null }],
  });

  it('GET returns tamsCapture, tamsCaptureState and the capture flag, without internal TAMS fields', async () => {
    productions.set('prod-1', live());
    const res = await req('GET', '/api/v1/productions/prod-1');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.tamsCapture).toEqual({ enabled: true, connectionId: 'tamsconn-1' });
    expect(body.tamsCaptureState).toBe('degraded');
    expect(body.sources[0]).toEqual({ sourceId: 'src-a', mixerInput: 'video_in_0', capture: true });
    expect(body).not.toHaveProperty('tamsCredentialKeys');
    expect(body.tamsCaptureRun.flows[0]).toEqual({ role: 'pgm', sourceId: null, mixerInput: null, tamsKey: 'prod-1/pgm', label: 'Match – PGM' });
    expect(res.body).not.toContain('SECRET');
  });

  it('the list carries the same view', async () => {
    productions.set('prod-1', live());
    productions.set('prod-2', makeProduction({ _id: 'prod-2' }));
    const body = (await req('GET', '/api/v1/productions')).json() as Array<Record<string, unknown>>;
    expect(body.find((p) => p['_id'] === 'prod-2')!['tamsCaptureState']).toBe('off');
    expect(JSON.stringify(body)).not.toContain('SECRET');
  });
});

describe('capture status from Strom events (OL-81 ticket 4, #648)', () => {
  const FLOW = '0b6c3f4e-3333-4a2b-9c3d-000000000001';
  const capturing = () => makeProduction({
    status: 'active',
    stromFlowId: FLOW,
    activatedAt: new Date(Date.now() - 1000).toISOString(),
    tamsCapture: { enabled: true, connectionId: 'tamsconn-1' },
    tamsCaptureRun: {
      connectionId: 'tamsconn-1', segmentMs: 1000, credential: 'pushed',
      flows: [{ role: 'pgm', sourceId: null, mixerInput: null, tamsKey: 'prod-1/pgm', label: 'Match – PGM', blockId: 'b-tams-pgm-SECRET' }],
    },
  });

  afterEach(async () => {
    const { __resetTamsCaptureStateForTests } = await import('../services/tams-capture-state.js');
    __resetTamsCaptureStateForTests();
  });

  it('GET …/tams-capture and the production view read capturing, then degraded/error when the store refuses writes', async () => {
    const { applyTamsEvent } = await import('../services/tams-capture-state.js');
    productions.set('prod-1', capturing());
    applyTamsEvent({
      kind: 'segment', flowId: FLOW, blockId: 'b-tams-pgm-SECRET', tamsFlowId: '3d5c-tams',
      timerange: '[1795949999:500000000_1795950000:500000000)', receivedAtMs: Date.now(),
    });

    let res = await req('GET', '/api/v1/productions/prod-1/tams-capture');
    expect(res.json().status).toMatchObject({
      state: 'capturing',
      segmentMs: 1000,
      connectionId: 'tamsconn-1',
      flows: [{ role: 'pgm', tamsKey: 'prod-1/pgm', tamsFlowId: '3d5c-tams', lastSegmentEnd: '1795950000:500000000', state: 'writing', lastError: null }],
    });
    expect(res.body).not.toContain('SECRET');
    expect((await req('GET', '/api/v1/productions/prod-1')).json().tamsCaptureState).toBe('capturing');

    applyTamsEvent({
      kind: 'error', flowId: FLOW, blockId: 'b-tams-pgm-SECRET',
      error: 'segment upload failed, parked for retry: HTTP 507', receivedAtMs: Date.now() + 1,
    });
    res = await req('GET', '/api/v1/productions/prod-1/tams-capture');
    expect(res.json().status).toMatchObject({
      state: 'degraded',
      flows: [{ state: 'error', lastError: 'segment upload failed, parked for retry: HTTP 507' }],
    });
    const view = (await req('GET', '/api/v1/productions/prod-1')).json();
    expect(view.status).toBe('active');
    expect(view.tamsCaptureState).toBe('degraded');
  });
});
