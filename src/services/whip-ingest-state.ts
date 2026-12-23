/**
 * In-memory, per-source WHIP live-ingest state (issues #439 and #440, parent #437).
 *
 * Gives controllers a signal for which WHIP sources are actually sending. Two
 * writers feed it:
 *   - this backend's own WHIP signaling proxy (`src/routes/whip.ts`, #439):
 *     `connected` when a WHIP offer POST succeeds, `disconnected` when the
 *     session DELETE is proxied — an optimistic fast-path; and
 *   - Strom's WHIP session events (`src/services/whip-ingest-relay.ts`, #440):
 *     `WhipSessionStarted` / `WhipSessionEnded` and `BlockHealthChanged` with a
 *     `whip_medium` cause. These are authoritative and also cover sessions
 *     Strom tears down itself (ICE failure, idle reaper, displacement, flow
 *     stop), which never round-trip the proxy, plus the `stalled` state.
 *
 * State lives only in process memory: it is NOT persisted and resets to empty
 * on server restart (a restart loses any in-flight publishers' state, same
 * trade-off as the HTML-source param registry in `src/ws/controller.ts`). It is
 * exposed read-only on source responses (`src/routes/sources.ts`) as a separate
 * field and must NEVER overwrite the client-writable `status` field.
 */

/**
 * The Strom WHIP endpoint id of a production's mixer input,
 * `whip-{padIndex}-{endpointSuffix}`: the `endpoint_id` the flow generator
 * gives the input's `builtin.whip_input` block, and the last path segment of
 * the WHIP URL (`resolveStromWhipUrl`).
 */
export function stromWhipEndpointId(productionId: string, mixerInput: string): string {
  const padMatch = /video_in_(\d+)$/.exec(mixerInput);
  const padIndex = padMatch ? parseInt(padMatch[1], 10) : 0;
  const endpointSuffix = productionId.replace(/^prod-/, '').slice(0, 8);
  return `whip-${padIndex}-${endpointSuffix}`;
}

/** A WHIP source's observed live-ingest state. */
export type WhipIngestState = 'connected' | 'stalled' | 'disconnected';

/** A per-source live-ingest snapshot: the state plus when it last changed. */
export interface WhipIngestSnapshot {
  state: WhipIngestState;
  /** ISO-8601 UTC timestamp of the last state transition. */
  changedAt: string;
}

/** sourceId -> current live-ingest snapshot. */
const stateBySource = new Map<string, WhipIngestSnapshot>();

/**
 * Record a source's live-ingest `state`. Returns `true` when this actually
 * changed the stored state (first observation, or a transition), so the caller
 * can broadcast only on a real change. A repeated same-state call (e.g. a second
 * DELETE, or a re-offer while already connected) refreshes `changedAt` but
 * returns `false`.
 */
export function setWhipIngestState(sourceId: string, state: WhipIngestState): boolean {
  const prev = stateBySource.get(sourceId);
  const changed = prev?.state !== state;
  stateBySource.set(sourceId, { state, changedAt: new Date().toISOString() });
  return changed;
}

/** Current live-ingest snapshot for a source, or `undefined` if never observed. */
export function getWhipIngestState(sourceId: string): WhipIngestSnapshot | undefined {
  return stateBySource.get(sourceId);
}

/** Test-only: drop a source's recorded state (or all state when no id given). */
export function clearWhipIngestState(sourceId?: string): void {
  if (sourceId === undefined) stateBySource.clear();
  else stateBySource.delete(sourceId);
}
