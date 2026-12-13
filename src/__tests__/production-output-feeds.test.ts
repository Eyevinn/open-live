/**
 * `feeds` on production output assignments (OL-82 ticket 3, issue #661,
 * `docs/specs/tams-storage-output.md` §3.3, §3.4; #657 AC4): the assign POST
 * (output must exist, `feeds` only on a `tams` output, one `tams` output per
 * production, chosen sources must be assigned, defaults filled in), the new
 * PATCH, pruning on every source write path, the shared-output activation
 * guard that lets two productions run the same `tams` output, and
 * `GET /productions/:id/tams-status`. CouchDB (in memory), the flow generator
 * and the Strom capability cache are mocked.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { OutputDoc, OutputFeeds, ProductionDoc, SourceDoc } from '../db/types.js';

const TEST_BEARER = 'test-secret-key';
process.env['API_KEY'] = TEST_BEARER;

const productions = new Map<string, ProductionDoc>();
const outputs = new Map<string, OutputDoc>();
const sources = new Map<string, SourceDoc>();
let dbDown = false;
/** Number of upcoming production inserts that answer a CouchDB 409. */
let conflicts = 0;

const notFound = () => Object.assign(new Error('not_found'), { statusCode: 404 });
const down = () => Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' });

type Selector = { type?: string; status?: { $in: string[] }; sources?: { $elemMatch: { sourceId: string } } };
function matches(p: ProductionDoc, sel: Selector): boolean {
  if (sel.status && !sel.status.$in.includes(p.status)) return false;
  if (sel.sources && !p.sources.some((s) => s.sourceId === sel.sources!.$elemMatch.sourceId)) return false;
  return true;
}

const prodDb = {
  get: vi.fn(async (id: string) => {
    if (dbDown) throw down();
    const doc = productions.get(id);
    if (!doc) throw notFound();
    return structuredClone(doc);
  }),
  insert: vi.fn(async (doc: ProductionDoc) => {
    if (conflicts > 0) {
      conflicts--;
      throw Object.assign(new Error('conflict'), { statusCode: 409 });
    }
    const rev = `${Number(String(doc._rev ?? '0').split('-')[0]) + 1}-x`;
    productions.set(doc._id, structuredClone({ ...doc, _rev: rev }));
    return { ok: true, id: doc._id, rev };
  }),
  find: vi.fn(async () => ({ docs: [...productions.values()] })),
  findTrusted: vi.fn(async (q: { selector: Selector }) => ({
    docs: [...productions.values()].filter((p) => matches(p, q.selector)).map((p) => structuredClone(p)),
  })),
};

