/**
 * `StromClient.osc.*` (per-flow OSC PAT keys on Strom, OL-81 ticket 3, issue
 * #647, ADR-015 D7a) and scrubbing secrets from upstream error texts by value
 * (security consult req. 2, 3). A throwaway HTTP server stands in for Strom so
 * the real request path is exercised on the wire.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

const PAT = 'pat-SENTINEL-647-wire';
const FLOW_ID = '0b5c3a1e-7d2f-4c55-9e1a-2f3b4c5d6e7f';

interface Seen { method: string; url: string; body: string; auth: string | undefined }
const seen: Seen[] = [];
let reply: { status: number; body: unknown } = { status: 204, body: undefined };
/** Requests left that get no answer at all (a Strom that accepts and hangs). */
let hang = 0;
const hung: ServerResponse[] = [];

const stromServer: Server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    seen.push({ method: req.method ?? '', url: req.url ?? '', body, auth: req.headers.authorization });
    if (hang > 0) {
      hang--;
      hung.push(res);
      return;
    }
    if (reply.status === 204) {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(reply.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply.body));
  });
});

let baseUrl: string;
let StromClient: typeof import('../lib/strom.js').StromClient;
let StromClientError: typeof import('../lib/strom.js').StromClientError;
let stromUrlMayCarryPat: typeof import('../lib/strom.js').stromUrlMayCarryPat;
let mutableConfig: Record<string, unknown>;

beforeAll(async () => {
  await new Promise<void>((resolve) => stromServer.listen(0, '127.0.0.1', () => resolve()));
  baseUrl = `http://127.0.0.1:${(stromServer.address() as AddressInfo).port}`;
  ({ StromClient, StromClientError, stromUrlMayCarryPat } = await import('../lib/strom.js'));
  const { config } = await import('../config.js');
  mutableConfig = config as unknown as Record<string, unknown>;
});

afterAll(() => stromServer.close());

beforeEach(() => {
  seen.length = 0;
  reply = { status: 204, body: undefined };
  hang = 0;
  mutableConfig['oscPat'] = PAT;
});

afterEach(() => {
  for (const res of hung.splice(0)) res.destroy();
});

describe('StromClient.osc', () => {
  it('setPat: PUT /api/osc/pat/{flowId} with exactly { pat } in the body, nothing in the URL', async () => {
    const client = new StromClient({ baseUrl, token: 'sat-for-strom' });
    await client.osc.setPat(FLOW_ID, PAT);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.method).toBe('PUT');
    expect(seen[0]!.url).toBe(`/api/osc/pat/${FLOW_ID}`);
    expect(seen[0]!.url).not.toContain(PAT);
    expect(JSON.parse(seen[0]!.body)).toEqual({ pat: PAT });
    expect(seen[0]!.auth).toBe('Bearer sat-for-strom');
  });

  it.each([
    ['not a uuid', 'flow-1'],
    ['path traversal', '../../api/flows'],
    ['upper-case / too long', `${FLOW_ID.toUpperCase()}x`],
  ])('refuses a key that is not a flow id (%s) before any request', async (_label, key) => {
    const client = new StromClient({ baseUrl });
    await expect(client.osc.setPat(key, PAT)).rejects.toThrow('UUID');
    await expect(client.osc.deletePat(key)).rejects.toThrow('UUID');
    expect(seen).toHaveLength(0);
  });

  it('refuses an empty PAT', async () => {
    await expect(new StromClient({ baseUrl }).osc.setPat(FLOW_ID, '')).rejects.toThrow('empty');
    expect(seen).toHaveLength(0);
  });

  it('refuses to send the PAT over plain http to a public host', async () => {
    await expect(new StromClient({ baseUrl: 'http://strom.example.com' }).osc.setPat(FLOW_ID, PAT)).rejects.toThrow('https');
  });

  it.each([
    ['https://strom.example.com', true],
    ['http://127.0.0.1:8080', true],
    ['http://localhost:8080', true],
    ['http://10.1.2.3', true],
    ['http://strom:8080', true],
    ['http://strom.open-live.svc.cluster.local', true],
    ['http://strom.example.com', false],
    ['http://203.0.113.10', false],
    ['ftp://strom', false],
  ])('stromUrlMayCarryPat(%s) = %s', (url, ok) => {
    expect(stromUrlMayCarryPat(url)).toBe(ok);
  });

  it('deletePat: DELETE /api/osc/pat/{flowId}', async () => {
    await new StromClient({ baseUrl }).osc.deletePat(FLOW_ID);
    expect(seen[0]).toMatchObject({ method: 'DELETE', url: `/api/osc/pat/${FLOW_ID}`, body: '' });
  });

  it('listPats keeps only string keys', async () => {
    reply = { status: 200, body: { keys: [FLOW_ID, 7, null, { pat: 'x' }], tokens: ['nope'] } };
    await expect(new StromClient({ baseUrl }).osc.listPats()).resolves.toEqual({ keys: [FLOW_ID] });
  });

  it('a Strom error that echoes the PAT is scrubbed from the thrown message', async () => {
    reply = { status: 400, body: { error: `bad body {"pat":"${PAT}"}` } };
    const err = await new StromClient({ baseUrl }).osc.setPat(FLOW_ID, PAT).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StromClientError);
    expect((err as Error).message).not.toContain(PAT);
    expect((err as Error).message).toContain('[REDACTED]');
    expect((err as InstanceType<typeof StromClientError>).status).toBe(400);
  });
});

