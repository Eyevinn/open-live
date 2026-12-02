/**
 * Startup clean-up of the OL-81 TAMS documents (OL-82 ticket 4, issue #662,
 * `docs/specs/tams-storage-output.md` §4.2, #657 AC6): `tams-connection`
 * documents deleted, `tamsCapture` and assignment `capture` stripped, one
 * `[cleanup:ol81]` log line per document, idempotent, the token never read,
 * and a failure logged without throwing.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';

type Doc = Record<string, unknown> & { _id: string; _rev?: string; type: string };

const store = vi.hoisted(() => new Map<string, Record<string, unknown>>());
const calls = vi.hoisted(() => ({
  findTrusted: [] as Array<Record<string, unknown>>,
  destroy: [] as string[],
  writes: [] as string[],
  failFind: null as null | 'tams-connection' | 'production',
  failDestroy: new Set<string>(),
  /** Ids the production query returns although the doc is clean by the time it is read (a concurrent writer). */
  stale: [] as string[],
}));

/** Tiny Mango subset: the two selectors the clean-up uses. */
function matches(doc: Record<string, unknown>, selector: Record<string, unknown>): boolean {
  if (doc['type'] !== selector['type']) return false;
  if (!selector['$or']) return true;
  const sources = (doc['sources'] as Array<Record<string, unknown>> | undefined) ?? [];
  return Object.hasOwn(doc, 'tamsCapture') || sources.some((s) => Object.hasOwn(s, 'capture'));
}

vi.mock('../db/index.js', () => ({
  isDbConnected: () => true,
  getDb: () => ({
    findTrusted: async (q: { selector: Record<string, unknown>; fields?: string[]; limit?: number }) => {
      calls.findTrusted.push(q as unknown as Record<string, unknown>);
      if (calls.failFind === q.selector['type']) throw Object.assign(new Error('boom'), { statusCode: 503 });
      const docs = [...store.values()]
        .filter((d) => matches(d, q.selector))
        .map((d) => (q.fields ? Object.fromEntries(q.fields.filter((f) => f in d).map((f) => [f, d[f]])) : { ...d }));
      if (q.selector['type'] === 'production') for (const id of calls.stale) docs.push({ _id: id });
      return { docs };
    },
    destroy: async (id: string, rev: string) => {
      if (calls.failDestroy.has(id)) throw Object.assign(new Error('conflict'), { statusCode: 409 });
      expect(store.get(id)?.['_rev']).toBe(rev);
      calls.destroy.push(id);
      store.delete(id);
      return { ok: true };
    },
  }),
}));

// Same contract as the real one: mutate the fresh doc; null = no write.
vi.mock('../routes/productions.js', () => ({
  mutateProductionDoc: async (id: string, mutate: (d: Record<string, unknown>) => Record<string, unknown> | null) => {
    const fresh = structuredClone(store.get(id));
    if (!fresh) throw Object.assign(new Error('missing'), { statusCode: 404 });
    const next = mutate(fresh);
    if (next === null) return null;
    calls.writes.push(id);
    store.set(id, next);
    return { doc: next, rev: '2-x' };
  },
}));

const { cleanupOl81TamsDocs, OL81_CLEANUP_LIMIT } = await import('../services/cleanup-ol81-tams.js');

const TOKEN = 'encv1:SECRET-TAMS-TOKEN';

function makeLog() {
  const lines: string[] = [];
  const fmt = (args: unknown[]) => {
    const [first, ...rest] = args;
    let i = 0;
    return String(first).replace(/%s/g, () => String(rest[i++]));
  };
  const log = {
    info: (...a: unknown[]) => lines.push(`info ${fmt(a)}`),
    warn: (...a: unknown[]) => lines.push(`warn ${fmt(a)}`),
    error: (...a: unknown[]) => lines.push(`error ${fmt(a)}`),
    debug: () => {},
  } as unknown as FastifyBaseLogger;
  return { log, lines };
}

const RUN = {
  outputId: 'out-tams', connectionId: 'stconn-t', segmentMs: 1000, credential: 'pushed',
  flows: [{ role: 'pgm', sourceId: null, mixerInput: null, tamsKey: 'p/pgm', label: 'P – PGM', blockId: 'b-1' }],
};
const KEYS = [{ key: 'k-1', stromFlowId: 'f-1', createdAt: '2026-01-01T00:00:00.000Z' }];

function seed(): void {
  const put = (d: Doc) => store.set(d._id, { _rev: '1-a', ...d });
  put({ _id: 'tamsconn-a', type: 'tams-connection', name: 'Venue TAMS', gatewayUrl: 'https://tams.example.com', authMode: 'static', tokenEnc: TOKEN });
  put({ _id: 'tamsconn-b', type: 'tams-connection', name: 'OSC replay', gatewayUrl: 'https://x.osaas.io', authMode: 'osc' });
  put({
    _id: 'prod-both', type: 'production', name: 'Both',
    tamsCapture: { enabled: true, connectionId: 'tamsconn-a' },
    sources: [
      { sourceId: 'src-1', mixerInput: 'video_in_0', capture: true },
      { sourceId: 'src-2', mixerInput: 'video_in_1', record: 'transcode' },
      { sourceId: 'src-3', mixerInput: 'video_in_2', capture: true },
    ],
    tamsCaptureRun: RUN,
    tamsCredentialKeys: KEYS,
  });
  put({ _id: 'prod-settings', type: 'production', name: 'Settings only', tamsCapture: { enabled: false }, sources: [] });
  put({ _id: 'prod-flags', type: 'production', name: 'Flags only', sources: [{ sourceId: 'src-1', mixerInput: 'video_in_0', capture: true }] });
  put({ _id: 'prod-clean', type: 'production', name: 'Clean', sources: [{ sourceId: 'src-1', mixerInput: 'video_in_0' }], tamsCaptureRun: RUN });
  put({ _id: 'src-1', type: 'source', name: 'Cam', capture: true });
}

