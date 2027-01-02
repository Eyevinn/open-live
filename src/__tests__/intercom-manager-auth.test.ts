/**
 * intercom-manager auth modes (issue #598, `docs/specs/guest-talkback.md` OQ3).
 *
 * - `direct` (default): `INTERCOM_MANAGER_TOKEN` is the Bearer as-is.
 * - `osc`: the token is an OSC PAT exchanged for a Service Access Token scoped
 *   to `eyevinn-intercom-manager` (the strom-token.ts exchange, generalised to
 *   take a serviceId), and the SAT is sent as the Bearer on management calls.
 *
 * Config is read at import time, so each test sets env and re-imports a clean
 * module graph (`vi.resetModules()`).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const TOKEN_URL = 'https://token.svc.prod.osaas.io/servicetoken';
const MANAGER = 'https://intercom.example.com/api/v1';

function mockFetch(calls: Array<{ url: string; auth?: string; pat?: string; body?: unknown }>) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const u = String(url);
    const headers = new Headers(init?.headers as HeadersInit);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({
      url: u,
      auth: headers.get('authorization') ?? undefined,
      pat: headers.get('x-pat-jwt') ?? undefined,
      body,
    });
    if (u === TOKEN_URL) {
      return new Response(
        JSON.stringify({ token: `sat-for-${body.serviceId}`, expiry: Math.floor(Date.now() / 1000) + 3600 }),
        { status: 200 },
      );
    }
    if (u === `${MANAGER}/production/7/line`) {
      return new Response(JSON.stringify([{ name: 'guest-video_in_0', id: '3', smbConferenceId: 'c', participants: [] }]), {
        status: 200,
      });
    }
    throw new Error(`unexpected fetch ${u}`);
  });
}

describe('intercom-manager auth mode', () => {
  beforeEach(() => {
    vi.resetModules();
    process.env['INTERCOM_MANAGER_URL'] = MANAGER;
    process.env['INTERCOM_MANAGER_TOKEN'] = 'pat-or-key';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env['INTERCOM_MANAGER_AUTH_MODE'];
    delete process.env['STROM_AUTH_MODE'];
    delete process.env['INTERCOM_WHIP_AUTH_KEY'];
  });

  it('direct (default): sends INTERCOM_MANAGER_TOKEN as the Bearer, no token exchange', async () => {
    const calls: Array<{ url: string; auth?: string }> = [];
    mockFetch(calls);
    const { provisionGuestLine } = await import('../lib/intercom-manager.js');

    const line = await provisionGuestLine({ intercomProductionId: '7', productionId: 'p', lineName: 'guest-video_in_0' });

    expect(line.id).toBe('3');
    expect(calls.map((c) => c.url)).toEqual([`${MANAGER}/production/7/line`]);
    expect(calls[0].auth).toBe('Bearer pat-or-key');
  });

  it('osc: exchanges the PAT for an eyevinn-intercom-manager SAT and sends the SAT', async () => {
    process.env['INTERCOM_MANAGER_AUTH_MODE'] = 'osc';
    const calls: Array<{ url: string; auth?: string; pat?: string; body?: unknown }> = [];
    mockFetch(calls);
    const { provisionGuestLine } = await import('../lib/intercom-manager.js');

    await provisionGuestLine({ intercomProductionId: '7', productionId: 'p', lineName: 'guest-video_in_0' });
    await provisionGuestLine({ intercomProductionId: '7', productionId: 'p', lineName: 'guest-video_in_0' });

    const exchanges = calls.filter((c) => c.url === TOKEN_URL);
    // The SAT is cached: one exchange for two provisions.
    expect(exchanges).toHaveLength(1);
    expect(exchanges[0].pat).toBe('Bearer pat-or-key');
    expect(exchanges[0].body).toEqual({ serviceId: 'eyevinn-intercom-manager' });
    const managerCalls = calls.filter((c) => c.url.startsWith(MANAGER));
    expect(managerCalls.every((c) => c.auth === 'Bearer sat-for-eyevinn-intercom-manager')).toBe(true);
  });

  it('osc: a failed SAT exchange surfaces as IntercomManagerError (join degrades)', async () => {
    process.env['INTERCOM_MANAGER_AUTH_MODE'] = 'osc';
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('denied', { status: 401 }));
    const { provisionGuestLine, IntercomManagerError } = await import('../lib/intercom-manager.js');

    await expect(
      provisionGuestLine({ intercomProductionId: '7', productionId: 'p', lineName: 'guest-video_in_0' }),
    ).rejects.toBeInstanceOf(IntercomManagerError);
  });

  it('keeps separate SAT caches per OSC service (Strom vs intercom-manager)', async () => {
    const calls: Array<{ url: string; body?: unknown }> = [];
    mockFetch(calls);
    const { getStromToken, getOscServiceToken } = await import('../lib/strom-token.js');

    expect(await getStromToken('pat')).toBe('sat-for-eyevinn-strom');
    expect(await getOscServiceToken('pat', 'eyevinn-intercom-manager')).toBe('sat-for-eyevinn-intercom-manager');
    expect(await getStromToken('pat')).toBe('sat-for-eyevinn-strom');

    expect(calls.filter((c) => c.url === TOKEN_URL).map((c) => c.body)).toEqual([
      { serviceId: 'eyevinn-strom' },
      { serviceId: 'eyevinn-intercom-manager' },
    ]);
  });

  // Talkback WHIP/WHEP proxy auth (issue #599, guest-talkback spec §7 / OQ3; #766).
  it('talkback, direct: sends INTERCOM_WHIP_AUTH_KEY, not the management token', async () => {
    process.env['INTERCOM_WHIP_AUTH_KEY'] = 'whip-key';
    const { talkbackAuthorization } = await import('../lib/intercom-manager.js');
    expect(await talkbackAuthorization()).toEqual({ Authorization: 'Bearer whip-key' });
  });

  it('talkback, direct with INTERCOM_WHIP_AUTH_KEY unset: no Authorization', async () => {
    const { talkbackAuthorization } = await import('../lib/intercom-manager.js');
    expect(await talkbackAuthorization()).toEqual({});
  });

  it('talkback, osc without a WHIP key: sends the eyevinn-intercom-manager SAT as the Bearer, no cookie', async () => {
    process.env['INTERCOM_MANAGER_AUTH_MODE'] = 'osc';
    const calls: Array<{ url: string; body?: unknown }> = [];
    mockFetch(calls);
    const { talkbackAuthorization } = await import('../lib/intercom-manager.js');
    expect(await talkbackAuthorization()).toEqual({ Authorization: 'Bearer sat-for-eyevinn-intercom-manager' });
    expect(calls.map((c) => c.body)).toEqual([{ serviceId: 'eyevinn-intercom-manager' }]);
  });

  it('talkback, osc with INTERCOM_WHIP_AUTH_KEY (#766): Bearer is the WHIP key, the SAT goes in the cookie', async () => {
    process.env['INTERCOM_MANAGER_AUTH_MODE'] = 'osc';
    process.env['INTERCOM_WHIP_AUTH_KEY'] = 'whip-key';
    mockFetch([]);
    const { talkbackAuthorization } = await import('../lib/intercom-manager.js');
    expect(await talkbackAuthorization()).toEqual({
      Authorization: 'Bearer whip-key',
      Cookie: 'eyevinn-intercom-manager.sat=Bearer%20sat-for-eyevinn-intercom-manager',
    });
  });

  it('osc with a WHIP key: management calls still send the SAT as the Bearer and no cookie', async () => {
    process.env['INTERCOM_MANAGER_AUTH_MODE'] = 'osc';
    process.env['INTERCOM_WHIP_AUTH_KEY'] = 'whip-key';
    const seen: Array<{ url: string; auth: string | null; cookie: string | null }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const u = String(url);
      const h = new Headers(init?.headers as HeadersInit);
      seen.push({ url: u, auth: h.get('authorization'), cookie: h.get('cookie') });
      if (u === TOKEN_URL) {
        return new Response(JSON.stringify({ token: 'sat-x', expiry: Math.floor(Date.now() / 1000) + 3600 }), { status: 200 });
      }
      return new Response(JSON.stringify([{ name: 'guest-video_in_0', id: '3', smbConferenceId: 'c', participants: [] }]), {
        status: 200,
      });
    });
    const { provisionGuestLine } = await import('../lib/intercom-manager.js');
    await provisionGuestLine({ intercomProductionId: '7', productionId: 'p', lineName: 'guest-video_in_0' });
    const mgmt = seen.filter((c) => c.url.startsWith(MANAGER));
    expect(mgmt.length).toBeGreaterThan(0);
    expect(mgmt.every((c) => c.auth === 'Bearer sat-x' && c.cookie === null)).toBe(true);
  });
});

describe('talkback proxy, osc mode with a WHIP key (#766)', () => {
  const SAT = 'sat-secret-value/with+chars';
  const ENCODED = encodeURIComponent(`Bearer ${SAT}`);
  const SESSION = '0f8fad5b-d9cb-469f-a165-70867728950e';

  beforeEach(() => {
    vi.resetModules();
    process.env['INTERCOM_MANAGER_URL'] = MANAGER;
    process.env['INTERCOM_MANAGER_TOKEN'] = 'pat-or-key';
    process.env['INTERCOM_MANAGER_AUTH_MODE'] = 'osc';
    process.env['INTERCOM_WHIP_AUTH_KEY'] = 'whip-key';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env['INTERCOM_MANAGER_AUTH_MODE'];
    delete process.env['INTERCOM_WHIP_AUTH_KEY'];
  });

  function managerMock(answer: (u: string, init?: RequestInit) => Response | Promise<Response>) {
    const seen: Array<{ url: string; method?: string; auth: string | null; cookie: string | null; redirect?: string }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const u = String(url);
      const h = new Headers(init?.headers as HeadersInit);
      if (u === TOKEN_URL) {
        return new Response(JSON.stringify({ token: SAT, expiry: Math.floor(Date.now() / 1000) + 3600 }), { status: 200 });
      }
      seen.push({ url: u, method: init?.method, auth: h.get('authorization'), cookie: h.get('cookie'), redirect: init?.redirect });
      return answer(u, init);
    });
    return seen;
  }

  const log = () => ({ warn: vi.fn() });

  it('WHIP offer: sends Bearer <WHIP key> and the SAT cookie, redirect manual', async () => {
    const seen = managerMock(
      () =>
        new Response('v=0 answer', {
          status: 201,
          headers: { location: `/api/v1/whip/7/3/${SESSION}`, etag: `"${SESSION}"` },
        }),
    );
    const { postTalkbackOffer } = await import('../lib/intercom-manager.js');
    const r = await postTalkbackOffer({ kind: 'whip', productionId: '7', lineId: '3', username: 'g', sdp: 'v=0', log: log() });
    expect(r).toEqual({ ok: true, sessionId: SESSION, answer: 'v=0 answer' });
    expect(seen).toEqual([
      {
        url: `${MANAGER}/whip/7/3/g`,
        method: 'POST',
        auth: 'Bearer whip-key',
        cookie: `eyevinn-intercom-manager.sat=${ENCODED}`,
        redirect: 'manual',
      },
    ]);
  });

  it('WHEP DELETE: sends Bearer <WHIP key> and the SAT cookie, redirect manual', async () => {
    const seen = managerMock(() => new Response(null, { status: 200 }));
    const { deleteTalkbackSession } = await import('../lib/intercom-manager.js');
    const r = await deleteTalkbackSession({ kind: 'whep', productionId: '7', lineId: '3', sessionId: SESSION, log: log() });
    expect(r).toEqual({ ok: true, outcome: 'deleted' });
    expect(seen[0]).toMatchObject({
      method: 'DELETE',
      auth: 'Bearer whip-key',
      cookie: `eyevinn-intercom-manager.sat=${ENCODED}`,
      redirect: 'manual',
    });
  });

  it('a manager 406 body echoing the SAT (raw and cookie form) is scrubbed', async () => {
    managerMock(() => new Response(JSON.stringify({ message: `bad ${SAT} and ${ENCODED} and whip-key` }), { status: 406 }));
    const { postTalkbackOffer } = await import('../lib/intercom-manager.js');
    const r = await postTalkbackOffer({ kind: 'whip', productionId: '7', lineId: '3', username: 'g', sdp: 'v=0', log: log() });
    expect(r.ok).toBe(false);
    const err = (r as { error: string }).error;
    expect(err).not.toContain(SAT);
    expect(err).not.toContain(ENCODED);
    expect(err).not.toContain('whip-key');
    expect(err).toContain('[REDACTED]');
  });

  it('a network error mentioning the SAT cookie is scrubbed before it is logged', async () => {
    managerMock(() => {
      throw new Error(`socket hang up; Cookie: eyevinn-intercom-manager.sat=${ENCODED}`);
    });
    const { postTalkbackOffer } = await import('../lib/intercom-manager.js');
    const l = log();
    const r = await postTalkbackOffer({ kind: 'whip', productionId: '7', lineId: '3', username: 'g', sdp: 'v=0', log: l });
    expect(r).toMatchObject({ ok: false, status: 502 });
    const logged = JSON.stringify(l.warn.mock.calls);
    expect(logged).not.toContain(ENCODED);
    expect(logged).not.toContain(SAT);
  });

  it('a 401 warning names both the env and the stored WHIP key', async () => {
    managerMock(() => new Response('no', { status: 401 }));
    const { postTalkbackOffer } = await import('../lib/intercom-manager.js');
    const l = log();
    await postTalkbackOffer({ kind: 'whip', productionId: '7', lineId: '3', username: 'g', sdp: 'v=0', log: l });
    const msg = String(l.warn.mock.calls[0]?.[1]);
    expect(msg).toContain('INTERCOM_WHIP_AUTH_KEY');
    expect(msg).toContain('stored key');
  });
});
