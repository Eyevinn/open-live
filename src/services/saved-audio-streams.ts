/**
 * The audio streams a source had when it was last live (issue #736, OL-120
 * step 1; ADR-006 addendum).
 *
 * Live discovery (`audio-stream-discovery.ts`) only answers while the source is
 * in a running production. Whenever it answers `available`, the list is kept on
 * the source doc as `lastAudioStreams` so it can be given, marked as saved and
 * with the time it was read, while the source is not live. A change of the
 * source's address or stream type removes it (`routes/sources.ts` PATCH).
 */

import type { FastifyBaseLogger } from 'fastify';
import type { SavedAudioStreams, SourceDoc } from '../db/types.js';
import type { DiscoveredAudioStream } from './audio-stream-discovery.js';

/** The part of the sources database saving needs. */
export interface SourcesDbLike {
  get: (id: string) => Promise<SourceDoc>;
  insert: (doc: SourceDoc) => Promise<unknown>;
}

/** Whether two stream lists hold the same streams (index and channels), in order. */
export function sameAudioStreams(
  a: ReadonlyArray<DiscoveredAudioStream> | undefined,
  b: ReadonlyArray<DiscoveredAudioStream>,
): boolean {
  if (!a || a.length !== b.length) return false;
  return a.every((s, i) => s.index === b[i].index && s.channels === b[i].channels);
}

/** A copy holding only the fields that are saved (`index`, and `channels` when known). */
function savedCopy(streams: ReadonlyArray<DiscoveredAudioStream>): DiscoveredAudioStream[] {
  return streams.map((s) => (s.channels !== undefined ? { index: s.index, channels: s.channels } : { index: s.index }));
}

/**
 * Save a live-discovered stream list on the source when it differs from the
 * saved one. `read` is the doc discovery ran against. The doc is read again
 * before writing, and nothing is written when its address or stream type has
 * changed since (a PATCH during discovery must not get the old feed's list
 * back). Never throws: a failed save is logged and the read goes on.
 */
export async function saveAudioStreams(
  db: SourcesDbLike,
  read: SourceDoc,
  streams: ReadonlyArray<DiscoveredAudioStream>,
  log: Pick<FastifyBaseLogger, 'warn'>,
  now: () => Date = () => new Date(),
): Promise<void> {
  if (sameAudioStreams(read.lastAudioStreams?.streams, streams)) return;
  try {
    const fresh = await db.get(read._id);
    if (fresh.address !== read.address || fresh.streamType !== read.streamType) return;
    if (sameAudioStreams(fresh.lastAudioStreams?.streams, streams)) return;
    const lastAudioStreams: SavedAudioStreams = { streams: savedCopy(streams), readAt: now().toISOString() };
    await db.insert({ ...fresh, lastAudioStreams });
  } catch (err: unknown) {
    log.warn({ sourceId: read._id, err: err instanceof Error ? err.message : String(err) }, 'could not save discovered audio streams');
  }
}
