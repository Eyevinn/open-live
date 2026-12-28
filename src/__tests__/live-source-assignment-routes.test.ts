/**
 * `POST` / `DELETE /api/v1/productions/:id/sources` while a show is running
 * (`docs/specs/audio-stream-selection.md` §9.4.1): anything that changes which
 * source is on an input is refused with 409. CouchDB is mocked and enforces the
 * revision conflict.
 */

import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { ProductionDoc, ProductionStatus } from '../db/types.js';

process.env['API_KEY'] = 'test-secret-key';

const mockGet = vi.fn();
const mockInsert = vi.fn();

vi.mock('../db/index.js', () => ({
  getDb: () => ({ get: mockGet, insert: mockInsert, find: vi.fn(), findTrusted: vi.fn() }),
  getOutputsDb: () => ({ get: vi.fn(), find: vi.fn(), insert: vi.fn(), destroy: vi.fn() }),
  getSourcesDb: () => ({ get: vi.fn() }),
  getGuestInvitesDb: () => ({ find: vi.fn(async () => ({ docs: [] })), destroy: vi.fn() }),
  getGuestSessionsDb: () => ({ find: vi.fn(async () => ({ docs: [] })), insert: vi.fn() }),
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
}));

import { buildServer } from '../server.js';

function production(status: ProductionStatus): ProductionDoc {
  return {
    _id: 'prod-1',
    _rev: '1-a',
    type: 'production',
    name: 'Show',
    status,
    sources: [{ sourceId: 'src-a', mixerInput: 'video_in_0' }],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  } as ProductionDoc;
}

let app: FastifyInstance;
const headers = { 'x-api-key': 'test-secret-key' };
const base = '/api/v1/productions/prod-1/sources';

const assign = (mixerInput: string, sourceId: string) =>
  app.inject({ method: 'POST', url: base, headers, payload: { mixerInput, sourceId } });
const unassign = (mixerInput: string) =>
  app.inject({ method: 'DELETE', url: `${base}/${mixerInput}`, headers });

const changes = [
  { name: 'adds an input', send: () => assign('video_in_1', 'src-b') },
  { name: 'adds the same source on another input', send: () => assign('video_in_1', 'src-a') },
  { name: 'repoints an input', send: () => assign('video_in_0', 'src-b') },
  { name: 'removes an input', send: () => unassign('video_in_0') },
];

beforeAll(async () => {
  app = await buildServer();
});

beforeEach(() => {
  mockGet.mockReset();
  mockInsert.mockReset().mockResolvedValue({ ok: true, rev: '2-a' });
});

describe.each(['active', 'activating'] as const)('input assignments while %s', (status) => {
  beforeEach(() => {
    mockGet.mockResolvedValue(production(status));
  });

  it.each(changes)('refuses a request that $name', async ({ send }) => {
    const res = await send();
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ statusCode: 409, error: expect.stringContaining('Deactivate it first') });
    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it('accepts the source already on the input', async () => {
    expect((await assign('video_in_0', 'src-a')).statusCode).toBe(201);
    expect(mockInsert).toHaveBeenCalledTimes(1);
  });

  it('still answers 404 for an input with no assignment', async () => {
    expect((await unassign('video_in_5')).statusCode).toBe(404);
  });
});

describe.each(['inactive', 'ended'] as const)('input assignments while %s', (status) => {
  it.each(changes)('accepts a request that $name', async ({ send }) => {
    mockGet.mockResolvedValue(production(status));
    expect((await send()).statusCode).toBeLessThan(300);
    expect(mockInsert).toHaveBeenCalledTimes(1);
  });
});

describe('a show that starts between the read and the write', () => {
  it.each(changes)('refuses a request that $name', async ({ send }) => {
    mockGet.mockResolvedValueOnce(production('inactive')).mockResolvedValue(production('activating'));
    mockInsert.mockRejectedValueOnce(Object.assign(new Error('Document update conflict.'), { statusCode: 409 }));
    expect((await send()).statusCode).toBe(409);
    expect(mockInsert).toHaveBeenCalledTimes(1);
  });
});
