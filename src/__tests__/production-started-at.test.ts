/**
 * `startedAt` on production responses (OL-115, spec docs/specs/ol-115-control-room.md
 * §2.1-§2.3, §3.1, §7 PR 1).
 *
 *  - list, get (both branches) and PATCH carry `startedAt === activatedAt` for an
 *    active production;
 *  - it is absent for `inactive`, `activating` and `ended`, and for an
 *    unparseable `activatedAt` (no 500);
 *  - `activatedAt` and `gpuHours` are still absent from every response;
 *  - `startedAt` sent in a PATCH body is ignored;
 *  - a reconcile-restored production keeps its original `startedAt`;
 *  - invariant: the GPU settle sweep never rewrites `activatedAt` during a run.
 *
 * GPU_POOL is set before import so metering (and the settle sweep) is enabled.
 * CouchDB and Strom are faked.
 */
import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { ProductionDoc } from '../db/types.js';

vi.hoisted(() => {
  process.env['GPU_POOL'] = 'fra-1';
  process.env['GPU_CLASS'] = 'shared';
});

const productions = new Map<string, ProductionDoc>();
let rev = 1;

function matches(doc: ProductionDoc, selector: Record<string, unknown>): boolean {
  if (selector['type'] && doc.type !== selector['type']) return false;
  if (typeof selector['status'] === 'string' && doc.status !== selector['status']) return false;
  return true;
}

const notFound = () => Object.assign(new Error('missing'), { statusCode: 404 });

vi.mock('../db/index.js', () => {
  const empty = () => ({
    get: vi.fn(async () => { throw notFound(); }),
    insert: vi.fn(),
    find: vi.fn(async () => ({ docs: [] })),
    findTrusted: vi.fn(async () => ({ docs: [] })),
    destroy: vi.fn(),
  });
  return {
    getDb: () => ({
      get: vi.fn(async (id: string) => {
        const doc = productions.get(id);
        if (!doc) throw notFound();
        return structuredClone(doc);
      }),
      insert: vi.fn(async (doc: ProductionDoc) => {
        const stored = JSON.parse(JSON.stringify({ ...doc, _rev: `${++rev}-x` })) as ProductionDoc;
        productions.set(doc._id, stored);
        return { ok: true, id: doc._id, rev: stored._rev };
      }),
      find: vi.fn(async (q: { selector: Record<string, unknown> }) => ({
        docs: [...productions.values()].filter((d) => matches(d, q.selector)).map((d) => structuredClone(d)),
      })),
      findTrusted: vi.fn(async (q: { selector: Record<string, unknown> }) => ({
        docs: [...productions.values()].filter((d) => matches(d, q.selector)).map((d) => structuredClone(d)),
      })),
    }),
    getGpuUsageLedgerDb: empty,
    getSourcesDb: empty,
    getOutputsDb: empty,
    getGraphicsDb: empty,
    getConfigsDb: empty,
    getGatewaysDb: empty,
    getRecordingsDb: empty,
    getStorageConnectionsDb: empty,
    getGuestInvitesDb: empty,
    getGuestSessionsDb: empty,
    connectDb: vi.fn().mockResolvedValue(undefined),
    isDbReady: vi.fn().mockResolvedValue(true),
    isDbConnected: vi.fn().mockReturnValue(true),
  };
});

vi.mock('../ws/controller.js', () => ({
  default: async () => {},
  clearAudioState: vi.fn(),
  clearPipState: vi.fn(),
  clearFxState: vi.fn(),
  clearClipStateForProduction: vi.fn(),
  reinitConnectedControllers: vi.fn().mockResolvedValue(undefined),
}));

