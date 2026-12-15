/**
 * Output type `tams` (OL-82 ticket 2, issue #660, `docs/specs/tams-storage-output.md`
 * §3.2, AC2/AC5): create/patch/delete rules, the view (`tamsEffective`,
 * `expectedDelayMs`) and `GET /api/v1/outputs/tams-defaults`. CouchDB and the
 * Strom capability cache are mocked.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { OutputDoc, ProductionDoc, S3StorageConnectionDoc, StorageConnectionDoc, TamsStorageConnectionDoc } from '../db/types.js';
import { config } from '../config.js';

const TEST_BEARER = 'test-secret-key';
process.env['API_KEY'] = TEST_BEARER;

const outputs = new Map<string, OutputDoc>();
const connections = new Map<string, StorageConnectionDoc>();
let productions: ProductionDoc[] = [];
let connectionsDown = false;
let outputsWriteDown = false;

const outputsDb = {
  get: vi.fn(async (id: string) => {
    const doc = outputs.get(id);
    if (!doc) throw Object.assign(new Error('not_found'), { statusCode: 404 });
    return doc;
  }),
  insert: vi.fn(async (doc: OutputDoc) => {
    if (outputsWriteDown) throw Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' });
    outputs.set(doc._id, doc);
    return { ok: true, id: doc._id, rev: '2-x' };
  }),
  find: vi.fn(async () => ({ docs: Array.from(outputs.values()) })),
  destroy: vi.fn(async (id: string) => {
    outputs.delete(id);
    return { ok: true };
  }),
};

const prodDb = {
  get: vi.fn(async (id: string) => {
    const doc = productions.find((p) => p._id === id);
    if (!doc) throw Object.assign(new Error('not_found'), { statusCode: 404 });
    return doc;
  }),
  insert: vi.fn(async (doc: ProductionDoc) => {
    productions = productions.map((p) => (p._id === doc._id ? doc : p));
    return { ok: true, id: doc._id, rev: '2-x' };
  }),
  find: vi.fn(async () => ({ docs: productions })),
  findTrusted: vi.fn(async () => ({ docs: productions.filter((p) => p.status === 'active') })),
};

vi.mock('../db/index.js', () => ({
  getOutputsDb: () => outputsDb,
  getStorageConnectionsDb: () => ({
    get: vi.fn(async (id: string) => {
      if (connectionsDown) throw Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' });
      const doc = connections.get(id);
      if (!doc) throw Object.assign(new Error('not_found'), { statusCode: 404 });
      return doc;
    }),
  }),
  getDb: () => prodDb,
  getSourcesDb: () => ({ get: vi.fn(), insert: vi.fn(), find: vi.fn(async () => ({ docs: [] })), findTrusted: vi.fn(async () => ({ docs: [] })), destroy: vi.fn() }),
  getGatewaysDb: () => ({ get: vi.fn(), insert: vi.fn(), find: vi.fn(), destroy: vi.fn() }),
  connectDb: vi.fn().mockResolvedValue(undefined),
  isDbReady: vi.fn().mockResolvedValue(true),
  isDbConnected: vi.fn().mockReturnValue(true),
}));

vi.mock('../ws/controller.js', () => ({
  default: async () => {}, clearAudioState: vi.fn(), clearPipState: vi.fn(), clearFxState: vi.fn(),
}));

const capability = vi.hoisted(() => ({ value: { state: 'ok', reason: null } as { state: string; reason: string | null } }));
vi.mock('../services/strom-tams-capability.js', () => ({
  getTamsCapability: vi.fn(async () => capability.value),
  resetTamsCapabilityCache: vi.fn(),
  TAMS_CAPABILITY_MISSING_REASON: 'missing',
}));

const AUTH = { authorization: `Bearer ${TEST_BEARER}` };
let app: FastifyInstance;

function s3Connection(id: string): S3StorageConnectionDoc {
  return {
    _id: id, type: 'storage-connection', name: id, endpoint: 's3.example.com', useSsl: true,
    region: 'eu-west-1', accessKey: 'AK', secretKeyEnc: 'encv1:zzz', defaultBucket: 'vod',
    role: 'recording', createdAt: 'x', updatedAt: 'x',
  };
}

function tamsConnection(id: string): TamsStorageConnectionDoc {
  return {
    _id: id, type: 'storage-connection', kind: 'tams', name: id, gatewayUrl: 'https://tams.example.com',
    authMode: 'static', modeOverridden: false, tokenEnc: 'encv1:secret-token-ciphertext', createdAt: 'x', updatedAt: 'x',
  };
}

function tamsOutput(id: string, tams: OutputDoc['tams'] = {}): OutputDoc {
  return {
    _id: id, _rev: '1-x', type: 'output', name: id, outputType: 'tams', connectionId: 'stconn-T',
    tams, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
  };
}

function production(id: string, status: ProductionDoc['status'], outputIds: string[]): ProductionDoc {
  return {
    _id: id, _rev: '1-x', type: 'production', name: id, status, sources: [],
    outputAssignments: outputIds.map((outputId) => ({ outputId })),
    stromFlowId: status === 'active' ? 'flow-1' : undefined,
    createdAt: 'x', updatedAt: 'x',
  } as unknown as ProductionDoc;
}

async function create(payload: Record<string, unknown>) {
  return app.inject({ method: 'POST', url: '/api/v1/outputs', headers: AUTH, payload });
}

async function patch(id: string, payload: Record<string, unknown>) {
  return app.inject({ method: 'PATCH', url: `/api/v1/outputs/${id}`, headers: AUTH, payload });
}

/** The messages of a 400, whether a zod refinement or a handler refusal. */
function messages(res: { json: () => { error?: string; issues?: Array<{ message: string }> } }): string[] {
  const body = res.json();
  return [body.error ?? '', ...(body.issues ?? []).map((i) => i.message)];
}

