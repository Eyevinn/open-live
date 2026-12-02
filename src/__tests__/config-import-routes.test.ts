/**
 * Route tests for POST /api/v1/config/import/plan (OL-78b, issue #638).
 * CouchDB, Strom and the WS controller are mocked — no live services needed.
 * Every write method on every mocked scope is a spy, so the tests can prove
 * that planning writes nothing.
 */

import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { ProductionDoc } from '../db/types.js';
import {
  seedGateways,
  seedGraphics,
  seedIntercom,
  seedOutputs,
  seedProduction,
  seedSources,
  seedStorage,
  seedTamsOutput,
  seedTamsStorage,
} from './fixtures/config-export-seed.js';

const TEST_KEY = 'test-secret-key';
process.env['API_KEY'] = TEST_KEY;

const stores = {
  source: [] as unknown[],
  gateway: [] as unknown[],
  'storage-connection': [] as unknown[],
  graphic: [] as unknown[],
  output: [] as unknown[],
  production: [] as unknown[],
};
let intercomDoc: unknown;
let dbDown = false;

const writes = { insert: vi.fn(), bulk: vi.fn(), destroy: vi.fn(), atomic: vi.fn() };

function scope(type: keyof typeof stores) {
  return {
    get: vi.fn(async (id: string) => {
      const doc = (stores[type] as Array<{ _id: string }>).find((d) => d._id === id);
      if (!doc) throw Object.assign(new Error('missing'), { statusCode: 404 });
      return doc;
    }),
    find: vi.fn(async (q: { selector: { type: string } }) => {
      if (dbDown) throw Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' });
      expect(q.selector.type).toBe(type);
      return { docs: stores[type] };
    }),
    findTrusted: vi.fn(async () => ({ docs: [] })),
    ...writes,
  };
}

const intercomDb = {
  get: vi.fn(async () => {
    if (!intercomDoc) throw Object.assign(new Error('missing'), { statusCode: 404 });
    return intercomDoc;
  }),
  ...writes,
};

vi.mock('../db/index.js', () => ({
  getDb: () => scope('production'),
  getSourcesDb: () => scope('source'),
  getGatewaysDb: () => scope('gateway'),
  getStorageConnectionsDb: () => scope('storage-connection'),
  getGraphicsDb: () => scope('graphic'),
  getOutputsDb: () => scope('output'),
  getIntercomConnectionDb: () => intercomDb,
  connectDb: vi.fn().mockResolvedValue(undefined),
  isDbReady: vi.fn().mockResolvedValue(true),
  isDbConnected: vi.fn().mockReturnValue(true),
}));

vi.mock('../ws/controller.js', () => ({
  default: async () => {},
  clearAudioState: vi.fn(),
  clearPipState: vi.fn(),
  clearFxState: vi.fn(),
}));

vi.mock('../lib/flow-generator.js', () => ({
  activateStromFlow: vi.fn(),
  deactivateStromFlow: vi.fn(),
}));

vi.mock('../lib/strom-token.js', () => ({
  getStromToken: vi.fn().mockResolvedValue('test-token'),
}));

const AUTH = { authorization: `Bearer ${TEST_KEY}` };

let app: FastifyInstance;

beforeAll(async () => {
  const { buildServer } = await import('../server.js');
  app = await buildServer();
});

function seed(): void {
  stores.source = seedSources();
  stores.gateway = seedGateways();
  stores['storage-connection'] = [...seedStorage(), ...seedTamsStorage()];
  stores.graphic = seedGraphics();
  stores.output = [...seedOutputs(), seedTamsOutput()];
  stores.production = [seedProduction()];
  intercomDoc = seedIntercom();
}

function empty(): void {
  for (const k of Object.keys(stores) as Array<keyof typeof stores>) stores[k] = [];
  intercomDoc = undefined;
}

beforeEach(() => {
  dbDown = false;
  for (const w of Object.values(writes)) w.mockClear();
  seed();
});

async function exportIo(): Promise<Record<string, unknown>> {
  const res = await app.inject({ method: 'GET', url: '/api/v1/config/export', headers: AUTH });
  expect(res.statusCode).toBe(200);
  return res.json();
}

function postPlan(payload: unknown) {
  return app.inject({ method: 'POST', url: '/api/v1/config/import/plan', headers: AUTH, payload: payload as object });
}

function expectNoWrites(): void {
  for (const [name, w] of Object.entries(writes)) expect(w, name).not.toHaveBeenCalled();
}

type Line = { kind: string; ref: string; status: string; differingFields?: string[]; needsSecret?: string[] };

