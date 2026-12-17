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
 *    the flow then stops. It is also classified by its source block (the
 *    `source` prefix before the first `:`, as in `clip-relay.ts`). Strom can
 *    keep a dead flow `running` and report only PipelineErrors (strom#1413,
 *    issue #699), so the flow counts as failed when the error comes from the
 *    vision mixer block (`ProductionDoc.mixerBlockId`), or when the flow has
 *    at least two live `b-input-*` blocks and every one of them errored within
 *    {@link INPUT_ERROR_WINDOW_MS}. A flow with a single live input relies on
 *    the mixer rule alone. An error from any element inside the mixer block
 *    counts as fatal — a known trade-off should a future mixer sub-element
 *    (multiview, stinger) post a non-fatal error.
 *    The production is then ended {@link PIPELINE_ERROR_DEBOUNCE_MS} later,
 *    without the `running` confirmation. An error from one input, a clip, a
 *    recorder/TAMS block or an output ends nothing: a clip-branch error is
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
/** Every live input block must error within this window for the flow to count as failed. */
export const INPUT_ERROR_WINDOW_MS = 2000;
/** Delay between a fatal PipelineError and ending the production. */
export const PIPELINE_ERROR_DEBOUNCE_MS = 2500;

/** The flow's blocks that decide whether a PipelineError is fatal. */
interface FlowBlocks {
  /** The vision mixer block (`ProductionDoc.mixerBlockId`), when known. */
  mixerBlockId?: string;
  /** The flow's live input blocks (`b-input-*`), as Strom lists them. */
  inputBlockIds: string[];
}

interface Tracked {
  flowId: string;
  /** Last PipelineError text for the flow, scrubbed and truncated. */
  lastError?: string;
  /** Set while a check or the stop for this flow is running. */
  checking?: boolean;
  /** Latest PipelineError per input block id: time (ms) and text. */
  inputErrors?: Map<string, { at: number; error: string }>;
  /** Mixer/input block ids, loaded once on the first PipelineError. */
  blocks?: Promise<FlowBlocks | undefined>;
  /** The error that made the flow count as failed: shown as `endedError`. */
  fatalError?: string;
  /** Pending end of the production after a fatal PipelineError. */
  fatalTimer?: ReturnType<typeof setTimeout>;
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
  if (current) clearFatalTimer(current);
  tracked.set(productionId, { flowId: stromFlowId });
  ensureSubscribed();
}

/** Stop watching the production's flow. Idempotent, never throws. */
export function untrackProductionFlow(productionId: string): void {
  const current = tracked.get(productionId);
  if (!current) return;
  clearFatalTimer(current);
  tracked.delete(productionId);
  if (tracked.size === 0) releaseSubscription();
}

function clearFatalTimer(t: Tracked): void {
  if (t.fatalTimer) clearTimeout(t.fatalTimer);
  t.fatalTimer = undefined;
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
    const error = truncateText(scrubSecrets(event.error), MAX_ERROR_LENGTH);
    t.lastError = error;
    const block = event.source?.split(':')[0];
    if (block) void classifyPipelineError(productionId, t, block, error, Date.now());
    return;
  }
  if (event.kind === 'state' && event.state.toLowerCase() === 'playing') return;
  void checkFlow(productionId, event.flowId, 'event');
}

/**
 * The flow's mixer and live input block ids: the mixer from the production
 * doc, the inputs from Strom's view of the flow. A failed read is not cached,
 * so the next PipelineError tries again. Never throws.
 */
async function loadFlowBlocks(productionId: string, flowId: string): Promise<FlowBlocks | undefined> {
  try {
    if (!isDbConnected()) return undefined;
    const [doc, { flow }] = await Promise.all([
      getDb().get(productionId) as Promise<ProductionDoc>,
      (await stromFlows()).get(flowId),
    ]);
    const inputBlockIds = (flow.blocks ?? []).map((b) => b.id).filter((id) => id.startsWith('b-input-'));
    return { ...(doc.mixerBlockId ? { mixerBlockId: doc.mixerBlockId } : {}), inputBlockIds };
  } catch (err) {
    logger().debug({ errMsg: err instanceof Error ? err.message : String(err), productionId, flowId }, '[flow-health] cannot read the flow\'s blocks — will retry on the next PipelineError');
    return undefined;
  }
}

/**
 * Record a PipelineError from `block` and, when it shows the whole flow failed
 * (the vision mixer, or every live input within {@link INPUT_ERROR_WINDOW_MS}
 * when the flow has at least two),
 * schedule the end of the production. Never throws.
 */
