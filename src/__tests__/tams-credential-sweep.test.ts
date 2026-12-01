/**
 * Strom PAT key sweep (OL-81 ticket 4, issue #648, `docs/specs/tams-capture.md`
 * §6, ADR-015 D7a [A15]). CouchDB is an in-memory store that enforces `_rev`;
 * Strom's `/api/osc/pat` is a fake.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ProductionDoc } from '../db/types.js';

const PAT = 'osc-pat-SECRET-648';
process.env['OSC_ACCESS_TOKEN'] = PAT;

const store = new Map<string, ProductionDoc>();
let revN = 1;
const findTrusted = vi.fn(async (q: { selector: Record<string, unknown>; limit?: number }) => ({
  docs: [...store.values()].filter((d) => d.tamsCredentialKeys !== undefined),
  limit: q.limit,
}));
const db = {
  get: vi.fn(async (id: string) => {
    const d = store.get(id);
    if (!d) throw Object.assign(new Error('missing'), { statusCode: 404 });
    return structuredClone(d);
  }),
  insert: vi.fn(async (doc: ProductionDoc) => {
    const prev = store.get(doc._id);
    if (prev && prev._rev !== doc._rev) throw Object.assign(new Error('conflict'), { statusCode: 409 });
    const rev = `${++revN}-x`;
    store.set(doc._id, { ...structuredClone(doc), _rev: rev });
    return { ok: true, id: doc._id, rev };
  }),
  find: vi.fn(),
  findTrusted,
};
vi.mock('../db/index.js', () => ({ getDb: () => db, getTamsConnectionsDb: () => ({ get: vi.fn() }) }));

const { runTamsCredentialSweep, startTamsCredentialSweep, isTamsCredentialSweepRunning, __resetTamsCredentialSweepForTests } =
  await import('../services/tams-credential-sweep.js');
const { config } = await import('../config.js');
const { StromClientError } = await import('../lib/strom.js');

const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();
const K = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function prod(id: string, keys: ProductionDoc['tamsCredentialKeys']): void {
  store.set(id, { _id: id, _rev: '1-a', type: 'production', name: id, status: 'ended', sources: [], tamsCredentialKeys: keys, createdAt: '', updatedAt: '' } as unknown as ProductionDoc);
}

let held: Set<string>;
const osc = {
  listPats: vi.fn(async () => ({ keys: [...held] })),
  setPat: vi.fn(async (key: string, _pat: string) => { held.add(key); }),
  deletePat: vi.fn(async (key: string) => {
    if (!held.delete(key)) throw new StromClientError(404, 'no such key');
  }),
};
const logs: Array<[unknown, string]> = [];
const log = {
  info: (o: unknown, m: string) => logs.push([o, m]),
  warn: (o: unknown, m: string) => logs.push([o, m]),
  error: (o: unknown, m: string) => logs.push([o, m]),
};

beforeEach(() => {
  store.clear();
  held = new Set();
  logs.length = 0;
  vi.clearAllMocks();
  (config as { oscPat: string | undefined }).oscPat = PAT;
});

afterEach(() => {
  __resetTamsCredentialSweepForTests();
  vi.useRealTimers();
});

const sweep = () => runTamsCredentialSweep({ strom: { osc } as never, nowMs: NOW, log });

describe('runTamsCredentialSweep (spec §6)', () => {
  it('re-pushes every active and unexpired key each round, listed on Strom or not (Strom restart, other tenant) [A15]', async () => {
    held.add(K(1)); // listed, but may hold another tenant's value
    prod('prod-a', [
      { stromFlowId: K(1), retireAt: null },
      { stromFlowId: K(2), retireAt: null }, // lost on a Strom restart
      { stromFlowId: K(3), retireAt: iso(NOW + 60_000) }, // retired, still draining
    ]);
    const r = await sweep();
    expect(r).toEqual({ ran: true, pushed: 3, deleted: 0, failed: 0 });
    expect(osc.setPat.mock.calls).toEqual([[K(1), PAT], [K(2), PAT], [K(3), PAT]]);
    expect(osc.deletePat).not.toHaveBeenCalled();
    expect(store.get('prod-a')!.tamsCredentialKeys).toHaveLength(3);
  });

  it('deletes expired keys on Strom and drops them from the doc', async () => {
    held.add(K(4));
    prod('prod-a', [
      { stromFlowId: K(4), retireAt: iso(NOW - 1) },
      { stromFlowId: K(5), retireAt: iso(NOW) },
      { stromFlowId: K(6), retireAt: null },
    ]);
    const r = await sweep();
    expect(r).toMatchObject({ pushed: 1, deleted: 2, failed: 0 });
    // K(5) is not listed by Strom: nothing to DELETE, it is only dropped.
    expect(osc.deletePat.mock.calls).toEqual([[K(4)]]);
    expect(held.has(K(4))).toBe(false);
    expect(store.get('prod-a')!.tamsCredentialKeys).toEqual([{ stromFlowId: K(6), retireAt: null }]);
  });

  it('drops the field once the last key expired; a 404 on DELETE counts as deleted', async () => {
    prod('prod-a', [{ stromFlowId: K(7), retireAt: iso(NOW - 1) }]);
    osc.listPats.mockRejectedValueOnce(new StromClientError(503, 'busy')); // unknown list → DELETE every expired key
    const r = await sweep();
    expect(r).toMatchObject({ deleted: 1, failed: 0 });
    expect(osc.deletePat).toHaveBeenCalledWith(K(7));
    expect(store.get('prod-a')!.tamsCredentialKeys).toBeUndefined();
  });

  it('touches only keys productions own; a key Strom lists that nobody owns is left alone', async () => {
    held.add(K(99));
    prod('prod-a', [{ stromFlowId: K(8), retireAt: null }]);
    await sweep();
    expect(osc.setPat.mock.calls.map((c) => c[0])).toEqual([K(8)]);
    expect(osc.deletePat).not.toHaveBeenCalled();
    expect(held.has(K(99))).toBe(true);
  });

  it('logs a failed call with the key only (never the PAT), keeps the key, and retries next round', async () => {
    prod('prod-a', [
      { stromFlowId: K(9), retireAt: null },
      { stromFlowId: K(10), retireAt: iso(NOW - 1) },
    ]);
    held.add(K(10));
    osc.setPat.mockRejectedValueOnce(new StromClientError(500, `boom ${PAT}`));
    osc.deletePat.mockRejectedValueOnce(new StromClientError(0, 'timeout'));
    const r = await sweep();
    expect(r).toMatchObject({ pushed: 0, deleted: 0, failed: 2 });
    expect(store.get('prod-a')!.tamsCredentialKeys).toHaveLength(2);
    expect(JSON.stringify(logs)).not.toContain(PAT);
    expect(logs.some(([o]) => (o as { stromFlowId?: string }).stromFlowId === K(9))).toBe(true);

    const again = await sweep();
    expect(again).toMatchObject({ pushed: 1, deleted: 1, failed: 0 });
    expect(store.get('prod-a')!.tamsCredentialKeys).toEqual([{ stromFlowId: K(9), retireAt: null }]);
  });

  it('a key re-activated concurrently is not dropped', async () => {
    prod('prod-a', [{ stromFlowId: K(11), retireAt: iso(NOW - 1) }]);
    held.add(K(11));
    osc.deletePat.mockImplementationOnce(async (key: string) => {
      held.delete(key);
      // Someone writes the doc between the read and the drop.
      const d = store.get('prod-a')!;
      store.set('prod-a', { ...d, _rev: '9-z', tamsCredentialKeys: [{ stromFlowId: K(11), retireAt: iso(NOW + 3600_000) }] });
    });
    await sweep();
    expect(store.get('prod-a')!.tamsCredentialKeys).toEqual([{ stromFlowId: K(11), retireAt: iso(NOW + 3600_000) }]);
  });

  it('reads productions with an explicit limit (find returns 25 without one)', async () => {
    prod('prod-a', [{ stromFlowId: K(12), retireAt: null }]);
    await sweep();
    expect(findTrusted).toHaveBeenCalledWith(expect.objectContaining({ limit: expect.any(Number) }));
    expect((findTrusted.mock.calls[0]![0] as { limit: number }).limit).toBeGreaterThan(25);
  });

  it('does nothing without an OSC access token', async () => {
    (config as { oscPat: string | undefined }).oscPat = undefined;
    prod('prod-a', [{ stromFlowId: K(13), retireAt: null }]);
    expect(await sweep()).toEqual({ ran: false, pushed: 0, deleted: 0, failed: 0 });
    expect(osc.setPat).not.toHaveBeenCalled();
  });
});

describe('startTamsCredentialSweep', () => {
  it('is not started without an OSC access token', () => {
    (config as { oscPat: string | undefined }).oscPat = undefined;
    startTamsCredentialSweep(log);
    expect(isTamsCredentialSweepRunning()).toBe(false);
  });

  it('starts with an OSC access token and runs on the TAMS_PAT_SWEEP_S interval', async () => {
    vi.useFakeTimers();
    startTamsCredentialSweep(log);
    expect(isTamsCredentialSweepRunning()).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    const first = findTrusted.mock.calls.length;
    expect(first).toBe(1);
    await vi.advanceTimersByTimeAsync(config.tamsPatSweepS * 1000);
    expect(findTrusted.mock.calls.length).toBe(2);
  });
});