describe('POST /api/v1/config/import/plan', () => {
  it('requires the API key', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/config/import/plan', payload: {} });
    expect(res.statusCode).toBe(401);
  });

  it('plans an exported I/O file as all identical and writes nothing (AC1)', async () => {
    const file = await exportIo();
    const snapshot = JSON.stringify(stores);
    const res = await postPlan(file);
    expect(res.statusCode).toBe(200);
    const plan = res.json() as { warnings: string[]; items: Line[] };
    expect(plan.warnings).toEqual([]);
    expect(plan.items.length).toBeGreaterThan(0);
    for (const item of plan.items) expect(item.status, item.ref).toBe('identical');
    expectNoWrites();
    expect(JSON.stringify(stores)).toBe(snapshot); // no updatedAt moved
  });

  it('shows a changed output URL as a conflict on url (AC2)', async () => {
    const file = await exportIo();
    (stores.output as Array<{ _id: string; url?: string }>).find((o) => o._id === 'output-srt')!.url = 'srt://:9777?mode=listener&passphrase=still-set';
    const res = await postPlan(file);
    const line = (res.json().items as Line[]).find((i) => i.ref === 'output-srt')!;
    expect(line).toMatchObject({ status: 'conflict', differingFields: ['url'] });
    expectNoWrites();
  });

  it('shows a different item with the same name as a conflict (AC3)', async () => {
    const file = await exportIo();
    stores.graphic = [{ _id: 'gfx-new', type: 'graphic', name: 'Score bug', url: 'https://elsewhere.example.com/bug', createdAt: 'x', updatedAt: 'x' }];
    const line = ((await postPlan(file)).json().items as Line[]).find((i) => i.ref === 'gfx-score')!;
    expect(line).toMatchObject({ status: 'conflict', existingId: 'gfx-new', differingFields: ['url'] });
  });

  it('refuses schemaVersion 2 with both versions in the message (AC4)', async () => {
    const file = { ...(await exportIo()), schemaVersion: 2 };
    const res = await postPlan(file);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('schemaVersion 2');
    expect(res.json().error).toContain('schemaVersion 1');
  });

  it('plans a file with an unknown field, with a warning (AC4)', async () => {
    const file = { ...(await exportIo()), futureField: true };
    const res = await postPlan(file);
    expect(res.statusCode).toBe(200);
    expect(res.json().warnings).toEqual(['Unknown field ignored: futureField']);
  });

  it('refuses a body that is not an open-live-config file', async () => {
    const res = await postPlan({ format: 'other', schemaVersion: 1, kind: 'io' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('open-live-config');
  });

  it('plans every item as new on an empty instance, with needsSecret (AC5)', async () => {
    const file = await exportIo();
    empty();
    const res = await postPlan(file);
    expect(res.statusCode).toBe(200);
    const items = res.json().items as Line[];
    for (const item of items) expect(item.status, item.ref).toBe('new');
    expect(items.find((i) => i.ref === 'output-rtmp')!.needsSecret).toEqual(['rtmp.streamKey']);
    expect(items.find((i) => i.ref === 'stconn-clips')!.needsSecret).toEqual(['secretKey']);
    expect(items.find((i) => i.ref === 'stconn-tams-static')!.needsSecret).toEqual(['token']);
    expect(items.find((i) => i.ref === 'src-srt')!.needsSecret).toEqual(['passphrase']);
    expectNoWrites();
  });

  it('plans the AC5 file as all identical on an instance holding its items created without secrets (#636 AC2)', async () => {
    const file = await exportIo();
    // What apply leaves behind: the same items, with no secret entered yet.
    const stripPass = (u: string) => u.replace(/([?&])passphrase=[^&]*&?/, '$1').replace(/[?&]$/, '');
    for (const s of stores.source as Array<Record<string, unknown>>) {
      if (typeof s['address'] === 'string') s['address'] = stripPass(s['address']);
      delete s['authHeaderValueEnc'];
    }
    for (const c of stores['storage-connection'] as Array<Record<string, unknown>>) {
      delete c['secretKeyEnc'];
      delete c['tokenEnc'];
    }
    for (const o of stores.output as Array<Record<string, unknown> & { rtmp?: Record<string, unknown> }>) {
      if (typeof o['url'] === 'string') o['url'] = stripPass(o['url']);
      if (o.rtmp) delete o.rtmp['streamKeyEnc'];
    }
    const ic = intercomDoc as Record<string, unknown>;
    delete ic['tokenEnc'];
    delete ic['whipKeyEnc'];

    const res = await postPlan(file);
    expect(res.statusCode).toBe(200);
    const items = res.json().items as Line[];
    for (const item of items) {
      expect(item.status, item.ref).toBe('identical');
      expect(item.differingFields, item.ref).toBeUndefined();
    }
    const secrets = Object.fromEntries(items.filter((i) => i.needsSecret).map((i) => [i.ref, i.needsSecret]));
    expect(secrets).toMatchObject({
      'src-srt': ['passphrase'],
      'stconn-clips': ['secretKey'],
      'stconn-tams-static': ['token'],
      'intercom-connection': ['apiKey', 'whipKey'],
      'output-rtmp': ['rtmp.streamKey'],
      'output-srt': ['passphrase'],
    });
    expectNoWrites();
  });

  it('reports the production with the same name and whether it is active', async () => {
    const exp = await app.inject({ method: 'GET', url: '/api/v1/productions/prod-show/config/export', headers: AUTH });
    expect(exp.statusCode).toBe(200);
    const res = await postPlan(exp.json());
    expect(res.statusCode).toBe(200);
    expect(res.json().production).toEqual({ ref: 'prod-show', name: 'Evening show', nameTaken: true, existingId: 'prod-show', existingActive: true });
    expectNoWrites();
  });

  it('refuses an OL-81 layout file (tams section) with a clear 400 (OL-82 §6)', async () => {
    const file = { ...(await exportIo()), tams: [] };
    const res = await postPlan(file);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('OL-81');
    expectNoWrites();
  });

  it('returns 503 when the database read fails', async () => {
    const file = await exportIo();
    dbDown = true;
    const res = await postPlan(file);
    expect(res.statusCode).toBe(503);
  });
});
