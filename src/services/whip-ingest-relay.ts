/**
 * WHIP ingest relay — per-source live-ingest state from Strom's WHIP session
 * events (issue #440, spec `docs/specs/whip-ingest-status.md`, ADR-008).
 *
 * Strom contract (`types/src/events.rs` / `types/src/flow.rs` on `main` @
 * 3110f1ae, Eyevinn/strom#1702 and #1586), all on the shared Strom event
 * socket (`strom-recorder-events.ts`):
 *  - `WhipSessionStarted { flow_id, block_id, endpoint_id, session_id, slot }`
 *    → the session's source is `connected`.
 *  - `WhipSessionEnded { …, reason }` → `disconnected`, whatever the reason
 *    (`client_delete`, `ice_failed`, `idle_reaped`, `displaced`,
 *    `flow_stopped`, `error`); the reason is only logged.
 *  - `BlockHealthChanged` whose `causes` holds a `whip_medium` entry for a
 *    session's `slot` → `stalled`; the next `BlockHealthChanged` for the same
 *    `(flow_id, block_id)` without that slot's cause → `connected` (resumed).
 *    There is no `WhipSessionStalled` / `WhipSessionResumed` event.
 *
 * Routing: `flow_id` → the `active` production running it (flow-health's
 * in-memory tracking, so another instance's flow is ignored) →
 * `endpoint_id` matched against `stromWhipEndpointId(productionId,
 * mixerInput)` of each `video_in_N` assignment → that assignment's `sourceId`.
 * An unknown endpoint or session is ignored.
 *
 * Activation: Strom serves the WHIP endpoint from PLAYING, but flow-health
 * only tracks the flow once the production is `active`, so a publisher that
 * is already retrying claims its slot first. A WHIP event for a flow nobody
 * tracks yet is therefore buffered (per flow, {@link RECENT_EVENT_TTL_MS},
 * at most {@link RECENT_EVENT_MAX} over every flow, like the recorder
 * events' replay buffer) and replayed in order when flow-health starts
 * tracking that flow ({@link onTrackedFlowChange}). When flow-health stops
 * tracking a flow (every stop path untracks before it stops the flow), its
 * sessions are dropped and every WHIP source of that production that still
 * reads `connected` / `stalled` — including one only the proxy fast-path
 * marked — becomes `disconnected`; the flow's buffered and late events
 * (`flow_stopped` Ended, `FlowStopped`) are then ignored. A stop path that
 * ends before the flow was tracked (an activation aborted by a deactivate, or
 * one that failed after PLAYING) calls {@link clearProductionWhipIngest} for
 * the same clear.
 *
 * A source's state is derived from every live session mapped to it: any
 * session not stalled → `connected`; only stalled ones → `stalled`; none →
 * `disconnected`. It is written to the registry (`whip-ingest-state.ts`) and
 * broadcast as `SOURCE_INGEST_STATE` only on a real transition, so
 * `changedAt` is the time of the last transition. It never touches the source
 * `status`.
 *
 * `Ended` does not always follow `Started`: a server shutdown sends none, and a
 * narrow upstream register-vs-ICE-cleanup race (strom#1100) can leave a
 * session with a `Started` only. So:
 *  - a `Started` on a `(flow, block, slot)` that already holds another session
 *    drops that older session (it cannot still own the slot);
 *  - an `Ended` for a session never seen (started before this relay
 *    subscribed, or superseded above) is routed by its `endpoint_id` and still
 *    clears the source unless another live session maps to it;
 *  - a `FlowStopped` drops every session of that flow;
 *  - after the shared Strom socket reconnects from a drop (a Strom restart, or
 *    a network blip), the buffer is cleared and every session whose flow is no
 *    longer tracked, or that Strom reports not running (or unknown), is
 *    dropped and its source published. A flow Strom still runs keeps its
 *    sessions: a socket blip does not end WHIP sessions.
 * Other events sent while the socket was down are lost; the proxy fast-path
 * in `routes/whip.ts` and the next event correct the state.
 *
 * Lifetime (ADR-008 decision 4): subscribed for the process lifetime from
 * {@link startWhipIngestRelay}, independent of controller connections, so a
 * session Strom reaps while no operator is connected still updates the REST
 * `liveIngest` field. Events are handled one at a time, in arrival order.
 */
