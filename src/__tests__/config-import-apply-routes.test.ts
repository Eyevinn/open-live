/**
 * Route tests for POST /api/v1/config/import/apply (OL-78c, issue #639).
 *
 * CouchDB is a small in-memory store that behaves like it where apply relies
 * on it: every document type in one database, `insert` of an existing document
 * needs its current `_rev` (409 otherwise), `destroy` needs the `_rev`, reads
 * return copies. A write can be made to fail on the Nth `insert` to prove the
 * rollback (AC7). Strom and the WS controller are mocked.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { PortReservation } from '../lib/strom.js';
import {
  SECRETS,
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

type Doc = Record<string, unknown> & { _id: string; _rev?: string; type: string };

const TYPES = ['source', 'gateway', 'storage-connection', 'graphic', 'output', 'production', 'intercom-connection'] as const;
type DocType = (typeof TYPES)[number];

const stores = Object.fromEntries(TYPES.map((t) => [t, [] as Doc[]])) as Record<DocType, Doc[]>;
let revCounter = 0;
let insertCount = 0;
let failInsertAt: number | null = null;
/** When set, called before every `find`; throwing from it fails that read. */
let beforeFind: ((type: DocType) => void) | null = null;

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const conflict = () => Object.assign(new Error('conflict'), { statusCode: 409 });
const missing = () => Object.assign(new Error('missing'), { statusCode: 404 });

const insert = vi.fn(async (doc: Doc) => {
  insertCount++;
  if (failInsertAt !== null && insertCount === failInsertAt) {
    throw Object.assign(new Error('injected write failure'), { statusCode: 500 });
  }
  const list = stores[doc.type as DocType];
  const i = list.findIndex((d) => d._id === doc._id);
  if (i >= 0 ? doc._rev !== list[i]!._rev : doc._rev !== undefined) throw conflict();
  const rev = `${++revCounter}-mock`;
  const stored = clone({ ...doc, _rev: rev });
  if (i >= 0) list[i] = stored;
  else list.push(stored);
  return { ok: true, id: doc._id, rev };
});

const destroy = vi.fn(async (id: string, rev: string) => {
  for (const list of Object.values(stores)) {
    const i = list.findIndex((d) => d._id === id);
    if (i === -1) continue;
    if (list[i]!._rev !== rev) throw conflict();
    list.splice(i, 1);
    return { ok: true };
  }
  throw missing();
});

function scope(type: DocType) {
  return {
    get: vi.fn(async (id: string) => {
      const doc = stores[type].find((d) => d._id === id);
      if (!doc) throw missing();
      return clone(doc);
    }),
    find: vi.fn(async (q: { selector: { type: string } }) => {
      expect(q.selector.type).toBe(type);
      beforeFind?.(type);
      return { docs: clone(stores[type]) };
    }),
    findTrusted: vi.fn(async () => ({ docs: [] })),
    insert,
    destroy,
  };
}