vi.mock('../db/index.js', () => ({
  getDb: () => prodDb,
  getOutputsDb: () => ({
    get: vi.fn(async (id: string) => {
      if (dbDown) throw down();
      const doc = outputs.get(id);
      if (!doc) throw notFound();
      return structuredClone(doc);
    }),
  }),
  getSourcesDb: () => ({
    get: vi.fn(async (id: string) => {
      const doc = sources.get(id);
      if (!doc) throw notFound();
      return structuredClone(doc);
    }),
    destroy: vi.fn(async (id: string) => {
      sources.delete(id);
      return { ok: true };
    }),
  }),
  getGpuUsageLedgerDb: () => ({ get: vi.fn(), insert: vi.fn(), find: vi.fn(), findTrusted: vi.fn(async () => ({ docs: [] })), destroy: vi.fn() }),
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

// The activation itself is not under test here, only the guard before it.
vi.mock('../lib/flow-generator.js', () => ({
  activateStromFlow: vi.fn(() => new Promise(() => {})),
  deactivateStromFlow: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../lib/strom-token.js', () => ({
  getStromToken: vi.fn().mockResolvedValue(undefined),
  getOscServiceToken: vi.fn(),
}));

vi.mock('../services/strom-tams-capability.js', () => ({
  getTamsCapability: vi.fn(async () => ({ state: 'ok', reason: null })),
  resetTamsCapabilityCache: vi.fn(),
  TAMS_CAPABILITY_MISSING_REASON: 'missing',
}));

import { config } from '../config.js';

const AUTH = { authorization: `Bearer ${TEST_BEARER}` };
let app: FastifyInstance;

function output(id: string, outputType: OutputDoc['outputType'], extra: Partial<OutputDoc> = {}): OutputDoc {
  return { _id: id, type: 'output', name: id, outputType, createdAt: 'x', updatedAt: 'x', ...extra };
}

function production(id: string, o: Partial<ProductionDoc> = {}): ProductionDoc {
  return {
    _id: id, _rev: '1-x', type: 'production', name: id, status: 'inactive',
    sources: [
      { sourceId: 'src-a', mixerInput: 'video_in_0' },
      { sourceId: 'src-b', mixerInput: 'video_in_1' },
      { sourceId: 'src-a', mixerInput: 'video_in_2' },
      { sourceId: '__test1__', mixerInput: 'video_in_3' },
    ],
    outputAssignments: [],
    tally: { pgm: null, pvw: null },
    createdAt: 'x', updatedAt: 'x',
    ...o,
  } as unknown as ProductionDoc;
}

const inject = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: AUTH, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });
const assign = (payload: Record<string, unknown>, prod = 'prod-1') => inject('POST', `/api/v1/productions/${prod}/outputs`, payload);
const patchFeeds = (outputId: string, payload: unknown, prod = 'prod-1') =>
  inject('PATCH', `/api/v1/productions/${prod}/outputs/${outputId}`, payload);
const stored = (prod = 'prod-1') => productions.get(prod)!.outputAssignments;

beforeAll(async () => {
  const { buildServer } = await import('../server.js');
  app = await buildServer();
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  productions.clear();
  outputs.clear();
  sources.clear();
  dbDown = false;
  conflicts = 0;
  outputs.set('output-tams-1', output('output-tams-1', 'tams', { connectionId: 'stconn-T', tams: { segmentMs: 500 } }));
  outputs.set('output-tams-2', output('output-tams-2', 'tams', { connectionId: 'stconn-T' }));
  outputs.set('output-srt', output('output-srt', 'mpegtssrt', { url: 'srt://10.0.0.9:9000?mode=caller' }));
  outputs.set('output-rec', output('output-rec', 'recording'));
  productions.set('prod-1', production('prod-1'));
});

describe('POST /api/v1/productions/:id/outputs (spec §3.3)', () => {
  it('a tams output without feeds is stored with the defaults: program on, no sources', async () => {
    const res = await assign({ outputId: 'output-tams-1' });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ outputId: 'output-tams-1', feeds: { program: true, sources: [] }, _rev: '2-x' });
    expect(stored()).toEqual([{ outputId: 'output-tams-1', feeds: { program: true, sources: [] } }]);
  });

  it('a partial feeds is filled in; sources are de-duplicated in the given order', async () => {
    const res = await assign({ outputId: 'output-tams-1', feeds: { sources: ['src-b', 'src-a', 'src-b', '__test1__'] } });
    expect(res.statusCode).toBe(201);
    expect(res.json().feeds).toEqual({ program: true, sources: ['src-b', 'src-a', '__test1__'] });
    expect(stored()).toEqual([{ outputId: 'output-tams-1', feeds: { program: true, sources: ['src-b', 'src-a', '__test1__'] } }]);
  });

  it('a non-multi-feed output is stored as before, with no feeds', async () => {
    const res = await assign({ outputId: 'output-srt' });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ outputId: 'output-srt', _rev: '2-x' });
    expect(stored()).toEqual([{ outputId: 'output-srt' }]);
  });

  it('the virtual __whep__ output can still be assigned', async () => {
    expect((await assign({ outputId: '__whep__' })).statusCode).toBe(201);
  });

  it('refusals: unknown output 400, already assigned 409, feeds on another type 400, unknown source 400', async () => {
    const missing = await assign({ outputId: 'output-gone' });
    expect(missing.statusCode).toBe(400);
    expect(missing.json()).toEqual({ error: 'Output not found', statusCode: 400 });

    expect((await assign({ outputId: 'output-srt' })).statusCode).toBe(201);
    const again = await assign({ outputId: 'output-srt' });
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toBe('Output already assigned');

    const feedsOnSrt = await assign({ outputId: 'output-srt', feeds: { program: true } }, 'prod-1');
    expect(feedsOnSrt.statusCode).toBe(409); // already assigned wins (table order)
    productions.set('prod-2', production('prod-2'));
    const feedsOnSrt2 = await assign({ outputId: 'output-srt', feeds: { program: true } }, 'prod-2');
    expect(feedsOnSrt2.statusCode).toBe(400);
    expect(feedsOnSrt2.json().error).toBe('feeds is only valid on a tams or recording output');

    const unknownSource = await assign({ outputId: 'output-tams-1', feeds: { sources: ['src-a', 'src-x'] } });
    expect(unknownSource.statusCode).toBe(400);
    expect(unknownSource.json().error).toBe('feeds.sources: src-x is not assigned to this production');
    expect(stored()).toEqual([{ outputId: 'output-srt' }]);
  });

  it('AC4: a second tams output on one production is refused with 409', async () => {
    expect((await assign({ outputId: 'output-tams-1' })).statusCode).toBe(201);
    const second = await assign({ outputId: 'output-tams-2' });
    expect(second.statusCode).toBe(409);
    expect(second.json()).toEqual({ error: 'Only one TAMS output can be assigned to a production', statusCode: 409 });
    expect(stored()).toEqual([{ outputId: 'output-tams-1', feeds: { program: true, sources: [] } }]);
  });

  it('AC4 also holds against a tams assignment stored before feeds existed', async () => {
    productions.set('prod-1', production('prod-1', { outputAssignments: [{ outputId: 'output-tams-1' }] }));
    expect((await assign({ outputId: 'output-tams-2' })).statusCode).toBe(409);
  });

  it('a tams output may be assigned to several productions', async () => {
    productions.set('prod-2', production('prod-2'));
    expect((await assign({ outputId: 'output-tams-1' }, 'prod-1')).statusCode).toBe(201);
    expect((await assign({ outputId: 'output-tams-1' }, 'prod-2')).statusCode).toBe(201);
  });

  it('bounds: at most 64 sources, each 1 to 256 chars (400)', async () => {
    const many = Array.from({ length: 65 }, (_, i) => `src-${i}`);
    expect((await assign({ outputId: 'output-tams-1', feeds: { sources: many } })).statusCode).toBe(400);
    expect((await assign({ outputId: 'output-tams-1', feeds: { sources: [''] } })).statusCode).toBe(400);
    expect((await assign({ outputId: 'output-tams-1', feeds: { sources: ['x'.repeat(257)] } })).statusCode).toBe(400);
    expect((await assign({ outputId: 'output-tams-1', feeds: { program: 'yes' } })).statusCode).toBe(400);
  });

  it('404 for an unknown production; 503 when the database is down', async () => {
    expect((await assign({ outputId: 'output-tams-1' }, 'prod-x')).statusCode).toBe(404);
    dbDown = true;
    expect((await assign({ outputId: 'output-tams-1' })).statusCode).toBe(503);
  });

  it('a CouchDB conflict is retried on the fresh doc (read-modify-write)', async () => {
    conflicts = 1;
    const res = await assign({ outputId: 'output-tams-1', feeds: { sources: ['src-a'] } });
    expect(res.statusCode).toBe(201);
    expect(stored()).toEqual([{ outputId: 'output-tams-1', feeds: { program: true, sources: ['src-a'] } }]);
  });
});

