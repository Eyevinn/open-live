/**
 * OL-82 ticket 1 (issue #659, `docs/specs/tams-storage-output.md` §3.1, §4.1,
 * §9.1, §13): storage connections of `kind: 'tams'`.
 *
 * Covers the security-engineer's requirements for the static token: it never
 * appears (nor `tokenEnc` / an `encv1:` value) in a create / list / `?kind=` /
 * read / patch / `/test` response, a config export or a log line (a forced DB
 * write failure included); an `encv1:` token is refused; per-kind field
 * refusals; the OL-81 token rules on PATCH (origin change, osc switch,
 * `token: null`); `/test` keeps the OL-81 probe properties (no redirect
 * following, no bearer after an allowlist change); the S3 resolvers and the
 * capacity / objects routes refuse a `tams` connection; production with no key
 * answers 503 and writes nothing. CouchDB and the network (`fetch`) are mocked.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { StorageConnectionDoc, TamsStorageConnectionDoc } from '../db/types.js';
// Modules that read the environment at import are loaded in beforeAll, after
// the env below is set (static imports are hoisted above it).
let config: typeof import('../config.js').config;
let resetKeyCache: typeof import('../lib/srt-passphrase-crypto.js').resetKeyCache;
let __resetCredentialEncryptionKeyCacheForTests: typeof import('../lib/credential-encryption-key.js').__resetCredentialEncryptionKeyCacheForTests;

const TEST_BEARER = 'test-secret-key';
const TOKEN = 'tams-SENTINEL-659-static-token-Zq8';
const OSC_URL = 'https://acme-replay.eyevinn-tams-gateway.auto.prod.osaas.io';
const STATIC_URL = 'https://tams.example.com/api';
const STORAGE_KEY = Buffer.alloc(32, 3).toString('base64');

process.env['API_KEY'] = TEST_BEARER;
process.env['LOG_LEVEL'] = 'trace';
process.env['STORAGE_CONNECTION_KEY'] = STORAGE_KEY;
process.env['MINIO_ENDPOINT'] = 'https://minio.example.com';
process.env['MINIO_ACCESS_KEY'] = 'AKIADEFAULT';
process.env['MINIO_SECRET_KEY'] = 'defaultsecret';
process.env['MINIO_BUCKET'] = 'default-bucket';
delete process.env['TAMS_CONNECTION_KEY'];

const store = new Map<string, StorageConnectionDoc>();
let failNextInsert: ((doc: StorageConnectionDoc) => Error) | null = null;

const storageDb = {
  get: vi.fn(async (id: string) => {
    const doc = store.get(id);
    if (!doc) throw Object.assign(new Error('not_found'), { statusCode: 404 });
    return structuredClone(doc);
  }),
  insert: vi.fn(async (doc: StorageConnectionDoc) => {
    if (failNextInsert) {
      const err = failNextInsert(doc);
      failNextInsert = null;
      throw err;
    }
    store.set(doc._id, structuredClone({ ...doc, _rev: '1-x' }));
    return { ok: true, id: doc._id, rev: '1-x' };
  }),
  destroy: vi.fn(async (id: string) => {
    store.delete(id);
    return { ok: true };
  }),
  find: vi.fn(async () => ({ docs: Array.from(store.values()).map((d) => structuredClone(d)) })),
};

const emptyScope = () => ({
  get: vi.fn(async () => {
    throw Object.assign(new Error('not_found'), { statusCode: 404 });
  }),
  insert: vi.fn(async (doc: { _id: string }) => ({ ok: true, id: doc._id, rev: '1-x' })),
  find: vi.fn(async () => ({ docs: [] })),
  findTrusted: vi.fn(async () => ({ docs: [] })),
  destroy: vi.fn(),
});
const sourcesDb = emptyScope();
const outputsDb = emptyScope();

vi.mock('../db/index.js', () => ({
  getStorageConnectionsDb: () => storageDb,
  getSourcesDb: () => sourcesDb,
  getOutputsDb: () => outputsDb,
  getRecordingsDb: () => emptyScope(),
  getDb: () => emptyScope(),
  getGatewaysDb: () => emptyScope(),
  getGraphicsDb: () => emptyScope(),
  getIntercomConnectionDb: () => emptyScope(),
  connectDb: vi.fn().mockResolvedValue(undefined),
  isDbReady: vi.fn().mockResolvedValue(true),
  isDbConnected: vi.fn().mockReturnValue(true),
}));

vi.mock('../ws/controller.js', () => ({
  default: async () => {}, clearAudioState: vi.fn(), clearPipState: vi.fn(), clearFxState: vi.fn(),
}));

const AUTH = { authorization: `Bearer ${TEST_BEARER}` };
const URL_BASE = '/api/v1/storage-connections';
let app: FastifyInstance;
const logLines: string[] = [];
/** Every response body of the main flows (refusal tests that echo a field name are excluded). */
const responses: string[] = [];

