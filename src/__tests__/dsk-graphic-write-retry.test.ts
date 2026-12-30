/**
 * POST/DELETE /api/v1/productions/:id/graphics retry a CouchDB revision
 * conflict instead of reporting it as "Production not found" (issue #761,
 * OL-130). A source change saved right before a DSK change bumps the doc's
 * `_rev`; the DSK write must re-read the doc and re-apply its change, keeping
 * the source change.
 *
 * CouchDB and the WS controller are mocked — no real services required.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { buildServer } from '../server.js';

const mockGet = vi.fn();
const mockInsert = vi.fn();
const mockFind = vi.fn();

vi.mock('../db/index.js', () => ({
  getDb: () => ({ get: mockGet, insert: mockInsert, find: mockFind }),
  getSourcesDb: () => ({ get: mockGet }),
  getOutputsDb: () => ({ get: mockGet }),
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

function makeProductionDoc(overrides: Record<string, unknown> = {}) {
  return {
    _id: 'prod-1',
    _rev: '1-a',
    type: 'production',
    name: 'Test Production',
    status: 'inactive',
    sources: [] as Array<{ sourceId: string; mixerInput: string }>,
    graphicAssignments: [] as Array<{ graphicId: string; dskInput: string }>,
    pipeline: { stromConfig: null, status: 'stopped' },
    graphics: [],
    macros: [],
    tally: { pgm: null, pvw: null },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

/** The error nano throws for a stale `_rev`. */
function conflict(): Error {
  return Object.assign(new Error('Document update conflict.'), { statusCode: 409 });
}

const sourceChange = { sourceId: 'src-b', mixerInput: 'video_in_1' };

/**
 * First read is the doc before the source change; the first insert loses to
 * the source change (409). Every later read sees the source change.
 */
function setUpConcurrentSourceChange(base: ReturnType<typeof makeProductionDoc>) {
  const afterSourceChange = { ...base, _rev: '2-b', sources: [...base.sources, sourceChange] };
  mockGet.mockResolvedValueOnce(base).mockResolvedValue(afterSourceChange);
  mockInsert.mockRejectedValueOnce(conflict()).mockResolvedValue({ ok: true, id: base._id, rev: '3-c' });
}

function lastInserted() {
  return mockInsert.mock.calls.at(-1)![0];
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGet.mockReset();
  mockInsert.mockReset();
  mockFind.mockResolvedValue({ docs: [] });
});

describe('POST /api/v1/productions/:id/graphics — revision conflicts (#761)', () => {
  it('retries a 409, keeps the concurrent source change and returns 201', async () => {
    setUpConcurrentSourceChange(makeProductionDoc({ sources: [{ sourceId: 'src-a', mixerInput: 'video_in_0' }] }));
    const app = await buildServer();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/productions/prod-1/graphics',
      payload: { graphicId: 'gfx-1', dskInput: 'dsk_in_0' },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ graphicId: 'gfx-1', dskInput: 'dsk_in_0', _rev: '3-c' });
    expect(mockInsert).toHaveBeenCalledTimes(2);
    const saved = lastInserted();
    expect(saved._rev).toBe('2-b');
    expect(saved.sources).toEqual([{ sourceId: 'src-a', mixerInput: 'video_in_0' }, sourceChange]);
    expect(saved.graphicAssignments).toEqual([{ graphicId: 'gfx-1', dskInput: 'dsk_in_0' }]);
  });

  it('replaces an existing assignment on the same pad on the retried doc', async () => {
    setUpConcurrentSourceChange(makeProductionDoc({
      graphicAssignments: [{ graphicId: 'gfx-old', dskInput: 'dsk_in_0' }, { graphicId: 'gfx-2', dskInput: 'dsk_in_1' }],
    }));
    const app = await buildServer();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/productions/prod-1/graphics',
      payload: { graphicId: 'gfx-new', dskInput: 'dsk_in_0' },
    });
    expect(res.statusCode).toBe(201);
    expect(lastInserted().graphicAssignments).toEqual([
      { graphicId: 'gfx-new', dskInput: 'dsk_in_0' },
      { graphicId: 'gfx-2', dskInput: 'dsk_in_1' },
    ]);
    expect(lastInserted().sources).toEqual([sourceChange]);
  });

  it('returns 404 Production not found only when the doc does not exist', async () => {
    mockGet.mockRejectedValue(Object.assign(new Error('missing'), { statusCode: 404 }));
    const app = await buildServer();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/productions/prod-1/graphics',
      payload: { graphicId: 'gfx-1', dskInput: 'dsk_in_0' },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe('Production not found');
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it('returns 409 when every attempt conflicts', async () => {
    mockGet.mockResolvedValue(makeProductionDoc());
    mockInsert.mockRejectedValue(conflict());
    const app = await buildServer();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/productions/prod-1/graphics',
      payload: { graphicId: 'gfx-1', dskInput: 'dsk_in_0' },
    });
    expect(res.statusCode).toBe(409);
    expect(mockInsert.mock.calls.length).toBeGreaterThan(1);
  });

  it('returns 503 when the database is unavailable', async () => {
    mockGet.mockRejectedValue(Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }));
    const app = await buildServer();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/productions/prod-1/graphics',
      payload: { graphicId: 'gfx-1', dskInput: 'dsk_in_0' },
    });
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toBe('Database unavailable');
  });
});

describe('DELETE /api/v1/productions/:id/graphics/:dskInput — revision conflicts (#761)', () => {
  it('retries a 409, keeps the concurrent source change and returns 204', async () => {
    setUpConcurrentSourceChange(makeProductionDoc({
      graphicAssignments: [{ graphicId: 'gfx-1', dskInput: 'dsk_in_0' }, { graphicId: 'gfx-2', dskInput: 'dsk_in_1' }],
    }));
    const app = await buildServer();
    const res = await app.inject({ method: 'DELETE', url: '/api/v1/productions/prod-1/graphics/dsk_in_0' });
    expect(res.statusCode).toBe(204);
    expect(mockInsert).toHaveBeenCalledTimes(2);
    const saved = lastInserted();
    expect(saved._rev).toBe('2-b');
    expect(saved.sources).toEqual([sourceChange]);
    expect(saved.graphicAssignments).toEqual([{ graphicId: 'gfx-2', dskInput: 'dsk_in_1' }]);
  });

  it('returns 404 Graphic assignment not found when the pad has no assignment', async () => {
    mockGet.mockResolvedValue(makeProductionDoc());
    const app = await buildServer();
    const res = await app.inject({ method: 'DELETE', url: '/api/v1/productions/prod-1/graphics/dsk_in_0' });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe('Graphic assignment not found');
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it('returns 404 Production not found when the doc does not exist', async () => {
    mockGet.mockRejectedValue(Object.assign(new Error('missing'), { statusCode: 404 }));
    const app = await buildServer();
    const res = await app.inject({ method: 'DELETE', url: '/api/v1/productions/prod-1/graphics/dsk_in_0' });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe('Production not found');
  });

  it('returns 503 when the write fails for another reason', async () => {
    mockGet.mockResolvedValue(makeProductionDoc({ graphicAssignments: [{ graphicId: 'gfx-1', dskInput: 'dsk_in_0' }] }));
    mockInsert.mockRejectedValue(Object.assign(new Error('Internal Server Error'), { statusCode: 500 }));
    const app = await buildServer();
    const res = await app.inject({ method: 'DELETE', url: '/api/v1/productions/prod-1/graphics/dsk_in_0' });
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toBe('Database unavailable');
  });
});