import type { FastifyBaseLogger } from 'fastify';
import { getDb } from '../db/index.js';
import type { ProductionDoc } from '../db/types.js';
import type { WhipMediumCause } from '../lib/strom.js';
import { onTrackedFlowChange, productionForStromFlow, stromFlowStopped, type TrackedFlowChange } from './flow-health.js';
import {
  RECENT_EVENT_MAX,
  RECENT_EVENT_TTL_MS,
  subscribeRecorderEvents,
  type FlowLifecycleEvent,
  type WhipIngestFlowEvent,
} from './strom-recorder-events.js';
import { broadcast } from './tally.service.js';
import { getWhipIngestState, setWhipIngestState, stromWhipEndpointId, type WhipIngestState } from './whip-ingest-state.js';

interface Session {
  flowId: string;
  blockId: string;
  slot: number;
  productionId: string;
  sourceId: string;
  stalled: boolean;
}

/** A WHIP event received for a flow nobody tracked yet, kept for replay. */
interface Pending {
  event: WhipIngestFlowEvent;
  receivedAtMs: number;
}

/** `flowId\nsessionId` → live session. */
const sessions = new Map<string, Session>();
/** flowId → WHIP events received before flow-health tracked the flow, oldest first. */
let pending = new Map<string, Pending[]>();
/** flowId → when flow-health stopped tracking it: its late events are ignored, never buffered. */
const retired = new Map<string, number>();
let unsubscribe: (() => void) | undefined;
let unsubscribeTracking: (() => void) | undefined;
/** Whether the shared socket has connected once since {@link startWhipIngestRelay}. */
let everConnected = false;
let log: FastifyBaseLogger | undefined;
let chain: Promise<void> = Promise.resolve();

const sessionKey = (flowId: string, sessionId: string): string => `${flowId}\n${sessionId}`;

function enqueue(task: () => Promise<void> | void): void {
  chain = chain.then(task).catch((err: unknown) => {
    log?.warn({ err }, '[whip-ingest-relay] handling a Strom event failed');
  });
}

/** The production and source a WHIP endpoint of `flowId` belongs to, if any. */
async function resolveEndpoint(flowId: string, endpointId: string): Promise<{ productionId: string; sourceId: string } | undefined> {
  const productionId = productionForStromFlow(flowId);
  if (!productionId) return undefined;
  const production = (await getDb().get(productionId)) as ProductionDoc;
  if (production.stromFlowId !== undefined && production.stromFlowId !== flowId) return undefined;
  const assignment = (production.sources ?? []).find(
    (s) => /video_in_\d+$/.test(s.mixerInput) && stromWhipEndpointId(productionId, s.mixerInput) === endpointId,
  );
  return assignment ? { productionId, sourceId: assignment.sourceId } : undefined;
}

function derivedState(sourceId: string): WhipIngestState {
  let stalled = false;
  for (const s of sessions.values()) {
    if (s.sourceId !== sourceId) continue;
    if (!s.stalled) return 'connected';
    stalled = true;
  }
  return stalled ? 'stalled' : 'disconnected';
}

/** Writes the source's derived state and broadcasts it, only on a transition. */
function publish(productionId: string, sourceId: string): void {
  const state = derivedState(sourceId);
  if (getWhipIngestState(sourceId)?.state === state) return;
  setWhipIngestState(sourceId, state);
  broadcast(productionId, {
    type: 'SOURCE_INGEST_STATE',
    sourceId,
    state,
    changedAt: getWhipIngestState(sourceId)?.changedAt,
  });
}

const isStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isSlot = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

async function onStarted(data: Record<string, unknown>): Promise<void> {
  const { flow_id, block_id, endpoint_id, session_id, slot } = data;
  if (!isStr(flow_id) || !isStr(block_id) || !isStr(endpoint_id) || !isStr(session_id) || !isSlot(slot)) return;
  const key = sessionKey(flow_id, session_id);
  if (sessions.has(key)) return;
  const target = await resolveEndpoint(flow_id, endpoint_id);
  if (!target) return;
  // A session still holding this slot never got its Ended: it is gone now.
  const touched = new Map<string, string>();
  for (const [k, s] of sessions) {
    if (s.flowId === flow_id && s.blockId === block_id && s.slot === slot) {
      sessions.delete(k);
      touched.set(s.sourceId, s.productionId);
    }
  }
  sessions.set(key, { flowId: flow_id, blockId: block_id, slot, ...target, stalled: false });
  touched.set(target.sourceId, target.productionId);
  for (const [sourceId, productionId] of touched) publish(productionId, sourceId);
}

async function onEnded(data: Record<string, unknown>): Promise<void> {
  const { flow_id, endpoint_id, session_id, reason } = data;
  if (!isStr(flow_id) || !isStr(endpoint_id) || !isStr(session_id)) return;
  const key = sessionKey(flow_id, session_id);
  const known = sessions.get(key);
  sessions.delete(key);
  const target = known ?? (await resolveEndpoint(flow_id, endpoint_id));
  if (!target) return;
  log?.debug({ productionId: target.productionId, sourceId: target.sourceId, reason }, '[whip-ingest-relay] WHIP session ended');
  publish(target.productionId, target.sourceId);
}

function isWhipMediumCause(c: unknown): c is WhipMediumCause {
  if (!c || typeof c !== 'object') return false;
  const { kind, slot } = c as Partial<Record<keyof WhipMediumCause, unknown>>;
  return kind === 'whip_medium' && isSlot(slot);
}

/**
 * `whip_medium` slots in a `BlockHealthChanged` `causes` list; other kinds are
 * ignored. A `failed` block with no `whip_medium` cause (e.g. empty `causes`
 * after a pad-task stop) stalls no slot, so it un-stalls that block's sessions:
 * Strom's own semantics, the cause list is the full current set.
 */
function stalledSlots(status: unknown, causes: unknown): Set<number> {
  const slots = new Set<number>();
  if (status !== 'failed' || !Array.isArray(causes)) return slots;
  for (const c of causes as unknown[]) if (isWhipMediumCause(c)) slots.add(c.slot);
  return slots;
}

function onBlockHealth(data: Record<string, unknown>): void {
  const { flow_id, block_id, status, causes } = data;
  if (!isStr(flow_id) || !isStr(block_id)) return;
  const stalled = stalledSlots(status, causes);
  const touched = new Map<string, string>();
  for (const s of sessions.values()) {
    if (s.flowId !== flow_id || s.blockId !== block_id) continue;
    const now = stalled.has(s.slot);
    if (now === s.stalled) continue;
    s.stalled = now;
    touched.set(s.sourceId, s.productionId);
  }
  for (const [sourceId, productionId] of touched) publish(productionId, sourceId);
}

function onFlowStopped(flowId: string): void {
  pending.delete(flowId);
  dropSessions((s) => s.flowId === flowId);
}

/** Drops every session matching `drop` and publishes the sources they mapped to. */
function dropSessions(drop: (s: Session) => boolean): void {
  const touched = new Map<string, string>();
  for (const [k, s] of sessions) {
    if (!drop(s)) continue;
    sessions.delete(k);
    touched.set(s.sourceId, s.productionId);
  }
  for (const [sourceId, productionId] of touched) publish(productionId, sourceId);
}

