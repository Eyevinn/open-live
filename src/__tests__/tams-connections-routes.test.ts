/**
 * `/api/v1/tams-connections` routes (OL-81 ticket 1, issue #645,
 * `docs/specs/tams-capture.md` §3.1). CouchDB, the OSC token service and the
 * TAMS gateway (fetch) are mocked — no live services.
 *
 * Covers: the API_KEY gate; create (mode inference, osc / static cross-field
 * rules, write-only token stored as `encv1:` ciphertext, name uniqueness,
 * SSRF refusal naming TRUSTED_TAMS_HOSTS, http only for a trusted host); list
 * sorted by name; read / 404; patch (token null clears, switch to osc clears
 * the token, an origin change drops a stored token, appliesFrom when a
 * production using it is active, name clash); delete (409 with productionIds
 * while referenced, explicit `limit` on the reference `find`); the `/test`
 * stages (done, credential, connect, auth, response) with no redirect
 * followed; 503 on DB failure; and (spec §13) that neither `tokenEnc`,
 * `api_token`, the plaintext token, the ciphertext, the PAT nor the SAT appear
 * in any response body or captured log line (trace level).
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { TamsConnectionDoc } from '../db/types.js';

const CREW_BEARER = 'test-api-key-645';
process.env['API_KEY'] = CREW_BEARER;
process.env['LOG_LEVEL'] = 'trace';
// Active encryption so tokenEnc is real ciphertext (not the dev plaintext no-op).
process.env['STORAGE_CONNECTION_KEY'] = Buffer.alloc(32, 7).toString('base64');
delete process.env['OSC_PAT'];
delete process.env['OSC_ACCESS_TOKEN'];

// Secrets that must never surface in a response or a log line.
const STATIC_TOKEN = 'tams-static-token-SECRET-1';
const OTHER_TOKEN = 'tams-static-token-SECRET-2';
const PAT_SECRET = 'osc-pat-SECRET-3';
const SAT = 'tams-sat-SECRET-4';
const SECRETS = [STATIC_TOKEN, OTHER_TOKEN, PAT_SECRET, SAT];

const OSC_URL = 'https://acme-replay.eyevinn-tams-gateway.auto.prod.osaas.io';
const STATIC_URL = 'https://tams.example.com';
const TOKEN_URL = 'https://token.svc.prod.osaas.io/servicetoken';

const store = new Map<string, TamsConnectionDoc>();
let productions: Array<{ _id: string; status: string; tamsCapture?: { connectionId?: string } }> = [];
let dbDown = false;

function down() {
  return Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
}

const tamsDb = {
  get: vi.fn(async (id: string) => {
    if (dbDown) throw down();
    const doc = store.get(id);
    if (!doc) throw Object.assign(new Error('not_found'), { statusCode: 404 });
    return doc;
  }),
  insert: vi.fn(async (doc: TamsConnectionDoc) => {
    if (dbDown) throw down();
    const prev = store.get(doc._id);
    if (prev && prev._rev !== doc._rev) throw Object.assign(new Error('conflict'), { statusCode: 409 });
    const rev = `${Number((prev?._rev ?? '0').split('-')[0]) + 1}-x`;
    store.set(doc._id, { ...doc, _rev: rev });
    return { ok: true, id: doc._id, rev };
  }),
  destroy: vi.fn(async (id: string) => {
    if (dbDown) throw down();
    store.delete(id);
    return { ok: true };
  }),
  find: vi.fn(async (_q: unknown) => {
    if (dbDown) throw down();
    return { docs: Array.from(store.values()) };
  }),
};

const productionsDb = {
  find: vi.fn(async (q: { selector: Record<string, unknown> }) => {
    if (dbDown) throw down();
    const id = q.selector['tamsCapture.connectionId'];
    return {
      docs: productions
        .filter((p) => p.tamsCapture?.connectionId === id)
        .map((p) => ({ _id: p._id, status: p.status })),
    };
  }),
  get: vi.fn(),
  findTrusted: vi.fn(),
};

vi.mock('../db/index.js', () => ({
  getTamsConnectionsDb: () => tamsDb,
  getDb: () => productionsDb,
  getGatewaysDb: () => ({ get: vi.fn(), insert: vi.fn(), find: vi.fn(), destroy: vi.fn() }),
  connectDb: vi.fn().mockResolvedValue(undefined),
  isDbReady: vi.fn().mockResolvedValue(true),
  isDbConnected: vi.fn().mockReturnValue(true),
}));

vi.mock('../ws/controller.js', () => ({
  default: async () => {}, clearAudioState: vi.fn(), clearPipState: vi.fn(), clearFxState: vi.fn(),
}));

const AUTH = { authorization: `Bearer ${CREW_BEARER}` };

let app: FastifyInstance;
const logLines: string[] = [];
const responses: string[] = [];
let mutable: Record<string, unknown>;

interface Call { url: string; method: string; auth?: string; redirect?: string; hasSignal: boolean }
let calls: Call[] = [];

type GatewayBehaviour = 'ok' | 'unauthorized' | 'forbidden' | 'unreachable' | 'redirect' | 'html' | 'error';
let gateway: GatewayBehaviour = 'ok';
let tokenService: 'ok' | 'refuse' = 'ok';

function installFetch() {
  calls = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const u = String(url);
    const headers = new Headers(init?.headers as HeadersInit);
    calls.push({
      url: u,
      method: (init?.method ?? 'GET').toUpperCase(),
      auth: headers.get('authorization') ?? undefined,
      redirect: init?.redirect,
      hasSignal: !!init?.signal,
    });
    if (u === TOKEN_URL) {
      if (tokenService === 'refuse') return new Response('{"reason":"invalid PAT"}', { status: 401, statusText: 'Unauthorized' });
      return new Response(JSON.stringify({ token: SAT, expiry: Math.floor(Date.now() / 1000) + 3600 }), { status: 200 });
    }
    if (gateway === 'unreachable') throw new TypeError('fetch failed');
    if (gateway === 'redirect') return new Response(null, { status: 302, headers: { location: 'https://evil.example.net/steal' } });
    if (gateway === 'unauthorized') return new Response('{"error":"Unauthorized"}', { status: 401 });
    if (gateway === 'forbidden') return new Response('{"error":"Forbidden"}', { status: 403 });
    if (gateway === 'html') return new Response('<html>hello</html>', { status: 200 });
    if (gateway === 'error') return new Response('boom', { status: 500 });
    return new Response(
      JSON.stringify({ type: 'urn:x-tams:service:example', api_version: '7.0', event_stream_mechanisms: [{ name: 'webhooks', docs: 'x' }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  });
}

async function call(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) {
  const res = await app.inject({ method, url, headers: AUTH, ...(payload !== undefined ? { payload: payload as object } : {}) });
  responses.push(res.body);
  return res;
}

async function create(payload: Record<string, unknown>) {
  const res = await call('POST', '/api/v1/tams-connections', payload);
  return res;
}

beforeAll(async () => {
  const { config } = await import('../config.js');
  mutable = config as unknown as Record<string, unknown>;
  const { buildServer } = await import('../server.js');
  app = await buildServer({ logStream: { write: (line: string) => void logLines.push(line) } });
});

beforeEach(() => {
  store.clear();
  productions = [];
  dbDown = false;
  vi.restoreAllMocks();
  gateway = 'ok';
  tokenService = 'ok';
  mutable['oscPat'] = PAT_SECRET;
  mutable['trustedTamsHosts'] = [];
  installFetch();
});

afterAll(() => {
  // Spec §13: no secret — and no secret-bearing field name — in any response body or log line.
  expect(logLines.length).toBeGreaterThan(0);
  const ciphertexts = Array.from(store.values()).map((d) => d.tokenEnc).filter(Boolean) as string[];
  for (const text of [...responses, ...logLines]) {
    for (const secret of [...SECRETS, ...ciphertexts]) expect(text).not.toContain(secret);
    expect(text).not.toContain('tokenEnc');
    expect(text).not.toContain('encv1:');
  }
  for (const text of responses) expect(text).not.toContain('api_token');
});

describe('API_KEY gate', () => {
  it.each([
    ['GET', '/api/v1/tams-connections'],
    ['POST', '/api/v1/tams-connections'],
    ['GET', '/api/v1/tams-connections/tamsconn-x'],
    ['PATCH', '/api/v1/tams-connections/tamsconn-x'],
    ['DELETE', '/api/v1/tams-connections/tamsconn-x'],
    ['POST', '/api/v1/tams-connections/tamsconn-x/test'],
  ] as const)('%s %s → 401 without the key', async (method, url) => {
    const res = await app.inject({ method, url, payload: method === 'POST' || method === 'PATCH' ? {} : undefined });
    expect(res.statusCode).toBe(401);
  });
});

describe('POST /api/v1/tams-connections', () => {
  it('OSC URL alone: authMode osc inferred, default service id, no token, trailing slash removed', async () => {
    const res = await create({ name: 'OSC replay store', gatewayUrl: `${OSC_URL}/` });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.id).toMatch(/^tamsconn-/);
    expect(body).toEqual({
      id: body.id,
      name: 'OSC replay store',
      gatewayUrl: OSC_URL,
      authMode: 'osc',
      modeOverridden: false,
      oscServiceId: 'eyevinn-tams-gateway',
      tokenSet: false,
      createdAt: body.createdAt,
      updatedAt: body.updatedAt,
    });
    expect(store.get(body.id)?.tokenEnc).toBeUndefined();
  });

  it('static: the token is write-only and stored only as encv1: ciphertext', async () => {
    const res = await create({ name: 'Self-hosted', gatewayUrl: STATIC_URL, token: STATIC_TOKEN });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body).toMatchObject({ authMode: 'static', modeOverridden: false, tokenSet: true });
    expect(body.oscServiceId).toBeUndefined();
    expect(Object.keys(body).sort()).toEqual(
      ['authMode', 'createdAt', 'gatewayUrl', 'id', 'modeOverridden', 'name', 'tokenSet', 'updatedAt'],
    );
    const stored = store.get(body.id)!;
    expect(stored.tokenEnc?.startsWith('encv1:')).toBe(true);
    expect(JSON.stringify(stored)).not.toContain(STATIC_TOKEN);
  });

  it('static without a token is allowed (no Authorization)', async () => {
    const res = await create({ name: 'Open gateway', gatewayUrl: STATIC_URL });
    expect(res.statusCode).toBe(201);
    expect(res.json().tokenSet).toBe(false);
  });

  it('explicit authMode sets modeOverridden', async () => {
    const res = await create({ name: 'S', gatewayUrl: STATIC_URL, authMode: 'static' });
    expect(res.json()).toMatchObject({ authMode: 'static', modeOverridden: true });
  });

  it('osc refuses a token', async () => {
    const res = await create({ name: 'X', gatewayUrl: OSC_URL, token: STATIC_TOKEN });
    expect(res.statusCode).toBe(400);
    expect(store.size).toBe(0);
  });

  it('osc needs an https OSC host of the service id', async () => {
    const wrongService = await create({ name: 'X', gatewayUrl: OSC_URL, oscServiceId: 'eyevinn-other' });
    expect(wrongService.statusCode).toBe(400);
    expect(wrongService.json().error).toBe('osc auth needs an https OSC host of service eyevinn-other');

    const nonOsc = await create({ name: 'X', gatewayUrl: STATIC_URL, authMode: 'osc' });
    expect(nonOsc.statusCode).toBe(400);
    expect(nonOsc.json().error).toBe('osc auth needs an https OSC host of service eyevinn-tams-gateway');

    const bareOsc = await create({ name: 'X', gatewayUrl: 'https://app.osaas.io' });
    expect(bareOsc.statusCode).toBe(400);
  });

  it('static is refused for an OSC host', async () => {
    const res = await create({ name: 'X', gatewayUrl: OSC_URL, authMode: 'static', token: STATIC_TOKEN });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('the OSC gateway only accepts OSC service tokens; use authMode osc');
  });

  it('oscServiceId is refused for static and must match ^[a-z0-9-]{1,64}$', async () => {
    expect((await create({ name: 'X', gatewayUrl: STATIC_URL, oscServiceId: 'eyevinn-tams-gateway' })).statusCode).toBe(400);
    expect((await create({ name: 'X', gatewayUrl: OSC_URL, oscServiceId: 'Bad.Id' })).statusCode).toBe(400);
  });

  it('validates name and token lengths', async () => {
    expect((await create({ name: '', gatewayUrl: STATIC_URL })).statusCode).toBe(400);
    expect((await create({ name: 'n'.repeat(101), gatewayUrl: STATIC_URL })).statusCode).toBe(400);
    expect((await create({ name: 'X', gatewayUrl: STATIC_URL, token: 't'.repeat(4097) })).statusCode).toBe(400);
    expect((await create({ gatewayUrl: STATIC_URL })).statusCode).toBe(400);
  });

  it('refuses user info, query, fragment, non-http(s) and malformed URLs', async () => {
    for (const gatewayUrl of [
      'https://user:pw@tams.example.com',
      'https://tams.example.com/?a=1',
      'https://tams.example.com/#frag',
      'ftp://tams.example.com',
      'not a url',
      'http://tams.example.com',
    ]) {
      const res = await create({ name: 'X', gatewayUrl });
      expect(res.statusCode, gatewayUrl).toBe(400);
    }
    expect(store.size).toBe(0);
  });

  it('refuses a private address naming TRUSTED_TAMS_HOSTS; accepts it (also over http) when allowlisted', async () => {
    const res = await create({ name: 'LAN', gatewayUrl: 'http://192.168.1.50:8000' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/TRUSTED_TAMS_HOSTS/);
    expect((await create({ name: 'LAN', gatewayUrl: 'https://localhost:8000' })).statusCode).toBe(400);

    mutable['trustedTamsHosts'] = ['192.168.1.0/24'];
    const ok = await create({ name: 'LAN', gatewayUrl: 'http://192.168.1.50:8000/tams/' });
    expect(ok.statusCode).toBe(201);
    expect(ok.json()).toMatchObject({ gatewayUrl: 'http://192.168.1.50:8000/tams', authMode: 'static' });
  });

  it('names are unique case-insensitively → 409', async () => {
    expect((await create({ name: 'Replay', gatewayUrl: STATIC_URL })).statusCode).toBe(201);
    const res = await create({ name: 'rePLAY', gatewayUrl: STATIC_URL });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/A TAMS connection named .* exists/);
  });

  it('503 when the database is unavailable', async () => {
    dbDown = true;
    const res = await create({ name: 'X', gatewayUrl: STATIC_URL });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'Database unavailable', statusCode: 503 });
  });
});

describe('GET list / read', () => {
  it('lists views sorted by name, with an explicit find limit', async () => {
    await create({ name: 'zulu', gatewayUrl: STATIC_URL, token: STATIC_TOKEN });
    await create({ name: 'Alpha', gatewayUrl: OSC_URL });
    await create({ name: 'mike', gatewayUrl: STATIC_URL });
    const res = await call('GET', '/api/v1/tams-connections');
    expect(res.statusCode).toBe(200);
    expect(res.json().connections.map((c: { name: string }) => c.name)).toEqual(['Alpha', 'mike', 'zulu']);
    const q = tamsDb.find.mock.calls.at(-1)![0] as { limit?: number; selector: unknown };
    expect(q.selector).toEqual({ type: 'tams-connection' });
    expect(q.limit).toBeGreaterThan(25);
  });

  it('read one, 404 for an unknown id, 503 when the DB is down', async () => {
    const id = (await create({ name: 'A', gatewayUrl: STATIC_URL, token: STATIC_TOKEN })).json().id;
    const res = await call('GET', `/api/v1/tams-connections/${id}`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id, tokenSet: true });

    const missing = await call('GET', '/api/v1/tams-connections/tamsconn-nope');
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: 'TAMS connection not found', statusCode: 404 });

    dbDown = true;
    expect((await call('GET', `/api/v1/tams-connections/${id}`)).statusCode).toBe(503);
    expect((await call('GET', '/api/v1/tams-connections')).statusCode).toBe(503);
  });
});

describe('PATCH /api/v1/tams-connections/:id', () => {
  it('renames, keeps the token when omitted, and clears it with token: null', async () => {
    const id = (await create({ name: 'A', gatewayUrl: STATIC_URL, token: STATIC_TOKEN })).json().id;
    const before = store.get(id)!.tokenEnc;

    const renamed = await call('PATCH', `/api/v1/tams-connections/${id}`, { name: 'B' });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json()).toMatchObject({ name: 'B', tokenSet: true });
    expect(renamed.json().appliesFrom).toBeUndefined();
    expect(store.get(id)!.tokenEnc).toBe(before);

    const replaced = await call('PATCH', `/api/v1/tams-connections/${id}`, { token: OTHER_TOKEN });
    expect(replaced.json().tokenSet).toBe(true);
    expect(store.get(id)!.tokenEnc).not.toBe(before);
    expect(JSON.stringify(store.get(id))).not.toContain(OTHER_TOKEN);

    const cleared = await call('PATCH', `/api/v1/tams-connections/${id}`, { token: null });
    expect(cleared.json().tokenSet).toBe(false);
    expect(store.get(id)!.tokenEnc).toBeUndefined();
  });

  it('a gatewayUrl on another origin drops the stored token unless a new one is given', async () => {
    const id = (await create({ name: 'A', gatewayUrl: STATIC_URL, token: STATIC_TOKEN })).json().id;
    const samePath = await call('PATCH', `/api/v1/tams-connections/${id}`, { gatewayUrl: `${STATIC_URL}/v7/` });
    expect(samePath.json()).toMatchObject({ gatewayUrl: `${STATIC_URL}/v7`, tokenSet: true });

    const moved = await call('PATCH', `/api/v1/tams-connections/${id}`, { gatewayUrl: 'https://other.example.com' });
    expect(moved.json()).toMatchObject({ gatewayUrl: 'https://other.example.com', tokenSet: false });

    const movedWithToken = await call('PATCH', `/api/v1/tams-connections/${id}`, {
      gatewayUrl: 'https://third.example.com', token: OTHER_TOKEN,
    });
    expect(movedWithToken.json()).toMatchObject({ tokenSet: true });
  });

  it('moving an inferred static connection to an OSC host re-infers osc and clears the token', async () => {
    const id = (await create({ name: 'A', gatewayUrl: STATIC_URL, token: STATIC_TOKEN })).json().id;
    const res = await call('PATCH', `/api/v1/tams-connections/${id}`, { gatewayUrl: OSC_URL });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ authMode: 'osc', modeOverridden: false, oscServiceId: 'eyevinn-tams-gateway', tokenSet: false });
    expect(store.get(id)!.tokenEnc).toBeUndefined();
  });

  it('osc refuses a token on patch; same validation as create', async () => {
    const id = (await create({ name: 'A', gatewayUrl: OSC_URL })).json().id;
    expect((await call('PATCH', `/api/v1/tams-connections/${id}`, { token: STATIC_TOKEN })).statusCode).toBe(400);
    expect((await call('PATCH', `/api/v1/tams-connections/${id}`, { gatewayUrl: 'http://10.0.0.5' })).statusCode).toBe(400);
    expect((await call('PATCH', `/api/v1/tams-connections/${id}`, { authMode: 'static' })).statusCode).toBe(400);
  });

  it('409 on a name clash, 404 for an unknown id', async () => {
    await create({ name: 'Taken', gatewayUrl: STATIC_URL });
    const id = (await create({ name: 'Mine', gatewayUrl: STATIC_URL })).json().id;
    expect((await call('PATCH', `/api/v1/tams-connections/${id}`, { name: 'TAKEN' })).statusCode).toBe(409);
    expect((await call('PATCH', `/api/v1/tams-connections/${id}`, { name: 'mine' })).statusCode).toBe(200);
    expect((await call('PATCH', '/api/v1/tams-connections/tamsconn-nope', { name: 'x' })).statusCode).toBe(404);
  });

  it('appliesFrom next-activation when a production using it is active', async () => {
    const id = (await create({ name: 'A', gatewayUrl: STATIC_URL })).json().id;
    productions = [{ _id: 'prod-1', status: 'active', tamsCapture: { connectionId: id } }];
    const res = await call('PATCH', `/api/v1/tams-connections/${id}`, { name: 'B' });
    expect(res.json()).toMatchObject({ name: 'B', appliesFrom: 'next-activation' });

    productions = [{ _id: 'prod-1', status: 'inactive', tamsCapture: { connectionId: id } }];
    expect((await call('PATCH', `/api/v1/tams-connections/${id}`, { name: 'C' })).json().appliesFrom).toBeUndefined();
  });
});

describe('DELETE /api/v1/tams-connections/:id', () => {
  it('204 when unreferenced, then 404', async () => {
    const id = (await create({ name: 'A', gatewayUrl: STATIC_URL })).json().id;
    expect((await call('DELETE', `/api/v1/tams-connections/${id}`)).statusCode).toBe(204);
    expect(store.has(id)).toBe(false);
    expect((await call('DELETE', `/api/v1/tams-connections/${id}`)).statusCode).toBe(404);
  });

  it('409 with productionIds while a production references it; the find has an explicit limit', async () => {
    const id = (await create({ name: 'A', gatewayUrl: STATIC_URL })).json().id;
    productions = [
      { _id: 'prod-1', status: 'inactive', tamsCapture: { connectionId: id } },
      { _id: 'prod-2', status: 'active', tamsCapture: { connectionId: id } },
      { _id: 'prod-3', status: 'active', tamsCapture: { connectionId: 'tamsconn-other' } },
    ];
    const res = await call('DELETE', `/api/v1/tams-connections/${id}`);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({
      error: 'TAMS connection is used by 2 production(s) and cannot be deleted',
      statusCode: 409,
      productionIds: ['prod-1', 'prod-2'],
    });
    expect(store.has(id)).toBe(true);
    const q = productionsDb.find.mock.calls.at(-1)![0] as { limit?: number; selector: Record<string, unknown> };
    expect(q.selector).toEqual({ type: 'production', 'tamsCapture.connectionId': id });
    expect(q.limit).toBeGreaterThan(25);
  });

  it('503 when the reference lookup fails', async () => {
    const id = (await create({ name: 'A', gatewayUrl: STATIC_URL })).json().id;
    productionsDb.find.mockRejectedValueOnce(down());
    expect((await call('DELETE', `/api/v1/tams-connections/${id}`)).statusCode).toBe(503);
  });
});

describe('POST /api/v1/tams-connections/:id/test', () => {
  it('osc: mints a SAT for the service id and GETs /service with it, no redirect followed', async () => {
    const id = (await create({ name: 'A', gatewayUrl: OSC_URL })).json().id;
    const res = await call('POST', `/api/v1/tams-connections/${id}/test`);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ ok: true, stage: 'done', gateway: { eventStreamMechanisms: ['webhooks'] } });
    expect(typeof body.latencyMs).toBe('number');
    const exchange = calls.find((c) => c.url === TOKEN_URL)!;
    expect(exchange).toBeDefined();
    const probe = calls.find((c) => c.url === `${OSC_URL}/service`)!;
    expect(probe).toMatchObject({ method: 'GET', auth: `Bearer ${SAT}`, redirect: 'manual', hasSignal: true });
  });

  it('osc without the instance OSC PAT → credential, no network call', async () => {
    mutable['oscPat'] = undefined;
    const id = (await create({ name: 'A', gatewayUrl: OSC_URL })).json().id;
    const res = await call('POST', `/api/v1/tams-connections/${id}/test`);
    expect(res.json()).toMatchObject({ ok: false, stage: 'credential' });
    expect(res.json().error).toMatch(/OscAccessToken/);
    expect(calls).toHaveLength(0);
  });

  it('osc SAT exchange refused → credential with the status', async () => {
    tokenService = 'refuse';
    mutable['oscPat'] = `${PAT_SECRET}-other`; // a PAT with no cached SAT
    const id = (await create({ name: 'A', gatewayUrl: OSC_URL })).json().id;
    const res = await call('POST', `/api/v1/tams-connections/${id}/test`);
    expect(res.json()).toMatchObject({ ok: false, stage: 'credential' });
    expect(res.json().error).toMatch(/HTTP 401/);
  });

  it('static: sends the decrypted token as Bearer; none set → no Authorization', async () => {
    const withToken = (await create({ name: 'A', gatewayUrl: STATIC_URL, token: STATIC_TOKEN })).json().id;
    expect((await call('POST', `/api/v1/tams-connections/${withToken}/test`)).json()).toMatchObject({ ok: true, stage: 'done' });
    expect(calls[0]).toMatchObject({ url: `${STATIC_URL}/service`, auth: `Bearer ${STATIC_TOKEN}` });

    calls = [];
    const without = (await create({ name: 'B', gatewayUrl: STATIC_URL })).json().id;
    expect((await call('POST', `/api/v1/tams-connections/${without}/test`)).json()).toMatchObject({ ok: true });
    expect(calls[0].auth).toBeUndefined();
  });

  it('static: an undecryptable stored token → credential', async () => {
    const id = (await create({ name: 'A', gatewayUrl: STATIC_URL, token: STATIC_TOKEN })).json().id;
    store.get(id)!.tokenEnc = 'encv1:AAAA';
    const res = await call('POST', `/api/v1/tams-connections/${id}/test`);
    expect(res.json()).toMatchObject({ ok: false, stage: 'credential' });
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['unreachable', 'connect'],
    ['unauthorized', 'auth'],
    ['forbidden', 'auth'],
    ['redirect', 'response'],
    ['html', 'response'],
    ['error', 'response'],
  ] as const)('gateway %s → stage %s', async (behaviour, stage) => {
    const id = (await create({ name: 'A', gatewayUrl: STATIC_URL, token: STATIC_TOKEN })).json().id;
    gateway = behaviour;
    const res = await call('POST', `/api/v1/tams-connections/${id}/test`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: false, stage });
    expect(calls.some((c) => c.url.startsWith('https://evil.example.net'))).toBe(false);
  });

  it('re-checks the host against TRUSTED_TAMS_HOSTS (allowlist changed since save) → connect, no call', async () => {
    mutable['trustedTamsHosts'] = ['10.0.0.0/8'];
    const id = (await create({ name: 'A', gatewayUrl: 'http://10.1.2.3:8000', token: STATIC_TOKEN })).json().id;
    mutable['trustedTamsHosts'] = [];
    const res = await call('POST', `/api/v1/tams-connections/${id}/test`);
    expect(res.json()).toMatchObject({ ok: false, stage: 'connect' });
    expect(res.json().error).toMatch(/TRUSTED_TAMS_HOSTS/);
    expect(calls).toHaveLength(0);
  });

  it('404 for an unknown id; 503 when the DB is down', async () => {
    expect((await call('POST', '/api/v1/tams-connections/tamsconn-nope/test')).statusCode).toBe(404);
    dbDown = true;
    expect((await call('POST', '/api/v1/tams-connections/tamsconn-nope/test')).statusCode).toBe(503);
  });
});

describe('log redaction (spec §5.1)', () => {
  it('the Fastify logger redacts tokenEnc and api_token, top level and nested', async () => {
    const before = logLines.length;
    app.log.info(
      {
        tokenEnc: 'encv1:CANARY-ENC',
        api_token: 'CANARY-API-TOKEN-1',
        doc: { tokenEnc: 'encv1:CANARY-ENC-2', token: 'CANARY-TOKEN' },
        block: { properties: { api_token: 'CANARY-API-TOKEN-2', gateway_url: 'https://tams.example.com' } },
      },
      'redaction probe',
    );
    const lines = logLines.slice(before).join('\n');
    expect(lines).toContain('redaction probe');
    for (const canary of ['CANARY-ENC', 'CANARY-API-TOKEN-1', 'CANARY-ENC-2', 'CANARY-TOKEN', 'CANARY-API-TOKEN-2']) {
      expect(lines).not.toContain(canary);
    }
    // The probe's own field names are not part of the "never logged" assertion.
    logLines.splice(before);
  });
});