describe('PATCH /api/v1/productions/:id/outputs/:outputId (spec §3.3)', () => {
  beforeEach(async () => {
    expect((await assign({ outputId: 'output-tams-1', feeds: { sources: ['src-a'] } })).statusCode).toBe(201);
  });

  it('an omitted field keeps the stored value; appliesFrom is now on an idle production', async () => {
    const res = await patchFeeds('output-tams-1', { feeds: { sources: ['src-b', 'src-a', 'src-b'] } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ outputId: 'output-tams-1', feeds: { program: true, sources: ['src-b', 'src-a'] }, appliesFrom: 'now' });
    const off = await patchFeeds('output-tams-1', { feeds: { program: false } });
    expect(off.json().feeds).toEqual({ program: false, sources: ['src-b', 'src-a'] });
    expect(stored()).toEqual([{ outputId: 'output-tams-1', feeds: { program: false, sources: ['src-b', 'src-a'] } }]);
  });

  it('appliesFrom is next-activation while the production is on air', async () => {
    productions.set('prod-1', { ...productions.get('prod-1')!, status: 'active' });
    const res = await patchFeeds('output-tams-1', { feeds: { sources: [] } });
    expect(res.statusCode).toBe(200);
    expect(res.json().appliesFrom).toBe('next-activation');
  });

  it('fills in the defaults for a tams assignment stored without feeds', async () => {
    productions.set('prod-1', production('prod-1', { outputAssignments: [{ outputId: 'output-tams-1' }] }));
    const res = await patchFeeds('output-tams-1', { feeds: { sources: ['src-b'] } });
    expect(res.json().feeds).toEqual({ program: true, sources: ['src-b'] });
  });

  it('refusals: unknown source 400, non-multi-feed output 400, bad body 400, not assigned 404, production 404', async () => {
    const unknown = await patchFeeds('output-tams-1', { feeds: { sources: ['src-x'] } });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json().error).toBe('feeds.sources: src-x is not assigned to this production');

    expect((await assign({ outputId: 'output-srt' })).statusCode).toBe(201);
    const srt = await patchFeeds('output-srt', { feeds: { program: true } });
    expect(srt.statusCode).toBe(400);
    expect(srt.json().error).toBe('feeds is only valid on a tams or recording output');

    expect((await patchFeeds('output-tams-1', {})).statusCode).toBe(400);
    const notAssigned = await patchFeeds('output-tams-2', { feeds: { program: true } });
    expect(notAssigned.statusCode).toBe(404);
    expect(notAssigned.json().error).toBe('Output assignment not found');
    expect((await patchFeeds('output-tams-1', { feeds: {} }, 'prod-x')).statusCode).toBe(404);
  });

  it('409 when the conflict retry budget is spent; 503 when the database is down', async () => {
    conflicts = 3;
    const res = await patchFeeds('output-tams-1', { feeds: { program: false } });
    expect(res.statusCode).toBe(409);
    conflicts = 0;
    dbDown = true;
    expect((await patchFeeds('output-tams-1', { feeds: { program: false } })).statusCode).toBe(503);
  });
});