type FetchCall = { url: string; init: RequestInit };
let fetchCalls: FetchCall[] = [];
function stubFetch(status: number, body: unknown = { event_stream_mechanisms: [{ name: 'webhooks' }] }, headers: Record<string, string> = {}) {
  fetchCalls = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    fetchCalls.push({ url, init });
    return new Response(status === 204 || (status >= 300 && status < 400) ? null : JSON.stringify(body), { status, headers });
  }));
}

async function call(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown, record = true) {
  const res = await app.inject({ method, url, headers: AUTH, ...(payload !== undefined ? { payload: payload as object } : {}) });
  if (record) responses.push(res.body);
  return res;
}

async function createStatic(over: Record<string, unknown> = {}) {
  const res = await call('POST', URL_BASE, { kind: 'tams', name: 'Static gw', gatewayUrl: STATIC_URL, token: TOKEN, ...over });
  expect(res.statusCode).toBe(201);
  return res.json() as { id: string; tokenSet: boolean };
}

function stored(id: string): TamsStorageConnectionDoc {
  return store.get(id) as TamsStorageConnectionDoc;
}

function assertNoLeak(texts: string[]) {
  for (const t of texts) {
    expect(t).not.toContain(TOKEN);
    expect(t).not.toContain('encv1:');
    expect(t).not.toContain('tokenEnc');
  }
}

beforeAll(async () => {
  ({ config } = await import('../config.js'));
  ({ resetKeyCache } = await import('../lib/srt-passphrase-crypto.js'));
  ({ __resetCredentialEncryptionKeyCacheForTests } = await import('../lib/credential-encryption-key.js'));
  const { buildServer } = await import('../server.js');
  app = await buildServer({ logStream: { write: (line: string) => void logLines.push(line) } });
});

