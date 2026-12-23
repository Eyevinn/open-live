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
 * An unknown flow, endpoint or session is ignored.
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
 *  - a `FlowStopped` drops every session of that flow.
 * Events sent while the Strom socket was down are lost; the proxy fast-path in
 * `routes/whip.ts` and the next event correct the state.
 *
 * Lifetime (ADR-008 decision 4): subscribed for the process lifetime from
 * {@link startWhipIngestRelay}, independent of controller connections, so a
 * session Strom reaps while no operator is connected still updates the REST
 * `liveIngest` field. Events are handled one at a time, in arrival order.
 */
import type { FastifyBaseLogger } from 'fastify';
import { getDb } from '../db/index.js';
import type { ProductionDoc } from '../db/types.js';
import { productionForStromFlow } from './flow-health.js';
import { subscribeRecorderEvents, type FlowLifecycleEvent, type WhipIngestFlowEvent } from './strom-recorder-events.js';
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

/** `flowId\nsessionId` → live session. */
const sessions = new Map<string, Session>();
let unsubscribe: (() => void) | undefined;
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

/** `whip_medium` slots in a `BlockHealthChanged` `causes` list; other kinds are ignored. */
function stalledSlots(status: unknown, causes: unknown): Set<number> {
  const slots = new Set<number>();
  if (status !== 'failed' || !Array.isArray(causes)) return slots;
  for (const c of causes as unknown[]) {
    if (!c || typeof c !== 'object') continue;
    const { kind, slot } = c as { kind?: unknown; slot?: unknown };
    if (kind === 'whip_medium' && isSlot(slot)) slots.add(slot);
  }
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
  const touched = new Map<string, string>();
  for (const [k, s] of sessions) {
    if (s.flowId !== flowId) continue;
    sessions.delete(k);
    touched.set(s.sourceId, s.productionId);
  }
  for (const [sourceId, productionId] of touched) publish(productionId, sourceId);
}

function handleWhipEvent(event: WhipIngestFlowEvent): void {
  const data = (event.data ?? {}) as unknown as Record<string, unknown>;
  if (event.type === 'WhipSessionStarted') enqueue(() => onStarted(data));
  else if (event.type === 'WhipSessionEnded') enqueue(() => onEnded(data));
  else if (event.type === 'BlockHealthChanged') enqueue(() => onBlockHealth(data));
}

function handleFlowEvent(event: FlowLifecycleEvent): void {
  if (event.kind === 'stopped') enqueue(() => onFlowStopped(event.flowId));
}

/** Subscribe to Strom's WHIP session events for the process lifetime. Idempotent. */
export function startWhipIngestRelay(appLog?: FastifyBaseLogger): void {
  if (unsubscribe) return;
  log = appLog;
  unsubscribe = subscribeRecorderEvents({ onWhipEvent: handleWhipEvent, onFlowEvent: handleFlowEvent });
}

/** Unsubscribe and drop every tracked session. Idempotent. */
export function stopWhipIngestRelay(): void {
  const release = unsubscribe;
  unsubscribe = undefined;
  sessions.clear();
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