describe('TAMS input limit on save (OL-89, issue #677)', () => {
  const cfg = config as { tamsMaxInputs: number };
  let saved: number;
  /** A production with `n` distinct sources on `n` pads. */
  const wide = (n: number) => production('prod-1', {
    sources: Array.from({ length: n }, (_, i) => ({ sourceId: `cam-${i}`, mixerInput: `video_in_${i}` })),
  });
  const cams = (n: number) => Array.from({ length: n }, (_, i) => `cam-${i}`);

  beforeEach(() => {
    saved = cfg.tamsMaxInputs;
    productions.set('prod-1', wide(10));
  });
  afterEach(() => {
    cfg.tamsMaxInputs = saved;
  });

  it('defaults to 8: 8 sources save, a 9th is refused (AC1)', async () => {
    expect(saved).toBe(8);
    expect((await assign({ outputId: 'output-tams-1', feeds: { sources: cams(8) } })).statusCode).toBe(201);
    const ninth = await patchFeeds('output-tams-1', { feeds: { sources: cams(9) } });
    expect(ninth.statusCode).toBe(409);
    expect(ninth.json()).toEqual({
      error: 'At most 8 inputs can be captured to TAMS per production',
      statusCode: 409,
      reason: 'tams-cap-reached',
    });
    expect(stored()).toEqual([{ outputId: 'output-tams-1', feeds: { program: true, sources: cams(8) } }]);
  });

  it('POST over the limit is refused with 409 and nothing is stored (AC2)', async () => {
    cfg.tamsMaxInputs = 2;
    const writes = prodDb.insert.mock.calls.length;
    const res = await assign({ outputId: 'output-tams-1', feeds: { sources: cams(3) } });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({
      error: 'At most 2 inputs can be captured to TAMS per production',
      statusCode: 409,
      reason: 'tams-cap-reached',
    });
    expect(stored()).toEqual([]);
    expect(prodDb.insert.mock.calls.length).toBe(writes);
  });

  it('duplicates are counted once (the stored, de-duplicated list is what counts)', async () => {
    cfg.tamsMaxInputs = 2;
    const res = await assign({ outputId: 'output-tams-1', feeds: { sources: ['cam-0', 'cam-1', 'cam-0'] } });
    expect(res.statusCode).toBe(201);
  });

  it('PATCH over the limit is refused with 409 and the stored assignment is unchanged (AC2)', async () => {
    cfg.tamsMaxInputs = 2;
    expect((await assign({ outputId: 'output-tams-1', feeds: { sources: cams(2) } })).statusCode).toBe(201);
    const res = await patchFeeds('output-tams-1', { feeds: { program: false, sources: cams(3) } });
    expect(res.statusCode).toBe(409);
    expect(res.json().reason).toBe('tams-cap-reached');
    expect(stored()).toEqual([{ outputId: 'output-tams-1', feeds: { program: true, sources: cams(2) } }]);
  });

  it('PATCH without sources on an assignment stored above the limit still saves', async () => {
    productions.set('prod-1', production('prod-1', {
      ...wide(10),
      outputAssignments: [{ outputId: 'output-tams-1', feeds: { program: true, sources: cams(5) } }],
    }));
    cfg.tamsMaxInputs = 2;
    const res = await patchFeeds('output-tams-1', { feeds: { program: false } });
    expect(res.statusCode).toBe(200);
    expect(res.json().feeds).toEqual({ program: false, sources: cams(5) });
    // Shrinking while still over the limit saves; within it saves too.
    expect((await patchFeeds('output-tams-1', { feeds: { sources: cams(4) } })).statusCode).toBe(200);
    expect((await patchFeeds('output-tams-1', { feeds: { sources: cams(2) } })).statusCode).toBe(200);
  });

  describe('PATCH sources on an assignment stored above the limit (5 stored, limit 2)', () => {
    beforeEach(() => {
      productions.set('prod-1', production('prod-1', {
        ...wide(10),
        outputAssignments: [{ outputId: 'output-tams-1', feeds: { program: true, sources: cams(5) } }],
      }));
      cfg.tamsMaxInputs = 2;
    });

    it('re-sending the stored list saves', async () => {
      const res = await patchFeeds('output-tams-1', { feeds: { sources: cams(5) } });
      expect(res.statusCode).toBe(200);
      expect(stored()).toEqual([{ outputId: 'output-tams-1', feeds: { program: true, sources: cams(5) } }]);
    });

    it('removing one source saves and is stored', async () => {
      const res = await patchFeeds('output-tams-1', { feeds: { sources: ['cam-0', 'cam-1', 'cam-3', 'cam-4'] } });
      expect(res.statusCode).toBe(200);
      expect(stored()).toEqual([
        { outputId: 'output-tams-1', feeds: { program: true, sources: ['cam-0', 'cam-1', 'cam-3', 'cam-4'] } },
      ]);
    });

    it('swapping one source for a new one while still over the limit is refused and nothing changes', async () => {
      const res = await patchFeeds('output-tams-1', { feeds: { sources: ['cam-0', 'cam-1', 'cam-2', 'cam-3', 'cam-5'] } });
      expect(res.statusCode).toBe(409);
      expect(res.json().reason).toBe('tams-cap-reached');
      expect(stored()).toEqual([{ outputId: 'output-tams-1', feeds: { program: true, sources: cams(5) } }]);
    });

    it('with TAMS_MAX_INPUTS = 0, removing a source saves and adding one is refused as turned off', async () => {
      cfg.tamsMaxInputs = 0;
      expect((await patchFeeds('output-tams-1', { feeds: { sources: cams(4) } })).statusCode).toBe(200);
      const added = await patchFeeds('output-tams-1', { feeds: { sources: [...cams(4), 'cam-9'] } });
      expect(added.statusCode).toBe(409);
      expect(added.json().error).toBe('Capturing inputs to TAMS is turned off on this instance');
    });
  });

  it('TAMS_MAX_INPUTS = 0: program-only assignments save, any source is refused as turned off (AC4)', async () => {
    cfg.tamsMaxInputs = 0;
    const one = await assign({ outputId: 'output-tams-1', feeds: { sources: ['cam-0'] } });
    expect(one.statusCode).toBe(409);
    expect(one.json()).toEqual({
      error: 'Capturing inputs to TAMS is turned off on this instance',
      statusCode: 409,
      reason: 'tams-cap-reached',
    });
    expect((await assign({ outputId: 'output-tams-1' })).statusCode).toBe(201);
    expect((await patchFeeds('output-tams-1', { feeds: { program: false } })).statusCode).toBe(200);
    expect((await patchFeeds('output-tams-1', { feeds: { sources: [] } })).statusCode).toBe(200);
  });

  it('a recording output is not subject to the TAMS limit', async () => {
    cfg.tamsMaxInputs = 0;
    expect((await assign({ outputId: 'output-rec', feeds: { program: false } })).statusCode).toBe(201);
  });
});