function pruneBuffers(now: number): void {
  let total = 0;
  for (const [flowId, events] of pending) {
    const fresh = events.filter((p) => now - p.receivedAtMs <= RECENT_EVENT_TTL_MS);
    if (fresh.length === 0) pending.delete(flowId);
    else pending.set(flowId, fresh);
    total += fresh.length;
  }
  // Over the cap: the flow first buffered goes first (Map order).
  for (const [flowId, events] of pending) {
    if (total <= RECENT_EVENT_MAX) break;
    const cut = Math.min(events.length, total - RECENT_EVENT_MAX);
    total -= cut;
    if (cut === events.length) pending.delete(flowId);
    else pending.set(flowId, events.slice(cut));
  }
  for (const [flowId, at] of retired) if (now - at > RECENT_EVENT_TTL_MS) retired.delete(flowId);
}

function processWhipEvent(event: WhipIngestFlowEvent): Promise<void> | void {
  const data = (event.data ?? {}) as unknown as Record<string, unknown>;
  const flowId = data.flow_id;
  if (!isStr(flowId)) return;
  if (!productionForStromFlow(flowId)) {
    // A stopped flow's late Ended / health events (its `flow_stopped` Ended)
    // are ignored: the untrack already cleared its sources. Anything else is
    // kept until activation tracks the flow.
    const now = Date.now();
    pruneBuffers(now);
    if (retired.has(flowId) && event.type !== 'WhipSessionStarted') return;
    // A known session's Ended still routes by the cached session.
    if (event.type === 'WhipSessionEnded' && isStr(data.session_id) && sessions.has(sessionKey(flowId, data.session_id))) {
      return onEnded(data);
    }
    // Every untracked flow on the shared Strom is buffered, other instances'
    // and tenants' flows included: the flow id of this instance's activation
    // is only known once `flows.start` returns, after Strom already serves
    // WHIP. The buffer is bounded (RECENT_EVENT_MAX / RECENT_EVENT_TTL_MS),
    // so a very busy shared Strom can evict an activation's early events; the
    // proxy fast-path and the next event then correct the state.
    const events = pending.get(flowId) ?? [];
    events.push({ event, receivedAtMs: now });
    pending.set(flowId, events);
    pruneBuffers(now);
    return;
  }
  if (event.type === 'WhipSessionStarted') return onStarted(data);
  if (event.type === 'WhipSessionEnded') return onEnded(data);
  if (event.type === 'BlockHealthChanged') return onBlockHealth(data);
}

function handleWhipEvent(event: WhipIngestFlowEvent): void {
  enqueue(() => processWhipEvent(event));
}

function handleFlowEvent(event: FlowLifecycleEvent): void {
  if (event.kind === 'stopped') enqueue(() => onFlowStopped(event.flowId));
}

/** A flow became tracked: replay what was buffered for it, in arrival order. */
async function onFlowTracked(flowId: string): Promise<void> {
  retired.delete(flowId);
  pruneBuffers(Date.now());
  const events = pending.get(flowId) ?? [];
  pending.delete(flowId);
  for (const p of events) await processWhipEvent(p.event);
}

/**
 * A flow stopped being tracked (the production is stopping or ended): drop its
 * sessions and clear every WHIP source of the production that still reads
 * connected / stalled, including one only the proxy fast-path marked.
 */
function onFlowUntracked(productionId: string, flowId: string): Promise<void> {
  return clearProduction(productionId, flowId);
}

/**
 * Retires `flowId` (if known), drops its buffered events and sessions, then
 * publishes every WHIP source of the production that still reads connected /
 * stalled. `sources` are the production's assignments when the caller holds
 * them; otherwise the doc is read, and one that cannot be read (deleted)
 * clears nothing more.
 */
