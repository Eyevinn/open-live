/**
 * Flow health — ends an `active` production whose Strom flow stopped on its
 * own (issue #697).
 *
 * Strom keeps a flow that stopped on a pipeline error in its flow list, so
 * neither the startup reconcile (which only catches vanished flows) nor the
 * derived output health (`!!stromFlowId`) notices it: the production stayed
 * `active` with nothing on air. This service watches each active production's
 * flow and ends the production with `endedReason: 'flow-error'`.
 *
 * Signals, all on the shared Strom event socket (`strom-recorder-events.ts`),
 * which this service holds open while it tracks at least one production:
 *  - `PipelineError` for a tracked flow: its text (secrets scrubbed, at most
 *    {@link MAX_ERROR_LENGTH} characters) is remembered as the reason shown if
 *    the flow then stops. On its own it ends nothing: a clip-branch error is
 *    shown per clip (#360) while the program keeps running.
 *  - `FlowStopped`, or `FlowStateChanged` to anything but "Playing": confirmed
 *    with `flows.get` (`running !== true`) before the production is ended.
 *  - Fallback for a dropped socket: every {@link POLL_INTERVAL_MS} (and after
 *    every socket reconnect) `flows.list()` is read, and a tracked flow that
 *    reports `running === false` is treated the same way.
 *
 * Our own stops also emit `FlowStopped`. Every stop path (explicit deactivate,
 * idle watchdog, production delete) untracks the production before it stops
 * the flow, and the end path re-checks that no deactivation is in flight and
 * that the doc is still `active` with the same `stromFlowId`.
 *
 * Tracking: activation calls {@link trackProductionFlow} when the production
 * goes `active`; {@link startFlowHealth} seeds the productions already active
 * at startup. In memory only.
 */
import type { FastifyBaseLogger } from 'fastify';
import { config } from '../config.js';
import { getDb, isDbConnected } from '../db/index.js';
import { StromClient, StromClientError } from '../lib/strom.js';
import { getStromToken } from '../lib/strom-token.js';
import { scrubSecrets, truncateText } from '../lib/secret-scrub.js';
import type { ProductionDoc } from '../db/types.js';
import { subscribeRecorderEvents, type FlowLifecycleEvent } from './strom-recorder-events.js';
import { GENERIC_FLOW_ERROR, isDeactivationInFlight, runDeactivation } from '../routes/productions.js';

/** How often the flow list is read as the fallback for a dropped event socket. */
export const POLL_INTERVAL_MS = 5000;
/** Longest `endedError` kept from a PipelineError. */
export const MAX_ERROR_LENGTH = 500;

interface Tracked {
  flowId: string;
  /** Last PipelineError text for the flow, scrubbed and truncated. */
  lastError?: string;
  /** Set while a check or the stop for this flow is running. */
  checking?: boolean;
}

const tracked = new Map<string, Tracked>();
let unsubscribe: (() => void) | undefined;
let pollTimer: ReturnType<typeof setInterval> | undefined;
let log: FastifyBaseLogger | undefined;
let polling = false;

async function stromFlows(): Promise<StromClient['flows']> {
  return new StromClient({ baseUrl: config.stromUrl, token: await getStromToken(config.stromToken) }).flows;
}

function logger(): Pick<FastifyBaseLogger, 'info' | 'warn' | 'error' | 'debug'> {
  return log ?? console;
}

/** Watch `stromFlowId` of the now-`active` production. Replaces an earlier flow. */
export function trackProductionFlow(productionId: string, stromFlowId: string): void {
  const current = tracked.get(productionId);
  if (current?.flowId === stromFlowId) return;
  tracked.set(productionId, { flowId: stromFlowId });
  ensureSubscribed();
}

/** Stop watching the production's flow. Idempotent, never throws. */
export function untrackProductionFlow(productionId: string): void {
  if (!tracked.delete(productionId)) return;
  if (tracked.size === 0) releaseSubscription();
}

/** The flow tracked for `productionId`, if any (tests and diagnostics). */
export function trackedProductionFlow(productionId: string): string | undefined {
  return tracked.get(productionId)?.flowId;
}

function ensureSubscribed(): void {
  if (unsubscribe) return;
  unsubscribe = subscribeRecorderEvents({
    onFlowEvent: handleFlowEvent,
    // Events sent while the socket was down are lost: catch up from the list.
    onConnected: () => void pollOnce(),
  });
}

function releaseSubscription(): void {
  const release = unsubscribe;
  unsubscribe = undefined;
  try {
    release?.();
  } catch (err) {
    logger().warn({ err }, '[flow-health] unsubscribe from Strom events failed');
  }
}

/** The tracked production whose flow is `flowId`, if any. */
function productionForFlow(flowId: string): string | undefined {
  for (const [productionId, t] of tracked) if (t.flowId === flowId) return productionId;
  return undefined;
}

function handleFlowEvent(event: FlowLifecycleEvent): void {
  const productionId = productionForFlow(event.flowId);
  if (!productionId) return;
  const t = tracked.get(productionId)!;
  if (event.kind === 'error') {
    t.lastError = truncateText(scrubSecrets(event.error), MAX_ERROR_LENGTH);
    return;
  }
  if (event.kind === 'state' && event.state.toLowerCase() === 'playing') return;
  void checkFlow(productionId, event.flowId, 'event');
}

