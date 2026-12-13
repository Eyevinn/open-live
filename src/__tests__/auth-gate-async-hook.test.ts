/**
 * Regression guard for the shared-key auth gate (issue #674, fastify
 * CVE-2026-133326 / GHSA-xf8g-mcp2-r5vm).
 *
 * The advisory is an auth bypass in fastify < 5.12.9 affecting async
 * `onRequest` hooks that reject by `return reply.status(...).send(...)` — the
 * exact pattern the API_KEY gate in `src/server.ts` uses, including the
 * branch that `await`s `resolveGuestScope` for a guest invite token on the
 * guest-eligible WHIP routes. These tests pin that a rejected request gets
 * its 401/403 AND never reaches the route handler.
 *
 * CouchDB, the WS controller and Strom (`fetch`) are mocked — no live
 * services required. API_KEY is set before importing the server so
 * config.apiKey (read once at module load) picks it up.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { GuestInviteDoc } from '../db/types.js';

const SHARED_KEY = 'test-secret-key';
const GUEST_SIGNING = 'test-hmac-secret';
process.env['API_KEY'] = SHARED_KEY;
process.env['GUEST_INVITE_SECRET'] = GUEST_SIGNING;

// ---- Mock CouchDB ----
// `invitesDb.get` is async and always misses, so a correctly-signed token for
// a revoked invite forces the gate to genuinely await `resolveGuestScope`
// before it can reject.
const prodDb = {
  get: vi.fn(async () => {
    throw Object.assign(new Error('not_found'), { statusCode: 404 });
  }),
  insert: vi.fn(),
  find: vi.fn(async () => ({ docs: [] })),
  findTrusted: vi.fn(async () => ({ docs: [] })),
};
const invitesDb = {
  get: vi.fn(async (): Promise<GuestInviteDoc> => {
    await new Promise((r) => setTimeout(r, 5));
    throw Object.assign(new Error('not_found'), { statusCode: 404 });
  }),
  insert: vi.fn(),
  destroy: vi.fn(),
  find: vi.fn(async () => ({ docs: [] })),
};
const sessionsDb = {
  get: vi.fn(),
  insert: vi.fn(),
  destroy: vi.fn(),
  find: vi.fn(async () => ({ docs: [] })),
};

vi.mock('../db/index.js', () => ({
  getDb: () => prodDb,
  getGuestInvitesDb: () => invitesDb,
  getGuestSessionsDb: () => sessionsDb,
  getSourcesDb: () => ({ get: vi.fn(), insert: vi.fn(), find: vi.fn(), destroy: vi.fn() }),
  getOutputsDb: () => ({ get: vi.fn(), insert: vi.fn(), find: vi.fn(), destroy: vi.fn() }),
  getGatewaysDb: () => ({ get: vi.fn(), insert: vi.fn(), find: vi.fn(), destroy: vi.fn() }),
  connectDb: vi.fn().mockResolvedValue(undefined),
  isDbReady: vi.fn().mockResolvedValue(true),
  isDbConnected: vi.fn().mockReturnValue(true),
}));

vi.mock('../ws/controller.js', () => ({
  default: async () => {},
  clearAudioState: vi.fn(),
  clearPipState: vi.fn(),
  clearFxState: vi.fn(),
  applyReturnMode: vi.fn().mockResolvedValue({ ok: true }),
}));

vi.mock('../lib/strom-token.js', () => ({
  getStromToken: vi.fn().mockResolvedValue(undefined),
}));

const PROBE_URL = '/api/v1/__auth-gate-probe';
const WHIP_URL = '/api/v1/productions/prod-1/whip/video_in_0';

let app: FastifyInstance;
let probeHandler: ReturnType<typeof vi.fn<() => Promise<{ reached: boolean }>>>;
let fetchSpy: ReturnType<typeof vi.fn>;
let buildServer: typeof import('../server.js')['buildServer'];
let generateGuestInviteToken: typeof import('../lib/guest-invite-token.js')['generateGuestInviteToken'];

beforeAll(async () => {
  ({ buildServer } = await import('../server.js'));
  ({ generateGuestInviteToken } = await import('../lib/guest-invite-token.js'));
});

beforeEach(async () => {
  vi.clearAllMocks();
  // Fresh app per test so the per-route WHIP rate limiter never interferes.
  app = await buildServer();
  // A probe route behind the /api/v1 gate whose handler we can observe directly.
  probeHandler = vi.fn(async () => ({ reached: true }));
  app.get(PROBE_URL, async () => probeHandler());
  // The WHIP handler proxies to Strom via fetch — any call means it ran.
  fetchSpy = vi.fn().mockResolvedValue({
    ok: true,
    status: 201,
    text: async () => 'v=0 mock-answer-sdp',
    headers: { get: () => null },
  });
  vi.stubGlobal('fetch', fetchSpy);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await app.close();
});

describe('shared-key auth gate (async onRequest hook, issue #674)', () => {
  it('positive control: the API key reaches the probe handler', async () => {
    const res = await app.inject({
      method: 'GET',
      url: PROBE_URL,
      headers: { authorization: `Bearer ${SHARED_KEY}` },
    });
    expect(res.statusCode).toBe(200);
    expect(probeHandler).toHaveBeenCalledTimes(1);
  });

  it('401s an /api/v1 route with no credentials and never runs the handler', async () => {
    const res = await app.inject({ method: 'GET', url: PROBE_URL });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ statusCode: 401 });
    expect(probeHandler).not.toHaveBeenCalled();
  });

  it('401s an /api/v1 route with a wrong key and never runs the handler', async () => {
    const res = await app.inject({
      method: 'GET',
      url: PROBE_URL,
      headers: { authorization: 'Bearer not-the-key' },
    });
    expect(res.statusCode).toBe(401);
    expect(probeHandler).not.toHaveBeenCalled();
  });

  it('401s a real /api/v1 route with a wrong key without touching the DB', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/productions',
      headers: { authorization: 'Bearer not-the-key' },
    });
    expect(res.statusCode).toBe(401);
    expect(prodDb.find).not.toHaveBeenCalled();
    expect(prodDb.findTrusted).not.toHaveBeenCalled();
  });

  it('rejects a forged guest token on the WHIP path and never runs the handler', async () => {
    const res = await app.inject({
      method: 'POST',
      url: WHIP_URL,
      headers: { authorization: 'Bearer olgi_v1_forged.payload', 'content-type': 'application/sdp' },
      payload: 'v=0',
    });
    expect([401, 403]).toContain(res.statusCode);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(prodDb.get).not.toHaveBeenCalled();
  });

  it('rejects a validly-signed token for a revoked invite after awaiting resolveGuestScope', async () => {
    const { token } = generateGuestInviteToken(
      { inviteId: 'invite-revoked', productionId: 'prod-1', exp: Math.floor(Date.now() / 1000) + 3600 },
      GUEST_SIGNING,
    );
    const res = await app.inject({
      method: 'POST',
      url: WHIP_URL,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/sdp' },
      payload: 'v=0',
    });
    expect([401, 403]).toContain(res.statusCode);
    // The async DB lookup inside resolveGuestScope actually ran ...
    expect(invitesDb.get).toHaveBeenCalledWith('invite-revoked');
    // ... and the gate's rejection stopped the request before the handler.
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(prodDb.get).not.toHaveBeenCalled();
  });
});
