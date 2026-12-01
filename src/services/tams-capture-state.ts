/**
 * Runtime state of replay capture to TAMS (OL-81 ticket 4, issue #648,
 * `docs/specs/tams-capture.md` §3.2, §4.6 step 4, §5.1, ADR-015 D9 [A5]).
 *
 * Per TAMS Output block, keyed by `(stromFlowId, blockId)`, from Strom's
 * `TamsSegmentRegistered` and `TamsError` events on the shared Strom event
 * socket (`strom-recorder-events.ts`): the TAMS flow id, the last segment's end
 * and receipt time, and the newest error. In memory only, never written to
 * CouchDB per segment. After an open-live restart it is empty until the next
 * event, so every flow reads `starting` (then `stalled` if nothing arrives),
 * which is right within one segment.
 *
 * Lifecycle (spec §4.6): activation starts tracking once `tamsCaptureRun` is
 * persisted, with the flow's buffered events replayed first; both stop paths
 * (explicit deactivate, idle watchdog), an activation failure or abort, and a
 * production delete stop it, which unsubscribes and drops the state.
 * `connectDbAndInit()` resumes tracking for productions still live after a
 * restart.
 */

import { getDb } from '../db/index.js';
import type { ProductionDoc } from '../db/types.js';
import { scrubSecrets, truncateText } from '../lib/secret-scrub.js';
import type { TamsBlockRuntime, TamsRuntimeLookup } from '../lib/tams-capture.js';
import { subscribeRecorderEvents, type TamsOutputEvent } from './strom-recorder-events.js';

/** Most characters of a `TamsError` text kept (spec §3.2 `lastError`). */
export const TAMS_LAST_ERROR_MAX = 500;

/** stromFlowId → blockId → runtime. */
const runtime = new Map<string, Map<string, TamsBlockRuntime>>();
/** productionId → its tracked flow. */
const tracked = new Map<string, { stromFlowId: string; sinceMs: number; unsubscribe: () => void }>();

/**
 * End of a TAMS timerange `[<sec>:<ns>_<sec>:<ns>)` (either bracket), or null
 * when the string has no end.
 */
export function timerangeEnd(timerange: string): string | null {
  const m = /_(-?\d+:\d+)[)\]]\s*$/.exec(timerange);
  return m ? m[1]! : null;
}

/** Fold one event into the state of its block. Exported for tests. */
export function applyTamsEvent(event: TamsOutputEvent): void {
  let blocks = runtime.get(event.flowId);
  if (!blocks) {
    blocks = new Map();
    runtime.set(event.flowId, blocks);
  }
  const prev: TamsBlockRuntime = blocks.get(event.blockId) ?? {
    tamsFlowId: null,
    lastSegmentEnd: null,
    lastSegmentAtMs: null,
    lastError: null,
    newest: null,
    newestAtMs: null,
  };
  // An event older than the newest one already applied never wins.
  if (prev.newestAtMs !== null && event.receivedAtMs < prev.newestAtMs) return;
  blocks.set(
    event.blockId,
    event.kind === 'segment'
      ? {
          ...prev,
          tamsFlowId: event.tamsFlowId,
          lastSegmentEnd: timerangeEnd(event.timerange) ?? prev.lastSegmentEnd,
          lastSegmentAtMs: event.receivedAtMs,
          newest: 'segment',
          newestAtMs: event.receivedAtMs,
        }
      : {
          ...prev,
          lastError: truncateText(scrubSecrets(event.error), TAMS_LAST_ERROR_MAX),
          newest: 'error',
          newestAtMs: event.receivedAtMs,
        },
  );
}

/**
 * Subscribe `productionId` to the TAMS events of `stromFlowId` (spec §4.6
 * step 4). The flow's buffered events are replayed first, so segments
 * registered between `flows.start` and this call count. Idempotent for the
 * same flow; a different flow replaces the old one.
 */
export function startTamsCaptureTracking(productionId: string, stromFlowId: string, nowMs: number = Date.now()): void {
  const current = tracked.get(productionId);
  if (current?.stromFlowId === stromFlowId) return;
  if (current) stopTamsCaptureTracking(productionId);
  const unsubscribe = subscribeRecorderEvents(
    {
      onTamsEvent(event) {
        if (event.flowId === stromFlowId) applyTamsEvent(event);
      },
    },
    { replayFlowId: stromFlowId },
  );
  tracked.set(productionId, { stromFlowId, sinceMs: nowMs, unsubscribe });
}

/**
 * Unsubscribe `productionId` and drop its flow's state. With `stromFlowId`,
 * only when that is the tracked flow (an aborted activation must not stop a
 * newer one's tracking). Never throws.
 */
export function stopTamsCaptureTracking(productionId: string, stromFlowId?: string): void {
  const current = tracked.get(productionId);
  if (!current) return;
  if (stromFlowId !== undefined && current.stromFlowId !== stromFlowId) return;
  tracked.delete(productionId);
  try {
    current.unsubscribe();
  } catch (err) {
    console.error('[tams-capture] unsubscribe from Strom events failed', err);
  }
  runtime.delete(current.stromFlowId);
}

/** The lookup `tamsCaptureStatus` reads. */
export const tamsRuntimeLookup: TamsRuntimeLookup = {
  block: (stromFlowId, blockId) => runtime.get(stromFlowId)?.get(blockId),
  trackedSinceMs: (stromFlowId) => {
    for (const t of tracked.values()) if (t.stromFlowId === stromFlowId) return t.sinceMs;
    return undefined;
  },
};

/** The flow tracked for `productionId`, if any (tests and diagnostics). */
export function trackedTamsFlow(productionId: string): string | undefined {
  return tracked.get(productionId)?.stromFlowId;
}

/** Most live productions the restart resume reads (repo-patterns: `find` returns 25 without a limit). */
const RESUME_LIMIT = 10_000;

/**
 * After a restart (from `connectDbAndInit()`, after reconcile): track every
 * production that is still `active` with a built capture run. Best effort.
 */
export async function resumeTamsCaptureTracking(log: { warn: (obj: unknown, msg: string) => void }): Promise<void> {
  try {
    const result = await getDb().find({ selector: { type: 'production', status: 'active' }, limit: RESUME_LIMIT });
    for (const doc of result.docs as ProductionDoc[]) {
      if (doc.stromFlowId && doc.tamsCaptureRun && doc.tamsCaptureRun.flows.length > 0) {
        startTamsCaptureTracking(doc._id, doc.stromFlowId);
      }
    }
  } catch (err) {
    log.warn({ err }, 'could not resume replay capture status tracking after restart');
  }
}

/** Drop every subscription and all state. Tests only. */
export function __resetTamsCaptureStateForTests(): void {
  for (const productionId of [...tracked.keys()]) stopTamsCaptureTracking(productionId);
  runtime.clear();
}
