/**
 * Runtime "stream not present" tracking for audio-stream selection (issue #591).
 *
 * Per production, the SRT inputs its activation built with `map_audio_by_pid`
 * ({@link AudioMapInput}), and the newest `MpegTsSrtAudioMap` per
 * `(stromFlowId, blockId)` from the shared Strom event socket
 * (`strom-recorder-events.ts`). Strom sends the event again after every caller
 * reconnect, so each one is re-evaluated against what was last reported: a
 * track that starts falling back is reported once (`added`), a track whose
 * stream comes back is withdrawn (`cleared`), and an event that changes
 * nothing calls nothing. An older Strom never sends the event, so nothing is
 * ever reported and the build-time behaviour is unchanged.
 *
 * Lifecycle mirrors TAMS capture tracking (`tams-capture-state.ts`): activation
 * starts tracking once the flow's block ids are persisted, with the flow's
 * buffered events replayed first; deactivate, the idle watchdog, an activation
 * failure or abort, and a production delete stop it. In memory only; after an
 * open-live restart, warnings already persisted on the doc stay but no new
 * ones are raised until the next activation.
 */
import type { ActivationWarning } from '../db/types.js';
import { fallbackTracks, streamNotPresentWarning, type AudioMapInput } from '../lib/audio-map.js';
import { subscribeRecorderEvents, type AudioMapEvent } from './strom-recorder-events.js';

type StreamNotPresentWarning = Extract<ActivationWarning, { type: 'audio-stream-not-applied' }>;

/** What changed for a production on one `MpegTsSrtAudioMap`. */
export interface AudioMapChange {
  stromFlowId: string;
  /** Tracks that now fall back to the first stream, and did not before. */
  added: StreamNotPresentWarning[];
  /** Tracks reported before whose stream the feed now carries. */
  cleared: StreamNotPresentWarning[];
}

interface Tracked {
  stromFlowId: string;
  inputs: Map<string, AudioMapInput>;
  /** blockId → track indexes currently reported as falling back. */
  reported: Map<string, Set<number>>;
  unsubscribe: () => void;
}

const tracked = new Map<string, Tracked>();

/** Re-evaluate one event for `t`: what changed since the last report, or null. */
function evaluate(t: Tracked, event: AudioMapEvent): AudioMapChange | null {
  if (event.flowId !== t.stromFlowId) return null;
  const input = t.inputs.get(event.blockId);
  if (!input) return null;
  const before = t.reported.get(event.blockId) ?? new Set<number>();
  const now = new Set(fallbackTracks(input, event.outputs).map((tr) => tr.index));
  const added = input.tracks.filter((tr) => now.has(tr.index) && !before.has(tr.index));
  const cleared = input.tracks.filter((tr) => before.has(tr.index) && !now.has(tr.index));
  if (added.length === 0 && cleared.length === 0) return null;
  t.reported.set(event.blockId, now);
  return {
    stromFlowId: t.stromFlowId,
    added: added.map((tr) => streamNotPresentWarning(input, tr)),
    cleared: cleared.map((tr) => streamNotPresentWarning(input, tr)),
  };
}

/**
 * Track `inputs` of `stromFlowId` for `productionId`; `onChange` runs for every
 * event that changes what is reported. Buffered events of the flow are
 * replayed first. A no-op without inputs. A different flow replaces the old one.
 */
export function startAudioMapTracking(
  productionId: string,
  stromFlowId: string,
  inputs: readonly AudioMapInput[],
  onChange: (change: AudioMapChange) => void,
): void {
  stopAudioMapTracking(productionId);
  const withTracks = inputs.filter((i) => i.tracks.length > 0);
  if (withTracks.length === 0) return;
  const t: Tracked = {
    stromFlowId,
    inputs: new Map(withTracks.map((i) => [i.blockId, i])),
    reported: new Map(),
    unsubscribe: () => {},
  };
  // Registered before subscribing: the replay runs inside subscribe.
  tracked.set(productionId, t);
  t.unsubscribe = subscribeRecorderEvents(
    {
      onAudioMap(event) {
        if (tracked.get(productionId) !== t) return;
        const change = evaluate(t, event);
        if (change) onChange(change);
      },
    },
    { replayFlowId: stromFlowId },
  );
}

/**
 * Stop tracking for `productionId`. With `stromFlowId`, only when that is the
 * tracked flow (an aborted activation must not stop a newer one). Never throws.
 */
export function stopAudioMapTracking(productionId: string, stromFlowId?: string): void {
  const current = tracked.get(productionId);
  if (!current) return;
  if (stromFlowId !== undefined && current.stromFlowId !== stromFlowId) return;
  tracked.delete(productionId);
  try {
    current.unsubscribe();
  } catch (err) {
    console.error('[audio-map] unsubscribe from Strom events failed', err);
  }
}

/** The flow tracked for `productionId`, if any (tests and diagnostics). */
export function trackedAudioMapFlow(productionId: string): string | undefined {
  return tracked.get(productionId)?.stromFlowId;
}

/** Drop every subscription. Tests only. */
export function __resetAudioMapStateForTests(): void {
  for (const productionId of [...tracked.keys()]) stopAudioMapTracking(productionId);
}