describe('PAT calls are bounded and a timeout is retried (consult req. 9)', () => {
  it('a PUT that Strom never answers times out, is retried, and the retry succeeds', async () => {
    const { retryTransient, __setTamsRetrySleepForTests } = await import('../lib/tams-credentials.js');
    __setTamsRetrySleepForTests(() => Promise.resolve());
    try {
      hang = 1;
      const client = new StromClient({ baseUrl, oscPatTimeoutMs: 150 });
      const log = vi.fn();
      await retryTransient(() => client.osc.setPat(FLOW_ID, PAT), { log });
      expect(seen.filter((x) => x.method === 'PUT')).toHaveLength(2);
      expect(log).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith({ attempt: 1, status: 0, willRetry: true });
    } finally {
      __setTamsRetrySleepForTests(undefined);
    }
  });

  it('deletePat and listPats time out too, as StromClientError status 0', async () => {
    const client = new StromClient({ baseUrl, oscPatTimeoutMs: 150 });
    hang = 2;
    for (const call of [() => client.osc.deletePat(FLOW_ID), () => client.osc.listPats()]) {
      const err = await call().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(StromClientError);
      expect((err as InstanceType<typeof StromClientError>).status).toBe(0);
      expect((err as Error).message).toContain('did not answer within 150 ms');
    }
  });

  it('only a network error or timeout counts as transient when there is no HTTP status', async () => {
    const { isTransientOscFailure } = await import('../lib/tams-credentials.js');
    expect(isTransientOscFailure(new StromClientError(0, 'Strom did not answer within 5000 ms'))).toBe(true);
    expect(isTransientOscFailure(new DOMException('timed out', 'TimeoutError'))).toBe(true);
    expect(isTransientOscFailure(new TypeError('fetch failed'))).toBe(true);
    expect(isTransientOscFailure(new Error('SAT exchange failed: 503 Service Unavailable — x'))).toBe(true);
    expect(isTransientOscFailure(new SyntaxError('Unexpected token < in JSON'))).toBe(false);
    expect(isTransientOscFailure(new TypeError('x is not a function'))).toBe(false);
    expect(isTransientOscFailure(new Error('something else'))).toBe(false);
    expect(isTransientOscFailure(new StromClientError(401, 'nope'))).toBe(false);
  });

  it('starts no new attempt after the overall deadline', async () => {
    const { retryTransient, __setTamsRetrySleepForTests } = await import('../lib/tams-credentials.js');
    __setTamsRetrySleepForTests(() => Promise.resolve());
    try {
      const op = vi.fn().mockRejectedValue(new StromClientError(503, 'busy'));
      await expect(retryTransient(op, { deadlineMs: 0 })).rejects.toBeInstanceOf(StromClientError);
      expect(op).toHaveBeenCalledTimes(1);
      op.mockClear();
      await expect(retryTransient(op)).rejects.toBeInstanceOf(StromClientError);
      expect(op).toHaveBeenCalledTimes(5);
    } finally {
      __setTamsRetrySleepForTests(undefined);
    }
  });
});

describe('scrubSecrets', () => {
  it('replaces instance secrets and per-call extras by value, longest first', async () => {
    const { scrubSecrets } = await import('../lib/secret-scrub.js');
    mutableConfig['oscPat'] = 'abcd-1234';
    expect(scrubSecrets('x abcd-1234 y abcd-1234-extra z', ['abcd-1234-extra'])).toBe('x [REDACTED] y [REDACTED] z');
    expect(scrubSecrets('short abc', ['abc'])).toBe('short abc');
  });

  it('the OSC token-exchange error body is scrubbed of the PAT', async () => {
    vi.resetModules();
    const realFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(`{"error":"bad token ${PAT}"}`, { status: 401, statusText: 'Unauthorized' }));
    try {
      const { getOscServiceToken } = await import('../lib/strom-token.js');
      const err = await getOscServiceToken(PAT, 'eyevinn-tams-gateway').catch((e: unknown) => e);
      expect((err as Error).message).toContain('SAT exchange failed: 401');
      expect((err as Error).message).not.toContain(PAT);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