beforeEach(() => {
  store.clear();
  failNextInsert = null;
  storageDb.insert.mockClear();
  storageDb.find.mockClear();
  vi.unstubAllGlobals();
  resetKeyCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('POST (kind tams)', () => {
  it('creates an osc connection; the view has the tams fields only', async () => {
    const res = await call('POST', URL_BASE, { kind: 'tams', name: 'OSC replay store', gatewayUrl: `${OSC_URL}/` });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(Object.keys(body).sort()).toEqual(
      ['authMode', 'createdAt', 'gatewayUrl', 'id', 'kind', 'name', 'oscServiceId', 'tokenSet', 'updatedAt'].sort(),
    );
    expect(body).toMatchObject({
      kind: 'tams', gatewayUrl: OSC_URL, authMode: 'osc',
      oscServiceId: 'eyevinn-tams-gateway', tokenSet: false,
    });
    expect(body.id).toMatch(/^stconn-/);
    const doc = stored(body.id);
    expect(doc.kind).toBe('tams');
    expect(doc).not.toHaveProperty('endpoint');
    expect(doc).not.toHaveProperty('role');
    expect(doc).not.toHaveProperty('tokenEnc');
  });

  it('creates a static connection: token stored as encv1: ciphertext, only tokenSet returned', async () => {
    const body = await createStatic();
    expect(body.tokenSet).toBe(true);
    expect(body).not.toHaveProperty('token');
    expect(body).not.toHaveProperty('tokenEnc');
    const doc = stored(body.id);
    expect(doc.authMode).toBe('static');
    expect(doc.tokenEnc!.startsWith('encv1:')).toBe(true);
    expect(JSON.stringify(doc)).not.toContain(TOKEN);
  });

  it('refuses an encv1: token with 400 and stores nothing (no ciphertext oracle)', async () => {
    const ciphertext = 'encv1:' + Buffer.alloc(40, 1).toString('base64url');
    const res = await call('POST', URL_BASE, { kind: 'tams', name: 'x', gatewayUrl: STATIC_URL, token: ciphertext }, false);
    expect(res.statusCode).toBe(400);
    expect(res.body).not.toContain(ciphertext);
    expect(storageDb.insert).not.toHaveBeenCalled();
  });

  it.each([
    ['CR/LF', 'abc\r\nX-Injected: 1'],
    ['space', 'abc def'],
    ['control', 'abc\u0001'],
    ['too long', 'x'.repeat(4097)],
    ['empty', ''],
  ])('refuses a token with %s', async (_label, token) => {
    const res = await call('POST', URL_BASE, { kind: 'tams', name: 'x', gatewayUrl: STATIC_URL, token }, false);
    expect(res.statusCode).toBe(400);
    expect(storageDb.insert).not.toHaveBeenCalled();
  });

  it('refuses a token in osc mode', async () => {
    const res = await call('POST', URL_BASE, { kind: 'tams', name: 'x', gatewayUrl: OSC_URL, token: TOKEN }, false);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/token is refused with authMode osc/);
    expect(res.body).not.toContain(TOKEN);
  });

  it.each([
    ['endpoint', { endpoint: 's3.example.com' }, 'endpoint does not apply to a tams connection'],
    ['role', { role: 'both' }, 'role does not apply to a tams connection'],
    ['secretKey', { secretKey: 'x' }, 'secretKey does not apply to a tams connection'],
    ['tokenEnc', { tokenEnc: 'encv1:abc' }, 'tokenEnc cannot be set'],
    ['secretKeyEnc', { secretKeyEnc: 'encv1:abc' }, 'secretKeyEnc cannot be set'],
  ])('refuses %s in a tams body', async (_f, extra, error) => {
    const res = await call('POST', URL_BASE, { kind: 'tams', name: 'x', gatewayUrl: STATIC_URL, ...extra }, false);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe(error);
    expect(storageDb.insert).not.toHaveBeenCalled();
  });

  it('refuses an unknown field in a tams body', async () => {
    const res = await call('POST', URL_BASE, { kind: 'tams', name: 'x', gatewayUrl: STATIC_URL, _id: 'stconn-mine' }, false);
    expect(res.statusCode).toBe(400);
    expect(storageDb.insert).not.toHaveBeenCalled();
  });

  it.each([
    ['gatewayUrl', { gatewayUrl: STATIC_URL }, 'gatewayUrl does not apply to an s3 connection'],
    ['token', { token: TOKEN }, 'token does not apply to an s3 connection'],
    ['authMode', { authMode: 'static' }, 'authMode does not apply to an s3 connection'],
    ['secretKeyEnc', { secretKeyEnc: 'encv1:abc' }, 'secretKeyEnc cannot be set'],
    ['tokenEnc', { tokenEnc: 'encv1:abc' }, 'tokenEnc cannot be set'],
  ])('refuses %s in an s3 body (kind absent)', async (_f, extra, error) => {
    const res = await call('POST', URL_BASE, {
      name: 'S3', endpoint: 'https://s3.eu-west-1.amazonaws.com', accessKey: 'AK', secretKey: 'SK', ...extra,
    }, false);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe(error);
    expect(storageDb.insert).not.toHaveBeenCalled();
  });

  it('refuses an unknown kind', async () => {
    const res = await call('POST', URL_BASE, { kind: 'ftp', name: 'x' }, false);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('kind must be s3 or tams');
  });

  it.each([
    ['a private host not in TRUSTED_TAMS_HOSTS', 'https://10.0.0.5'],
    ['plain http to a public host', 'http://tams.example.com'],
    ['user info', 'https://user:pw@tams.example.com'],
    ['a query string', 'https://tams.example.com/?a=1'],
    ['a fragment', 'https://tams.example.com/#x'],
    ['loopback', 'https://127.0.0.1'],
  ])('refuses a gatewayUrl with %s', async (_label, gatewayUrl) => {
    const res = await call('POST', URL_BASE, { kind: 'tams', name: 'x', gatewayUrl }, false);
    expect(res.statusCode).toBe(400);
    expect(storageDb.insert).not.toHaveBeenCalled();
  });

  it('keeps the osc / static cross-field refusals', async () => {
    const osc = await call('POST', URL_BASE, { kind: 'tams', name: 'x', gatewayUrl: STATIC_URL, authMode: 'osc' }, false);
    expect(osc.statusCode).toBe(400);
    expect(osc.json().error).toMatch(/osc auth needs an https OSC host/);
    const stat = await call('POST', URL_BASE, { kind: 'tams', name: 'x', gatewayUrl: OSC_URL, authMode: 'static' }, false);
    expect(stat.statusCode).toBe(400);
    expect(stat.json().error).toMatch(/use authMode osc/);
  });

  it('OL-84 AC1: the mode follows the host; a *.osaas.io host of another service is refused', async () => {
    const osc = await call('POST', URL_BASE, { kind: 'tams', name: 'o', gatewayUrl: OSC_URL });
    expect(osc.json()).toMatchObject({ authMode: 'osc' });
    const stat = await call('POST', URL_BASE, { kind: 'tams', name: 's', gatewayUrl: STATIC_URL });
    expect(stat.json()).toMatchObject({ authMode: 'static' });
    for (const id of [osc.json().id, stat.json().id]) expect(stored(id)).not.toHaveProperty('modeOverridden');
    const other = await call('POST', URL_BASE, { kind: 'tams', name: 'x', gatewayUrl: 'https://acme-x.other-svc.auto.prod.osaas.io' }, false);
    expect(other.statusCode).toBe(400);
    expect(other.json().error).toMatch(/osc auth needs an https OSC host of service eyevinn-tams-gateway/);
  });

  it('OL-84: an authMode equal to the inferred one is accepted and stores the same document', async () => {
    const res = await call('POST', URL_BASE, { kind: 'tams', name: 'o', gatewayUrl: OSC_URL, authMode: 'osc' });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ authMode: 'osc' });
    expect(res.json()).not.toHaveProperty('modeOverridden');
    expect(stored(res.json().id)).not.toHaveProperty('modeOverridden');
  });

  it('an s3 create still works without kind and returns kind s3', async () => {
    const res = await call('POST', URL_BASE, {
      name: 'S3', endpoint: 'https://s3.eu-west-1.amazonaws.com', accessKey: 'AK', secretKey: 'SK', defaultBucket: 'vod',
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().kind).toBe('s3');
    expect(store.get(res.json().id)).not.toHaveProperty('kind');
  });
});

