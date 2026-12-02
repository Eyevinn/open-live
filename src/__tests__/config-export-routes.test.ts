/**
 * Route tests for the config export endpoints (OL-78a, issue #637):
 *   GET /api/v1/config/export
 *   GET /api/v1/productions/:id/config/export
 * CouchDB, Strom and the WS controller are mocked — no live services needed.
 */

import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { ProductionDoc } from '../db/types.js';
import {
  CIPHERTEXTS,
  FORBIDDEN_KEYS,
  RUNTIME_VALUES,
  SECRETS,
  allKeys,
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

// ---- Mock CouchDB ----
const stores = {
  source: [] as unknown[],
  gateway: [] as unknown[],
  'storage-connection': [] as unknown[],
  graphic: [] as unknown[],
  output: [] as unknown[],
};
let intercomDoc: unknown;
const productions = new Map<string, ProductionDoc>();
let dbDown = false;

function scope(type: keyof typeof stores) {
  return {
    get: vi.fn(),
    insert: vi.fn(),
    find: vi.fn(async (q: { selector: { type: string } }) => {
      if (dbDown) throw Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' });
      expect(q.selector.type).toBe(type);
      return { docs: stores[type] };
    }),
  };
}

const prodDb = {
  get: vi.fn(async (id: string) => {
    if (id === 'src-srt') throw new Error(`Document type mismatch: expected 'production' but read 'source' for id '${id}'`);
    const doc = productions.get(id);
    if (!doc) throw Object.assign(new Error('missing'), { statusCode: 404 });
    return doc;
  }),
  insert: vi.fn(),
  find: vi.fn(async () => ({ docs: [...productions.values()] })),
  findTrusted: vi.fn(async () => ({ docs: [] })),
};

const intercomDb = {
  get: vi.fn(async () => {
    if (!intercomDoc) throw Object.assign(new Error('missing'), { statusCode: 404 });
    return intercomDoc;
  }),
};

vi.mock('../db/index.js', () => ({
  getDb: () => prodDb,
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

beforeEach(() => {
  dbDown = false;
  stores.source = seedSources();
  stores.gateway = seedGateways();
  stores['storage-connection'] = [...seedStorage(), ...seedTamsStorage()];
  stores.graphic = seedGraphics();
  stores.output = [...seedOutputs(), seedTamsOutput()];
  intercomDoc = seedIntercom();
  productions.clear();
  const prod = seedProduction();
  productions.set(prod._id, prod);
});

function expectClean(body: string): void {
  for (const secret of [...Object.values(SECRETS), ...Object.values(CIPHERTEXTS)]) expect(body).not.toContain(secret);
  expect(body).not.toContain('encv1:');
  expect(body.toLowerCase()).not.toContain('passphrase=');
  for (const value of Object.values(RUNTIME_VALUES)) expect(body).not.toContain(value);
  const keys = allKeys(JSON.parse(body));
  for (const key of FORBIDDEN_KEYS) expect(keys.has(key), `key "${key}" in file`).toBe(false);
}

describe('GET /api/v1/config/export', () => {
  it('requires the API key', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/config/export' });
    expect(res.statusCode).toBe(401);
  });

  it('exports every section when sections is missing, with no secret and no runtime field', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/config/export', headers: AUTH });
    expect(res.statusCode).toBe(200);
    const file = res.json();
    expect(file).toMatchObject({ format: 'open-live-config', schemaVersion: 1, kind: 'io' });
    expect(typeof file.openLiveVersion).toBe('string');
    expect(Number.isNaN(Date.parse(file.exportedAt))).toBe(false);
    expect(file.sections).toEqual(['sources', 'gateways', 'storage', 'intercom', 'graphics', 'outputs', 'recordings']);
    expect(file).not.toHaveProperty('tams');
    for (const s of file.sections) expect(file[s].length, s).toBeGreaterThan(0);

    // The known stream key, S3 secret, SRT passphrases and HTML auth header value are nowhere in the file…
    expect(res.body).not.toContain(SECRETS.rtmpStreamKey);
    expect(res.body).not.toContain(SECRETS.s3SecretKey);
    expect(res.body).not.toContain(SECRETS.srtSourcePassphrase);
    expect(res.body).not.toContain(SECRETS.srtOutputPassphrase);
    expect(res.body).not.toContain(SECRETS.htmlHeaderValue);
    expectClean(res.body);

    // …and the matching flags are set.
    const byRef = (arr: Array<{ ref: string }>, ref: string) => arr.find((i) => i.ref === ref) as Record<string, unknown>;
    expect(byRef(file.outputs, 'output-rtmp')['secretSet']).toBe(true);
    expect(byRef(file.storage, 'stconn-clips')['secretSet']).toBe(true);
    expect(byRef(file.sources, 'src-srt')['passphraseSet']).toBe(true);
    expect(byRef(file.outputs, 'output-srt')['passphraseSet']).toBe(true);
    expect(byRef(file.sources, 'src-html')['secretSet']).toBe(true);
    expect(file.intercom[0]).toMatchObject({ secretSet: true, whipKeySet: true });
    // TAMS (OL-82 §6): gateways are `tams` storage items, the static token becomes secretSet.
    expect(byRef(file.storage, 'stconn-tams-static')).toEqual({
      ref: 'stconn-tams-static', kind: 'tams', name: 'Venue TAMS', gatewayUrl: 'https://tams.example.com', authMode: 'static',
      modeOverridden: true, secretSet: true,
    });
    expect(byRef(file.storage, 'stconn-tams-osc')).toMatchObject({ kind: 'tams', authMode: 'osc', oscServiceId: 'eyevinn-tams-gateway', secretSet: false });
    expect(byRef(file.storage, 'stconn-clips')['kind']).toBe('s3');
    expect(byRef(file.outputs, 'output-tams')).toEqual({
      ref: 'output-tams', name: 'Replay', outputType: 'tams', storageRef: 'stconn-tams-static', tams: { segmentMs: 500, container: 'mpegts' },
    });
  });

  it('exports only the requested sections (comma-separated, any order)', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/config/export?sections=outputs,graphics', headers: AUTH });
    expect(res.statusCode).toBe(200);
    const file = res.json();
    expect(file.sections).toEqual(['graphics', 'outputs']);
    // `storage` is written too, holding only the tams connection the tams output points at.
    expect(Object.keys(file).filter((k) => ['sources', 'gateways', 'storage', 'intercom', 'graphics', 'outputs', 'recordings'].includes(k)).sort())
      .toEqual(['graphics', 'outputs', 'storage']);
    expect(file.storage.map((s: { ref: string }) => s.ref)).toEqual(['stconn-tams-static']);
  });

  it('accepts a repeated sections parameter', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/config/export?sections=intercom&sections=gateways', headers: AUTH });
    expect(res.statusCode).toBe(200);
    expect(res.json().sections).toEqual(['gateways', 'intercom']);
  });

  it('returns 400 naming an unknown section', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/config/export?sections=sources,bogus', headers: AUTH });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('bogus');
  });

  it('returns 400 for the removed tams section (OL-82 §6)', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/config/export?sections=tams', headers: AUTH });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('tams');
  });

  it('writes the tams storage connection a tams output uses when storage is not ticked', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/config/export?sections=outputs', headers: AUTH });
    expect(res.statusCode).toBe(200);
    const file = res.json();
    expect(file.storage.map((s: { ref: string }) => s.ref)).toEqual(['stconn-tams-static']);
  });

  it('returns 400 for an empty sections list', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/config/export?sections=', headers: AUTH });
    expect(res.statusCode).toBe(400);
  });

  it('returns 503 when the database read fails', async () => {
    dbDown = true;
    const res = await app.inject({ method: 'GET', url: '/api/v1/config/export', headers: AUTH });
    expect(res.statusCode).toBe(503);
  });
});