async function clearProduction(
  productionId: string,
  flowId: string | undefined,
  sources?: ProductionDoc['sources'],
): Promise<void> {
  if (flowId !== undefined) {
    retired.set(flowId, Date.now());
    pending.delete(flowId);
    dropSessions((s) => s.flowId === flowId);
  }
  const assignments = sources ?? ((await getDb().get(productionId).catch(() => undefined)) as ProductionDoc | undefined)?.sources;
  for (const a of assignments ?? []) {
    if (!/video_in_\d+$/.test(a.mixerInput)) continue;
    const current = getWhipIngestState(a.sourceId)?.state;
    if (current === undefined || current === 'disconnected') continue;
    publish(productionId, a.sourceId);
  }
}

/**
 * Clear a production's WHIP ingest state on a stop path flow-health never saw
 * (issue #440, finding B): an activation aborted by a deactivate, or one that
 * failed after the flow reached PLAYING, ends before the flow was tracked, so
 * no `untracked` change fires and the buffered `flow_stopped` Ended /
 * `FlowStopped` are discarded unrouted. Does what an untrack does: retires
 * `flowId` (when known) so its late events are ignored, drops its buffered
 * events and sessions, and makes every WHIP source of the production that
 * still reads connected / stalled — including one only the proxy fast-path
 * marked — `disconnected`. Pass the production's `sources` when at hand to
 * skip the doc read. Queued behind the events received so far; a no-op when
 * there is nothing to clear, so calling it after an untrack is harmless.
 */
export function clearProductionWhipIngest(productionId: string, flowId?: string, sources?: ProductionDoc['sources']): void {
  enqueue(() => clearProduction(productionId, flowId, sources));
}

function handleTrackedFlowChange(change: TrackedFlowChange): void {
  if (change.kind === 'tracked') enqueue(() => onFlowTracked(change.flowId));
  else enqueue(() => onFlowUntracked(change.productionId, change.flowId));
}

/**
 * The shared socket (re)connected. After a drop, Strom may have restarted and
 * sent no Ended for any session (upstream: "a server shutdown releases none
 * and sends nothing"), and buffered events may be stale: clear the buffer and
 * drop every session whose flow is untracked or not running on Strom.
 */
async function onSocketConnected(): Promise<void> {
  if (!everConnected) {
    everConnected = true;
    return;
  }
  pending = new Map();
  const flows = new Set([...sessions.values()].map((s) => s.flowId));
  const gone = new Set<string>();
  for (const flowId of flows) {
    if (!productionForStromFlow(flowId) || (await stromFlowStopped(flowId))) gone.add(flowId);
  }
  if (gone.size === 0) return;
  log?.info({ flows: [...gone] }, '[whip-ingest-relay] Strom socket reconnected: dropping WHIP sessions of flows no longer running');
  dropSessions((s) => gone.has(s.flowId));
}

/** Subscribe to Strom's WHIP session events for the process lifetime. Idempotent. */
export function startWhipIngestRelay(appLog?: FastifyBaseLogger): void {
  if (unsubscribe) return;
  log = appLog;
  everConnected = false;
  unsubscribeTracking = onTrackedFlowChange(handleTrackedFlowChange);
  unsubscribe = subscribeRecorderEvents({
    onWhipEvent: handleWhipEvent,
    onFlowEvent: handleFlowEvent,
    onConnected: () => enqueue(onSocketConnected),
  });
}

/** Unsubscribe and drop every tracked session and buffered event. Idempotent. */
export function stopWhipIngestRelay(): void {
  const release = unsubscribe;
  const releaseTracking = unsubscribeTracking;
  unsubscribe = undefined;
  unsubscribeTracking = undefined;
  sessions.clear();
  pending = new Map();
  retired.clear();
  releaseTracking?.();
  release?.();
}

/** Resolves once every event received so far has been handled. Tests only. */
export function whipIngestRelayIdle(): Promise<void> {
  return chain;
}

/** Drop all state. Tests only. */
export function __resetWhipIngestRelayForTests(): void {
  stopWhipIngestRelay();
  log = undefined;
  chain = Promise.resolve();
}