describe('pruning feeds.sources in the same write (spec §3.3)', () => {
  beforeEach(async () => {
    const res = await assign({ outputId: 'output-tams-1', feeds: { sources: ['src-a', 'src-b', '__test1__'] } });
    expect(res.statusCode).toBe(201);
  });
  const chosen = () => (stored()!.find((a) => a.outputId === 'output-tams-1')!.feeds as OutputFeeds).sources;

  it('replacing a pad: the old source leaves feeds when it is on no other pad; the new one starts unticked', async () => {
    const inserts = prodDb.insert.mock.calls.length;
    const res = await inject('POST', '/api/v1/productions/prod-1/sources', { sourceId: 'src-c', mixerInput: 'video_in_1' });
    expect(res.statusCode).toBe(201);
    expect(prodDb.insert.mock.calls.length).toBe(inserts + 1);
    expect(chosen()).toEqual(['src-a', '__test1__']);
  });

  it('replacing one of two pads of a source keeps it chosen', async () => {
    await inject('POST', '/api/v1/productions/prod-1/sources', { sourceId: 'src-c', mixerInput: 'video_in_0' });
    expect(chosen()).toEqual(['src-a', 'src-b', '__test1__']);
    await inject('POST', '/api/v1/productions/prod-1/sources', { sourceId: 'src-c', mixerInput: 'video_in_2' });
    expect(chosen()).toEqual(['src-b', '__test1__']);
  });

  it('removing a pad prunes a source that is on no other pad', async () => {
    expect((await inject('DELETE', '/api/v1/productions/prod-1/sources/video_in_0')).statusCode).toBe(204);
    expect(chosen()).toEqual(['src-a', 'src-b', '__test1__']);
    expect((await inject('DELETE', '/api/v1/productions/prod-1/sources/video_in_3')).statusCode).toBe(204);
    expect(chosen()).toEqual(['src-a', 'src-b']);
  });

  it('deleting a source document prunes it from every idle production', async () => {
    sources.set('src-b', { _id: 'src-b', _rev: '1-x', type: 'source', name: 'Cam B', streamType: 'srt', address: 'srt://10.0.0.2:9000', status: 'active', createdAt: 'x', updatedAt: 'x' } as unknown as SourceDoc);
    const res = await inject('DELETE', '/api/v1/sources/src-b');
    expect(res.statusCode).toBe(204);
    expect(productions.get('prod-1')!.sources.map((s) => s.sourceId)).not.toContain('src-b');
    expect(chosen()).toEqual(['src-a', '__test1__']);
    expect(productions.get('prod-1')!.deletionWarnings).toEqual([{ type: 'source', name: 'Cam B' }]);
  });
});

