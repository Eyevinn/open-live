/**
 * Flow health — ends an `active` production whose Strom flow stopped on its
 * own (issue #697) or is gone from Strom.
 *
 * Strom keeps a flow that stopped on a pipeline error in its flow list, so
 * neither the startup reconcile (which only catches vanished flows) nor the
 * derived output health (`!!stromFlowId`) notices it: the production stayed
 * `active` with nothing on air. This service watches each active production's
 * flow and ends the production with `endedReason: 'flow-error'`.
 *
 * A Strom restart loses the flow altogether (Open Live's flows are ephemeral:
 * Strom never saves them). Such a production ends with `endedReason:
 * 'flow-lost'`, as in the startup reconcile. It takes two 404s from
 * `flows.get`, {@link POLL_RECHECK_MS} apart; a flow list without the flow is
 * what makes the poll ask. A Strom that is silent or returns any other error
 * ends nothing. Strom loads its saved flows before it serves the API, so a
 * starting Strom is silent, not empty.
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
 *    with `flows.get` (`running !== true`, or 404 twice) before the production
 *    is ended.
 *  - Fallback for a dropped socket: every {@link POLL_INTERVAL_MS} (and after
 *    every socket reconnect) `flows.list()` is read. A tracked flow that
 *    reports `running === false` there is read again with `flows.get`
 *    {@link POLL_RECHECK_MS} later and the production is ended only when that
 *    read still says `running !== true`: one list snapshot is not proof of a
 *    stop (issue #713 — Strom briefly reports a flow it just set PLAYING as
 *    not running). A tracked flow absent from the list is read the same way.
 *    A flow tracked less than {@link POLL_GRACE_MS} ago is not
 *    judged by the poll at all; the event path covers it from the start.
 *
 * Output errors (issue #701, spec output-failure-reporting.md §4, ADR-016):
 * after the fatal rules above, a PipelineError whose source block is in the
 * production's `outputBlocks` map (exact full id, never the output id slug) is
 * attributed to the output part(s) it belongs to or feeds: one
 * {@link OutputError} per `(outputId, mixerInput)` per activation, held here
 * in memory and read by REST, `PRODUCTION_STATUS` and the WS connect snapshot
 * through {@link outputErrorsFor}. A new entry is persisted (only while the
 * doc is still `active` on the same flow) and broadcast; a repeat updates
 * memory only. It never ends the production, and nothing clears an entry but
 * a stop (untrack) or the next activation (a new tracked flow).
 *
 * Contained failures (issue #704, spec §3.1 / D6, Eyevinn/strom#1527): a
 * `PipelineWarning` carrying Strom's `contained` marker means Strom cut that
 * part off so the rest of the flow keeps running, and it stays off until the
 * flow restarts. Its `contained.block_id` is looked up in `outputBlocks` the
 * same way, and the entry is created with `state: 'stopped'` or an `'error'`
 * entry is upgraded to `'stopped'` (persisted and broadcast on both). On a
 * Strom with #1527 an error inside a contained branch arrives only as this
 * warning, so this path must create the entry, not just upgrade it.
 * `'stopped'` holds for the rest of the activation: a later PipelineError
 * updates the entry but never reverts it to `'error'`. A contained warning
 * never runs the fatal rules and never becomes `lastError`, so a contained
 * failure of the vision mixer's own parts (its input guards) ends nothing and
 * is not attributed. Ordinary warnings never reach this service.
 *
 * Every PipelineError text is scrubbed before it is stored anywhere (`lastError`,
 * `endedError`, `outputErrors`) by {@link scrubPipelineError}: by value with
 * the production's own secrets (SRT passphrases, RTMP stream keys, a static
 * TAMS token — loaded with the flow's blocks, kept only in memory) and the
 * instance secrets, then by pattern (`scrubUrlSecrets`), then cut to
 * {@link MAX_ERROR_LENGTH}. The secret values are read from the DB only,
 * independently of the Strom read of the flow's blocks, so a Strom failure
 * keeps the by-value layer. When the values cannot be loaded (DB not
 * connected or unreadable), the pattern layer alone applies: it removes a
 * secret inside a URL whole (see `scrubUrlSecrets` for its order and limits),
 * not a secret quoted outside a URL.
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
import { scrubSecrets, scrubUrlSecrets, truncateText } from '../lib/secret-scrub.js';
import { collectProductionSecrets } from '../lib/production-secrets.js';
import { isOutputType, type OutputBlockRef, type OutputError, type ProductionDoc } from '../db/types.js';
import { subscribeRecorderEvents, type FlowLifecycleEvent } from './strom-recorder-events.js';
import { GENERIC_FLOW_ERROR, emitProductionStatus, isDeactivationInFlight, mutateProductionDoc, runDeactivation } from '../routes/productions.js';

/** How often the flow list is read as the fallback for a dropped event socket. */
export const POLL_INTERVAL_MS = 5000;
/**
 * A newly tracked flow is skipped by the poll this long (issue #713): the
 * catch-up poll on subscribe runs ~0.1 s after activation, while Strom may
 * still list the just-started flow as not running.
 */
