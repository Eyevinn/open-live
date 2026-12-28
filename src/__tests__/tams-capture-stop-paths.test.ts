/**
 * TAMS capture on the stop paths (OL-81 ticket 4, issue #648,
 * `docs/specs/tams-capture.md` §4.6 "Deactivate", §6 step 3; repo-patterns
 * "two stop paths"):
 *  - explicit deactivate and the idle watchdog both stop listening for the
 *    flow's TAMS events, clear `tamsCaptureRun` and retire every active PAT key
 *    (`retireAt = now + TAMS_PAT_RETAIN_S`) without deleting it on Strom, so
 *    parked segments drain;
 *  - production delete deletes every PAT key the production owns on Strom
 *    before the doc is removed.
 * CouchDB and the flow teardown are mocked; Strom's `/api/osc/pat` is a fetch stub.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import type { ProductionDoc } from '../db/types.js';

const PROD = 'prod-648-stop';
const FLOW = '0b6c3f4e-2222-4a2b-9c3d-000000000001';
const OLD_FLOW = '0b6c3f4e-2222-4a2b-9c3d-000000000000';
const NOW = Date.UTC(2026, 11, 1, 10, 0, 0);

let stored: ProductionDoc | undefined;
const order: string[] = [];
const mockGet = vi.fn(async () => {
  if (!stored) throw Object.assign(new Error('missing'), { statusCode: 404 });
  return structuredClone(stored);
});
const mockInsert = vi.fn(async (doc: ProductionDoc) => {
  stored = { ...structuredClone(doc), _rev: '2-x' };
  return { ok: true, id: doc._id, rev: '2-x' };
});
const mockDestroy = vi.fn(async () => {
  order.push('destroy');
  stored = undefined;
  return { ok: true };
});

vi.mock('../db/index.js', () => ({
  getDb: () => ({ get: mockGet, insert: mockInsert, destroy: mockDestroy, find: vi.fn(async () => ({ docs: [] })), findTrusted: vi.fn(async () => ({ docs: [] })) }),
  getOutputsDb: () => ({ get: vi.fn(), find: vi.fn(), insert: vi.fn(), destroy: vi.fn() }),
  getSourcesDb: () => ({ get: vi.fn() }),
  getRecordingsDb: () => ({ get: vi.fn(), find: vi.fn(async () => ({ docs: [] })), insert: vi.fn() }),
  getGuestInvitesDb: () => ({ find: vi.fn(async () => ({ docs: [] })), destroy: vi.fn() }),
  getGuestSessionsDb: () => ({ find: vi.fn(async () => ({ docs: [] })), insert: vi.fn() }),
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
}));

const mockDeactivateStromFlow = vi.fn(async () => { order.push('flow-delete'); });
vi.mock('../lib/flow-generator.js', () => ({
  activateStromFlow: vi.fn(),
  deactivateStromFlow: () => mockDeactivateStromFlow(),
}));
vi.mock('../lib/strom-token.js', () => ({ getStromToken: vi.fn().mockResolvedValue('test-token') }));
vi.mock('../services/guest-sweep.js', () => ({ sweepGuestsOnProductionEnd: vi.fn().mockResolvedValue(undefined) }));

const { buildServer } = await import('../server.js');
const { deactivateProduction } = await import('../services/idle-watchdog.js');
const { config } = await import('../config.js');
const { retireActiveTamsKeys } = await import('../lib/tams-credentials.js');
const { setRecorderSocketFactory, resetRecorderEvents, recorderEventSubscriberCount } = await import('../services/strom-recorder-events.js');
const { startTamsCaptureTracking, trackedTamsFlow, __resetTamsCaptureStateForTests } = await import('../services/tams-capture-state.js');

const patCalls: Array<{ method: string; key: string }> = [];
let patDeleteStatus = 204;
const fetchStub = vi.fn(async (input: string | URL, init?: RequestInit) => {
  const url = String(input);
  const m = /\/api\/osc\/pat\/([^/?]+)$/.exec(url);
  if (m) {
    const method = init?.method ?? 'GET';
    patCalls.push({ method, key: decodeURIComponent(m[1]!) });
    order.push(`pat-${method}:${decodeURIComponent(m[1]!)}`);
    const status = method === 'DELETE' ? patDeleteStatus : 204;
    return new Response(status === 204 ? null : JSON.stringify({ error: 'x' }), { status });
  }
  return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
});

const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), trace: vi.fn(), child: () => log } as unknown as FastifyBaseLogger;

function liveDoc(o: Partial<ProductionDoc> = {}): ProductionDoc {
  return {
    _id: PROD,
    _rev: '1-x',
    type: 'production',
    name: 'Match',
    status: 'active',
    stromFlowId: FLOW,
    activatedAt: new Date(NOW - 60_000).toISOString(),
    sources: [],
    tally: { pgm: null, pvw: null },
    tamsCaptureRun: {
      connectionId: 'tamsconn-1', segmentMs: 1000, credential: 'pushed',
      flows: [{ role: 'pgm', sourceId: null, mixerInput: null, tamsKey: `${PROD}/pgm`, label: 'Match – PGM', blockId: 'b-tams-pgm-x' }],
    },
    tamsCredentialKeys: [
      { stromFlowId: OLD_FLOW, retireAt: new Date(NOW + 1000).toISOString() },
      { stromFlowId: FLOW, retireAt: null },
    ],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...o,
  } as ProductionDoc;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.stubGlobal('fetch', fetchStub);
  patCalls.length = 0;
  order.length = 0;
  patDeleteStatus = 204;
  (config as { oscPat: string | undefined }).oscPat = 'osc-pat-648';
  setRecorderSocketFactory(async () => () => {});
  stored = liveDoc();
  startTamsCaptureTracking(PROD, FLOW);
  expect(trackedTamsFlow(PROD)).toBe(FLOW);
});

afterEach(() => {
  __resetTamsCaptureStateForTests();
  resetRecorderEvents();
  setRecorderSocketFactory(undefined);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function expectRetiredAndStopped(): void {
  expect(stored!.tamsCaptureRun).toBeUndefined();
  expect(stored!.tamsCredentialKeys).toEqual([
    { stromFlowId: OLD_FLOW, retireAt: new Date(NOW + 1000).toISOString() },
    { stromFlowId: FLOW, retireAt: new Date(NOW + config.tamsPatRetainS * 1000).toISOString() },
  ]);
  // Not deleted at deactivate: parked segments still drain with it.
  expect(patCalls).toEqual([]);
  expect(trackedTamsFlow(PROD)).toBeUndefined();
  expect(recorderEventSubscriberCount()).toBe(0);
}

describe('retireActiveTamsKeys', () => {
  it('retires only active keys, to now + TAMS_PAT_RETAIN_S', () => {
    expect(retireActiveTamsKeys(undefined)).toBeUndefined();
    expect(retireActiveTamsKeys([])).toBeUndefined();
    expect(
      retireActiveTamsKeys([{ stromFlowId: 'a', retireAt: null }, { stromFlowId: 'b', retireAt: '2026-01-01T00:00:00.000Z' }], NOW, 60),
    ).toEqual([
      { stromFlowId: 'a', retireAt: new Date(NOW + 60_000).toISOString() },
      { stromFlowId: 'b', retireAt: '2026-01-01T00:00:00.000Z' },
    ]);
  });
});

describe('deactivate (both stop paths)', () => {
  it('explicit deactivate: unsubscribes, clears tamsCaptureRun, retires the key, deletes nothing on Strom', async () => {
    const app = await buildServer();
    const res = await app.inject({ method: 'POST', url: `/api/v1/productions/${PROD}/deactivate` });
    expect(res.statusCode).toBe(200);
    expectRetiredAndStopped();
    await app.close();
  });

  it('idle auto-deactivate: the same', async () => {
    await deactivateProduction(PROD, log);
    expect(stored!.status).toBe('ended');
    expect(stored!.endedReason).toBe('idle');
    expectRetiredAndStopped();
  });

  it('the production view after deactivate reads capture off and holds no PAT key', async () => {
    const app = await buildServer();
    await app.inject({ method: 'POST', url: `/api/v1/productions/${PROD}/deactivate` });
    const res = await app.inject({ method: 'GET', url: `/api/v1/productions/${PROD}` });
    expect(res.json().tamsCaptureState).toBe('off');
    expect(res.body).not.toContain(FLOW);
    expect(res.body).not.toContain('tamsCredentialKeys');
    await app.close();
  });
});

describe('OL-105 TAMS audio offset block ids (spec ol-105 §6, §11.1.13)', () => {
  const TAMS_OFFSETS = { video_in_3: ['tams-aoff-SENTINEL-0', 'tams-aoff-SENTINEL-1'] };

  it('the production view of an active production does not expose sourceAudioTamsOffsetBlockIds', async () => {
    stored = liveDoc({ sourceAudioTamsOffsetBlockIds: TAMS_OFFSETS });
    const app = await buildServer();
    const res = await app.inject({ method: 'GET', url: `/api/v1/productions/${PROD}` });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain('sourceAudioTamsOffsetBlockIds');
    expect(res.body).not.toContain('tams-aoff-SENTINEL');
    await app.close();
  });

  it('explicit deactivate and the idle watchdog both clear it', async () => {
    stored = liveDoc({ sourceAudioTamsOffsetBlockIds: TAMS_OFFSETS });
    const app = await buildServer();
    await app.inject({ method: 'POST', url: `/api/v1/productions/${PROD}/deactivate` });
    expect(stored!.sourceAudioTamsOffsetBlockIds).toBeUndefined();
    await app.close();

    stored = liveDoc({ sourceAudioTamsOffsetBlockIds: TAMS_OFFSETS });
    startTamsCaptureTracking(PROD, FLOW);
    await deactivateProduction(PROD, log);
    expect(stored!.sourceAudioTamsOffsetBlockIds).toBeUndefined();
  });
});

describe('production delete (spec §6 step 3)', () => {
  it('deletes every PAT key on Strom before the doc is removed, and stops listening', async () => {
    const app = await buildServer();
    const res = await app.inject({ method: 'DELETE', url: `/api/v1/productions/${PROD}` });
    expect(res.statusCode).toBe(204);
    expect(patCalls).toEqual([
      { method: 'DELETE', key: OLD_FLOW },
      { method: 'DELETE', key: FLOW },
    ]);
    expect(order.indexOf('destroy')).toBeGreaterThan(order.indexOf(`pat-DELETE:${FLOW}`));
    expect(trackedTamsFlow(PROD)).toBeUndefined();
    await app.close();
  });

  it('a key Strom no longer holds (404) or a failed delete does not block the delete', async () => {
    stored = liveDoc({ status: 'ended', stromFlowId: undefined, tamsCaptureRun: undefined });
    patDeleteStatus = 404;
    const app = await buildServer();
    expect((await app.inject({ method: 'DELETE', url: `/api/v1/productions/${PROD}` })).statusCode).toBe(204);
    expect(patCalls).toHaveLength(2);
    expect(mockDestroy).toHaveBeenCalled();

    stored = liveDoc({ status: 'ended', stromFlowId: undefined, tamsCaptureRun: undefined });
    patDeleteStatus = 500;
    patCalls.length = 0;
    expect((await app.inject({ method: 'DELETE', url: `/api/v1/productions/${PROD}` })).statusCode).toBe(204);
    expect(patCalls).toHaveLength(2);
    expect(mockDeactivateStromFlow).not.toHaveBeenCalled();
    await app.close();
  });
});
