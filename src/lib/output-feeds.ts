/**
 * `feeds` on production output assignments (OL-82 ticket 3, issue #661,
 * `docs/specs/tams-storage-output.md` §3.3, §5), and the program-only flag of
 * a `recording` assignment (OL-86, issue #671).
 *
 * Pure helpers shared by the assignment routes, the source write paths that
 * prune `feeds.sources`, the activation and the `tams-status` route. No I/O.
 */

import type { OutputFeeds, ProductionDoc, ProductionOutputAssignment, ProductionSourceAssignment, ProgramFeeds } from '../db/types.js';

/** At most this many entries in `feeds.sources` (spec §3.3). */
export const FEEDS_SOURCES_MAX = 64;
/** Length bound of one `feeds.sources` entry (spec §3.3). */
export const FEEDS_SOURCE_ID_MAX = 256;

/** What a request may send: every field optional, an omitted one keeps (or defaults). */
export interface OutputFeedsInput {
  program?: boolean | undefined;
  sources?: string[] | undefined;
}

/** The defaults of a `tams` assignment: program on, no sources (spec §3.3). */
export const DEFAULT_TAMS_FEEDS: Readonly<OutputFeeds> = Object.freeze({ program: true, sources: [] as string[] });

/**
 * Whether stored `feeds` are a multi-feed output's ({@link OutputFeeds}, with
 * `sources`) rather than a recording's program-only flag ({@link ProgramFeeds},
 * which never has `sources`: the assignment routes and config import refuse
 * it there). For the pure paths that have no output type to hand.
 */
export function isOutputFeeds(feeds: OutputFeeds | ProgramFeeds | undefined): feeds is OutputFeeds {
  return feeds !== undefined && Array.isArray((feeds as Partial<OutputFeeds>).sources);
}

/**
 * `input` over `stored` (or the defaults), field by field. `sources` is
 * de-duplicated in the order given (spec §3.3).
 */
export function mergeFeeds(stored: OutputFeeds | ProgramFeeds | undefined, input: OutputFeedsInput | undefined): OutputFeeds {
  const base = stored ?? DEFAULT_TAMS_FEEDS;
  return {
    program: input?.program ?? base.program,
    sources: [...new Set(input?.sources ?? (isOutputFeeds(base) ? base.sources : []))],
  };
}

/**
 * Whether a `recording` assignment records program (OL-86): on unless its
 * `feeds.program` is `false`. An assignment without `feeds` (every one made
 * before OL-86) records program.
 */
export function recordsProgram(assignment: Pick<ProductionOutputAssignment, 'feeds'> | undefined): boolean {
  return assignment?.feeds?.program !== false;
}

/**
 * The `feeds` to store on a `recording` assignment (OL-86): `{ program: false }`
 * when program is off, else nothing (absent = program on).
 */
export function storedProgramFeeds(program: boolean): ProgramFeeds | undefined {
  return program ? undefined : { program: false };
}

/** Source ids on at least one pad of the production. */
export function assignedSourceIds(sources: readonly ProductionSourceAssignment[]): Set<string> {
  return new Set(sources.map((s) => s.sourceId));
}

/** The first id in `feeds.sources` that is on no pad of the production, or null. */
export function firstUnassignedFeedSource(
  feeds: OutputFeeds,
  sources: readonly ProductionSourceAssignment[],
): string | null {
  const assigned = assignedSourceIds(sources);
  return feeds.sources.find((id) => !assigned.has(id)) ?? null;
}

/**
 * Pruning (spec §3.3): every `feeds.sources` id that is no longer on any pad of
 * `sources` leaves the list. Returns the assignments unchanged (same array)
 * when nothing is removed, so callers can tell a no-op apart.
 */
export function pruneFeedSources(
  outputAssignments: ProductionOutputAssignment[] | undefined,
  sources: readonly ProductionSourceAssignment[],
): ProductionOutputAssignment[] | undefined {
  if (!outputAssignments) return outputAssignments;
  const assigned = assignedSourceIds(sources);
  let changed = false;
  const next = outputAssignments.map((a) => {
    // Only a multi-feed (`tams`) assignment names sources; a recording's
    // program-only flag has none to prune.
    if (!isOutputFeeds(a.feeds)) return a;
    const kept = a.feeds.sources.filter((id) => assigned.has(id));
    if (kept.length === a.feeds.sources.length) return a;
    changed = true;
    return { ...a, feeds: { ...a.feeds, sources: kept } };
  });
  return changed ? next : outputAssignments;
}

/**
 * `doc` with `sources` replaced and `feeds.sources` pruned against them, for
 * a write that changes which sources are on the production's pads. The
 * `outputAssignments` key is left out when the doc had none.
 */
export function withSourcesPruned(doc: ProductionDoc, sources: ProductionSourceAssignment[]): ProductionDoc {
  const outputAssignments = pruneFeedSources(doc.outputAssignments, sources);
  return outputAssignments === undefined ? { ...doc, sources } : { ...doc, sources, outputAssignments };
}