export const POLL_GRACE_MS = POLL_INTERVAL_MS;
/**
 * Delay before a poll's stopped or missing flow is re-read with `flows.get`
 * (issue #713), and between the two 404s that show a flow is gone.
 */
export const POLL_RECHECK_MS = 1500;
/** Longest `endedError` kept from a PipelineError. */
export const MAX_ERROR_LENGTH = 500;
/** Every live input block must error within this window for the flow to count as failed. */
export const INPUT_ERROR_WINDOW_MS = 2000;
/** Delay between a fatal PipelineError and ending the production. */
export const PIPELINE_ERROR_DEBOUNCE_MS = 2500;

/** What a PipelineError is judged against, loaded once per tracked flow. */
interface FlowBlocks {
  /** The vision mixer block (`ProductionDoc.mixerBlockId`), when known. */
  mixerBlockId?: string;
  /** The flow's live input blocks (`b-input-*`), as Strom lists them. */
  inputBlockIds: string[];
  /** `ProductionDoc.outputBlocks` of this run; absent for a run activated before issue #701. */
  outputBlocks?: Record<string, OutputBlockRef[]>;
  /** The production's assigned outputs, for the `PRODUCTION_STATUS` broadcast. */
  outputAssignments: ProductionDoc['outputAssignments'];
}

