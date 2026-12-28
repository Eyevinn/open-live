/**
 * Controller-connect multiview grid (OL-121, spec multiviewer-tile-layout.md
 * §2.3 MULTIVIEW_GRID, §4 "When the grid is read" item 2).
 *
 * The stored grid is sent as is. Only when the post-activation read failed
 * (`multiviewGrid === undefined`) is it re-read, from the mixer state the
 * connect-time FX sync already fetched, then stored and broadcast once.
 * CouchDB is an in-memory store; the broadcast is spied.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ProductionDoc, MultiviewGrid } from '../db/types.js';

const store = new Map<string, ProductionDoc>();

vi.mock('../db/index.js', () => ({
  getDb: () => ({
    get: vi.fn(async (id: string) => {
      const doc = store.get(id);
      if (!doc) throw Object.assign(new Error('not_found'), { statusCode: 404 });
      return structuredClone(doc);
    }),
    insert: vi.fn(async (doc: ProductionDoc) => {
      store.set(doc._id, structuredClone(doc));
      return { id: doc._id, rev: '2-rev', ok: true };
    }),
    find: vi.fn().mockResolvedValue({ docs: [] }),
  }),
  getSourcesDb: () => ({ get: vi.fn(), insert: vi.fn(), find: vi.fn().mockResolvedValue({ docs: [] }) }),
  connectDb: vi.fn().mockResolvedValue(undefined),
  isDbReady: vi.fn().mockResolvedValue(true),
  isDbConnected: vi.fn().mockReturnValue(true),
}));

const mockBroadcast = vi.fn();
vi.mock('../services/tally.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/tally.service.js')>();
  return { ...actual, broadcast: (...args: unknown[]) => mockBroadcast(...args) };
});

import { connectMultiviewGrid } from '../ws/controller.js';

function makeDoc(overrides: Partial<ProductionDoc> = {}): ProductionDoc {
  return {
    _id: 'prod-grid-1',
    _rev: '1-abc',
    type: 'production',
    name: 'Grid',
    status: 'active',
    sources: [],
    values: { multiview_layout: 'large', num_pips: 1 },
    pipeline: { stromConfig: null, status: 'running' },
    graphics: [],
    macros: [],
    tally: { pgm: null, pvw: null },
    stromFlowId: 'flow-1',
    mixerBlockId: 'mixer-1',
    mixerInputMap: { video_in_2: 0, video_in_7: 1, video_in_8: 2 },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  } as ProductionDoc;
}

const STATE = { multiview_grid: { rows: 2, columns: 2, inputs: 3, pips: 1 } } as never;

describe('connectMultiviewGrid (OL-121)', () => {
  beforeEach(() => {
    store.clear();
    mockBroadcast.mockClear();
  });

  it('re-reads a grid the activation could not read, stores it and broadcasts it once', async () => {
    const doc = makeDoc();
    store.set(doc._id, doc);

    const grid = await connectMultiviewGrid(doc._id, doc, STATE);

    const expected: MultiviewGrid = {
      layout: 'large', rows: 2, cols: 2, inputs: 3, pips: 1, order: 'inputs-then-pips',
      tiles: [
        { kind: 'input', mixerInput: 'video_in_2' },
        { kind: 'input', mixerInput: 'video_in_7' },
        { kind: 'input', mixerInput: 'video_in_8' },
        { kind: 'pip', pip: 0 },
      ],
    };
    expect(grid).toEqual(expected);
    expect(store.get(doc._id)!.multiviewGrid).toEqual(expected);
    expect(mockBroadcast).toHaveBeenCalledExactlyOnceWith(doc._id, { type: 'MULTIVIEW_GRID', grid: expected });
  });

  it('stores null for an older Strom (state without multiview_grid), so later connects do not ask again', async () => {
    const doc = makeDoc();
    store.set(doc._id, doc);
    expect(await connectMultiviewGrid(doc._id, doc, { program_input: 0 } as never)).toBeNull();
    expect(store.get(doc._id)).toHaveProperty('multiviewGrid', null);
  });

  it('sends the stored grid (or stored null) without asking Strom or writing', async () => {
    const stored: MultiviewGrid = {
      layout: 'standard', rows: 1, cols: 2, inputs: 2, pips: 0, order: 'inputs-then-pips',
      tiles: [{ kind: 'input', mixerInput: 'video_in_0' }, { kind: 'input', mixerInput: null }],
    };
    const doc = makeDoc({ multiviewGrid: stored });
    store.set(doc._id, doc);
    expect(await connectMultiviewGrid(doc._id, doc, STATE)).toEqual(stored);
    expect(await connectMultiviewGrid(doc._id, makeDoc({ multiviewGrid: null }), STATE)).toBeNull();
    expect(store.get(doc._id)!.multiviewGrid).toEqual(stored);
    expect(mockBroadcast).not.toHaveBeenCalled();
  });

  it('does not write a grid onto a doc that moved on to another flow', async () => {
    const doc = makeDoc();
    store.set(doc._id, makeDoc({ stromFlowId: 'flow-2' }));
    await connectMultiviewGrid(doc._id, doc, STATE);
    expect(store.get(doc._id)!.multiviewGrid).toBeUndefined();
    expect(mockBroadcast).not.toHaveBeenCalled();
  });

  it('is null for a production without a vision mixer', async () => {
    const doc = makeDoc({ mixerBlockId: undefined });
    expect(await connectMultiviewGrid(doc._id, doc, STATE)).toBeNull();
  });
});
