import { describe, expect, it } from 'vitest';
import type Nano from 'nano';
import { withTypeGuard } from '../db/index.js';

const DOCS = Array.from({ length: 40 }, (_, i) => ({ _id: `src-${i}`, type: 'source' as const }));

// Like CouchDB `_find`: 25 documents unless the query names a limit.
const scope = {
  get: async () => DOCS[0],
  find: async (query: Nano.MangoQuery) => ({ docs: DOCS.slice(0, query.limit ?? 25) }),
} as unknown as Nano.DocumentScope<{ type: 'source' }>;

describe.each(['find', 'findTrusted'] as const)('%s result limit', (method) => {
  const db = withTypeGuard(scope, 'source');

  it('returns more than 25 documents when the query names no limit', async () => {
    const result = await db[method]({ selector: { type: 'source' } });
    expect(result.docs).toHaveLength(40);
  });

  it('keeps a limit the query names', async () => {
    const result = await db[method]({ selector: { type: 'source' }, limit: 1 });
    expect(result.docs).toHaveLength(1);
  });
});