interface Tracked {
  flowId: string;
  /** When {@link trackProductionFlow} started watching this flow (ms); the poll skips it for {@link POLL_GRACE_MS}. */
  trackedAt?: number;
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
  /** Number of PipelineErrors seen, so a late re-scrub never overwrites a newer `lastError`. */
  errorSeq?: number;
  /** The production's own secret values (spec §5 layer 1), once loaded. In memory only: never persisted, never logged. */
  secrets?: string[];
  /** Pending load of {@link Tracked.secrets}, from the DB only (independent of Strom). */
  secretsLoad?: Promise<string[] | undefined>;
  /** Output parts that reported a PipelineError, keyed by {@link outputPartKey} (issue #701). */
  outputErrors?: Map<string, OutputError>;
  /** Serialises this flow's `outputErrors` writes. */
  outputErrorWrites?: Promise<unknown>;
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

/**
 * A PipelineError text as it may be stored or shown (spec output-failure-reporting.md
 * §5): instance secrets and `secrets` by value (layer 1), then URL secrets by
 * pattern (layer 2), then cut to {@link MAX_ERROR_LENGTH}. By value first: a
 * pattern that stopped inside a secret (a `'` or `(` in a passphrase or stream
 * key) would otherwise leave a tail the value pass no longer matches (#705
 * review). `secrets` holds the bare stream key, not the composed RTMP URL, so
 * an RTMP URL still keeps its host (`rtmp://a.rtmp.youtube.com/[REDACTED]`,
 * spec §3.4). Scrubbed before the cut, so a secret is never left half in the
 * text. Used for `lastError`/`endedError`, input errors and `outputErrors`.
 */
export function scrubPipelineError(raw: string, secrets: ReadonlyArray<string> = []): string {
  return truncateText(scrubUrlSecrets(scrubSecrets(raw, secrets)), MAX_ERROR_LENGTH);
}

/** Key of one output part: `(outputId, mixerInput)`. */
function outputPartKey(e: Pick<OutputError, 'outputId' | 'mixerInput'>): string {
  return `${e.outputId}\n${e.mixerInput ?? ''}`;
}

/** Ordered by `firstAt`, then `outputId`, then `mixerInput` (spec §3.1). Copies. */
function listOutputErrors(t: Tracked): OutputError[] {
  return [...(t.outputErrors?.values() ?? [])]
    .map((e) => ({ ...e }))
    .sort((a, b) =>
      a.firstAt.localeCompare(b.firstAt)
      || a.outputId.localeCompare(b.outputId)
      || (a.mixerInput ?? '').localeCompare(b.mixerInput ?? ''));
}

/**
 * The output parts of `productionId`'s running activation that reported a
 * Strom PipelineError (issue #701, spec §4.2), `[]` when none or not tracked.
 * The one accessor REST, `PRODUCTION_STATUS` and the WS connect snapshot read,
 * so they agree by construction. In memory, no Strom or DB call.
 */
export function outputErrorsFor(productionId: string): OutputError[] {
  const t = tracked.get(productionId);
  return t ? listOutputErrors(t) : [];
}

/** A production's flow started or stopped being tracked (see {@link onTrackedFlowChange}). */
export interface TrackedFlowChange {
  kind: 'tracked' | 'untracked';
  productionId: string;
  flowId: string;
}

const trackListeners = new Set<(change: TrackedFlowChange) => void>();

/**
 * Be told, synchronously, whenever a production's flow starts or stops being
 * tracked (the WHIP ingest relay, #440: it replays the WHIP events it buffered
 * during activation, and clears the production's sources on a stop). Returns
 * an unsubscribe function.
 */
export function onTrackedFlowChange(listener: (change: TrackedFlowChange) => void): () => void {
  trackListeners.add(listener);
  return () => {
    trackListeners.delete(listener);
  };
}

function notifyTrackListeners(change: TrackedFlowChange): void {
  for (const listener of [...trackListeners]) {
    try {
      listener(change);
    } catch (err) {
      logger().warn({ err, ...change }, '[flow-health] tracked-flow listener failed');
    }
  }
}

/** Watch `stromFlowId` of the now-`active` production. Replaces an earlier flow. */
export function trackProductionFlow(productionId: string, stromFlowId: string): void {
  const current = tracked.get(productionId);
  if (current?.flowId === stromFlowId) return;
  if (current) clearFatalTimer(current);
  tracked.set(productionId, { flowId: stromFlowId, trackedAt: Date.now() });
  ensureSubscribed();
  if (current) notifyTrackListeners({ kind: 'untracked', productionId, flowId: current.flowId });
  notifyTrackListeners({ kind: 'tracked', productionId, flowId: stromFlowId });
}

/** Stop watching the production's flow. Idempotent, never throws. */
export function untrackProductionFlow(productionId: string): void {
  const current = tracked.get(productionId);
  if (!current) return;
  clearFatalTimer(current);
  tracked.delete(productionId);
  if (tracked.size === 0) releaseSubscription();
  notifyTrackListeners({ kind: 'untracked', productionId, flowId: current.flowId });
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

/**
 * The `active` production running Strom flow `flowId`, if tracked. In memory,
 * no Strom or DB call (the WHIP ingest relay routes Strom events by it, #440).
 */
export function productionForStromFlow(flowId: string): string | undefined {
  return productionForFlow(flowId);
}

function handleFlowEvent(event: FlowLifecycleEvent): void {
  const productionId = productionForFlow(event.flowId);
  if (!productionId) return;
  const t = tracked.get(productionId)!;
  if (event.kind === 'error') {
    const seq = (t.errorSeq ?? 0) + 1;
    t.errorSeq = seq;
    // Scrubbed with what is known now; re-scrubbed by value once the
    // production's own secrets are loaded (handlePipelineError).
    t.lastError = scrubPipelineError(event.error, t.secrets);
    const block = event.source?.split(':')[0] || undefined;
    void handlePipelineError(productionId, t, block, event.error, seq, Date.now());
    return;
  }
  if (event.kind === 'contained') {
    // Never the fatal rules, never lastError: a contained failure keeps the flow running (issue #704).
    void handleContainedFailure(productionId, t, event.blockId, event.part, event.warning, Date.now());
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
    // The output block map of THIS run only (issue #701, spec §4.1).
    const outputBlocks = doc.stromFlowId === flowId ? doc.outputBlocks : undefined;
    if (!outputBlocks) {
      // OQ-8: a run activated before this image has no map — no attribution until its next activation.
      logger().info({ productionId, stromFlowId: flowId }, '[flow-health] No output block map for this run — output errors are attributed from its next activation');
    }
    return {
      ...(doc.mixerBlockId ? { mixerBlockId: doc.mixerBlockId } : {}),
      inputBlockIds,
      ...(outputBlocks ? { outputBlocks } : {}),
      outputAssignments: doc.outputAssignments,
    };
  } catch (err) {
    logger().debug({ errMsg: err instanceof Error ? err.message : String(err), productionId, flowId }, '[flow-health] cannot read the flow\'s blocks — will retry on the next PipelineError');
    return undefined;
  }
}

/**
 * The production's own secret values, read from the DB only (its doc, then
 * the assigned outputs and sources), never from Strom: a failed Strom read
 * must not drop the by-value scrub layer (#705 review), and a flow that is
 * failing is exactly when Strom may not answer. A failed read is not cached,
 * so the next PipelineError tries again. Never throws.
 */
async function loadProductionSecrets(productionId: string): Promise<string[] | undefined> {
  try {
    if (!isDbConnected()) return undefined;
    const doc = await getDb().get(productionId) as ProductionDoc;
    return await collectProductionSecrets(doc);
  } catch (err) {
    logger().debug({ errMsg: err instanceof Error ? err.message : String(err), productionId }, '[flow-health] cannot read the production\'s secrets — will retry on the next PipelineError');
    return undefined;
  }
}

/** The production's secrets, loaded once per tracked flow; a failed load is retried on the next call. */
function productionSecrets(productionId: string, t: Tracked): Promise<string[] | undefined> {
  if (t.secrets) return Promise.resolve(t.secrets);
  if (!t.secretsLoad) {
    const load = loadProductionSecrets(productionId);
    t.secretsLoad = load;
    void load.then((s) => {
      if (t.secretsLoad !== load) return;
      if (s) t.secrets = s;
      t.secretsLoad = undefined;
    });
  }
  return t.secretsLoad;
}

/** The flow's blocks, loaded once per tracked flow; a failed load is retried on the next call. */
function flowBlocks(productionId: string, t: Tracked): Promise<FlowBlocks | undefined> {
  if (!t.blocks) {
    const load = loadFlowBlocks(productionId, t.flowId);
    t.blocks = load;
    void load.then((b) => { if (!b && t.blocks === load) t.blocks = undefined; });
  }
  return t.blocks;
}

/**
 * Handle one PipelineError (`raw`, unscrubbed: never stored or logged as is):
 * re-scrub it by value once the production's secrets are known, then apply the
 * fatal rules (#697, #699) and, unless they ended the production, attribute
 * it to an output part (issue #701). Never throws.
 */
async function handlePipelineError(productionId: string, t: Tracked, block: string | undefined, raw: string, seq: number, at: number): Promise<void> {
  let inputEntry: { at: number; error: string } | undefined;
  if (block?.startsWith('b-input-')) {
    inputEntry = { at, error: t.lastError ?? '' };
    t.inputErrors ??= new Map();
    t.inputErrors.set(block, inputEntry);
  }
  // The secrets (DB only) and the blocks (DB + Strom) load independently, so a
  // Strom read failure still re-scrubs lastError/endedError by value.
  const [secrets, blocks] = await Promise.all([productionSecrets(productionId, t), flowBlocks(productionId, t)]);
  if (tracked.get(productionId) !== t) return;
  if (secrets) {
    t.secrets = secrets;
    const scrubbed = scrubPipelineError(raw, secrets);
    if (t.errorSeq === seq) t.lastError = scrubbed;
    if (inputEntry) inputEntry.error = scrubbed;
  }
  // Attribution stores the text in outputErrors: only once it is scrubbed by value too.
  if (!blocks || !secrets || !block) return;
  const error = scrubPipelineError(raw, secrets);
  classifyPipelineError(productionId, t, block, error, blocks);
  attributeOutputError(productionId, t, block, error, at, blocks);
}

/**
 * When a PipelineError from `block` shows the whole flow failed (the vision
 * mixer, or every live input within {@link INPUT_ERROR_WINDOW_MS} when the
 * flow has at least two), schedule the end of the production.
 */
function classifyPipelineError(productionId: string, t: Tracked, block: string, error: string, blocks: FlowBlocks): void {
  if (t.fatalError) return;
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

/**
 * Handle one contained-failure `PipelineWarning` (`raw`, unscrubbed: never
 * stored or logged as is) for `block` = Strom's `contained.block_id` (issue
 * #704, Eyevinn/strom#1527): once the production's secrets and blocks are
 * known, mark the output part(s) the block belongs to or feeds `stopped`.
 * Never runs the fatal rules and never sets `lastError`: Strom cut the part
 * off so the rest of the flow keeps running. A contained failure of a block
 * that is not an output part (the vision mixer's input guards, `part:
 * "input"`) is logged only. Never throws.
 */
async function handleContainedFailure(productionId: string, t: Tracked, block: string, part: string | undefined, raw: string, at: number): Promise<void> {
  const [secrets, blocks] = await Promise.all([productionSecrets(productionId, t), flowBlocks(productionId, t)]);
  if (tracked.get(productionId) !== t) return;
  if (secrets) t.secrets = secrets;
  // Stored in outputErrors: only once it is scrubbed by value too (as for a PipelineError).
  if (!blocks || !secrets) return;
  if (!blocks.outputBlocks?.[block]?.length) {
    logger().info({ productionId, stromFlowId: t.flowId, block, part }, '[flow-health] Strom contained a failure in a block that is not an output part — the production keeps running');
  }
  attributeOutputError(productionId, t, block, scrubPipelineError(raw, secrets), at, blocks, true);
}

/**
 * Attribute a (scrubbed) Strom failure from `block` to the output part(s) the
 * block belongs to or feeds, by exact id in `outputBlocks` (issue #701, spec
 * §4.3): a PipelineError, or with `stopped` a contained-failure
 * PipelineWarning (issue #704). A new `(outputId, mixerInput)` entry, or an
 * `'error'` entry a contained failure upgrades to `'stopped'`, is persisted
 * and broadcast; any other repeat updates `lastAt`, `count` and `error` in
 * memory only. `'stopped'` is never downgraded: it holds for the rest of the
 * activation. Skipped once the production is ending (`fatalError`): the stop
 * clears everything.
 */
function attributeOutputError(productionId: string, t: Tracked, block: string, error: string, at: number, blocks: FlowBlocks, stopped = false): void {
  if (t.fatalError || !blocks.outputBlocks) return;
  const refs = blocks.outputBlocks[block];
  if (!refs || refs.length === 0) {
    logger().debug({ productionId, block }, '[flow-health] Strom failure from a block that is not an output part — not attributed');
    return;
  }
  t.outputErrors ??= new Map();
  const when = new Date(at).toISOString();
  const changed: OutputError[] = [];
  for (const ref of refs) {
    const key = outputPartKey(ref);
    const existing = t.outputErrors.get(key);
    if (existing) {
      existing.lastAt = when;
      existing.count += 1;
      existing.error = error;
      if (stopped && existing.state !== 'stopped') {
        existing.state = 'stopped';
        changed.push(existing);
      }
      continue;
    }
    const entry: OutputError = {
      outputId: ref.outputId,
      outputType: ref.outputType,
      outputName: ref.outputName,
      mixerInput: ref.mixerInput,
      sourceId: ref.sourceId,
      sourceName: ref.sourceName,
      state: stopped ? 'stopped' : 'error',
      firstAt: when,
      lastAt: when,
      count: 1,
      error,
    };
    t.outputErrors.set(key, entry);
    changed.push(entry);
  }
  if (changed.length === 0) return;
  for (const e of changed) {
    // Never the error text here: the scrubbed text is in the entry, the raw one nowhere.
    logger().warn({ productionId, stromFlowId: t.flowId, outputId: e.outputId, mixerInput: e.mixerInput, block, state: e.state }, e.state === 'stopped'
      ? '[flow-health] Strom stopped an output part (contained failure) — it stays off until restart; the production keeps running'
      : '[flow-health] An output part reported a PipelineError — the production keeps running');
  }
  persistOutputErrors(productionId, t);
  emitProductionStatus({ _id: productionId, status: 'active', stromFlowId: t.flowId, outputAssignments: blocks.outputAssignments });
}

/**
 * Persist the current `outputErrors` (spec §4.2, OQ-1): serialised per flow,
 * and skipped unless the fresh doc is still `active` on this flow and the flow
 * is still tracked, so a late write never brings errors back after a stop.
 */
function persistOutputErrors(productionId: string, t: Tracked): void {
  t.outputErrorWrites = (t.outputErrorWrites ?? Promise.resolve())
    .then(() => mutateProductionDoc(productionId, (doc) => {
      if (tracked.get(productionId) !== t || doc.status !== 'active' || doc.stromFlowId !== t.flowId) return null;
      return { ...doc, outputErrors: listOutputErrors(t) };
    }))
    .catch((err: unknown) => {
      logger().warn({ errMsg: err instanceof Error ? err.message : String(err), productionId }, '[flow-health] Could not persist the output errors — kept in memory');
    });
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

/**
 * True when Strom confirms the flow is not running (a 404 counts: it cannot
 * run); false when it is running or Strom cannot be read. Never throws.
 */
export async function stromFlowStopped(flowId: string): Promise<boolean> {
  const state = await readFlowState(flowId);
  return state === 'stopped' || state === 'missing';
}

/** One `flows.get`: `missing` is a 404, `unknown` any other failure. Never throws. */
async function readFlowState(flowId: string): Promise<'running' | 'stopped' | 'missing' | 'unknown'> {
  try {
    const { flow } = await (await stromFlows()).get(flowId);
    return flow.running === true ? 'running' : 'stopped';
  } catch (err) {
    if (err instanceof StromClientError && err.status === 404) return 'missing';
    logger().warn({ errMsg: err instanceof Error ? err.message : String(err), flowId }, '[flow-health] cannot read the flow from Strom — will check again');
    return 'unknown';
  }
}

/** Whether `flowId` is still the tracked flow of `productionId`, with no stop of ours running. */
function stillOurs(productionId: string, flowId: string): boolean {
  return tracked.get(productionId)?.flowId === flowId && !isDeactivationInFlight(productionId);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * Confirm that the production's flow stopped or is gone and end the production:
 * `flow-lost` when Strom answers 404 twice, {@link POLL_RECHECK_MS} apart, else
 * `flow-error`. A stop is confirmed with `flows.get` (`running !== true`);
 * after a poll that read is taken {@link POLL_RECHECK_MS} later, so a
 * transient `running: false` in one list snapshot ends nothing (issue #713).
 * `via: 'pipeline-error'` skips the read: Strom may still list the dead flow
 * as running (issue #699). Never throws.
 */
async function checkFlow(productionId: string, flowId: string, via: 'event' | 'poll' | 'pipeline-error'): Promise<void> {
  const t = tracked.get(productionId);
  if (!t || t.flowId !== flowId || t.checking) return;
  t.checking = true;
  try {
    if (!stillOurs(productionId, flowId)) return;
    if (via === 'poll') {
      await delay(POLL_RECHECK_MS);
      if (!stillOurs(productionId, flowId)) return;
    }
    let missing = false;
    if (via !== 'pipeline-error') {
      let state = await readFlowState(flowId);
      if (state === 'missing') {
        await delay(POLL_RECHECK_MS);
        if (!stillOurs(productionId, flowId)) return;
        state = await readFlowState(flowId);
      }
      if (state !== 'stopped' && state !== 'missing') return;
      missing = state === 'missing';
    }
    if (!stillOurs(productionId, flowId)) return;
    if (!isDbConnected()) return;
    // Let a PipelineError still being scrubbed by value finish first (endedError, issue #701):
    // its secrets and its blocks load independently.
    if (t.blocks || t.secretsLoad) await Promise.all([t.secretsLoad, t.blocks]);
    const doc = await getDb().get(productionId) as ProductionDoc;
    if (!stillOurs(productionId, flowId)) return;
    if (doc.status !== 'active' || doc.stromFlowId !== flowId) {
      // Stopped or re-activated by something we were not told about.
      untrackProductionFlow(productionId);
      return;
    }
    // A PipelineError that showed the flow failed stays the reason, even if the flow is gone by now.
    const trigger = missing && !t.fatalError ? 'flow-lost' : 'flow-error';
    const endedError = trigger === 'flow-error' ? (t.fatalError ?? t.lastError ?? GENERIC_FLOW_ERROR) : undefined;
    logger().warn({ productionId, stromFlowId: flowId, via, endedError }, via === 'pipeline-error'
      ? '[flow-health] Strom flow failed (PipelineError) — ending the production'
      : trigger === 'flow-lost'
        ? '[flow-health] Strom no longer has the flow — ending the production'
        : '[flow-health] Strom flow stopped on its own — ending the production');
    // runDeactivation untracks the production before it stops the flow.
    try {
      await runDeactivation(productionId, (log ?? console) as FastifyBaseLogger, { trigger, endedError });
    } catch (err) {
      // The doc may still say `active`: watch it again so the next poll retries.
      logger().error({ err, productionId }, '[flow-health] Failed to end the production — will retry');
      if (!tracked.has(productionId)) {
        const retry: Tracked = { flowId, lastError: t.lastError, fatalError: t.fatalError };
        tracked.set(productionId, retry);
        ensureSubscribed();
        notifyTrackListeners({ kind: 'tracked', productionId, flowId });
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

/**
 * Read the flow list once and re-check (then end) every tracked production
 * whose flow reports `running: false` or is not listed, except flows tracked less than
 * {@link POLL_GRACE_MS} ago (issue #713).
 */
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
    const now = Date.now();
    for (const [productionId, t] of [...tracked]) {
      if (t.trackedAt !== undefined && now - t.trackedAt < POLL_GRACE_MS) continue;
      const flow = byId.get(t.flowId);
      if (!flow || flow.running === false) checks.push(checkFlow(productionId, t.flowId, 'poll'));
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
      fields: ['_id', 'stromFlowId', 'outputErrors'],
    });
    const docs = Array.isArray(result?.docs) ? result.docs as Array<{ _id: string; stromFlowId?: string; outputErrors?: unknown }> : [];
    for (const doc of docs) {
      if (!doc.stromFlowId) continue;
      if (!tracked.has(doc._id)) trackProductionFlow(doc._id, doc.stromFlowId);
      // The output errors persisted before an open-live restart (spec §4.2):
      // also when reconcile tracked the same flow first.
      const t = tracked.get(doc._id);
      if (t && t.flowId === doc.stromFlowId && !t.outputErrors?.size) seedOutputErrors(t, doc.outputErrors);
    }
  } catch (err) {
    logger().warn({ err }, '[flow-health] Failed to seed active productions — tracking starts with the next activation');
  }
}

/** Load persisted `outputErrors` entries into `t`; malformed entries are skipped. */
function seedOutputErrors(t: Tracked, stored: unknown): void {
  if (!Array.isArray(stored)) return;
  for (const e of stored as Array<Partial<OutputError> | null>) {
    if (!e || typeof e.outputId !== 'string' || typeof e.firstAt !== 'string' || typeof e.error !== 'string') continue;
    // An entry without a known outputType would break the OutputError contract: skipped.
    if (!isOutputType(e.outputType)) continue;
    const entry: OutputError = {
      outputId: e.outputId,
      outputType: e.outputType,
      outputName: typeof e.outputName === 'string' ? e.outputName : e.outputId,
      mixerInput: typeof e.mixerInput === 'string' ? e.mixerInput : null,
      sourceId: typeof e.sourceId === 'string' ? e.sourceId : null,
      sourceName: typeof e.sourceName === 'string' ? e.sourceName : null,
      state: e.state === 'stopped' ? 'stopped' : 'error',
      firstAt: e.firstAt,
      lastAt: typeof e.lastAt === 'string' ? e.lastAt : e.firstAt,
      count: typeof e.count === 'number' && e.count >= 1 ? e.count : 1,
      error: e.error,
    };
    (t.outputErrors ??= new Map()).set(outputPartKey(entry), entry);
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