describe('GET list / ?kind= / read', () => {
  it('lists both kinds; ?kind=tams returns only tams (no default), ?kind=s3 only s3 + default', async () => {
    const t = await createStatic();
    const s3 = (await call('POST', URL_BASE, {
      name: 'S3', endpoint: 'https://s3.eu-west-1.amazonaws.com', accessKey: 'AK', secretKey: 'SK',
    })).json();

    const all = (await call('GET', URL_BASE)).json() as Array<{ id: string; kind: string }>;
    expect(all.map((c) => c.id)).toEqual(['default', t.id, s3.id]);
    expect(all.find((c) => c.id === 'default')!.kind).toBe('s3');

    const tams = (await call('GET', `${URL_BASE}?kind=tams`)).json() as Array<{ id: string; kind: string }>;
    expect(tams.map((c) => c.id)).toEqual([t.id]);
    const s3s = (await call('GET', `${URL_BASE}?kind=s3`)).json() as Array<{ id: string; kind: string }>;
    expect(s3s.map((c) => c.id)).toEqual(['default', s3.id]);

    const one = await call('GET', `${URL_BASE}/${t.id}`);
    expect(one.json()).toMatchObject({ id: t.id, kind: 'tams', tokenSet: true });
  });

  it.each([['bogus'], ['TAMS'], ['s3&kind=tams']])('400s ?kind=%s before any query', async (value) => {
    const res = await call('GET', `${URL_BASE}?kind=${value}`, undefined, false);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('kind must be s3 or tams');
    expect(storageDb.find).not.toHaveBeenCalled();
  });

  it('never passes the query into the selector', async () => {
    await call('GET', `${URL_BASE}?kind=tams`);
    expect(storageDb.find).toHaveBeenCalledWith({ selector: { type: 'storage-connection' }, limit: 500 });
  });
});