async function classifyPipelineError(productionId: string, t: Tracked, block: string, error: string, at: number): Promise<void> {
  if (block.startsWith('b-input-')) {
    t.inputErrors ??= new Map();
    t.inputErrors.set(block, { at, error });
  }
  if (t.fatalError) return;
  if (!t.blocks) {
    const load = loadFlowBlocks(productionId, t.flowId);
    t.blocks = load;
    void load.then((b) => { if (!b && t.blocks === load) t.blocks = undefined; });
  }
  const blocks = await t.blocks;
  if (!blocks || tracked.get(productionId) !== t || t.fatalError) return;

  let fatalError: string | undefined;
  if (blocks.mixerBlockId && block === blocks.mixerBlockId) {
    fatalError = error;
  } else if (blocks.inputBlockIds.length >= 2) {
    // With one live input "every input errored" is just one input error: the
    // mixer may still put clips, HTML and graphics on air, so rely on the mixer rule.
    const since = Date.now() - INPUT_ERROR_WINDOW_MS;
    const recent = blocks.inputBlockIds.map((id) => t.inputErrors?.get(id));
    if (recent.every((e) => e !== undefined && e.at >= since)) {
      fatalError = recent.reduce((first, e) => (e!.at < first!.at ? e : first))!.error;
    }
  }
  if (!fatalError) return;
  t.fatalError = fatalError;
  logger().warn({ productionId, stromFlowId: t.flowId, block, endedError: fatalError }, '[flow-health] PipelineError shows the Strom flow failed — ending the production shortly');
  scheduleFatalCheck(productionId, t, PIPELINE_ERROR_DEBOUNCE_MS);
}

/** End the production `delayMs` from now through {@link checkFlow} (`pipeline-error`). */
function scheduleFatalCheck(productionId: string, t: Tracked, delayMs: number): void {
  if (t.fatalTimer) return;
  t.fatalTimer = setTimeout(() => {
    t.fatalTimer = undefined;
    if (tracked.get(productionId) !== t) return;
    // Another check of this flow is running (it returns early on `running: true`): try again after it.
    if (t.checking) return scheduleFatalCheck(productionId, t, 500);
    void checkFlow(productionId, t.flowId, 'pipeline-error');
  }, delayMs);
  t.fatalTimer.unref?.();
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
 * `running: false`); so does `via: 'pipeline-error'`, where Strom may still
 * list the dead flow as running (issue #699). Never throws.
 */
async function checkFlow(productionId: string, flowId: string, via: 'event' | 'poll' | 'pipeline-error', confirmed = false): Promise<void> {
  const t = tracked.get(productionId);
  if (!t || t.flowId !== flowId || t.checking) return;
  t.checking = true;
  try {
    if (!stillOurs(productionId, flowId)) return;
    if (via !== 'pipeline-error' && !confirmed && !(await flowStopped(flowId))) return;
    if (!stillOurs(productionId, flowId)) return;
    if (!isDbConnected()) return;
    const doc = await getDb().get(productionId) as ProductionDoc;
    if (!stillOurs(productionId, flowId)) return;
    if (doc.status !== 'active' || doc.stromFlowId !== flowId) {
      // Stopped or re-activated by something we were not told about.
      untrackProductionFlow(productionId);
      return;
    }
    const endedError = t.fatalError ?? t.lastError ?? GENERIC_FLOW_ERROR;
    logger().warn({ productionId, stromFlowId: flowId, via, endedError }, via === 'pipeline-error'
      ? '[flow-health] Strom flow failed (PipelineError) — ending the production'
      : '[flow-health] Strom flow stopped on its own — ending the production');
    // runDeactivation untracks the production before it stops the flow.
    try {
      await runDeactivation(productionId, (log ?? console) as FastifyBaseLogger, { trigger: 'flow-error', endedError });
    } catch (err) {
      // The doc may still say `active`: watch it again so the next poll retries.
      logger().error({ err, productionId }, '[flow-health] Failed to end the production — will retry');
      if (!tracked.has(productionId)) {
        const retry: Tracked = { flowId, lastError: t.lastError, fatalError: t.fatalError };
        tracked.set(productionId, retry);
        ensureSubscribed();
        // Strom may keep listing the failed flow as running: the poll would not retry it.
        if (retry.fatalError) scheduleFatalCheck(productionId, retry, POLL_INTERVAL_MS);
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
  for (const t of tracked.values()) clearFatalTimer(t);
  tracked.clear();
  releaseSubscription();
}

/** Drop all state. Tests only. */
export function __resetFlowHealthForTests(): void {
  stopFlowHealth();
  log = undefined;
  polling = false;
}