/** True when Strom confirms the flow is not running (a 404 counts: it cannot run). */
async function flowStopped(flowId: string): Promise<boolean> {
  try {
    const { flow } = await (await stromFlows()).get(flowId);
    return flow.running !== true;
  } catch (err) {
    if (err instanceof StromClientError && err.status === 404) return true;
    logger().warn({ errMsg: err instanceof Error ? err.message : String(err), flowId }, '[flow-health] cannot read the flow from Strom — will check again');
    return false;
  }
}

/** Whether `flowId` is still the tracked flow of `productionId`, with no stop of ours running. */
function stillOurs(productionId: string, flowId: string): boolean {
  return tracked.get(productionId)?.flowId === flowId && !isDeactivationInFlight(productionId);
}

/**
 * Confirm that the production's flow stopped and end the production with
 * `flow-error`. `confirmed` skips the Strom read (the poll already saw
 * `running: false`). Never throws.
 */
async function checkFlow(productionId: string, flowId: string, via: 'event' | 'poll', confirmed = false): Promise<void> {
  const t = tracked.get(productionId);
  if (!t || t.flowId !== flowId || t.checking) return;
  t.checking = true;
  try {
    if (!stillOurs(productionId, flowId)) return;
    if (!confirmed && !(await flowStopped(flowId))) return;
    if (!stillOurs(productionId, flowId)) return;
    if (!isDbConnected()) return;
    const doc = await getDb().get(productionId) as ProductionDoc;
    if (!stillOurs(productionId, flowId)) return;
    if (doc.status !== 'active' || doc.stromFlowId !== flowId) {
      // Stopped or re-activated by something we were not told about.
      untrackProductionFlow(productionId);
      return;
    }
    const endedError = t.lastError ?? GENERIC_FLOW_ERROR;
    logger().warn({ productionId, stromFlowId: flowId, via, endedError }, '[flow-health] Strom flow stopped on its own — ending the production');
    // runDeactivation untracks the production before it stops the flow.
    try {
      await runDeactivation(productionId, (log ?? console) as FastifyBaseLogger, { trigger: 'flow-error', endedError });
    } catch (err) {
      // The doc may still say `active`: watch it again so the next poll retries.
      logger().error({ err, productionId }, '[flow-health] Failed to end the production — will retry');
      if (!tracked.has(productionId)) {
        tracked.set(productionId, { flowId, lastError: t.lastError });
        ensureSubscribed();
      }
    }
  } catch (err) {
    logger().warn({ err, productionId }, '[flow-health] flow check failed — will check again');
  } finally {
    t.checking = false;
  }
}

/** Read the flow list once and end every tracked production whose flow reports `running: false`. */
export async function pollOnce(): Promise<void> {
  if (tracked.size === 0 || polling) return;
  polling = true;
  try {
    let flows: Awaited<ReturnType<StromClient['flows']['list']>>['flows'];
    try {
      ({ flows } = await (await stromFlows()).list());
    } catch (err) {
      logger().debug({ errMsg: err instanceof Error ? err.message : String(err) }, '[flow-health] cannot list Strom flows — will retry');
      return;
    }
    const byId = new Map(flows.map((f) => [f.id, f]));
    const checks: Promise<void>[] = [];
    for (const [productionId, t] of [...tracked]) {
      if (byId.get(t.flowId)?.running === false) checks.push(checkFlow(productionId, t.flowId, 'poll', true));
    }
    await Promise.all(checks);
  } finally {
    polling = false;
  }
}

async function seedActiveProductions(): Promise<void> {
  if (!isDbConnected()) return;
  try {
    // findTrusted: literal selector written here, no request data (#257)
    const result = await getDb().findTrusted({
      selector: { type: 'production', status: 'active' },
      fields: ['_id', 'stromFlowId'],
    });
    const docs = Array.isArray(result?.docs) ? result.docs as Array<{ _id: string; stromFlowId?: string }> : [];
    for (const doc of docs) {
      if (doc.stromFlowId && !tracked.has(doc._id)) trackProductionFlow(doc._id, doc.stromFlowId);
    }
  } catch (err) {
    logger().warn({ err }, '[flow-health] Failed to seed active productions — tracking starts with the next activation');
  }
}

/** Start the poll fallback and track the productions already active. Idempotent. */
export function startFlowHealth(appLog: FastifyBaseLogger): void {
  if (pollTimer) return;
  log = appLog;
  appLog.info(`[flow-health] Watching active productions' Strom flows (poll: ${POLL_INTERVAL_MS / 1000}s)`);
  void seedActiveProductions();
  pollTimer = setInterval(() => void pollOnce(), POLL_INTERVAL_MS);
  pollTimer.unref();
}

/** Stop the poll loop and drop every tracked flow. Idempotent. */
export function stopFlowHealth(): void {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = undefined;
  tracked.clear();
  releaseSubscription();
}

/** Drop all state. Tests only. */
export function __resetFlowHealthForTests(): void {
  stopFlowHealth();
  log = undefined;
  polling = false;
}
