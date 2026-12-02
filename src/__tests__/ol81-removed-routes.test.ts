/**
 * OL-82 ticket 4 (issue #662, `docs/specs/tams-storage-output.md` §3.5, #657 AC6):
 * the OL-81 TAMS routes are gone and answer 404, and a source assignment that
 * still sends the OL-81 `capture` flag is refused with 400 instead of being
 * silently stripped.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { ProductionDoc } from '../db/types.js';

const mockGet = vi.fn();
const mockInsert = vi.fn();
const mockFind = vi.fn();
const mockSourceGet = vi.fn();

vi.mock('../db/index.js', () => ({
  getDb: () => ({ get: mockGet, insert: mockInsert, find: mockFind, findTrusted: mockFind }),
  getSourcesDb: () => ({ get: mockSourceGet, find: mockFind }),
  getOutputsDb: () => ({ get: vi.fn(), find: mockFind }),
  getStorageConnectionsDb: () => ({ get: vi.fn(), find: mockFind }),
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

import { buildServer } from '../server.js';
import { SOURCE_CAPTURE_REMOVED_ERROR } from '../routes/productions.js';

function production(): ProductionDoc {
  return {
    _id: 'prod-1',
    _rev: '1-abc',
    type: 'production',
    name: 'P',
    status: 'inactive',
    sources: [],
    pipeline: { stromConfig: null, status: 'stopped' },
    graphics: [],
    macros: [],
    tally: { pgm: null, pvw: null },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

let app: FastifyInstance;
beforeAll(async () => {
  app = await buildServer();
});
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  vi.clearAllMocks();
  mockFind.mockResolvedValue({ docs: [] });
  mockGet.mockResolvedValue(production());
  mockInsert.mockResolvedValue({ ok: true, id: 'prod-1', rev: '2-new' });
  mockSourceGet.mockResolvedValue({ _id: 'src-srt', type: 'source', name: 'Cam', streamType: 'srt', address: '' });
});

describe('removed OL-81 routes answer 404 (spec §3.5)', () => {
  const body = { name: 'X', gatewayUrl: 'https://tams.example.com', enabled: true, capture: true };
  it.each([
    ['GET', '/api/v1/tams-connections'],
    ['POST', '/api/v1/tams-connections'],
    ['GET', '/api/v1/tams-connections/tamsconn-1'],
    ['PATCH', '/api/v1/tams-connections/tamsconn-1'],
    ['DELETE', '/api/v1/tams-connections/tamsconn-1'],
    ['POST', '/api/v1/tams-connections/tamsconn-1/test'],
    ['GET', '/api/v1/productions/prod-1/tams-capture'],
    ['PUT', '/api/v1/productions/prod-1/tams-capture'],
    ['DELETE', '/api/v1/productions/prod-1/tams-capture'],
    ['PUT', '/api/v1/productions/prod-1/sources/video_in_0/capture'],
  ] as const)('%s %s → 404', async (method, url) => {
    const withBody = method === 'POST' || method === 'PUT' || method === 'PATCH';
    const res = await app.inject({ method, url, ...(withBody ? { payload: body } : {}) });
    expect(res.statusCode).toBe(404);
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it('the replacement status route is still there', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/productions/prod-1/tams-status' });
    expect(res.statusCode).not.toBe(404);
  });
});

describe('POST /api/v1/productions/:id/sources refuses capture (spec §3.5)', () => {
  it.each([true, false, null, 'yes'])('capture: %s → 400 with the spec text, nothing written', async (capture) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/productions/prod-1/sources',
      payload: { sourceId: 'src-srt', mixerInput: 'video_in_0', capture },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "capture was removed; choose sources in the tams output assignment's feeds" });
    expect(SOURCE_CAPTURE_REMOVED_ERROR).toBe("capture was removed; choose sources in the tams output assignment's feeds");
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it('an assignment without capture is still accepted', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/productions/prod-1/sources',
      payload: { sourceId: 'src-srt', mixerInput: 'video_in_0' },
    });
    expect(res.statusCode).toBe(201);
    const stored = mockInsert.mock.calls.at(-1)![0] as ProductionDoc;
    expect(stored.sources).toEqual([{ sourceId: 'src-srt', mixerInput: 'video_in_0' }]);
  });
});