describe('program-only flag on a recording assignment (OL-86, issue #671)', () => {
  it('without feeds: stored with no feeds (program on), the response says program: true', async () => {
    const res = await assign({ outputId: 'output-rec' });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ outputId: 'output-rec', feeds: { program: true }, _rev: '2-x' });
    expect(stored()).toEqual([{ outputId: 'output-rec' }]);
  });

  it('feeds.program: true is not stored (absent = on); false is stored as { program: false }', async () => {
    expect((await assign({ outputId: 'output-rec', feeds: { program: true } })).statusCode).toBe(201);
    expect(stored()).toEqual([{ outputId: 'output-rec' }]);

    productions.set('prod-2', production('prod-2'));
    const off = await assign({ outputId: 'output-rec', feeds: { program: false } }, 'prod-2');
    expect(off.statusCode).toBe(201);
    expect(off.json().feeds).toEqual({ program: false });
    expect(stored('prod-2')).toEqual([{ outputId: 'output-rec', feeds: { program: false } }]);
  });

  it("refuses feeds.sources with 400 (use the source's record), on POST and PATCH", async () => {
    const post = await assign({ outputId: 'output-rec', feeds: { program: false, sources: ['src-a'] } });
    expect(post.statusCode).toBe(400);
    expect(post.json().error).toBe("feeds.sources is not valid on a recording output: use the source's record setting to record an input");
    expect((await assign({ outputId: 'output-rec', feeds: { sources: [] } })).statusCode).toBe(400);
    expect(stored()).toEqual([]);

    expect((await assign({ outputId: 'output-rec' })).statusCode).toBe(201);
    const patch = await patchFeeds('output-rec', { feeds: { sources: ['src-a'] } });
    expect(patch.statusCode).toBe(400);
    expect(patch.json().error).toContain("use the source's record");
    expect(stored()).toEqual([{ outputId: 'output-rec' }]);
  });

  it('PATCH switches program off and back on; on removes the stored flag', async () => {
    expect((await assign({ outputId: 'output-rec' })).statusCode).toBe(201);
    const off = await patchFeeds('output-rec', { feeds: { program: false } });
    expect(off.statusCode).toBe(200);
    expect(off.json()).toEqual({ outputId: 'output-rec', feeds: { program: false }, appliesFrom: 'now' });
    expect(stored()).toEqual([{ outputId: 'output-rec', feeds: { program: false } }]);

    const keep = await patchFeeds('output-rec', { feeds: {} });
    expect(keep.json().feeds).toEqual({ program: false });

    const on = await patchFeeds('output-rec', { feeds: { program: true } });
    expect(on.json()).toEqual({ outputId: 'output-rec', feeds: { program: true }, appliesFrom: 'now' });
    expect(stored()).toEqual([{ outputId: 'output-rec' }]);
  });

  it('PATCH on a live production applies from the next activation', async () => {
    productions.set('prod-1', production('prod-1', { status: 'active', outputAssignments: [{ outputId: 'output-rec' }] }));
    const res = await patchFeeds('output-rec', { feeds: { program: false } });
    expect(res.json()).toEqual({ outputId: 'output-rec', feeds: { program: false }, appliesFrom: 'next-activation' });
  });

  it("a recording's flag is not taken for a tams assignment (one-TAMS check, tams-status, pruning)", async () => {
    // Recording with program off first: a tams output may still be assigned.
    expect((await assign({ outputId: 'output-rec', feeds: { program: false } })).statusCode).toBe(201);
    expect((await assign({ outputId: 'output-tams-1', feeds: { sources: ['src-b'] } })).statusCode).toBe(201);
    expect(stored()).toEqual([
      { outputId: 'output-rec', feeds: { program: false } },
      { outputId: 'output-tams-1', feeds: { program: true, sources: ['src-b'] } },
    ]);

    const status = (await inject('GET', '/api/v1/productions/prod-1/tams-status')).json();
    expect(status.outputId).toBe('output-tams-1');
    expect(status.feeds).toEqual({ program: true, sources: ['src-b'] });

    // Removing src-b from its pad prunes the tams feeds and leaves the recording's flag alone.
    expect((await inject('DELETE', '/api/v1/productions/prod-1/sources/video_in_1')).statusCode).toBe(204);
    expect(stored()).toEqual([
      { outputId: 'output-rec', feeds: { program: false } },
      { outputId: 'output-tams-1', feeds: { program: true, sources: [] } },
    ]);
  });
});