beforeEach(() => {
  store.clear();
  calls.findTrusted.length = 0;
  calls.destroy.length = 0;
  calls.writes.length = 0;
  calls.failFind = null;
  calls.failDestroy.clear();
  calls.stale.length = 0;
  seed();
});

describe('cleanupOl81TamsDocs (spec §4.2)', () => {
  it('deletes every tams-connection and strips tamsCapture / capture, one log line per document', async () => {
    const { log, lines } = makeLog();
    await cleanupOl81TamsDocs(log);

    expect(calls.destroy.sort()).toEqual(['tamsconn-a', 'tamsconn-b']);
    expect(calls.writes.sort()).toEqual(['prod-both', 'prod-flags', 'prod-settings']);
    expect(lines.sort()).toEqual([
      'info [cleanup:ol81] deleted tams-connection tamsconn-a ("Venue TAMS")',
      'info [cleanup:ol81] deleted tams-connection tamsconn-b ("OSC replay")',
      'info [cleanup:ol81] stripped capture(1) from production prod-flags',
      'info [cleanup:ol81] stripped tamsCapture from production prod-settings',
      'info [cleanup:ol81] stripped tamsCapture, capture(2) from production prod-both',
    ]);

    const both = store.get('prod-both')!;
    expect(both).not.toHaveProperty('tamsCapture');
    expect(both['sources']).toEqual([
      { sourceId: 'src-1', mixerInput: 'video_in_0' },
      { sourceId: 'src-2', mixerInput: 'video_in_1', record: 'transcode' },
      { sourceId: 'src-3', mixerInput: 'video_in_2' },
    ]);
    // Kept: still valid in the OL-82 model (spec §4.2 step 3).
    expect(both['tamsCaptureRun']).toEqual(RUN);
    expect(both['tamsCredentialKeys']).toEqual(KEYS);
    // Nothing else is touched.
    expect(store.get('prod-clean')).toMatchObject({ _rev: '1-a', tamsCaptureRun: RUN });
    expect(store.get('src-1')).toMatchObject({ capture: true });
  });

  it('queries by type with an explicit limit and never reads the token', async () => {
    const { log, lines } = makeLog();
    await cleanupOl81TamsDocs(log);
    expect(calls.findTrusted).toHaveLength(2);
    for (const q of calls.findTrusted) expect(q['limit']).toBe(OL81_CLEANUP_LIMIT);
    expect(OL81_CLEANUP_LIMIT).toBe(1000);
    const [conn, prod] = calls.findTrusted as Array<{ selector: Record<string, unknown>; fields: string[] }>;
    expect(conn!.selector).toEqual({ type: 'tams-connection' });
    expect(conn!.fields).toEqual(['_id', '_rev', 'name']);
    expect(prod!.selector['type']).toBe('production');
    expect(prod!.fields).toEqual(['_id']);
    expect(lines.join('\n')).not.toContain('SECRET-TAMS-TOKEN');
  });

  it('is idempotent: a second run finds nothing and writes nothing', async () => {
    await cleanupOl81TamsDocs(makeLog().log);
    calls.destroy.length = 0;
    calls.writes.length = 0;
    const { log, lines } = makeLog();
    await cleanupOl81TamsDocs(log);
    expect(calls.destroy).toEqual([]);
    expect(calls.writes).toEqual([]);
    expect(lines).toEqual([]);
  });

  it('makes no write (and logs nothing) for a production already clean on the fresh read', async () => {
    // The query found it, but another writer cleaned it before the read.
    calls.stale.push('prod-clean');
    const { log, lines } = makeLog();
    await cleanupOl81TamsDocs(log);
    expect(calls.writes).not.toContain('prod-clean');
    expect(store.get('prod-clean')!['_rev']).toBe('1-a');
    expect(lines.some((l) => l.includes('prod-clean'))).toBe(false);
  });

  it('a failed query is logged, does not throw and does not skip the other step', async () => {
    calls.failFind = 'tams-connection';
    const { log, lines } = makeLog();
    await expect(cleanupOl81TamsDocs(log)).resolves.toBeUndefined();
    expect(lines).toContain('error [cleanup:ol81] errored — will retry next start (reason: 503)');
    expect(calls.writes.sort()).toEqual(['prod-both', 'prod-flags', 'prod-settings']);
  });

  it('a failed delete is logged and the rest continue', async () => {
    calls.failDestroy.add('tamsconn-a');
    const { log, lines } = makeLog();
    await cleanupOl81TamsDocs(log);
    expect(calls.destroy).toEqual(['tamsconn-b']);
    expect(lines).toContain('error [cleanup:ol81] errored deleting tams-connection tamsconn-a — will retry next start (reason: 409)');
    expect(store.has('tamsconn-a')).toBe(true);
  });
});
