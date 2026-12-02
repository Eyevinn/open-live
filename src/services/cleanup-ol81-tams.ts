/**
 * Startup clean-up of the OL-81 TAMS documents (OL-82 ticket 4, issue #662,
 * `docs/specs/tams-storage-output.md` §4.2 "drop, don't migrate").
 *
 * OL-81 stored a TAMS gateway as its own `tams-connection` document, the
 * production's replay-capture settings as `ProductionDoc.tamsCapture` and the
 * captured inputs as `capture: true` on source assignments. OL-82 replaced all
 * three (a `kind: 'tams'` storage connection, a `tams` output and the
 * assignment's `feeds`), and OL-81 was never released, so nothing is converted:
 *
 *  1. every `tams-connection` document is deleted (its token is never read);
 *  2. `tamsCapture` and every assignment's `capture` are stripped from each
 *     production that still has them (no write when the fresh doc is clean);
 *  3. nothing else is touched: `tamsCaptureRun` and `tamsCredentialKeys` stay
 *     valid in the OL-82 model, so a production live across the upgrade keeps
 *     capturing until it is deactivated and the PAT sweep keeps its keys.
 *
 * Idempotent and marker-free: it runs on every start (two `find`s by `type`,
 * zero writes when clean), so a dev instance rolled back to an OL-81 image and
 * forward again is cleaned again. Explicit `limit` (repo-patterns "CouchDB
 * `find` 25-doc default"). Never throws and never blocks startup: a failure is
 * logged and retried on the next start.
 *
 * This is the ONLY module that names the OL-81 shapes (AC6, enforced by
 * `src/__tests__/ol81-removed-grep.test.ts`); it reads them through the local
 * types below. Delete it (and its call in `post-connect-init.ts`) once the
 * first release containing OL-82 has run once on openlivedev.
 */

import type { FastifyBaseLogger } from 'fastify';
import { getDb, isDbConnected } from '../db/index.js';
import type { ProductionDoc, ProductionSourceAssignment } from '../db/types.js';
import { mutateProductionDoc } from '../routes/productions.js';

/** Upper bound per query; far above any dev instance that ran OL-81. */
export const OL81_CLEANUP_LIMIT = 1000;

/** The fields of an OL-81 `tams-connection` document this step reads (never the token). */
interface Ol81TamsConnectionStub {
  _id: string;
  _rev: string;
  name?: string;
}

/** A production as an OL-81 image may have stored it. */
type Ol81SourceAssignment = ProductionSourceAssignment & { capture?: unknown };
type Ol81ProductionDoc = Omit<ProductionDoc, 'sources'> & {
  tamsCapture?: unknown;
  sources: Ol81SourceAssignment[];
};

function reason(err: unknown): string {
  const e = err as { statusCode?: unknown; message?: unknown } | null;
  return String(e?.statusCode ?? e?.message ?? 'unknown');
}

async function deleteTamsConnections(log: FastifyBaseLogger): Promise<void> {
  const db = getDb();
  const result = await db.findTrusted({
    selector: { type: 'tams-connection' },
    fields: ['_id', '_rev', 'name'],
    limit: OL81_CLEANUP_LIMIT,
  });
  const docs = (result?.docs ?? []) as unknown as Ol81TamsConnectionStub[];
  for (const doc of docs) {
    try {
      await db.destroy(doc._id, doc._rev);
      log.info('[cleanup:ol81] deleted tams-connection %s ("%s")', doc._id, doc.name ?? '');
    } catch (err) {
      log.error('[cleanup:ol81] errored deleting tams-connection %s — will retry next start (reason: %s)', doc._id, reason(err));
    }
  }
}

/**
 * The production without `tamsCapture` and without `capture` on any assignment,
 * with what was removed; `null` when the doc holds neither.
 */
export function stripOl81Fields(doc: ProductionDoc): { doc: ProductionDoc; tamsCapture: boolean; captures: number } | null {
  const old = doc as unknown as Ol81ProductionDoc;
  const hadTamsCapture = Object.hasOwn(old, 'tamsCapture');
  const captures = (old.sources ?? []).filter((s) => Object.hasOwn(s, 'capture')).length;
  if (!hadTamsCapture && captures === 0) return null;
  const { tamsCapture: _tamsCapture, ...rest } = old;
  const next: ProductionDoc = {
    ...rest,
    ...(old.sources
      ? {
          sources: old.sources.map((s: Ol81SourceAssignment): ProductionSourceAssignment => {
            if (!Object.hasOwn(s, 'capture')) return s;
            const { capture: _capture, ...assignment } = s;
            return assignment;
          }),
        }
      : {}),
  };
  return { doc: next, tamsCapture: hadTamsCapture, captures };
}

async function stripProductions(log: FastifyBaseLogger): Promise<void> {
  const result = await getDb().findTrusted({
    selector: {
      type: 'production',
      $or: [{ tamsCapture: { $exists: true } }, { sources: { $elemMatch: { capture: { $exists: true } } } }],
    },
    fields: ['_id'],
    limit: OL81_CLEANUP_LIMIT,
  });
  const ids = ((result?.docs ?? []) as Array<{ _id: string }>).map((d) => d._id);
  for (const id of ids) {
    try {
      let stripped: { tamsCapture: boolean; captures: number } | undefined;
      const written = await mutateProductionDoc(id, (doc) => {
        const s = stripOl81Fields(doc);
        stripped = s ? { tamsCapture: s.tamsCapture, captures: s.captures } : undefined;
        return s ? s.doc : null;
      });
      if (!written || !stripped) continue;
      const parts = [
        ...(stripped.tamsCapture ? ['tamsCapture'] : []),
        ...(stripped.captures > 0 ? [`capture(${stripped.captures})`] : []),
      ];
      log.info('[cleanup:ol81] stripped %s from production %s', parts.join(', '), id);
    } catch (err) {
      log.error('[cleanup:ol81] errored stripping production %s — will retry next start (reason: %s)', id, reason(err));
    }
  }
}

/**
 * Drop the OL-81 TAMS documents and fields (spec §4.2). Best effort: never
 * throws, so it never blocks startup.
 */
export async function cleanupOl81TamsDocs(log: FastifyBaseLogger): Promise<void> {
  if (!isDbConnected()) return;
  // Each step on its own: a failed query of one does not skip the other.
  for (const step of [deleteTamsConnections, stripProductions]) {
    try {
      await step(log);
    } catch (err) {
      log.error('[cleanup:ol81] errored — will retry next start (reason: %s)', reason(err));
    }
  }
}