describe('activation guard for shared outputs (spec §3.3, OQ11)', () => {
  it('two productions may run with the same tams output; a shared SRT output is still refused', async () => {
    productions.set('prod-live', production('prod-live', {
      status: 'active', outputAssignments: [{ outputId: 'output-tams-1', feeds: { program: true, sources: [] } }, { outputId: 'output-srt' }],
    }));
    productions.set('prod-1', production('prod-1', { outputAssignments: [{ outputId: 'output-tams-1', feeds: { program: true, sources: [] } }] }));
    const ok = await inject('POST', '/api/v1/productions/prod-1/activate');
    expect(ok.statusCode).toBe(200);
    expect(ok.json().status).toBe('activating');

    productions.set('prod-2', production('prod-2', { outputAssignments: [{ outputId: 'output-tams-1', feeds: { program: true, sources: [] } }, { outputId: 'output-srt' }] }));
    const refused = await inject('POST', '/api/v1/productions/prod-2/activate');
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toBe('Output "output-srt" is already active in production "prod-live"');
  });
});

describe('GET /api/v1/productions/:id/tams-status (spec §3.4)', () => {
  it('no tams output assigned: outputId, feeds and settings are null, status off', async () => {
    const res = await inject('GET', '/api/v1/productions/prod-1/tams-status');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      outputId: null,
      feeds: null,
      settings: null,
      defaults: { segmentMs: 500, retentionS: 0, videoBitrateKbps: 4000, maxInputs: 8 },
      expectedDelayMs: { low: 1500, high: 2200 },
      capability: { state: 'ok', reason: null },
      status: { state: 'off', reason: null, segmentMs: null, connectionId: null, outputId: null, flows: [] },
    });
  });

  it('with a tams output: its effective settings, the feeds and the status of the run', async () => {
    productions.set('prod-1', production('prod-1', {
      status: 'active',
      stromFlowId: 'flow-1',
      outputAssignments: [{ outputId: 'output-srt' }, { outputId: 'output-tams-1', feeds: { program: true, sources: ['src-b'] } }],
      tamsCaptureRun: {
        outputId: 'output-tams-1', connectionId: 'stconn-T', segmentMs: 500, credential: 'pushed',
        flows: [{ role: 'pgm', sourceId: null, mixerInput: null, tamsKey: 'prod-1/pgm', label: 'prod-1 – PGM', blockId: 'b-tams-pgm-x' }],
      },
    }));
    const body = (await inject('GET', '/api/v1/productions/prod-1/tams-status')).json();
    expect(body).toMatchObject({
      outputId: 'output-tams-1',
      feeds: { program: true, sources: ['src-b'] },
      settings: { segmentMs: 500, retentionS: 0, container: 'mpegts', videoBitrateKbps: 4000, connectionId: 'stconn-T' },
      expectedDelayMs: { low: 1500, high: 2200 },
      status: { state: 'degraded', segmentMs: 500, connectionId: 'stconn-T', outputId: 'output-tams-1' },
    });
    expect(body.status.flows).toEqual([expect.objectContaining({ role: 'pgm', tamsKey: 'prod-1/pgm', state: 'starting' })]);
    expect(JSON.stringify(body)).not.toContain('blockId');
  });

  it('active with capture asked for and nothing built: unavailable with the warning reason and the connection', async () => {
    productions.set('prod-1', production('prod-1', {
      status: 'active',
      outputAssignments: [{ outputId: 'output-tams-1' }],
      activationWarnings: [{ type: 'tams-capture-unavailable', reason: 'connection-missing', message: 'x' }],
    }));
    const body = (await inject('GET', '/api/v1/productions/prod-1/tams-status')).json();
    expect(body.feeds).toEqual({ program: true, sources: [] });
    expect(body.status).toEqual({ state: 'unavailable', reason: 'connection-missing', segmentMs: null, connectionId: 'stconn-T', outputId: 'output-tams-1', flows: [] });
  });

  it('404 for an unknown production; 503 when the database is down', async () => {
    expect((await inject('GET', '/api/v1/productions/prod-x/tams-status')).statusCode).toBe(404);
    dbDown = true;
    expect((await inject('GET', '/api/v1/productions/prod-1/tams-status')).statusCode).toBe(503);
  });
});