const DEFAULTS = {
  segmentMs: config.tamsSegmentMs,
  retentionS: config.tamsRetentionS,
};

beforeAll(async () => {
  const { buildServer } = await import('../server.js');
  app = await buildServer();
});

beforeEach(() => {
  outputs.clear();
  connections.clear();
  productions = [];
  connectionsDown = false;
  outputsWriteDown = false;
  capability.value = { state: 'ok', reason: null };
  outputsDb.insert.mockClear();
  outputsDb.get.mockClear();
  connections.set('stconn-T', tamsConnection('stconn-T'));
  connections.set('stconn-T2', tamsConnection('stconn-T2'));
  connections.set('stconn-S', s3Connection('stconn-S'));
});

describe('POST /api/v1/outputs (tams)', () => {
  it('creates a tams output and returns the view field by field', async () => {
    const res = await create({
      name: 'Replay 1 s', outputType: 'tams', connectionId: 'stconn-T',
      tams: { segmentMs: 1000, retentionS: 14400 },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(Object.keys(body).sort()).toEqual(
      ['connectionId', 'createdAt', 'expectedDelayMs', 'id', 'name', 'outputType', 'tams', 'tamsEffective', 'updatedAt'],
    );
    expect(body).toMatchObject({
      name: 'Replay 1 s', outputType: 'tams', connectionId: 'stconn-T',
      tams: { segmentMs: 1000, retentionS: 14400 },
      tamsEffective: { segmentMs: 1000, retentionS: 14400 },
      // ADR-015 budget: S=1000, M=clamp(1400, 800, 3000)=1400 → low 2500, high 3700.
      expectedDelayMs: { low: 2500, high: 3700 },
    });
    expect(body.id).toMatch(/^output-/);
    const stored = outputs.get(body.id)!;
    expect(stored.tams).toEqual({ segmentMs: 1000, retentionS: 14400 });
    expect(stored.url).toBeUndefined();
    expect(stored.rtmp).toBeUndefined();
    // The connection's token never reaches an output response.
    expect(res.body).not.toContain('encv1:');
    expect(res.body).not.toContain('tokenEnc');
  });

  it('stores no settings when tams is omitted and fills the instance defaults in tamsEffective', async () => {
    const res = await create({ name: 'Replay', outputType: 'tams', connectionId: 'stconn-T' });
    expect(res.statusCode).toBe(201);
    expect(res.json().tams).toEqual({});
    expect(res.json().tamsEffective).toEqual(DEFAULTS);
    expect(outputs.get(res.json().id)!.tams).toEqual({});
  });

  it('accepts a partial settings object and retentionS 0', async () => {
    const res = await create({ name: 'R', outputType: 'tams', connectionId: 'stconn-T', tams: { retentionS: 0 } });
    expect(res.statusCode).toBe(201);
    expect(res.json().tams).toEqual({ retentionS: 0 });
    expect(res.json().tamsEffective).toEqual({ ...DEFAULTS, retentionS: 0 });
    expect(res.json()).not.toHaveProperty('warnings');
  });

  // OL-93 (issue #683): container and videoBitrateKbps are no longer settings.
  // For one release any value is accepted, never stored, and named in `warnings`.
  it.each([
    [{ container: 'mp4', videoBitrateKbps: 8000 }, ['container', 'videoBitrateKbps']],
    [{ container: 'mkv' }, ['container']],
    [{ videoBitrateKbps: 499 }, ['videoBitrateKbps']],
    [{ videoBitrateKbps: null }, ['videoBitrateKbps']],
  ])('accepts and ignores the removed settings %j, with a warning each (OL-93)', async (removed, keys) => {
    const res = await create({ name: 'R', outputType: 'tams', connectionId: 'stconn-T', tams: { segmentMs: 1000, ...removed } });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.tams).toEqual({ segmentMs: 1000 });
    expect(body.tamsEffective).toEqual({ ...DEFAULTS, segmentMs: 1000 });
    expect(body.warnings).toEqual(keys.map((k) => `tams.${k} is no longer a setting and was ignored`));
    expect(outputs.get(body.id)!.tams).toEqual({ segmentMs: 1000 });
  });

  it('computes expectedDelayMs at both clamp edges', async () => {
    const low = await create({ name: 'L', outputType: 'tams', connectionId: 'stconn-T', tams: { segmentMs: 200 } });
    // M = clamp(600, 800, 3000) = 800 → low 200+100+800, high 400+300+800.
    expect(low.json().expectedDelayMs).toEqual({ low: 1100, high: 1500 });
    const high = await create({ name: 'H', outputType: 'tams', connectionId: 'stconn-T', tams: { segmentMs: 10_000 } });
    // M = clamp(10400, 800, 3000) = 3000.
    expect(high.json().expectedDelayMs).toEqual({ low: 13_100, high: 23_300 });
  });

  it('400s without a connectionId', async () => {
    const res = await create({ name: 'R', outputType: 'tams' });
    expect(res.statusCode).toBe(400);
    expect(messages(res)).toContain('connectionId is required on a tams output');
    expect(outputsDb.insert).not.toHaveBeenCalled();
  });

  it('400s for an s3 connection and for the reserved default connection (AC5)', async () => {
    for (const connectionId of ['stconn-S', 'default']) {
      const res = await create({ name: 'R', outputType: 'tams', connectionId });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('A tams output needs a tams storage connection');
    }
    expect(outputsDb.insert).not.toHaveBeenCalled();
  });

  it('400s for an unknown connection', async () => {
    const res = await create({ name: 'R', outputType: 'tams', connectionId: 'stconn-nope' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('Storage connection not found');
  });

  it.each([
    [{ segmentMs: 199 }],
    [{ segmentMs: 10_001 }],
    [{ segmentMs: 1000.5 }],
    [{ retentionS: 29 }],
    [{ retentionS: 2_592_001 }],
    [{ retentionS: -1 }],
    [{ unknownKey: 1 }],
  ])('400s for out-of-range or unknown settings %j (AC2)', async (tams) => {
    const res = await create({ name: 'R', outputType: 'tams', connectionId: 'stconn-T', tams });
    expect(res.statusCode).toBe(400);
    expect(outputsDb.insert).not.toHaveBeenCalled();
  });

  it('400s for url or rtmp on a tams output', async () => {
    const withUrl = await create({ name: 'R', outputType: 'tams', connectionId: 'stconn-T', url: 'srt://:9000' });
    expect(withUrl.statusCode).toBe(400);
    expect(messages(withUrl)).toContain('url is not valid on a tams output');
    const withRtmp = await create({ name: 'R', outputType: 'tams', connectionId: 'stconn-T', rtmp: { platform: 'custom' } });
    expect(withRtmp.statusCode).toBe(400);
    expect(messages(withRtmp)).toContain('rtmp is only valid on an rtmp output');
    expect(outputsDb.insert).not.toHaveBeenCalled();
  });

  it('400s for a tams object on another output type', async () => {
    const res = await create({ name: 'W', outputType: 'whep', tams: { segmentMs: 1000 } });
    expect(res.statusCode).toBe(400);
    expect(messages(res)).toContain('tams is only valid on a tams output');
  });

  it('names both types when connectionId is sent on another output type', async () => {
    const res = await create({ name: 'W', outputType: 'whep', connectionId: 'stconn-T' });
    expect(res.statusCode).toBe(400);
    expect(messages(res)).toContain('connectionId is only valid on a recording or tams output');
  });

  it('503s when the connection cannot be read, and when the insert fails', async () => {
    connectionsDown = true;
    const read = await create({ name: 'R', outputType: 'tams', connectionId: 'stconn-T' });
    expect(read.statusCode).toBe(503);
    connectionsDown = false;
    outputsWriteDown = true;
    const write = await create({ name: 'R', outputType: 'tams', connectionId: 'stconn-T' });
    expect(write.statusCode).toBe(503);
  });
});

describe('GET /api/v1/outputs (tams)', () => {
  it('lists a tams output with the view and no status, url or rtmp, even while assigned to an active production', async () => {
    outputs.set('output-t', tamsOutput('output-t', { segmentMs: 500 }));
    productions = [production('prod-a', 'active', ['output-t'])];
    const res = await app.inject({ method: 'GET', url: '/api/v1/outputs', headers: AUTH });
    expect(res.statusCode).toBe(200);
    const [item] = res.json();
    expect(item).toMatchObject({ id: 'output-t', outputType: 'tams', tams: { segmentMs: 500 }, tamsEffective: { ...DEFAULTS, segmentMs: 500 } });
    expect(item).not.toHaveProperty('status');
    expect(item).not.toHaveProperty('url');
    expect(item).not.toHaveProperty('rtmp');
  });

  it('reads one tams output by id', async () => {
    outputs.set('output-t', tamsOutput('output-t'));
    const res = await app.inject({ method: 'GET', url: '/api/v1/outputs/output-t', headers: AUTH });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: 'output-t', tams: {}, tamsEffective: DEFAULTS });
  });

  it('does not carry a stray stored field into the view', async () => {
    outputs.set('output-t', { ...tamsOutput('output-t', { segmentMs: 500, extra: 'x' } as OutputDoc['tams']), url: 'srt://:1' });
    const res = await app.inject({ method: 'GET', url: '/api/v1/outputs/output-t', headers: AUTH });
    expect(res.json().tams).toEqual({ segmentMs: 500 });
    expect(res.json()).not.toHaveProperty('url');
  });
});

describe('PATCH /api/v1/outputs/:id (tams)', () => {
  it('sets, keeps and clears settings field by field; appliesFrom is now when no production is on air', async () => {
    outputs.set('output-t', tamsOutput('output-t', { segmentMs: 500, retentionS: 3600 }));
    const res = await patch('output-t', { name: 'Renamed', tams: { segmentMs: 2000, retentionS: null } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      name: 'Renamed',
      tams: { segmentMs: 2000 },
      tamsEffective: { ...DEFAULTS, segmentMs: 2000 },
      appliesFrom: 'now',
    });
    expect(res.json()).not.toHaveProperty('warnings');
    expect(outputs.get('output-t')!.tams).toEqual({ segmentMs: 2000 });
    expect(outputs.get('output-t')!.outputType).toBe('tams');
  });

  it('drops a pre-OL-93 stored container and bitrate: ignored on read, gone after the next save', async () => {
    const legacy = { segmentMs: 500, container: 'mp4', videoBitrateKbps: 8000 } as OutputDoc['tams'];
    outputs.set('output-t', tamsOutput('output-t', legacy));
    const read = await app.inject({ method: 'GET', url: '/api/v1/outputs/output-t', headers: AUTH });
    expect(read.json().tams).toEqual({ segmentMs: 500 });
    expect(read.json().tamsEffective).toEqual({ ...DEFAULTS, segmentMs: 500 });
    const res = await patch('output-t', { name: 'Renamed' });
    expect(res.statusCode).toBe(200);
    expect(outputs.get('output-t')!.tams).toEqual({ segmentMs: 500 });
  });

  it('accepts and ignores the removed settings, null included, with warnings (OL-93)', async () => {
    outputs.set('output-t', tamsOutput('output-t', { segmentMs: 500 }));
    const res = await patch('output-t', { tams: { container: null, videoBitrateKbps: 6000, retentionS: 60 } });
    expect(res.statusCode).toBe(200);
    expect(res.json().tams).toEqual({ segmentMs: 500, retentionS: 60 });
    expect(res.json().warnings).toEqual([
      'tams.container is no longer a setting and was ignored',
      'tams.videoBitrateKbps is no longer a setting and was ignored',
    ]);
    expect(outputs.get('output-t')!.tams).toEqual({ segmentMs: 500, retentionS: 60 });
  });

  it('accepts an edit while an active production uses it, with appliesFrom next-activation', async () => {
    outputs.set('output-t', tamsOutput('output-t'));
    productions = [production('prod-a', 'active', ['output-t'])];
    const res = await patch('output-t', { tams: { segmentMs: 1500 } });
    expect(res.statusCode).toBe(200);
    expect(res.json().appliesFrom).toBe('next-activation');
    expect(outputs.get('output-t')!.tams).toEqual({ segmentMs: 1500 });
  });

  it('is now when only an idle production has it assigned', async () => {
    outputs.set('output-t', tamsOutput('output-t'));
    productions = [production('prod-a', 'inactive', ['output-t'])];
    expect((await patch('output-t', { name: 'x' })).json().appliesFrom).toBe('now');
  });

  it('re-points connectionId to another tams connection and refuses an s3 one', async () => {
    outputs.set('output-t', tamsOutput('output-t'));
    const ok = await patch('output-t', { connectionId: 'stconn-T2' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().connectionId).toBe('stconn-T2');
    const bad = await patch('output-t', { connectionId: 'stconn-S' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe('A tams output needs a tams storage connection');
    const missing = await patch('output-t', { connectionId: 'stconn-nope' });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error).toBe('Storage connection not found');
    expect(outputs.get('output-t')!.connectionId).toBe('stconn-T2');
  });

  it('400s for out-of-range settings, url and rtmp', async () => {
    outputs.set('output-t', tamsOutput('output-t'));
    expect((await patch('output-t', { tams: { segmentMs: 50 } })).statusCode).toBe(400);
    expect((await patch('output-t', { tams: { retentionS: 10 } })).statusCode).toBe(400);
    const url = await patch('output-t', { url: 'srt://:9000' });
    expect(url.statusCode).toBe(400);
    expect(url.json().error).toBe('url is not valid on a tams output');
    const rtmp = await patch('output-t', { rtmp: { platform: 'custom' } });
    expect(rtmp.statusCode).toBe(400);
    expect(outputsDb.insert).not.toHaveBeenCalled();
  });

  it('400s for tams on another output type and names both types for connectionId', async () => {
    outputs.set('output-w', { _id: 'output-w', type: 'output', name: 'W', outputType: 'whep', createdAt: 'x', updatedAt: 'x' });
    const tams = await patch('output-w', { tams: { segmentMs: 1000 } });
    expect(tams.statusCode).toBe(400);
    expect(tams.json().error).toBe('tams is only valid on a tams output');
    const conn = await patch('output-w', { connectionId: 'stconn-T' });
    expect(conn.statusCode).toBe(400);
    expect(conn.json().error).toBe('connectionId is only valid on a recording or tams output');
  });

  it('refuses a tams connection on a recording output (AC5)', async () => {
    outputs.set('output-r', { _id: 'output-r', type: 'output', name: 'R', outputType: 'recording', connectionId: 'stconn-S', createdAt: 'x', updatedAt: 'x' });
    const res = await patch('output-r', { connectionId: 'stconn-T' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('a recording needs an s3 connection');
  });

  it('503s when the write fails', async () => {
    outputs.set('output-t', tamsOutput('output-t'));
    outputsWriteDown = true;
    expect((await patch('output-t', { name: 'x' })).statusCode).toBe(503);
  });

  it('404s for an unknown output', async () => {
    expect((await patch('output-nope', { tams: { segmentMs: 1000 } })).statusCode).toBe(404);
  });
});

describe('DELETE /api/v1/outputs/:id (tams)', () => {
  it('409s while an active production uses it', async () => {
    outputs.set('output-t', tamsOutput('output-t'));
    productions = [production('prod-a', 'active', ['output-t'])];
    const res = await app.inject({ method: 'DELETE', url: '/api/v1/outputs/output-t', headers: AUTH });
    expect(res.statusCode).toBe(409);
    expect(outputs.has('output-t')).toBe(true);
  });

  it('deletes it and removes the assignment from an idle production', async () => {
    outputs.set('output-t', tamsOutput('output-t'));
    productions = [production('prod-a', 'inactive', ['output-t'])];
    const res = await app.inject({ method: 'DELETE', url: '/api/v1/outputs/output-t', headers: AUTH });
    expect(res.statusCode).toBe(204);
    expect(outputs.has('output-t')).toBe(false);
    expect(productions[0].outputAssignments).toEqual([]);
  });
});

describe('GET /api/v1/outputs/tams-defaults', () => {
  it('returns the instance defaults, the ranges and the capability', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/outputs/tams-defaults', headers: AUTH });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      defaults: { ...DEFAULTS, maxInputs: config.tamsMaxInputs },
      ranges: { segmentMs: [200, 10_000], retentionS: [30, 2_592_000] },
      capability: { state: 'ok' },
    });
    // A static route: never resolved as an output id.
    expect(outputsDb.get).not.toHaveBeenCalled();
  });

  it('carries the reason when Strom cannot capture', async () => {
    capability.value = { state: 'missing', reason: 'no TAMS Output' };
    const res = await app.inject({ method: 'GET', url: '/api/v1/outputs/tams-defaults', headers: AUTH });
    expect(res.json().capability).toEqual({ state: 'missing', reason: 'no TAMS Output' });
  });
});