describe('PATCH (kind tams)', () => {
  it('refuses a kind change; the same kind is accepted', async () => {
    const t = await createStatic();
    const bad = await call('PATCH', `${URL_BASE}/${t.id}`, { kind: 's3' }, false);
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe('kind cannot be changed; create a new connection');
    const ok = await call('PATCH', `${URL_BASE}/${t.id}`, { kind: 'tams', name: 'Renamed' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ name: 'Renamed', tokenSet: true });
  });

  it('refuses a kind change on an s3 connection, and TAMS fields on it', async () => {
    const s3 = (await call('POST', URL_BASE, {
      name: 'S3', endpoint: 'https://s3.eu-west-1.amazonaws.com', accessKey: 'AK', secretKey: 'SK',
    })).json();
    expect((await call('PATCH', `${URL_BASE}/${s3.id}`, { kind: 'tams' }, false)).statusCode).toBe(400);
    const tok = await call('PATCH', `${URL_BASE}/${s3.id}`, { token: TOKEN }, false);
    expect(tok.statusCode).toBe(400);
    expect(tok.json().error).toBe('token does not apply to an s3 connection');
  });

  it.each([
    [{ endpoint: 'x' }, 'endpoint does not apply to a tams connection'],
    [{ defaultBucket: 'x' }, 'defaultBucket does not apply to a tams connection'],
    [{ tokenEnc: 'encv1:forged' }, 'tokenEnc cannot be set'],
    [{ secretKeyEnc: 'encv1:forged' }, 'secretKeyEnc cannot be set'],
  ])('refuses %o on a tams connection', async (patch, error) => {
    const t = await createStatic();
    const before = stored(t.id).tokenEnc;
    const res = await call('PATCH', `${URL_BASE}/${t.id}`, patch, false);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe(error);
    expect(stored(t.id).tokenEnc).toBe(before);
  });

  it('refuses an encv1: token on patch', async () => {
    const t = await createStatic();
    const res = await call('PATCH', `${URL_BASE}/${t.id}`, { token: stored(t.id).tokenEnc }, false);
    expect(res.statusCode).toBe(400);
  });

  it('a path change on the same origin keeps the token; an origin change drops it', async () => {
    const t = await createStatic();
    const samePath = await call('PATCH', `${URL_BASE}/${t.id}`, { gatewayUrl: 'https://tams.example.com/v2' });
    expect(samePath.json().tokenSet).toBe(true);
    const moved = await call('PATCH', `${URL_BASE}/${t.id}`, { gatewayUrl: 'https://other-tams.example.net' });
    expect(moved.statusCode).toBe(200);
    expect(moved.json().tokenSet).toBe(false);
    expect(stored(t.id)).not.toHaveProperty('tokenEnc');
  });

  it('static → osc clears the token, and back to static it stays cleared', async () => {
    const t = await createStatic();
    const osc = await call('PATCH', `${URL_BASE}/${t.id}`, { gatewayUrl: OSC_URL, authMode: 'osc' });
    expect(osc.statusCode).toBe(200);
    expect(osc.json()).toMatchObject({ authMode: 'osc', tokenSet: false });
    expect(stored(t.id)).not.toHaveProperty('tokenEnc');
    const back = await call('PATCH', `${URL_BASE}/${t.id}`, { gatewayUrl: STATIC_URL, authMode: 'static' });
    expect(back.statusCode).toBe(200);
    expect(back.json()).toMatchObject({ authMode: 'static', tokenSet: false });
  });

  it('OL-84 AC3: a mode given on create does not pin it — a host-only PATCH re-infers osc and drops the token', async () => {
    const t = await createStatic({ gatewayUrl: 'https://tams.example.com', authMode: 'static' });
    expect(stored(t.id)).not.toHaveProperty('modeOverridden');
    const osc = await call('PATCH', `${URL_BASE}/${t.id}`, { gatewayUrl: 'https://x-y.eyevinn-tams-gateway.auto.prod.osaas.io' });
    expect(osc.statusCode, osc.body).toBe(200);
    expect(osc.json()).toMatchObject({ authMode: 'osc', oscServiceId: 'eyevinn-tams-gateway', tokenSet: false });
    expect(osc.json()).not.toHaveProperty('modeOverridden');
    expect(stored(t.id)).not.toHaveProperty('tokenEnc');
    expect(stored(t.id)).not.toHaveProperty('modeOverridden');
    // And the reverse: Liivo → non-Liivo host becomes static with no token.
    const back = await call('PATCH', `${URL_BASE}/${t.id}`, { gatewayUrl: STATIC_URL });
    expect(back.statusCode, back.body).toBe(200);
    expect(back.json()).toMatchObject({ authMode: 'static', tokenSet: false });
    expect(back.json()).not.toHaveProperty('oscServiceId');
    expect(stored(t.id)).not.toHaveProperty('oscServiceId');
  });

  it('OL-84 AC4: a stored document with modeOverridden: true is patched by host, and the flag is dropped', async () => {
    const now = new Date().toISOString();
    store.set('stconn-legacy', {
      _id: 'stconn-legacy', type: 'storage-connection', kind: 'tams', name: 'legacy', gatewayUrl: STATIC_URL,
      authMode: 'static', modeOverridden: true, createdAt: now, updatedAt: now,
    });
    const view = await call('GET', `${URL_BASE}/stconn-legacy`);
    expect(view.statusCode).toBe(200);
    expect(view.json()).toMatchObject({ authMode: 'static' });
    expect(view.json()).not.toHaveProperty('modeOverridden');
    const res = await call('PATCH', `${URL_BASE}/stconn-legacy`, { gatewayUrl: OSC_URL });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ authMode: 'osc', tokenSet: false });
    expect(stored('stconn-legacy')).not.toHaveProperty('modeOverridden');
  });

  it('OL-84: a PATCH authMode that does not match the (new) host is refused with the existing texts', async () => {
    const t = await createStatic();
    const osc = await call('PATCH', `${URL_BASE}/${t.id}`, { authMode: 'osc' }, false);
    expect(osc.statusCode).toBe(400);
    expect(osc.json().error).toMatch(/osc auth needs an https OSC host of service eyevinn-tams-gateway/);
    const stat = await call('PATCH', `${URL_BASE}/${t.id}`, { gatewayUrl: OSC_URL, authMode: 'static' }, false);
    expect(stat.statusCode).toBe(400);
    expect(stat.json().error).toMatch(/use authMode osc/);
    const other = await call('PATCH', `${URL_BASE}/${t.id}`, { gatewayUrl: 'https://acme-x.other-svc.auto.prod.osaas.io' }, false);
    expect(other.statusCode).toBe(400);
    expect(other.json().error).toMatch(/osc auth needs an https OSC host of service eyevinn-tams-gateway/);
    expect(stored(t.id)).toMatchObject({ authMode: 'static', gatewayUrl: STATIC_URL });
  });

  it('token: null clears the token; a token in osc mode is 400', async () => {
    const t = await createStatic();
    const cleared = await call('PATCH', `${URL_BASE}/${t.id}`, { token: null });
    expect(cleared.json().tokenSet).toBe(false);
    expect(stored(t.id)).not.toHaveProperty('tokenEnc');

    const o = (await call('POST', URL_BASE, { kind: 'tams', name: 'o', gatewayUrl: OSC_URL })).json();
    const res = await call('PATCH', `${URL_BASE}/${o.id}`, { token: TOKEN }, false);
    expect(res.statusCode).toBe(400);
    expect(res.body).not.toContain(TOKEN);
  });

  it('a new token replaces the old one', async () => {
    const t = await createStatic();
    const before = stored(t.id).tokenEnc;
    const res = await call('PATCH', `${URL_BASE}/${t.id}`, { token: 'another-token' });
    expect(res.json().tokenSet).toBe(true);
    expect(stored(t.id).tokenEnc).not.toBe(before);
  });

  it('builds the stored document explicitly: stray fields on the stored doc are not carried over', async () => {
    const t = await createStatic();
    // A document that somehow carries S3 fields keeps none of them after a patch.
    store.set(t.id, { ...stored(t.id), endpoint: 'evil.example.com', secretKeyEnc: 'encv1:x', role: 'both' } as unknown as StorageConnectionDoc);
    const res = await call('PATCH', `${URL_BASE}/${t.id}`, { name: 'Clean' });
    expect(res.statusCode).toBe(200);
    const doc = stored(t.id) as unknown as Record<string, unknown>;
    expect(Object.keys(doc).sort()).toEqual(
      ['_id', '_rev', 'authMode', 'createdAt', 'gatewayUrl', 'kind', 'name', 'tokenEnc', 'type', 'updatedAt'].sort(),
    );
  });
});