/** Flow id → whether Strom reports it running. */
const stromFlows = new Map<string, { running: boolean; description?: string }>();
vi.mock('../lib/strom.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/strom.js')>();
  class MockStromClient {
    flows = {
      list: vi.fn(async () => ({
        flows: [...stromFlows].map(([id, f]) => ({ id, name: id, running: f.running, properties: { description: f.description } })),
      })),
      get: vi.fn(async (id: string) => ({ flow: { id, name: id, running: stromFlows.get(id)?.running ?? false, blocks: [] } })),
      stop: vi.fn(async () => ({})),
      start: vi.fn(),
      delete: vi.fn(),
    };
    mixer = {
      getState: vi.fn(async () => ({ input_resolutions: [{ width: 1920, height: 1080 }] })),
      multiviewEndpoint: vi.fn(async () => null),
    };
    media = { list: vi.fn(async () => ({ entries: [] })) };
    blocks = { list: vi.fn(async () => ({ blocks: [] })) };
  }
  return { ...actual, StromClient: MockStromClient };
});

vi.mock('../lib/strom-token.js', () => ({
  getStromToken: vi.fn().mockResolvedValue('test-token'),
}));

const PROD = 'prod-started-at';
const FLOW = 'flow-started-at';
const STARTED = '2026-12-29T18:30:04.512Z';

const silentLog = {
  debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => silentLog,
} as unknown as import('fastify').FastifyBaseLogger;

function production(over: Partial<ProductionDoc> = {}): ProductionDoc {
  return {
    _id: PROD,
    _rev: '1-x',
    type: 'production',
    name: 'Show',
    status: 'active',
    stromFlowId: FLOW,
    activatedAt: STARTED,
    gpuHours: { '2026-12-29T17:00:00Z': 3600 },
    sources: [],
    pipeline: { stromConfig: null, status: 'stopped' },
    graphics: [],
    macros: [],
    tally: { pgm: null, pvw: null },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  } as unknown as ProductionDoc;
}

let app: FastifyInstance;
let reconcileProductionStatuses: typeof import('../services/reconcile.js').reconcileProductionStatuses;
let settleActiveProductions: typeof import('../services/gpu-usage.js').settleActiveProductions;

beforeAll(async () => {
  const { buildServer } = await import('../server.js');
  ({ reconcileProductionStatuses } = await import('../services/reconcile.js'));
  ({ settleActiveProductions } = await import('../services/gpu-usage.js'));
  app = await buildServer();
});

beforeEach(() => {
  productions.clear();
  stromFlows.clear();
});

type Body = Record<string, unknown>;

async function list(): Promise<Body> {
  const res = await app.inject({ method: 'GET', url: '/api/v1/productions' });
  expect(res.statusCode).toBe(200);
  const found = (res.json() as Body[]).find((p) => p['_id'] === PROD);
  expect(found).toBeDefined();
  return found!;
}

async function get(): Promise<Body> {
  const res = await app.inject({ method: 'GET', url: `/api/v1/productions/${PROD}` });
  expect(res.statusCode).toBe(200);
  return res.json() as Body;
}

async function patch(payload: Body = { name: 'Renamed' }): Promise<Body> {
  const res = await app.inject({ method: 'PATCH', url: `/api/v1/productions/${PROD}`, payload });
  expect(res.statusCode).toBe(200);
  return res.json() as Body;
}

function expectInternalStripped(body: Body): void {
  expect(body).not.toHaveProperty('activatedAt');
  expect(body).not.toHaveProperty('gpuHours');
}