vi.mock('../db/index.js', () => ({
  getDb: () => scope('production'),
  getSourcesDb: () => scope('source'),
  getGatewaysDb: () => scope('gateway'),
  getStorageConnectionsDb: () => scope('storage-connection'),
  getGraphicsDb: () => scope('graphic'),
  getOutputsDb: () => scope('output'),
  getIntercomConnectionDb: () => scope('intercom-connection'),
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
let resetPorts: typeof import('../services/port-reservation.js')._resetPortReservationState;

beforeAll(async () => {
  ({ _resetPortReservationState: resetPorts } = await import('../services/port-reservation.js'));
  const { buildServer } = await import('../server.js');
  app = await buildServer();
});

afterAll(async () => {
  await app.close();
});

function seed(): void {
  const withRev = <T extends object>(docs: T[]) => docs.map((d) => ({ ...d, _rev: '1-seed' }) as unknown as Doc);
  stores.source = withRev(seedSources());
  stores.gateway = withRev(seedGateways());
  stores['storage-connection'] = withRev([...seedStorage(), ...seedTamsStorage()]);
  stores.graphic = withRev(seedGraphics());
  stores.output = withRev([...seedOutputs(), seedTamsOutput()]);
  stores.production = withRev([seedProduction()]);
  stores['intercom-connection'] = withRev([seedIntercom()]);
}

function empty(): void {
  for (const t of TYPES) stores[t] = [];
}

beforeEach(() => {
  insert.mockClear();
  destroy.mockClear();
  insertCount = 0;
  failInsertAt = null;
  beforeFind = null;
  resetPorts({ status: 'disabled' });
  seed();
});

async function exportIo(): Promise<Record<string, unknown>> {
  const res = await app.inject({ method: 'GET', url: '/api/v1/config/export', headers: AUTH });
  expect(res.statusCode).toBe(200);
  return res.json();
}

async function exportProduction(id = 'prod-show'): Promise<Record<string, unknown>> {
  const res = await app.inject({ method: 'GET', url: `/api/v1/productions/${id}/config/export`, headers: AUTH });
  expect(res.statusCode).toBe(200);
  return res.json();
}

function apply(payload: unknown) {
  return app.inject({ method: 'POST', url: '/api/v1/config/import/apply', headers: AUTH, payload: payload as object });
}

type Entry = { kind: string; ref: string; id: string; name: string };
interface Result {
  created: Entry[];
  reused: Entry[];
  replaced: Entry[];
  renamed: Entry[];
  skipped: Entry[];
  refMap: Record<string, string>;
  needsSecret: Array<{ kind: string; id: string; fields: string[] }>;
}

const byId = (type: DocType, id: string) => stores[type].find((d) => d._id === id);
const withoutRevs = (s: typeof stores) =>
  JSON.stringify(Object.fromEntries(Object.entries(s).map(([k, docs]) => [k, docs.map(({ _rev: _r, ...d }) => d)])));

describe('POST /api/v1/config/import/apply', () => {
  it('requires the API key (AC8)', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/config/import/apply', payload: {} });
    expect(res.statusCode).toBe(401);
  });

  it('restores an I/O file on an empty instance: every item created, every secret-bearing item in needsSecret (AC1)', async () => {
    const file = await exportIo();
    empty();
    const res = await apply({ file });
    expect(res.statusCode).toBe(200);
    const r = res.json() as Result;

    expect(stores.source).toHaveLength(seedSources().length);
    expect(stores.gateway).toHaveLength(1);
    expect(stores['storage-connection']).toHaveLength(4);
    expect(stores.graphic).toHaveLength(2);
    expect(stores.output).toHaveLength(seedOutputs().length + 1);
    expect(stores['intercom-connection']).toHaveLength(1);
    expect(r.reused).toEqual([]);
    expect(r.created).toHaveLength(seedSources().length + 1 + 4 + 2 + seedOutputs().length + 1 + 1);

    // Ids are not reused; references go through refMap.
    expect(r.refMap['src-srt']).toMatch(/^src-/);
    expect(r.refMap['src-srt']).not.toBe('src-srt');
    const clip = byId('source', r.refMap['src-clip']!)!;
    expect(JSON.parse(clip['address'] as string)).toMatchObject({ type: 's3', connectionId: r.refMap['stconn-clips'] });
    expect(byId('output', r.refMap['output-rec']!)!['connectionId']).toBe(r.refMap['stconn-rec']);
    expect(byId('source', r.refMap['src-gw']!)!['gatewayId']).toBe(r.refMap['gw-venue']);

    const secrets = Object.fromEntries(r.needsSecret.map((n) => [n.id, n.fields]));
    const ref = (k: string) => r.refMap[k]!;
    expect(secrets).toEqual({
      [ref('src-srt')]: ['passphrase'],
      [ref('src-efp')]: ['passphrase'],
      [ref('src-html')]: ['auth.header.value'],
      [ref('src-html-enc')]: ['auth.header.value'],
      [ref('stconn-clips')]: ['secretKey'],
      [ref('stconn-rec')]: ['secretKey'],
      'intercom-connection': ['apiKey', 'whipKey'],
      [ref('output-srt')]: ['passphrase'],
      [ref('output-rtmp')]: ['rtmp.streamKey'],
      [ref('output-rtmp-enc')]: ['rtmp.streamKey'],
      [ref('gw-venue')]: ['token'],
      [ref('stconn-tams-static')]: ['token'],
    });
    // TAMS storage connections (OL-82 §6) are restored without their token, with the same target,
    // and the tams output points at the restored connection.
    expect(byId('storage-connection', ref('stconn-tams-static'))).toMatchObject({
      type: 'storage-connection', kind: 'tams', name: 'Venue TAMS', gatewayUrl: 'https://tams.example.com', authMode: 'static',
    });
    expect(byId('storage-connection', ref('stconn-tams-static'))).not.toHaveProperty('modeOverridden');
    expect(byId('storage-connection', ref('stconn-tams-static'))).not.toHaveProperty('tokenEnc');
    expect(byId('storage-connection', ref('stconn-tams-osc'))).toMatchObject({ kind: 'tams', authMode: 'osc', oscServiceId: 'eyevinn-tams-gateway' });
    expect(byId('storage-connection', ref('stconn-clips'))).toMatchObject({ kind: 's3' });
    expect(byId('output', ref('output-tams'))).toMatchObject({
      outputType: 'tams', connectionId: ref('stconn-tams-static'), tams: { segmentMs: 500 },
    });

    // Created without secrets: none of the seeded secret values or ciphertexts is stored.
    const dump = JSON.stringify(stores);
    for (const secret of Object.values(SECRETS)) expect(dump).not.toContain(secret);
    expect(dump).not.toContain('passphrase=');
    expect(dump).not.toContain('encv1:');
  });

  it('applying the same file again changes nothing and reports everything as reused (AC2)', async () => {
    const file = await exportIo();
    empty();
    const first = await apply({ file });
    expect(first.statusCode).toBe(200);
    const snapshot = JSON.stringify(stores);
    insert.mockClear();

    const res = await apply({ file });
    expect(res.statusCode).toBe(200);
    const r = res.json() as Result;
    expect(r.created).toEqual([]);
    expect(r.replaced).toEqual([]);
    expect(r.skipped).toEqual([]);
    expect(r.reused).toHaveLength((first.json() as Result).created.length);
    expect(insert).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
    expect(JSON.stringify(stores)).toBe(snapshot); // no updatedAt moved
    // The refMap points at the items the first apply created.
    expect(r.refMap).toEqual((first.json() as Result).refMap);
  });

  it('applying an exported file to the same instance reuses everything and writes nothing', async () => {
    const file = await exportIo();
    const snapshot = JSON.stringify(stores);
    const res = await apply({ file });
    expect(res.statusCode).toBe(200);
    expect((res.json() as Result).created).toEqual([]);
    expect(insert).not.toHaveBeenCalled();
    expect(JSON.stringify(stores)).toBe(snapshot);
  });

  describe('a conflicting output (AC3)', () => {
    const changedUrl = 'srt://:9777?mode=listener&passphrase=still-set';

    async function conflictingFile() {
      const file = await exportIo();
      byId('output', 'output-srt')!['url'] = changedUrl;
      return file;
    }

    it('keepExisting (the default) leaves it unchanged', async () => {
      const file = await conflictingFile();
      const before = clone(byId('output', 'output-srt'));
      const res = await apply({ file });
      expect(res.statusCode).toBe(200);
      const r = res.json() as Result;
      expect(r.skipped).toEqual([{ kind: 'output', ref: 'output-srt', id: 'output-srt', name: 'Program SRT' }]);
      expect(r.refMap['output-srt']).toBe('output-srt');
      expect(byId('output', 'output-srt')).toEqual(before);
      expect(insert).not.toHaveBeenCalled();
    });

    it('replace updates it in place, keeps its id and its passphrase, and productions still list it', async () => {
      const file = await conflictingFile();
      byId('production', 'prod-show')!['status'] = 'inactive';
      const res = await apply({ file, resolutions: { 'output-srt': 'replace' } });
      expect(res.statusCode).toBe(200);
      const r = res.json() as Result;
      expect(r.replaced).toEqual([{ kind: 'output', ref: 'output-srt', id: 'output-srt', name: 'Program SRT' }]);
      expect(r.needsSecret.find((n) => n.id === 'output-srt')).toBeUndefined();
      const out = byId('output', 'output-srt')!;
      expect(out['url']).toBe('srt://:9500?mode=listener&passphrase=still-set');
      expect(out['createdAt']).toBe('2026-11-01T10:00:00.000Z');
      expect(stores.output).toHaveLength(seedOutputs().length + 1);
      const prod = byId('production', 'prod-show')!;
      expect(prod['outputAssignments']).toContainEqual({ outputId: 'output-srt' });
      expect(insert).toHaveBeenCalledTimes(1);
    });

    it('replace of an output an active production uses returns 409 and changes nothing', async () => {
      // output-rtmp is assigned to the active prod-show: a new destination must not reach it on air.
      const file = await exportIo();
      const rtmp = (file['outputs'] as Array<Record<string, unknown>>).find((o) => o['ref'] === 'output-rtmp')!;
      rtmp['rtmp'] = { ...(rtmp['rtmp'] as object), platform: 'custom', ingestUrl: 'rtmp://ingest.example.com/live' };
      const snapshot = JSON.stringify(stores);
      for (const status of ['active', 'activating']) {
        byId('production', 'prod-show')!['status'] = status;
        const snap = JSON.stringify(stores);
        const res = await apply({ file, resolutions: { 'output-rtmp': 'replace' } });
        expect(res.statusCode, status).toBe(409);
        expect(res.json().error).toContain('Evening show');
        expect(JSON.stringify(stores)).toBe(snap);
      }
      expect(insert).not.toHaveBeenCalled();
      expect(destroy).not.toHaveBeenCalled();
      byId('production', 'prod-show')!['status'] = 'active';
      expect(JSON.stringify(stores)).toBe(snapshot);

      // Not on air: the same replace goes through.
      byId('production', 'prod-show')!['status'] = 'inactive';
      const ok = await apply({ file, resolutions: { 'output-rtmp': 'replace' } });
      expect(ok.statusCode).toBe(200);
      expect((byId('output', 'output-rtmp')!['rtmp'] as { ingestUrl: string }).ingestUrl).toBe('rtmp://ingest.example.com/live');
    });

    it('replace of a source an active production uses returns 409 and changes nothing', async () => {
      const file = await exportIo();
      const src = (file['sources'] as Array<Record<string, unknown>>).find((o) => o['ref'] === 'src-srt')!;
      src['latency'] = 400;
      const snapshot = JSON.stringify(stores);
      const res = await apply({ file, resolutions: { 'src-srt': 'replace' } });
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toContain('Evening show');
      expect(insert).not.toHaveBeenCalled();
      expect(JSON.stringify(stores)).toBe(snapshot);
    });

    it('replace of a clip source an active production has playing (cued by clipId, not assigned) returns 409 and changes nothing', async () => {
      // As PATCH /sources/:id refuses (clipSourcePlayingIn): a clip can play in any slot, not only one it is assigned to.
      const { setClipStateEntry, clearClipState } = await import('../services/clip-state.service.js');
      const prod = byId('production', 'prod-show')!;
      prod['sources'] = (prod['sources'] as Array<{ sourceId: string }>).filter((s) => s.sourceId !== 'src-clip');
      const file = await exportIo();
      const clip = (file['sources'] as Array<Record<string, unknown>>).find((o) => o['ref'] === 'src-clip')!;
      clip['clip'] = { ...(clip['clip'] as object), key: 'other.mp4' };
      const before = byId('source', 'src-clip')!['address'];
      setClipStateEntry('prod-show', { mixerInput: 'video_in_0', state: 'playing', clipId: 'src-clip' });
      try {
        const snapshot = JSON.stringify(stores);
        const res = await apply({ file, resolutions: { 'src-clip': 'replace' } });
        expect(res.statusCode).toBe(409);
        expect(res.json().error).toContain('Evening show');
        expect(insert).not.toHaveBeenCalled();
        expect(JSON.stringify(stores)).toBe(snapshot);
        expect(byId('source', 'src-clip')!['address']).toBe(before);

        // Merely cued (not playing): the replace goes through, as the PATCH allows.
        setClipStateEntry('prod-show', { mixerInput: 'video_in_0', state: 'cued', clipId: 'src-clip' });
        const ok = await apply({ file, resolutions: { 'src-clip': 'replace' } });
        expect(ok.statusCode).toBe(200);
        expect(JSON.parse(byId('source', 'src-clip')!['address'] as string)).toMatchObject({ key: 'other.mp4' });
      } finally {
        clearClipState('prod-show');
      }
    });

    it('keepBoth creates "<name> (restored)" with its own listener port', async () => {
      resetPorts({ status: 'reserved', reservation: RESERVATION });
      const file = await conflictingFile();
      const res = await apply({ file, resolutions: { 'output-srt': 'keepBoth' } });
      expect(res.statusCode).toBe(200);
      const r = res.json() as Result;
      const id = r.refMap['output-srt']!;
      expect(id).not.toBe('output-srt');
      expect(r.created).toEqual([{ kind: 'output', ref: 'output-srt', id, name: 'Program SRT (restored)' }]);
      expect(r.renamed).toEqual(r.created);
      expect(byId('output', 'output-srt')!['url']).toBe(changedUrl);
      expect(byId('output', id)).toMatchObject({ name: 'Program SRT (restored)', url: 'srt://:47100?mode=listener' });
    });

    it('keepBoth takes the next free "(restored N)"', async () => {
      const file = await exportIo();
      stores.graphic.push({ _id: 'gfx-r1', type: 'graphic', name: 'Score bug (restored)', url: 'https://x.example.com/a', createdAt: 'x', updatedAt: 'x' });
      byId('graphic', 'gfx-score')!['url'] = 'https://graphics.example.com/bug-v2';
      const res = await apply({ file, resolutions: { 'gfx-score': 'keepBoth' } });
      expect(res.statusCode).toBe(200);
      expect((res.json() as Result).renamed).toEqual([
        expect.objectContaining({ kind: 'graphic', ref: 'gfx-score', name: 'Score bug (restored 2)' }),
      ]);
    });
  });

  it('assigns a free listener port when the file\'s port is not this instance\'s', async () => {
    const file = await exportIo();
    empty();
    resetPorts({ status: 'reserved', reservation: RESERVATION });
    const res = await apply({ file });
    expect(res.statusCode).toBe(200);
    const r = res.json() as Result;
    const ports = [byId('source', r.refMap['src-efp']!)!['address'], byId('output', r.refMap['output-srt']!)!['url']];
    expect(ports.sort()).toEqual(['srt://:47100', 'srt://:47101?mode=listener'].sort());
  });

  it('restores a production file on an empty instance with the same assignments, PiP and macros (AC4)', async () => {
    const file = await exportProduction();
    empty();
    const res = await apply({ file });
    expect(res.statusCode).toBe(200);
    const r = res.json() as Result;
    const m = (ref: string) => r.refMap[ref]!;

    expect(stores.production).toHaveLength(1);
    const prod = stores.production[0]!;
    expect(r.created).toContainEqual({ kind: 'production', ref: 'prod-show', id: prod._id, name: 'Evening show' });
    expect(r.renamed).toEqual([]);
    expect(prod).toMatchObject({ name: 'Evening show', status: 'inactive', tally: { pgm: null, pvw: null } });
    for (const runtime of ['stromFlowId', 'mixerBlockId', 'whepEndpoint', 'recording', 'mixerInputMap', 'activatedAt', 'gpuHours']) {
      expect(prod[runtime], runtime).toBeUndefined();
    }

    const original = seedProduction();
    expect(prod['sources']).toEqual([
      { sourceId: m('src-srt'), mixerInput: 'video_in_0', record: 'transcode' },
      { sourceId: m('src-clip'), mixerInput: 'video_in_1', commentatorPreview: true },
      { sourceId: m('src-gw'), mixerInput: 'video_in_2', returnFeed: { synced: 'program-minus' } },
      { sourceId: 'Whip', mixerInput: 'video_in_3' },
    ]);
    // No OL-81 TAMS capture settings are written (OL-82 spec §3.5).
    expect(prod['tamsCapture']).toBeUndefined();
    expect(prod['tamsCaptureRun']).toBeUndefined();
    expect(prod['tamsCredentialKeys']).toBeUndefined();
    expect(prod['graphicAssignments']).toEqual([{ graphicId: m('gfx-score'), dskInput: 'dsk_in_0' }]);
    // The tams assignment's feeds name this instance's source ids (OL-82 §6).
    expect(prod['outputAssignments']).toEqual([
      { outputId: m('output-srt') }, { outputId: m('output-rtmp') }, { outputId: m('output-rec') },
      { outputId: m('output-tams'), feeds: { program: true, sources: [m('src-srt'), 'Whip'] } },
    ]);
    expect(prod['pipConfigs']).toEqual(original.pipConfigs);
    expect(prod['values']).toEqual(original.values);
    expect(prod['audioProcessing']).toEqual(original.audioProcessing);

    // Overlays restore off, under new ids; macros point at the restored items.
    const overlays = prod['graphics'] as Array<{ id: string; name: string; active: boolean }>;
    expect(overlays).toEqual([{ id: m('ovl-lower'), name: 'Lower third', template: 'lower-third', params: { title: 'Host' }, active: false }]);
    const macros = prod['macros'] as Array<{ id: string; slot: number; actions: Array<Record<string, unknown>> }>;
    expect(macros).toHaveLength(1);
    expect(macros[0]!.id).toBe(m('macro-open'));
    expect(macros[0]!.actions).toEqual([
      { type: 'CUT', sourceId: m('src-srt') },
      { type: 'GRAPHIC_ON', overlayId: overlays[0]!.id },
      { type: 'TRANSITION', sourceId: m('src-efp'), transitionType: 'mix', durationMs: 500 },
      { type: 'GRAPHIC_OFF' },
      { type: 'CUT', sourceId: '__test1__' },
      { type: 'DSK_TOGGLE', layer: 0, visible: true },
    ]);
    // The source A a CUT macro points at is the restored A.
    expect(byId('source', m('src-srt'))!['name']).toBe('Camera 1 (SRT)');

    // Exporting the restored production gives back the same production, up to ids.
    const again = (await exportProduction(prod._id)) as { production: Record<string, unknown> };
    const before = (file as { production: Record<string, unknown> }).production;
    expect(again.production['pipConfigs']).toEqual(before['pipConfigs']);
    expect((again.production['sources'] as unknown[]).length).toBe((before['sources'] as unknown[]).length);
  });

  it('restoring a production file whose sources exist reuses them, with no duplicates (AC5)', async () => {
    const file = await exportProduction();
    const sourcesBefore = clone(stores.source);
    const res = await apply({ file });
    expect(res.statusCode).toBe(200);
    const r = res.json() as Result;
    expect(stores.source).toEqual(sourcesBefore);
    expect(r.created.filter((e) => e.kind === 'source')).toEqual([]);
    expect(r.reused.map((e) => e.ref)).toEqual(expect.arrayContaining(['src-srt', 'src-clip', 'src-gw', 'src-efp']));

    // A new production, renamed because the name is taken, pointing at the existing sources.
    expect(r.renamed).toEqual([expect.objectContaining({ kind: 'production', name: 'Evening show (restored)' })]);
    const prod = byId('production', r.refMap['prod-show']!)!;
    expect(r.refMap['prod-show']).not.toBe('prod-show');
    expect((prod['sources'] as Array<{ sourceId: string }>).map((s) => s.sourceId)).toEqual(['src-srt', 'src-clip', 'src-gw', 'Whip']);
    expect(stores.production).toHaveLength(2);
  });

  it('mode "replace" on an active production returns 409 and changes nothing (AC6)', async () => {
    const file = await exportProduction();
    const snapshot = JSON.stringify(stores);
    const res = await apply({ file, production: { mode: 'replace', targetId: 'prod-show' } });
    expect(res.statusCode).toBe(409);
    expect(insert).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
    expect(JSON.stringify(stores)).toBe(snapshot);
  });

  it('mode "replace" on an inactive production replaces its settings and keeps its id and name', async () => {
    const file = await exportProduction();
    const prod = byId('production', 'prod-show')!;
    Object.assign(prod, { status: 'inactive', name: 'Renamed show', sources: [], macros: [], graphics: [] });
    const res = await apply({ file, production: { mode: 'replace', targetId: 'prod-show' } });
    expect(res.statusCode).toBe(200);
    const r = res.json() as Result;
    expect(r.replaced).toEqual([{ kind: 'production', ref: 'prod-show', id: 'prod-show', name: 'Renamed show' }]);
    const after = byId('production', 'prod-show')!;
    expect(after['name']).toBe('Renamed show');
    expect((after['sources'] as unknown[]).length).toBe(4);
    const overlayId = (after['graphics'] as Array<{ id: string }>)[0]!.id;
    expect((after['macros'] as Array<{ actions: Array<{ overlayId?: string }> }>)[0]!.actions[1]!.overlayId).toBe(overlayId);
    expect(stores.production).toHaveLength(1);
  });

  it('mode "replace" needs an existing targetId', async () => {
    const file = await exportProduction();
    expect((await apply({ file, production: { mode: 'replace' } })).statusCode).toBe(400);
    expect((await apply({ file, production: { mode: 'replace', targetId: 'prod-nope' } })).statusCode).toBe(404);
    expect(insert).not.toHaveBeenCalled();
  });

  describe('all or nothing (AC7)', () => {
    it('a failure injected mid-apply on an empty instance leaves the database as it was', async () => {
      const file = await exportProduction();
      empty();
      const snapshot = JSON.stringify(stores);
      failInsertAt = 6;
      const res = await apply({ file });
      expect(res.statusCode).toBe(503);
      expect(res.json().error).toContain('nothing was changed');
      expect(res.json()).not.toHaveProperty('created');
      expect(insertCount).toBe(6);
      expect(destroy).toHaveBeenCalledTimes(5);
      expect(JSON.stringify(stores)).toBe(snapshot);
    });

    it('a failure after a replace writes the replaced item back', async () => {
      const file = await exportProduction();
      byId('output', 'output-srt')!['url'] = 'srt://:9777?mode=listener';
      byId('production', 'prod-show')!['status'] = 'inactive';
      const before = withoutRevs(stores);
      failInsertAt = 2; // 1: the output replace, 2: the production create
      const res = await apply({ file, resolutions: { 'output-srt': 'replace' } });
      expect(res.statusCode).toBe(503);
      expect(byId('output', 'output-srt')!['url']).toBe('srt://:9777?mode=listener');
      expect(withoutRevs(stores)).toBe(before);
    });

    it('an SRT write whose post-write binding read fails is rolled back too', async () => {
      const file = await exportIo();
      empty();
      // Fail the read that follows the insert of the srt://:9001 listener source.
      beforeFind = (type) => {
        if (type === 'source' && stores.source.some((d) => String(d['address']).startsWith('srt://:'))) {
          throw Object.assign(new Error('injected read failure'), { statusCode: 500 });
        }
      };
      const res = await apply({ file });
      expect(res.statusCode).toBe(503);
      expect(res.json().error).toContain('nothing was changed');
      for (const t of TYPES) expect(stores[t], t).toEqual([]);
    });

    it('a replaced SRT item whose post-write binding read fails is written back', async () => {
      const file = await exportIo();
      byId('output', 'output-srt')!['url'] = 'srt://:9777?mode=listener';
      byId('production', 'prod-show')!['status'] = 'inactive';
      const before = withoutRevs(stores);
      let inserted = false;
      insert.mockImplementationOnce(async (doc: Doc) => {
        inserted = true;
        const list = stores[doc.type as DocType];
        const i = list.findIndex((d) => d._id === doc._id);
        const rev = `${++revCounter}-mock`;
        list[i] = clone({ ...doc, _rev: rev });
        return { ok: true, id: doc._id, rev };
      });
      beforeFind = () => {
        if (inserted) throw Object.assign(new Error('injected read failure'), { statusCode: 500 });
      };
      const res = await apply({ file, resolutions: { 'output-srt': 'replace' } });
      expect(res.statusCode).toBe(503);
      expect(byId('output', 'output-srt')!['url']).toBe('srt://:9777?mode=listener');
      expect(withoutRevs(stores)).toBe(before);
    });

    it('names what it could not restore when the rollback itself fails (500)', async () => {
      const file = await exportIo();
      empty();
      failInsertAt = 3;
      destroy.mockImplementationOnce(async () => {
        throw Object.assign(new Error('rollback down'), { statusCode: 500 });
      });
      const res = await apply({ file });
      expect(res.statusCode).toBe(500);
      expect(res.json().error).toContain('did not restore');
      expect(stores.gateway.length + stores['storage-connection'].length).toBe(1);
    });

    it('fails the whole apply on every injected failure point', async () => {
      const file = await exportIo();
      empty();
      const total = (await apply({ file })).json().created.length as number;
      for (let at = 1; at <= total; at++) {
        empty();
        insertCount = 0;
        failInsertAt = at;
        const res = await apply({ file });
        expect(res.statusCode, `failure at write ${at}`).toBe(503);
        for (const t of TYPES) expect(stores[t], `${t} after failure at write ${at}`).toEqual([]);
      }
    });
  });

  it('refuses a file with an invalid item (400) and writes nothing', async () => {
    const file = await exportIo();
    (file['graphics'] as Array<Record<string, unknown>>)[0]!['url'] = '';
    const res = await apply({ file });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('invalid items');
    expect(insert).not.toHaveBeenCalled();
  });

  it('refuses an item the create route would refuse (SSRF) and writes nothing', async () => {
    const file = await exportIo();
    empty();
    (file['graphics'] as Array<Record<string, unknown>>)[0]!['url'] = 'http://169.254.169.254/latest';
    const res = await apply({ file });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('graphic');
    expect(insert).not.toHaveBeenCalled();
  });

  describe('intercom connection in osc mode with a WHIP key (#766)', () => {
    const OSC_IC = 'https://acme-ic.eyevinn-intercom-manager.auto.prod.osaas.io/api/v1';
    const oscIntercom = (url = OSC_IC) => ({
      ...seedIntercom(), url, mode: 'osc', modeOverridden: false, tokenEnc: undefined, _rev: '1-a',
    });

    it('replace keeps the stored WHIP key for the same origin, never a tokenEnc', async () => {
      stores['intercom-connection'] = [oscIntercom() as unknown as Doc];
      const file = await exportIo();
      const res = await apply({ file, resolutions: { 'intercom-connection': 'replace' } });
      expect(res.statusCode).toBe(200);
      const r = res.json() as Result;
      expect(r.needsSecret.find((n) => n.id === 'intercom-connection')).toBeUndefined();
      const doc = byId('intercom-connection', 'intercom-connection')!;
      expect(doc).toMatchObject({ mode: 'osc', url: OSC_IC, whipKeyEnc: seedIntercom().whipKeyEnc });
      expect(doc['tokenEnc']).toBeUndefined();
    });

    it('drops the stored WHIP key when the file points at another manager origin', async () => {
      stores['intercom-connection'] = [oscIntercom() as unknown as Doc];
      const file = await exportIo();
      const other = 'https://other-ic.eyevinn-intercom-manager.auto.prod.osaas.io/api/v1';
      (file['intercom'] as Array<Record<string, unknown>>)[0]!['url'] = other;
      const res = await apply({ file, resolutions: { 'intercom-connection': 'replace' } });
      expect(res.statusCode).toBe(200);
      const doc = byId('intercom-connection', 'intercom-connection')!;
      expect(doc).toMatchObject({ mode: 'osc', url: other });
      expect(doc['whipKeyEnc']).toBeUndefined();
      expect((res.json() as Result).needsSecret.find((n) => n.id === 'intercom-connection')?.fields).toEqual(['whipKey']);
    });
  });

  it('refuses keepBoth for the intercom connection', async () => {
    const file = await exportIo();
    (byId('intercom-connection', 'intercom-connection')!)['modeOverridden'] = false;
    const res = await apply({ file, resolutions: { 'intercom-connection': 'keepBoth' } });
    expect(res.statusCode).toBe(400);
    expect(insert).not.toHaveBeenCalled();
  });

  it('refuses a body without a file or with an unknown resolution', async () => {
    expect((await apply({})).statusCode).toBe(400);
    const file = await exportIo();
    expect((await apply({ file, resolutions: { 'output-srt': 'merge' } })).statusCode).toBe(400);
  });
});

const RESERVATION: PortReservation = {
  id: 'lease-1',
  owner_id: 'open-live-test',
  ports: [47100, 47101, 47102, 47103],
  created_at: '2026-01-01T00:00:00Z',
  expires_at: '2026-01-01T00:10:00Z',
};