describe('POST /:id/test (kind tams)', () => {
  it.each([[{ bucket: 'b' }], [{ from: 'strom' }], [{ from: 'open-live' }]])('400s %o', async (payload) => {
    const t = await createStatic();
    stubFetch(200);
    const res = await call('POST', `${URL_BASE}/${t.id}/test`, payload, false);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('bucket and from do not apply to a tams connection');
    expect(fetchCalls).toHaveLength(0);
  });

  it('400s any other body field', async () => {
    const t = await createStatic();
    stubFetch(200);
    const res = await call('POST', `${URL_BASE}/${t.id}/test`, { foo: 1 }, false);
    expect(res.statusCode).toBe(400);
    expect(fetchCalls).toHaveLength(0);
  });

  it('probes GET <gatewayUrl>/service with the bearer, redirect manual and a timeout', async () => {
    const t = await createStatic();
    stubFetch(200);
    const res = await call('POST', `${URL_BASE}/${t.id}/test`, {});
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, stage: 'done', gateway: { eventStreamMechanisms: ['webhooks'] } });
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.url).toBe(`${STATIC_URL}/service`);
    expect(fetchCalls[0]!.init.redirect).toBe('manual');
    expect(fetchCalls[0]!.init.signal).toBeInstanceOf(AbortSignal);
    expect((fetchCalls[0]!.init.headers as Record<string, string>)['Authorization']).toBe(`Bearer ${TOKEN}`);
  });

  it('a gateway 401 is a fixed-text auth failure without the token', async () => {
    const t = await createStatic();
    stubFetch(401, { error: `bad token ${TOKEN}` });
    const res = await call('POST', `${URL_BASE}/${t.id}/test`);
    expect(res.json()).toEqual({ ok: false, stage: 'auth', error: 'The TAMS gateway rejected the token (HTTP 401)' });
  });

  it('does not follow a redirect', async () => {
    const t = await createStatic();
    stubFetch(302, null, { location: 'https://evil.example.com/' });
    const res = await call('POST', `${URL_BASE}/${t.id}/test`);
    expect(res.json()).toMatchObject({ ok: false, stage: 'response' });
    expect(fetchCalls).toHaveLength(1);
  });

  it('re-checks the host at probe time: no request (and no bearer) after the allowlist changes', async () => {
    const trusted = config.trustedTamsHosts as string[];
    trusted.push('10.0.0.5');
    try {
      const t = await createStatic({ gatewayUrl: 'http://10.0.0.5:8000' });
      trusted.splice(trusted.indexOf('10.0.0.5'), 1);
      stubFetch(200);
      const res = await call('POST', `${URL_BASE}/${t.id}/test`);
      expect(res.json()).toMatchObject({ ok: false, stage: 'connect' });
      expect(fetchCalls).toHaveLength(0);
    } finally {
      const i = trusted.indexOf('10.0.0.5');
      if (i >= 0) trusted.splice(i, 1);
    }
  });
});