describe('an active production carries startedAt === activatedAt', () => {
  it('GET /api/v1/productions', async () => {
    productions.set(PROD, production());
    const body = await list();
    expect(body['startedAt']).toBe(STARTED);
    expectInternalStripped(body);
  });

  it('GET /api/v1/productions/:id without a mixer block (plain branch)', async () => {
    productions.set(PROD, production());
    const body = await get();
    expect(body['startedAt']).toBe(STARTED);
    expect(body).not.toHaveProperty('inputResolutions');
    expectInternalStripped(body);
  });

  it('GET /api/v1/productions/:id with a mixer block (inputResolutions branch)', async () => {
    productions.set(PROD, production({ mixerBlockId: 'mixer-1' }));
    const body = await get();
    expect(body['inputResolutions']).toBeDefined();
    expect(body['startedAt']).toBe(STARTED);
    expectInternalStripped(body);
  });

  it('PATCH /api/v1/productions/:id', async () => {
    productions.set(PROD, production());
    const body = await patch();
    expect(body['name']).toBe('Renamed');
    expect(body['startedAt']).toBe(STARTED);
    expectInternalStripped(body);
  });

  it('a startedAt sent in a PATCH body is ignored: not stored, response keeps the server value', async () => {
    productions.set(PROD, production());
    const body = await patch({ name: 'Renamed', startedAt: '2000-01-01T00:00:00.000Z' });
    expect(body['startedAt']).toBe(STARTED);
    expect(productions.get(PROD)).not.toHaveProperty('startedAt');
    expect(productions.get(PROD)!.activatedAt).toBe(STARTED);
  });
});

describe('startedAt is absent unless the production is active with a parseable activatedAt', () => {
  for (const status of ['inactive', 'activating', 'ended'] as const) {
    it(`absent for ${status} (list, get, PATCH)`, async () => {
      // A stale activatedAt must not leak through a non-active status.
      productions.set(PROD, production({ status }));
      for (const body of [await list(), await get(), await patch()]) {
        expect(body).not.toHaveProperty('startedAt');
        expectInternalStripped(body);
      }
    });
  }

  it('absent for an active production with no activatedAt', async () => {
    productions.set(PROD, production({ activatedAt: undefined }));
    for (const body of [await list(), await get(), await patch()]) {
      expect(body).not.toHaveProperty('startedAt');
    }
  });

  it('an unparseable activatedAt yields no field and no 500', async () => {
    productions.set(PROD, production({ activatedAt: 'not-a-date' }));
    for (const body of [await list(), await get(), await patch()]) {
      expect(body).not.toHaveProperty('startedAt');
      expectInternalStripped(body);
    }
  });
});

describe('restart semantics (spec §3.1)', () => {
  it('a reconcile-restored production keeps its original startedAt', async () => {
    // Flow still running after a restart, doc not active: reconcile restores it.
    productions.set(PROD, production({ status: 'inactive' }));
    stromFlows.set(FLOW, { running: true, description: `prod:${PROD}` });
    await reconcileProductionStatuses(silentLog);
    expect(productions.get(PROD)!.status).toBe('active');
    expect(productions.get(PROD)!.activatedAt).toBe(STARTED);
    expect((await list())['startedAt']).toBe(STARTED);
    expect((await get())['startedAt']).toBe(STARTED);
  });

  it('an active production already on its running flow is not rewritten', async () => {
    productions.set(PROD, production());
    stromFlows.set(FLOW, { running: true, description: `prod:${PROD}` });
    const revBefore = productions.get(PROD)!._rev;
    await reconcileProductionStatuses(silentLog);
    expect(productions.get(PROD)!._rev).toBe(revBefore);
    expect((await list())['startedAt']).toBe(STARTED);
  });
});

describe('invariant: metering never rewrites activatedAt during a run (ProductionDoc.activatedAt)', () => {
  it('the GPU settle sweep writes gpuHours only; activatedAt and startedAt are unchanged', async () => {
    // Started three hours ago, nothing settled yet: the sweep must persist closed hours.
    const HOUR = 3_600_000;
    const started = new Date(Math.floor(Date.now() / HOUR) * HOUR - 3 * HOUR + 15 * 60_000).toISOString();
    productions.set(PROD, production({ activatedAt: started, gpuHours: undefined }));
    const revBefore = productions.get(PROD)!._rev;
    await settleActiveProductions(silentLog);
    const after = productions.get(PROD)!;
    // The sweep did write (otherwise the assertion below proves nothing).
    expect(after._rev).not.toBe(revBefore);
    expect(Object.keys(after.gpuHours ?? {}).length).toBeGreaterThan(0);
    expect(after.activatedAt).toBe(started);
    expect((await list())['startedAt']).toBe(started);
  });
});