describe('GET /api/v1/productions/:id/config/export', () => {
  it('requires the API key', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/productions/prod-show/config/export' });
    expect(res.statusCode).toBe(401);
  });

  it('returns 404 for an unknown production id', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/productions/prod-nope/config/export', headers: AUTH });
    expect(res.statusCode).toBe(404);
  });

  it('returns 404 for an id that names another document type', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/productions/src-srt/config/export', headers: AUTH });
    expect(res.statusCode).toBe(404);
  });

  it('exports the production with every reference resolving inside the file, no secret and no runtime field', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/productions/prod-show/config/export', headers: AUTH });
    expect(res.statusCode).toBe(200);
    const file = res.json();
    expect(file).toMatchObject({ format: 'open-live-config', schemaVersion: 1, kind: 'production' });
    expect(file.production.name).toBe('Evening show');
    expectClean(res.body);

    const refs = (items: Array<{ ref: string }>) => new Set(items.map((i) => i.ref));
    const deps = file.dependencies;
    const sourceRefs = refs(deps.sources);
    const outputRefs = refs([...deps.outputs, ...deps.recordings]);
    const overlayRefs = refs(file.production.graphics);
    expect(file.production.sources.filter((a: { sourceRef?: string }) => a.sourceRef).every((a: { sourceRef: string }) => sourceRefs.has(a.sourceRef))).toBe(true);
    expect(file.production.graphicAssignments.every((g: { graphicRef: string }) => refs(deps.graphics).has(g.graphicRef))).toBe(true);
    expect(file.production.outputAssignments.every((o: { outputRef: string }) => outputRefs.has(o.outputRef))).toBe(true);
    const actions = file.production.macros.flatMap((m: { actions: unknown[] }) => m.actions) as Array<{ sourceRef?: string; overlayRef?: string }>;
    expect(actions.some((a) => a.overlayRef)).toBe(true);
    for (const a of actions) {
      if (a.sourceRef) expect(sourceRefs.has(a.sourceRef)).toBe(true);
      if (a.overlayRef) expect(overlayRefs.has(a.overlayRef)).toBe(true);
    }
    const storageRefs = refs(deps.storage);
    expect(deps.recordings[0].storageRef).toBe('stconn-rec');
    expect(storageRefs.has('stconn-rec')).toBe(true);
    expect(storageRefs.has('stconn-clips')).toBe(true);
    // TAMS (OL-82 §6): the tams output with its connection, and the assignment's feeds by
    // reference; a feed source with no document left is dropped like its pad.
    expect(storageRefs.has('stconn-tams-static')).toBe(true);
    expect(storageRefs.has('stconn-tams-osc')).toBe(false);
    expect(deps.outputs.find((o: { ref: string }) => o.ref === 'output-tams')).toMatchObject({ outputType: 'tams', storageRef: 'stconn-tams-static' });
    expect(file.production.outputAssignments.find((o: { outputRef: string }) => o.outputRef === 'output-tams')).toEqual({
      outputRef: 'output-tams', feeds: { program: true, sources: [{ sourceRef: 'src-srt' }, { builtinSource: 'Whip' }] },
    });
    expect(file.production.outputAssignments.find((o: { outputRef: string }) => o.outputRef === 'output-srt')).toEqual({ outputRef: 'output-srt' });
    expect(file.production).not.toHaveProperty('tamsCapture');
    expect(file.production).not.toHaveProperty('tamsCaptureRun');
    for (const a of file.production.sources) expect(a).not.toHaveProperty('capture');
  });
});