describe('S3-only routes and resolvers refuse a tams connection', () => {
  it('capacity and objects answer 400', async () => {
    const t = await createStatic();
    for (const path of ['capacity', 'objects']) {
      const res = await call('GET', `${URL_BASE}/${t.id}/${path}`);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: 'Not available for a tams connection', statusCode: 400 });
    }
  });

  it('resolveStorageTarget, resolveStorageCredentials and targetFromConnectionDoc throw StorageConnectionKindError', async () => {
    const t = await createStatic();
    const lib = await import('../lib/storage-connection.js');
    await expect(lib.resolveStorageTarget(t.id, 'bucket')).rejects.toBeInstanceOf(lib.StorageConnectionKindError);
    await expect(lib.resolveStorageTarget(t.id)).rejects.toBeInstanceOf(lib.StorageConnectionKindError);
    await expect(lib.resolveStorageCredentials(t.id)).rejects.toBeInstanceOf(lib.StorageConnectionKindError);
    expect(() => lib.targetFromConnectionDoc(stored(t.id), 'bucket')).toThrow(lib.StorageConnectionKindError);
  });

  it('the recording upload target fails closed on a tams connection', async () => {
    const t = await createStatic();
    const { resolveRecordingUploadTarget } = await import('../lib/recording-upload-target.js');
    const r = await resolveRecordingUploadTarget(t.id);
    expect(r).not.toHaveProperty('target');
  });

  it('a clip source cannot pick a tams connection (400); an unknown id is still accepted', async () => {
    const t = await createStatic();
    const address = JSON.stringify({ type: 's3', bucket: 'clips', key: 'a.mp4', connectionId: t.id });
    const res = await call('POST', '/api/v1/sources', { name: 'Clip', streamType: 'clip', address });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe(`Storage connection ${t.id} is a tams connection; a clip needs an s3 connection`);

    const unknown = JSON.stringify({ type: 's3', bucket: 'clips', key: 'a.mp4', connectionId: 'stconn-gone' });
    const ok = await call('POST', '/api/v1/sources', { name: 'Clip', streamType: 'clip', address: unknown });
    expect(ok.statusCode).toBe(201);
  });

  it('a clip source cannot be re-pointed at a tams connection on PATCH', async () => {
    const t = await createStatic();
    const now = new Date().toISOString();
    sourcesDb.get.mockResolvedValueOnce({
      _id: 'src-clip', type: 'source', name: 'Clip', streamType: 'clip', createdAt: now, updatedAt: now,
      address: JSON.stringify({ type: 's3', bucket: 'clips', key: 'a.mp4' }),
    } as never);
    sourcesDb.insert.mockClear();
    const address = JSON.stringify({ type: 's3', bucket: 'clips', key: 'a.mp4', connectionId: t.id });
    const res = await call('PATCH', '/api/v1/sources/src-clip', { address });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe(`Storage connection ${t.id} is a tams connection; a clip needs an s3 connection`);
    expect(sourcesDb.insert).not.toHaveBeenCalled();
  });

  it('a clip on a tams connection fails closed at Cue', async () => {
    const t = await createStatic();
    const { resolveClipFile, ClipNotFoundError } = await import('../lib/clip-control.js');
    const source = {
      _id: 'src-1', type: 'source', name: 'c', streamType: 'clip', createdAt: '', updatedAt: '',
      address: JSON.stringify({ type: 's3', bucket: 'clips', key: 'a.mp4', connectionId: t.id }),
    } as unknown as Parameters<typeof resolveClipFile>[0];
    await expect(resolveClipFile(source)).rejects.toBeInstanceOf(ClipNotFoundError);
  });
});

describe('config export / import carry tams connections in storage (OL-82 ticket 5)', () => {
  it('export writes a tams connection with its kind and secretSet, never the token', async () => {
    const t = await createStatic();
    const res = await call('GET', '/api/v1/config/export?sections=storage');
    expect(res.statusCode).toBe(200);
    expect(res.json().storage).toEqual([
      { ref: t.id, kind: 'tams', name: 'Static gw', gatewayUrl: 'https://tams.example.com/api', authMode: 'static', secretSet: true },
    ]);
    expect(res.body).not.toContain(TOKEN);
    expect(res.body).not.toContain('encv1:');
  });

  it('an import plan never matches an s3 item to a tams connection, even by name', async () => {
    await createStatic({ name: 'Archive' });
    const file = (await call('GET', '/api/v1/config/export?sections=storage')).json();
    file.storage = [{ ref: 's1', name: 'Archive', endpoint: 's3.example.com', useSsl: true, region: 'us-east-1', accessKey: 'AK', role: 'both', secretSet: false }];
    const res = await call('POST', '/api/v1/config/import/plan', file);
    expect(res.statusCode, res.body).toBe(200);
    const items = JSON.stringify(res.json());
    expect(items).toContain('"status":"new"');
    expect(items).not.toContain('existingId');
  });
});

describe('production with no key configured', () => {
  const saved = { node: process.env['NODE_ENV'], key: process.env['STORAGE_CONNECTION_KEY'] };
  beforeEach(() => {
    process.env['NODE_ENV'] = 'production';
    delete process.env['STORAGE_CONNECTION_KEY'];
    __resetCredentialEncryptionKeyCacheForTests();
    resetKeyCache();
  });
  afterEach(() => {
    process.env['NODE_ENV'] = saved.node;
    process.env['STORAGE_CONNECTION_KEY'] = saved.key;
    resetKeyCache();
  });

  it('create with a token answers 503 and writes nothing', async () => {
    const res = await call('POST', URL_BASE, { kind: 'tams', name: 'x', gatewayUrl: STATIC_URL, token: TOKEN });
    expect(res.statusCode).toBe(503);
    expect(storageDb.insert).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
  });

  it('patch with a token answers 503 and writes nothing', async () => {
    const now = new Date().toISOString();
    store.set('stconn-p', {
      _id: 'stconn-p', type: 'storage-connection', kind: 'tams', name: 'p', gatewayUrl: STATIC_URL,
      authMode: 'static', modeOverridden: false, createdAt: now, updatedAt: now,
    });
    const res = await call('PATCH', `${URL_BASE}/stconn-p`, { token: TOKEN });
    expect(res.statusCode).toBe(503);
    expect(storageDb.insert).not.toHaveBeenCalled();
    expect(stored('stconn-p')).not.toHaveProperty('tokenEnc');
  });

  it('an osc connection (no secret) is still created', async () => {
    const res = await call('POST', URL_BASE, { kind: 'tams', name: 'o', gatewayUrl: OSC_URL });
    expect(res.statusCode).toBe(201);
  });
});

describe('logs', () => {
  it('a DB write failure logs status and message only, never the request document', async () => {
    failNextInsert = (doc) => Object.assign(new Error('couch returned 500'), {
      statusCode: 500,
      // nano attaches the failed request, document body included.
      request: { method: 'POST', body: JSON.stringify(doc), extra: TOKEN },
    });
    const res = await call('POST', URL_BASE, { kind: 'tams', name: 'x', gatewayUrl: STATIC_URL, token: TOKEN });
    expect(res.statusCode).toBe(503);
    const line = logLines.find((l) => l.includes('DB write failed'));
    expect(line).toBeDefined();
    expect(line).toContain('couch returned 500');
    expect(line).not.toContain('request');

    const t = await createStatic();
    failNextInsert = (doc) => Object.assign(new Error('couch returned 500'), { statusCode: 500, request: { body: JSON.stringify(doc) } });
    const p = await call('PATCH', `${URL_BASE}/${t.id}`, { token: 'replacement-token' });
    expect(p.statusCode).toBe(503);
    const failures = logLines.filter((l) => l.includes('DB write failed'));
    expect(failures).toHaveLength(2);
    for (const l of failures) {
      expect(l).not.toContain('request');
      expect(JSON.parse(l)).toMatchObject({ connectionId: expect.stringMatching(/^stconn-/), kind: 'tams', statusCode: 500 });
    }
  });

  it('tams paths log { connectionId, kind, authMode, tokenSet } only', async () => {
    const t = await createStatic();
    const created = logLines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l['msg'] === 'Storage connection created' && l['connectionId'] === t.id);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ connectionId: t.id, kind: 'tams', authMode: 'static', tokenSet: true });
  });
});

describe('leak check (runs last)', () => {
  it('no response and no log line holds the token, tokenEnc or an encv1: value', async () => {
    // One more full lifecycle so this test stands alone too.
    const t = await createStatic();
    await call('GET', URL_BASE);
    await call('GET', `${URL_BASE}?kind=tams`);
    await call('GET', `${URL_BASE}/${t.id}`);
    await call('PATCH', `${URL_BASE}/${t.id}`, { name: 'n2' });
    stubFetch(401, { error: `rejected ${TOKEN}` });
    await call('POST', `${URL_BASE}/${t.id}/test`);
    await call('GET', '/api/v1/config/export');
    await call('DELETE', `${URL_BASE}/${t.id}`);
    expect(responses.length).toBeGreaterThan(20);
    assertNoLeak(responses);
    expect(logLines.length).toBeGreaterThan(0);
    assertNoLeak(logLines);
  });
});
