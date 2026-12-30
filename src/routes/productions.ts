import type { FastifyBaseLogger, FastifyPluginAsync, FastifyReply } from 'fastify';
import { randomUUID } from 'crypto';
import { z } from '../lib/zod.js';
import { getDb, getOutputsDb, getSourcesDb } from '../db/index.js';
import { isDocNotFoundError } from '../lib/db-errors.js';
import { VIRTUAL_SOURCES, audioChannelLayoutPatch, loadAudioChannels } from '../lib/audio-channels.js';
import { sweepGuestsOnProductionEnd } from '../services/guest-sweep.js';
import { MULTI_FEED_OUTPUT_TYPES, MULTIVIEW_LAYOUTS, PGM_CODECS, PGM_QUALITY_PRESETS, PROGRAM_FLAG_OUTPUT_TYPES } from '../db/types.js';
import type { ProductionDoc, ProductionStatus, ProductionSourceAssignment, ProductionGraphicAssignment, ProductionOutputAssignment, OutputDoc, ActiveRecording, RecordingUploadSummary, RecorderType, ActiveInputRecording, TamsCaptureRun, RecordingUploadJobDir, RecordingUploadProgress, OutputError } from '../db/types.js';
import { publicTamsCaptureRun, tamsCaptureStatus, type TamsCaptureState } from '../lib/tams-capture.js';
import { StromClient, StromClientError } from '../lib/strom.js';
import { isMediaDir } from '../lib/strom-media.js';
import { getStromToken } from '../lib/strom-token.js';
import { stromBrowserBaseUrl } from '../lib/strom-public-url.js';
import { activateStromFlow, deactivateStromFlow, VIRTUAL_WHEP_OUTPUT_NAME } from '../lib/flow-generator.js';
import { deleteAllTamsKeys, discardTamsKey, retireActiveTamsKeys } from '../lib/tams-credentials.js';
import { startTamsCaptureTracking, stopTamsCaptureTracking, tamsRuntimeLookup } from '../services/tams-capture-state.js';
import { startAudioMapTracking, stopAudioMapTracking, type AudioMapChange } from '../services/audio-map-state.js';
import { isStreamNotPresentWarning } from '../lib/audio-map.js';
import { expandToStoredPadIndex } from '../lib/mixer-input-map.js';
import { FEEDS_SOURCE_ID_MAX, FEEDS_SOURCES_MAX, firstUnassignedFeedSource, isOutputFeeds, mergeFeeds, recordsProgram, storedProgramFeeds, withSourcesPruned } from '../lib/output-feeds.js';
import { PREVIEW_STREAM_TYPES } from '../lib/commentator-preview.js';
import { setTally, broadcast, getSubscriberCount, getWatcherCount } from '../services/tally.service.js';
import { clearProductionPflState } from '../services/pfl-state.js';
import { clearPipState, clearAudioState, clearFxState, clearClipStateForProduction, reinitConnectedControllers } from '../ws/controller.js';
import { forceStopMeterRelay } from '../services/meter-relay.js';
import { forceStopClipRelay } from '../services/clip-relay.js';
import { config } from '../config.js';
import {
  MIXER_INPUT_RE, inputRecordingDir, isRecordableStreamType, publicInputRecordings, recordedAssignments,
  activationRecords, recordingStateMessage, storedPadIndex,
} from '../lib/input-recording.js';
import { resolveRecordingUploadTarget } from '../lib/recording-upload-target.js';
import { listParts, startLiveRecordingUpload, stopLiveRecordingUpload, stopLiveRecordingUploadNow } from '../services/live-recording-upload.js';
import { createRecordingUploadJob, recordingUploadProgress, serialiseSession, type RecordingUploadJob } from '../services/recording-upload-job.js';
import { isRecordingFileClaimed } from '../services/recording-file-claims.js';
import { holdRecorderEvents, type RecorderEventsHold } from '../services/strom-recorder-events.js';
import {
  IntercomManagerError,
  sweepTalkbackSessions,
  teardownIntercomProduction,
} from '../lib/intercom-manager.js';
import { activeIntercomConnection, intercomRecordMatches } from '../lib/intercom-connection.js';
import { getIdleSince, getIdleExpiresAt, notifyProductionActivated, notifyProductionDeactivated } from '../services/idle-watchdog.js';
import { outputErrorsFor, trackProductionFlow, untrackProductionFlow } from '../services/flow-health.js';
import { clearProductionWhipIngest } from '../services/whip-ingest-relay.js';
import { buildProductionStatusEvent, deriveOutputSnapshot, stoppedStatus, type OutputStatusEntry } from '../lib/production-health.js';
import { settleOnStop, preserveGpuUsageOnDelete } from '../services/gpu-usage.js';
import { checkProductionStartAllowed } from '../services/production-gate.js';
import { cancelSourceChecks, clearLastCheckForSources } from '../services/source-check.js';
import { resolveOffsetBlockIdsByName } from '../lib/offset-block-names.js';
import { multiviewGridMessage, readMultiviewGrid, type MultiviewBuild } from '../lib/multiview-grid.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const FLOW_POLL_INTERVAL_MS = 500;
const FLOW_POLL_TIMEOUT_MS = 30_000;
/** Longest an activation waits for the recorder-event socket before `flows.start` (spec §6). */
const RECORDER_EVENTS_READY_MS = 2000;
const MAX_DB_WRITE_RETRIES = 3;
/** Refusal for a change of which source is on a mixer input while a show is running (audio-stream-selection spec §9.4.1). */
const LIVE_ASSIGNMENT_ERROR = 'Sources cannot be added, removed or changed on an input while the production is active or activating. Deactivate it first.';

/**
 * Production statuses that are not on air. Deleting a source/graphic/output a
 * production in one of these uses removes the reference and records a
 * `deletionWarnings` entry; `active`/`activating` refuse the delete instead.
 * `ended` is a deactivated production and is just as idle as `inactive` (#633).
 */
export const IDLE_PRODUCTION_STATUSES: readonly ProductionStatus[] = ['inactive', 'ended'];

// ---------------------------------------------------------------------------
// AbortController map — keyed by production ID, allows deactivate to cancel
// an in-progress activation polling loop.
// ---------------------------------------------------------------------------

const activationAbortControllers = new Map<string, AbortController>();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Error thrown when the WHIP callback base URL cannot be safely resolved from
 * an incoming request (e.g. an untrusted X-Forwarded-Host was supplied and
 * neither PUBLIC_BASE_URL nor a TRUSTED_HOSTS allow-list vouches for it).
 * Carries statusCode 400 so Fastify's error handler surfaces it as a client
 * error rather than a 500.
 */
export class UntrustedHostError extends Error {
  statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'UntrustedHostError';
  }
}

/**
 * Resolve the public base URL used to build WHIP callback URLs that get
 * persisted in CouchDB.
 *
 * Security (#50): the previous implementation read the raw X-Forwarded-Proto /
 * X-Forwarded-Host headers, bypassing Fastify's trustProxy mechanism and
 * letting any client inject `X-Forwarded-Host: attacker.com` to persist an
 * attacker-controlled WHIP callback endpoint.
 *
 * Resolution order:
 *   1. If PUBLIC_BASE_URL is configured, always use it (never trust the request).
 *   2. Otherwise derive proto/host from `req.protocol` / `req.host`, which
 *      honour X-Forwarded-* only for trusted proxies (Fastify trustProxy).
 *      - If a TRUSTED_HOSTS allow-list is configured, the derived host must be
 *        on it, else the request is rejected (UntrustedHostError → 400).
 *      - If no allow-list is configured, only loopback/localhost hosts are
 *        accepted; any other (proxy-forwarded) host is rejected so an attacker
 *        cannot persist an arbitrary host. This keeps local dev working while
 *        refusing to trust an unvalidated forwarded host in a proxied setup.
 *
 * Note: this reads `req.host` rather than `req.hostname`. Under Fastify 5,
 * `req.hostname` strips the port (e.g. `localhost:3100` → `localhost`), which
 * silently drops the port from every URL built here whenever the service runs
 * on a non-default port without PUBLIC_BASE_URL set. `req.host` retains the
 * port and is validated identically — it goes through the same trustProxy
 * resolution as `req.hostname` (Fastify derives `hostname` from `host`
 * internally), and the hostname-only part is still extracted below for the
 * loopback / TRUSTED_HOSTS check.
 */
export function resolvePublicBaseUrl(
  req: { protocol?: string; host?: string },
  cfg: { publicBaseUrl?: string; trustedHosts: readonly string[] } = config,
): string {
  if (cfg.publicBaseUrl) return cfg.publicBaseUrl;

  const proto = req.protocol ?? 'https';
  // req.host respects trustProxy the same way req.hostname does (it reflects
  // X-Forwarded-Host only when the connecting peer is a trusted proxy), but
  // unlike req.hostname it keeps the port. It still cannot vouch for *which*
  // host is legitimate, so we validate the hostname part below.
  const host = (req.host ?? '').toLowerCase();
  if (!host) {
    throw new UntrustedHostError(
      'Cannot determine request host to build the WHIP callback URL. ' +
      'Set PUBLIC_BASE_URL to the externally reachable URL of this service.',
    );
  }

  const hostname = host.split(':')[0]!;
  const isLoopback =
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '::1' ||
    hostname === '[::1]';

  if (cfg.trustedHosts.length > 0) {
    if (!cfg.trustedHosts.includes(hostname)) {
      throw new UntrustedHostError(
        `Request host "${hostname}" is not in the TRUSTED_HOSTS allow-list. ` +
        'Set PUBLIC_BASE_URL or add the host to TRUSTED_HOSTS to build WHIP callback URLs.',
      );
    }
  } else if (!isLoopback) {
    // No allow-list and a non-loopback (proxy-forwarded) host: refuse to persist
    // it, since we have no way to distinguish a legitimate host from an injected one.
    throw new UntrustedHostError(
      `Refusing to build a WHIP callback URL from untrusted host "${hostname}". ` +
      'Set PUBLIC_BASE_URL to the externally reachable URL of this service, ' +
      'or list allowed hosts in TRUSTED_HOSTS.',
    );
  }

  return `${proto}://${host}`;
}

/** A flow exists or is being built for the production. */
function isLive(doc: ProductionDoc): boolean {
  return doc.status === 'active' || doc.status === 'activating';
}

/** CouchDB answers a stale `_rev` with 409. */
function isConflict(err: unknown): boolean {
  return err instanceof Error && 'statusCode' in err && (err as { statusCode?: number }).statusCode === 409;
}

/**
 * Write a partial update to ProductionDoc with retry-on-409.
 * Re-reads the document before each retry to get the latest _rev.
 *
 * The patch is spread over the fresh doc as-is, so it must not be derived from
 * an earlier read of a field another writer may change concurrently (a filtered
 * `sources` array, an appended `deletionWarnings` list): use
 * `mutateProductionDoc` for those, which re-derives the change on every attempt.
 */
export async function updateProductionDoc(
  productionId: string,
  patch: Partial<ProductionDoc>,
): Promise<void> {
  await mutateProductionDoc(productionId, (doc) => ({ ...doc, ...patch }));
}

/**
 * Read-modify-write a ProductionDoc with retry-on-409, applying `mutate` to the
 * FRESHLY read doc on every attempt (issue #633). Two overlapping writers that
 * each filter/append an array field both land, instead of the later one
 * re-writing the array from its stale snapshot and undoing the earlier one.
 * `mutate` returns the doc to insert (`updatedAt` is stamped here), or `null`
 * when there is nothing to change, in which case no write is made.
 */
export async function mutateProductionDoc(
  productionId: string,
  mutate: (doc: ProductionDoc) => ProductionDoc | null,
): Promise<{ doc: ProductionDoc; rev: string } | null> {
  for (let attempt = 0; attempt < MAX_DB_WRITE_RETRIES; attempt++) {
    try {
      const doc = await getDb().get(productionId);
      const next = mutate(doc);
      if (next === null) return null;
      const updated: ProductionDoc = {
        ...next,
        updatedAt: new Date().toISOString(),
      };
      const response = await getDb().insert(updated);
      return { doc: updated, rev: response?.rev };
    } catch (err) {
      // CouchDB 409 = revision conflict — retry after re-read
      if (isConflict(err) && attempt < MAX_DB_WRITE_RETRIES - 1) continue;
      throw err;
    }
  }
  return null;
}

/**
 * Project a production doc for an API response, stripping the internal
 * shared-GPU accrual state (`activatedAt`, `gpuHours`, issue #500). Those fields
 * are surfaced ONLY via `/api/v1/usage/gpu` + `/metrics`; leaking them through
 * the production GET/list/PATCH responses would bloat payloads (up to
 * `GPU_USAGE_RETENTION_HOURS` bucket keys) and confuse existing clients — the
 * same `...doc` over-spread hazard called out in repo-patterns.md §"toApi()
 * spreads the whole doc". Callers add their own derived fields after.
 *
 * `startedAt` (OL-115, spec ol-115-control-room.md §2.1) is the one public,
 * read-only projection of `activatedAt`: the time the current run went on air.
 * It is added only while `status === 'active'` and only when the stored value
 * parses as a date (a malformed value yields no field, never a 500). It is not
 * a stored field, so config export never sees it.
 */
export function toProductionView<T extends ProductionDoc>(
  doc: T,
): Omit<T, 'activatedAt' | 'gpuHours' | 'tamsCredentialKeys' | 'outputBlocks' | 'outputErrors' | 'sourceAudioTamsOffsetBlockIds'> & { tamsCaptureState: TamsCaptureState; recordingUpload?: RecordingUploadProgress; outputErrors?: OutputError[]; startedAt?: string } {
  // `outputBlocks` is internal (block ids, issue #701, spec output-failure-reporting.md
  // §4.1); `outputErrors` is derived below from flow-health, never echoed from the doc.
  const {
    activatedAt: _activatedAt, gpuHours: _gpuHours, tamsCredentialKeys: _tamsCredentialKeys,
    outputBlocks: _outputBlocks, outputErrors: _storedOutputErrors,
    // OL-105: TAMS audio offset block ids are internal (spec §6).
    sourceAudioTamsOffsetBlockIds: _sourceAudioTamsOffsetBlockIds, ...rest
  } = doc;
  // Output parts of the running activation that reported a pipeline error (#701, spec §3.3):
  // present only while `active` and at least one part errored.
  const outputErrors = productionOutputErrors(doc);
  // A background upload of an earlier activation's recordings (OL-96 #690): derived, read-only.
  const recordingUpload = recordingUploadProgress(doc._id);
  // OL-115: the actual start of the current run, projected from the internal
  // `activatedAt` (stripped above). Absent unless active with a parseable value.
  const startedAt = doc.status === 'active' && typeof doc.activatedAt === 'string'
    && Number.isFinite(Date.parse(doc.activatedAt))
    ? doc.activatedAt
    : undefined;
  // TAMS capture (OL-81, spec tams-capture.md §3.4): the state is derived, the
  // Strom PAT keys are internal (stripped above) and so is each run flow's block id.
  const view = {
    ...rest,
    ...(rest.tamsCaptureRun ? { tamsCaptureRun: publicTamsCaptureRun(rest.tamsCaptureRun) as TamsCaptureRun } : {}),
    tamsCaptureState: tamsCaptureStatus(doc, tamsRuntimeLookup).state,
    ...(recordingUpload ? { recordingUpload } : {}),
    ...(outputErrors.length > 0 ? { outputErrors } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
  };
  // Each input recorder's block id and Strom directory are internal (OL-32, spec §3.2).
  if (view.inputRecordings) {
    return { ...view, inputRecordings: publicInputRecordings(view.inputRecordings) as ActiveInputRecording[] };
  }
  return view;
}

export interface DeactivateResult {
  id: string;
  name: string;
  status: ProductionDoc['status'];
  _rev: string;
}

/** Deactivations currently running, keyed by production ID. */
const inFlightDeactivations = new Map<string, Promise<DeactivateResult>>();

/** True while a deactivation of `productionId` (explicit or flow-error) is running. */
export function isDeactivationInFlight(productionId: string): boolean {
  return inFlightDeactivations.has(productionId);
}

/**
 * Which stop path is ending the production: an explicit Deactivate, the idle
 * watchdog (issue #625), or the flow-health service finding the Strom flow
 * stopped on an error (issue #697). Only the recorded `endedReason` /
 * `endedError` and the `autoDeactivated` flag differ; the cleared live-session
 * fields are the same.
 */
export type StopTrigger = 'deactivated' | 'idle' | 'flow-error';

/** The text recorded as `endedError` when a flow stopped without a PipelineError (issue #697). */
export const GENERIC_FLOW_ERROR = 'Media pipeline stopped unexpectedly';

/**
 * `doc` with every live-session field cleared. Unless `stopped` carries the
 * status another stop path already recorded, the transition rule (spec §1)
 * applies: a production that was `active` (reached a live broadcast) becomes
 * `ended` (with `trigger` as its `endedReason`); one that never reached
 * `active` (still `activating`) becomes `inactive`.
 */
function deactivatedDoc(
  doc: ProductionDoc,
  stopped?: Pick<ProductionDoc, 'status' | 'endedReason' | 'endedError'>,
  lastRecordingUpload?: RecordingUploadSummary,
  trigger: StopTrigger = 'deactivated',
  endedError?: string,
): ProductionDoc {
  const status = stopped?.status ?? stoppedStatus(doc.status);
  // Settle shared-GPU usage up to now (including the final partial hour) and
  // clear the accrual start before the flow fields are wiped (issue #500). The
  // settle is a no-op when metering is off or the production never accrued.
  const settledGpuHours = settleOnStop(doc);
  return {
    ...doc,
    status,
    endedReason: stopped ? stopped.endedReason : status === 'ended' ? trigger : undefined,
    // Only a flow-error stop records why (issue #697); every other stop clears it.
    endedError: stopped
      ? stopped.endedError
      : status === 'ended' && trigger === 'flow-error' ? (endedError ?? GENERIC_FLOW_ERROR) : undefined,
    // Only this run's own idle stop marks the production auto-deactivated; when
    // another stop path got there first its record is kept as it is.
    autoDeactivated: !stopped && trigger === 'idle' ? true : doc.autoDeactivated,
    activatedAt: undefined,
    ...(settledGpuHours ? { gpuHours: settledGpuHours } : {}),
    stromFlowId: undefined,
    mixerBlockId: undefined,
    audioMixerBlockId: undefined,
    loudnessMainBlockId: undefined,
    recorderBlockId: undefined,
    recorderType: undefined,
    recording: undefined,
    inputRecordings: undefined,
    // Replaced only by a deactivate that had a recording to upload (issue #534).
    ...(lastRecordingUpload ? { lastRecordingUpload } : {}),
    sourceOffsetBlockIds: undefined,
    sourceAudioOffsetBlockIds: undefined,
    sourceAudioTrackOffsetBlockIds: undefined,
    sourceAudioTamsOffsetBlockIds: undefined,
    clipPlayerBlockIds: undefined,
    mixerInputMap: undefined,
    // OL-121: the grid belongs to the run that is over.
    multiviewGrid: undefined,
    whepEndpoint: undefined,
    pgmWhepEndpoint: undefined,
    whipEndpoints: undefined,
    srtOutputUri: undefined,
    whepOutputUrls: undefined,
    returnBuses: undefined,
    returnWhepUrls: undefined,
    previewWhepUrls: undefined,
    intercomProductionId: undefined,
    intercomManagerOrigin: undefined,
    // TAMS capture (OL-81 #648, spec tams-capture.md §4.6 "Deactivate"): the
    // run is over, and every active Strom PAT key is retired (kept on Strom
    // for TAMS_PAT_RETAIN_S so parked segments drain; the sweep deletes it).
    tamsCaptureRun: undefined,
    tamsCredentialKeys: retireActiveTamsKeys(doc.tamsCredentialKeys),
    // Output error attribution (issue #701, spec output-failure-reporting.md §4): over with the run.
    outputBlocks: undefined,
    outputErrors: undefined,
    tally: { pgm: null, pvw: null },
    updatedAt: new Date().toISOString(),
  };
}

/** How {@link runDeactivation} ends the production. */
export interface DeactivateOptions {
  /** Defaults to an explicit `'deactivated'`. */
  trigger?: Extract<StopTrigger, 'deactivated' | 'flow-error'>;
  /** With `'flow-error'`: the text stored as `endedError`. */
  endedError?: string;
}

/**
 * Stop a production: the explicit Deactivate and the flow-health service's
 * flow-error stop (issue #697) share this teardown.
 *
 * Idempotent: a call that arrives while another deactivation of the same
 * production is still running (the VOD upload alone can take tens of seconds)
 * joins that run and gets its result, instead of repeating the teardown
 * against the same stale revision and failing the final write.
 */
export function runDeactivation(
  productionId: string,
  log: FastifyBaseLogger,
  opts: DeactivateOptions = {},
): Promise<DeactivateResult> {
  let run = inFlightDeactivations.get(productionId);
  if (run) {
    log.info({ productionId }, 'Deactivation already in progress — waiting for it');
    return run;
  }
  run = (async () => {
    try {
      return await deactivate(productionId, log, opts);
    } finally {
      inFlightDeactivations.delete(productionId);
    }
  })();
  inFlightDeactivations.set(productionId, run);
  return run;
}

async function deactivate(productionId: string, log: FastifyBaseLogger, opts: DeactivateOptions): Promise<DeactivateResult> {
  const trigger = opts.trigger ?? 'deactivated';
  // Stop watching the flow first: our own stop emits FlowStopped (issue #697).
  untrackProductionFlow(productionId);
  const doc = await getDb().get(productionId);

  // Cancel any in-progress activation loop
  const abortController = activationAbortControllers.get(doc._id);
  if (abortController) {
    abortController.abort();
    activationAbortControllers.delete(doc._id);
  }

  clearProductionPflState(doc._id);
  clearAudioState(doc._id);
  clearPipState(doc._id);
  clearFxState(doc._id);
  // Force-stop the meter and clip relays regardless of refCount (issue #416):
  // they are bound to this flow. A controller connecting before the final doc
  // write below can still start one on this flow; the next start with the new
  // flow rebinds it.
  forceStopMeterRelay(doc._id, doc.stromFlowId);
  forceStopClipRelay(doc._id, doc.stromFlowId);
  // Stop any clip completion-poll timers and wipe the in-memory clip-state
  // registry — live-only clip state must not survive deactivation (#278).
  clearClipStateForProduction(doc._id);
  // Broadcast group-state reset so all connected clients clear their ephemeral
  // group assignments — these are live-only and must not survive deactivation.
  broadcast(doc._id, { type: 'GRP_STATE_RESET' });
  // Nothing records any more (OL-32, spec §2.8), before PRODUCTION_DEACTIVATED.
  broadcast(doc._id, recordingStateMessage(undefined));
  // No multiview grid any more (OL-121, spec §2.3), before PRODUCTION_DEACTIVATED.
  broadcast(doc._id, multiviewGridMessage(null));
  // Why the production stopped (issue #697); `error` only for a flow error.
  broadcast(doc._id, {
    type: 'PRODUCTION_DEACTIVATED',
    endedReason: trigger,
    ...(trigger === 'flow-error' ? { error: opts.endedError ?? GENERIC_FLOW_ERROR } : {}),
  });
  // Stop listening for TAMS capture events (OL-81 #648, spec tams-capture.md
  // §4.6); the doc write below retires the PAT key and clears the run.
  stopTamsCaptureTracking(doc._id);
  // And for audio maps (issue #591).
  stopAudioMapTracking(doc._id);
  // Stop the live part upload and the Strom flow first, snapshot the
  // recording files and queue their upload, then delete the flow (OL-96
  // #690). The upload runs in the background once the doc is written, so a
  // slow object store never holds up the stop. Best-effort, never throws.
  const { lastRecordingUpload, upload } = await stopFlowForDeactivate(doc, log);
  // The flow is stopped: clear its WHIP sources (issue #440). The untrack above
  // already did when the flow was tracked; an activation this deactivate
  // aborted never tracked it, so nothing else clears a source the WHIP proxy
  // marked `connected` meanwhile.
  clearProductionWhipIngest(doc._id, doc.stromFlowId, doc.sources);
  try {
    // Tear down the Open Intercom talkback grouping (issue #302, #600, #617).
    await teardownIntercomForProduction(doc, log);

    // Revoke the production's outstanding guest invites and mark any live guest
    // sessions `left` (issue #325). A guest invite token is the security
    // boundary of guest calling; a still-TTL-valid token must not be able to
    // join a deactivated production and provision a fresh intercom line. This
    // mirrors the per-invite DELETE revoke (guests.ts) and the kick/leave
    // session transition. Best-effort: a failed sweep must not block
    // deactivation, matching the Strom/intercom teardown contract.
    await sweepGuestsOnProductionEnd(doc._id, log);

    // `lastRecordingUpload` is set here only when the outcome was known at
    // once (no storage target); the background job sets it otherwise.
    const { doc: stored, rev } = await writeDeactivatedDoc(doc, log, lastRecordingUpload, trigger, opts.endedError);
    notifyProductionDeactivated(doc._id);
    emitProductionStatus(stored);
    return { id: stored._id, name: stored.name, status: stored.status, _rev: rev };
  } finally {
    // The files are uploaded even when the doc write failed.
    upload?.start();
  }
}

/**
 * Tear down the Open Intercom talkback grouping (all its lines) with the
 * production lifecycle (issue #302). Shared by the explicit deactivate and the
 * idle watchdog (issue #625). Best-effort and never throws: a failed teardown
 * must not block the stop, mirroring the Strom/recording teardown contract.
 *
 * First every WHIP/WHEP participant session on its lines is ended — guest and
 * Studio crew talkback alike (guest-talkback spec §6, issue #600):
 * intercom-manager v4.1.0 refuses `DELETE /production/:p` with 409 while any
 * session is active. A 409 left after the sweep is logged and the manager's
 * reaper takes over.
 *
 * Repointing safety (issue #617): only the manager the grouping was created on
 * is called; if that manager is no longer the connection in effect (repointed
 * or cleared), teardown is skipped with a log and the stop still completes.
 */
export async function teardownIntercomForProduction(doc: ProductionDoc, log: FastifyBaseLogger): Promise<void> {
  const intercomProductionId = doc.intercomProductionId;
  if (!intercomProductionId) return;
  try {
    const intercomConn = await activeIntercomConnection();
    if (!(intercomConn && intercomRecordMatches(doc.intercomManagerOrigin, intercomConn))) {
      log.info(
        { productionId: doc._id, intercomProductionId },
        'intercom teardown skipped: the manager this grouping was created on is no longer configured',
      );
      return;
    }
    await sweepTalkbackSessions(intercomProductionId, log, intercomConn);
    await teardownIntercomProduction(intercomProductionId, intercomConn);
    log.info({ productionId: doc._id, intercomProductionId }, 'intercom production deleted');
  } catch (err) {
    const status = err instanceof IntercomManagerError ? err.status : undefined;
    if (status === 404) {
      log.info({ productionId: doc._id, intercomProductionId }, 'intercom production already gone');
    } else if (status === 409) {
      log.warn(
        { productionId: doc._id, intercomProductionId, status },
        'intercom teardown refused (409: a talkback session is still active) — the manager reaper takes over; continuing deactivation',
      );
    } else {
      log.warn({ err, productionId: doc._id }, 'intercom teardown failed — continuing deactivation');
    }
  }
}

/**
 * Persist the end of a deactivation whose teardown has already run against
 * `doc`. On a revision conflict the doc is re-read, and the write is retried
 * only if the stored doc still names no Strom flow or intercom grouping other
 * than the ones this run tore down:
 *  - same status: an unrelated field changed (a tally write, a rename), so the
 *    deactivation is re-applied on top of it;
 *  - `inactive`/`ended` with no flow: another stop path (the idle watchdog,
 *    another backend instance) got there first. Its status is kept and the
 *    refs it left behind are cleared.
 * Anything else (a new activation, a guest's new intercom grouping) rethrows
 * the conflict rather than dropping a resource this run did not tear down.
 *
 * Shared by the explicit deactivate and the idle watchdog (issue #625), so both
 * stop paths clear the same fields under the same conflict rules.
 */
export async function writeDeactivatedDoc(
  doc: ProductionDoc,
  log: FastifyBaseLogger,
  lastRecordingUpload?: RecordingUploadSummary,
  trigger: StopTrigger = 'deactivated',
  endedError?: string,
): Promise<{ doc: ProductionDoc; rev: string }> {
  let updated = deactivatedDoc(doc, undefined, lastRecordingUpload, trigger, endedError);
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await getDb().insert(updated);
      return { doc: updated, rev: response.rev };
    } catch (err) {
      if (!isConflict(err) || attempt >= MAX_DB_WRITE_RETRIES - 1) throw err;
      const current = await getDb().get(doc._id);
      const tornDown =
        (current.stromFlowId === undefined || current.stromFlowId === doc.stromFlowId) &&
        (current.intercomProductionId === undefined ||
          (current.intercomProductionId === doc.intercomProductionId &&
            current.intercomManagerOrigin === doc.intercomManagerOrigin));
      if (!tornDown) throw err;
      if (current.status === doc.status && current.stromFlowId === doc.stromFlowId) {
        updated = deactivatedDoc(current, undefined, lastRecordingUpload, trigger, endedError);
      } else if ((current.status === 'inactive' || current.status === 'ended') && !current.stromFlowId) {
        log.info({ productionId: doc._id, status: current.status }, 'Production already stopped by another writer — keeping its status');
        updated = deactivatedDoc(current, current, lastRecordingUpload, trigger, endedError);
      } else {
        throw err;
      }
    }
  }
}

/**
 * Returns the id of the first `recording` output assigned to a production, if
 * any — used to stamp `RecordingDoc.outputId` at deactivate. Best-effort: a DB
 * read failure returns undefined rather than blocking teardown, since the field
 * is optional.
 */
async function firstRecordingOutput(
  doc: ProductionDoc,
  log: { warn: (obj: unknown, msg: string) => void },
): Promise<OutputDoc | undefined> {
  const assignedIds = (doc.outputAssignments ?? []).map((a) => a.outputId);
  if (assignedIds.length === 0) return undefined;
  for (const outputId of assignedIds) {
    try {
      const output = await getOutputsDb().get(outputId);
      if (output.outputType === 'recording') return output;
    } catch (err) {
      log.warn({ err, outputId }, 'could not resolve output while stamping RecordingDoc');
    }
  }
  return undefined;
}

/** Longest a builtin.recorder split may hold up the flow stop at deactivate (OL-96 #690). */
export const SPLIT_BEFORE_STOP_MAX_MS = 2000;
const SPLIT_POLL_MS = 200;
let splitBeforeStopMaxMs = SPLIT_BEFORE_STOP_MAX_MS;

/** Overrides {@link SPLIT_BEFORE_STOP_MAX_MS}. Tests only. */
export function setSplitBeforeStopMaxMsForTests(ms: number | undefined): void {
  splitBeforeStopMaxMs = ms ?? SPLIT_BEFORE_STOP_MAX_MS;
}

/** What {@link stopFlowForDeactivate} leaves for the caller. */
export interface DeactivateFlowResult {
  /** Set when the upload outcome is known at once (no storage target): store it with the ended doc. */
  lastRecordingUpload?: RecordingUploadSummary;
  /** The background upload: start it once the ended doc has been written (or the write failed). */
  upload?: RecordingUploadJob;
}

/**
 * builtin.recorder only: Strom's flow stop sets the pipeline to NULL without an
 * EOS through the recorder's splitmuxsink (it registers no stop drain), so the
 * open part would never be finalised. Ask for a split and wait — at most
 * {@link SPLIT_BEFORE_STOP_MAX_MS} in all — until the listing shows the next
 * part, i.e. the previous one is closed. The Live Recorder finalises every open
 * file inside the stop and needs none of this (spec iso-input-recording.md §5.4).
 */
async function splitBeforeStop(strom: StromClient, doc: ProductionDoc, log: FastifyBaseLogger): Promise<void> {
  const deadline = Date.now() + splitBeforeStopMaxMs;
  const dir = `recordings/${doc._id}`;
  // The newest part in the program directory, as a sortable key ('' when empty).
  const newest = async (): Promise<{ key: string }> => {
    const parts = listParts((await strom.media.list(dir)).entries);
    const last = parts[parts.length - 1];
    return { key: last ? `${last.part.stem}\u0000${String(last.part.index).padStart(10, '0')}` : '' };
  };
  const withinDeadline = <T>(p: Promise<T>): Promise<T | undefined> =>
    Promise.race([p, new Promise<undefined>((resolve) => setTimeout(resolve, Math.max(0, deadline - Date.now())))]);
  try {
    // Undefined (listing failed or timed out): the split cannot be seen, so the cap is waited out.
    const before = await withinDeadline(newest().catch(() => undefined));
    await withinDeadline(strom.recorder.splitNow(doc.stromFlowId!, doc.recorderBlockId!));
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(SPLIT_POLL_MS, Math.max(0, deadline - Date.now()))));
      if (!before) continue;
      const now = await withinDeadline(newest().catch(() => undefined));
      if (now && now.key > before.key) return;
    }
    log.warn({ productionId: doc._id }, 'recorder split did not show a new part in time — stopping the flow anyway');
  } catch (err) {
    log.warn({ err, productionId: doc._id }, 'recorder split before the flow stop failed — stopping the flow anyway');
  }
}

/**
 * The Strom side of ending an activation, shared by the explicit deactivate and
 * the idle auto-deactivate (OL-96 #690). In this order:
 *  1. the live part upload is told to stop, without waiting for a running pass;
 *  2. the flow is stopped (after a capped split on builtin.recorder, see
 *     {@link splitBeforeStop}), so Strom stops recording within seconds;
 *  3. every recording file now on Strom is snapshotted, per directory;
 *  4. the snapshot is persisted as a background upload job, then the flow is
 *     deleted.
 * The caller then tears down intercom and guests, writes the ended doc and
 * starts the returned job; the job awaits the stopped live passes before its
 * own sweep (#556). Never throws.
 */
export async function stopFlowForDeactivate(doc: ProductionDoc, log: FastifyBaseLogger): Promise<DeactivateFlowResult> {
  const liveStop = stopLiveRecordingUploadNow(doc._id);
  if (!doc.stromFlowId) return {};
  let result: DeactivateFlowResult = {};
  try {
    const stromToken = await getStromToken(config.stromToken).catch((err) => {
      log.error({ errMsg: err instanceof Error ? err.message : String(err) }, 'SAT exchange failed — proceeding without auth');
      return undefined;
    });
    const strom = new StromClient({ baseUrl: config.stromUrl, token: stromToken });
    if (activationRecords(doc)) {
      // Absent on a production activated before OL-32a: that one runs builtin.recorder.
      const recorderType: RecorderType = doc.recorderType ?? 'recorder';
      if (recorderType === 'recorder' && doc.recorderBlockId) await splitBeforeStop(strom, doc, log);
      try {
        await strom.flows.stop(doc.stromFlowId);
      } catch (err) {
        log.warn({ err, productionId: doc._id }, 'Strom flow stop before the recording snapshot failed — snapshotting what is on Strom');
      }
      result = await queueRecordingUpload(doc, strom, recorderType, liveStop, log);
    }
    await deactivateStromFlow(doc.stromFlowId, strom);
  } catch (err) {
    log.warn({ err, productionId: doc._id }, 'Strom flow teardown failed — continuing');
  }
  return result;
}

/**
 * Steps 3 and 4 of {@link stopFlowForDeactivate}: resolves the upload target
 * (the activation-time snapshot `doc.recording`, so changing the output
 * assignments while live cannot change or drop the upload; a production
 * activated before the snapshot existed falls back to its current
 * assignments), lists the files to upload and persists the job.
 */
async function queueRecordingUpload(
  doc: ProductionDoc,
  strom: StromClient,
  recorderType: RecorderType,
  liveStop: ReturnType<typeof stopLiveRecordingUploadNow>,
  log: FastifyBaseLogger,
): Promise<DeactivateFlowResult> {
  let outputId: string | undefined;
  let connectionId: string | undefined;
  if (doc.recording) {
    ({ outputId, connectionId } = doc.recording);
  } else {
    const output = await firstRecordingOutput(doc, log);
    outputId = output?._id;
    connectionId = output?.connectionId;
  }

  // Nothing to upload to: the outcome is known now (issue #534).
  const resolved = await resolveRecordingUploadTarget(connectionId);
  if ('reason' in resolved) {
    if (resolved.err !== undefined) {
      log.error({ err: resolved.err, productionId: doc._id }, 'could not resolve storage target for recording upload');
    }
    log.warn({ productionId: doc._id, reason: resolved.reason }, `VOD recording not uploaded — ${resolved.message}`);
    return {
      lastRecordingUpload: {
        finishedAt: new Date().toISOString(),
        ...(outputId ? { outputId } : {}),
        ...(connectionId ? { connectionId } : {}),
        uploaded: 0,
        failed: [],
        reason: resolved.reason,
        message: `${resolved.message} The recording stays on Strom.`,
      },
    };
  }

  // The snapshot: input directories first, then program (spec §5.4). Every
  // file there is taken — leftovers of earlier activations too — except those
  // another upload job still owns.
  const session = liveStop?.session;
  const dirs: RecordingUploadJobDir[] = [];
  const failedDirs: RecordingUploadSummary['failed'] = [];
  const snapshot = async (outputDir: string): Promise<RecordingUploadJobDir['files']> =>
    listParts((await strom.media.list(outputDir)).entries)
      .filter((p) => !isRecordingFileClaimed(doc._id, p.entry.path))
      .map(({ entry }) => ({ path: entry.path, name: entry.name, ...(typeof entry.size === 'number' ? { size: entry.size } : {}) }));
  for (const mixerInput of await inputRecordingDirs(strom, doc, log)) {
    const outputDir = inputRecordingDir(doc._id, mixerInput);
    try {
      const inputSession = serialiseSession(session?.inputs?.get(mixerInput));
      dirs.push({ outputDir, mixerInput, files: await snapshot(outputDir), ...(inputSession ? { session: inputSession } : {}) });
    } catch (err) {
      log.error({ err, productionId: doc._id, mixerInput }, 'Input recording directory could not be listed — its files stay on Strom');
      failedDirs.push({ file: outputDir, error: err instanceof Error ? err.message : String(err) });
    }
  }
  let snapshotError: string | undefined;
  const programDir = `recordings/${doc._id}`;
  try {
    const programSession = serialiseSession(session);
    dirs.push({ outputDir: programDir, files: await snapshot(programDir), ...(programSession ? { session: programSession } : {}) });
  } catch (err) {
    log.error({ err, productionId: doc._id }, 'Recording directory could not be listed — the recording stays on Strom');
    snapshotError = err instanceof Error ? err.message : String(err);
  }

  const upload = await createRecordingUploadJob({
    doc,
    activationId: doc.stromFlowId!,
    recorderType,
    ...(outputId ? { outputId } : {}),
    ...(connectionId ? { connectionId } : {}),
    dirs,
    failed: failedDirs,
    ...(snapshotError ? { snapshotError } : {}),
    ...(liveStop ? { liveSettled: liveStop.settled } : {}),
    log,
  });
  return { upload };
}

/**
 * The input recording directories under `recordings/<productionId>/` (OL-32,
 * spec §5.4), by numeric pad index: every `<mixerInput>` subdirectory Strom
 * lists, plus the ones this activation recorded in case the listing fails.
 */
async function inputRecordingDirs(
  strom: StromClient,
  doc: ProductionDoc,
  log: FastifyBaseLogger,
): Promise<string[]> {
  const dirs = new Set((doc.inputRecordings ?? []).map((r) => r.mixerInput));
  try {
    const listing = await strom.media.list(`recordings/${doc._id}`);
    for (const e of listing.entries ?? []) {
      if (isMediaDir(e) && MIXER_INPUT_RE.test(e.name)) dirs.add(e.name);
    }
  } catch (err) {
    log.warn({ err, productionId: doc._id }, 'Could not list input recording directories — sweeping the ones this activation recorded');
  }
  return [...dirs].sort((a, b) => storedPadIndex(a) - storedPadIndex(b));
}

/**
 * Derive the per-output health snapshot for a production from its own state
 * (issue #255). The signal is flow-level, so every assigned output shares the
 * same derived status. A production reads as running when it is `active` with a
 * live `stromFlowId`; the caller passes `stromKnown` (false only when Strom
 * state genuinely could not be observed — e.g. reconcile lost contact).
 */
export function outputSnapshotForProduction(
  doc: Pick<ProductionDoc, '_id' | 'status' | 'stromFlowId' | 'outputAssignments'>,
  opts: { stromKnown?: boolean } = {},
): OutputStatusEntry[] {
  const productionActive = doc.status === 'active';
  return deriveOutputSnapshot({
    outputIds: (doc.outputAssignments ?? []).map((a) => a.outputId),
    stromKnown: opts.stromKnown ?? true,
    productionActive,
    flowRunning: productionActive && !!doc.stromFlowId,
    // An output with an `outputErrors` entry reads `degraded` (issue #701, spec §3.2).
    erroredOutputIds: new Set(productionOutputErrors(doc).map((e) => e.outputId)),
  });
}

/**
 * The production's `outputErrors` as REST, `PRODUCTION_STATUS` and the connect
 * snapshot report them (issue #701, spec output-failure-reporting.md §3): the
 * flow-health state while `active`, else none.
 */
export function productionOutputErrors(doc: Pick<ProductionDoc, '_id' | 'status'>): OutputError[] {
  return doc.status === 'active' ? outputErrorsFor(doc._id) : [];
}

/**
 * Broadcast the `PRODUCTION_STATUS` lifecycle event (spec §3) to the production's
 * WS subscriber set. Reuses the existing `broadcast()` fan-out (which stamps
 * `ts`). Emitted whenever the production's `ProductionStatus` changes.
 */
export function emitProductionStatus(
  doc: Pick<ProductionDoc, '_id' | 'status' | 'stromFlowId' | 'outputAssignments'>,
  opts: { stromKnown?: boolean } = {},
): void {
  broadcast(
    doc._id,
    buildProductionStatusEvent(doc._id, doc.status, outputSnapshotForProduction(doc, opts), productionOutputErrors(doc)),
  );
}

/**
 * Handles a change in which selected audio tracks fall back to the first
 * stream (issue #591). A newly missing track gets one `audio-stream-not-applied`
 * warning (`stream-not-present`): logged, appended to `activationWarnings` (so
 * controllers that connect later replay it) and sent as a controller WS
 * `ERROR` now. A track whose stream is back has its warning removed. Writes
 * are serialised per production and skipped once the doc no longer runs this
 * flow, so a late event never brings a warning back after a stop.
 */
function audioMapChangeHandler(
  productionId: string,
  log: { warn: (obj: unknown, msg: string) => void; info: (obj: unknown, msg: string) => void },
): (change: AudioMapChange) => void {
  let writes: Promise<unknown> = Promise.resolve();
  return (change) => {
    for (const w of change.added) {
      log.warn({ productionId, warning: w.type, reason: w.reason, mixerInput: w.mixerInput, requestedIndex: w.requestedIndex }, w.message);
      broadcast(productionId, { type: 'ERROR', error: w.message });
    }
    for (const w of change.cleared) {
      log.info({ productionId, mixerInput: w.mixerInput, requestedIndex: w.requestedIndex }, 'Selected audio stream is present in the feed again');
    }
    writes = writes.then(() => mutateProductionDoc(productionId, (doc) => {
      if (doc.stromFlowId !== change.stromFlowId || (doc.status !== 'activating' && doc.status !== 'active')) return null;
      const changed = [...change.added, ...change.cleared];
      const kept = (doc.activationWarnings ?? []).filter(
        (w) => !changed.some((c) => isStreamNotPresentWarning(w, c.mixerInput, c.requestedIndex)),
      );
      const next = [...kept, ...change.added];
      return { ...doc, activationWarnings: next.length > 0 ? next : undefined };
    })).catch((err: unknown) => {
      log.warn({ err, productionId }, 'Could not persist the audio-stream-not-present warnings');
    });
  };
}

/**
 * Read the multiview grid of a just-activated flow and store it (OL-121, spec
 * multiviewer-tile-layout.md §2.5 rules 3-5, §4). A read error or timeout
 * leaves `multiviewGrid` undefined (a controller connect retries); `null` is
 * stored when Strom answered without a usable grid. The write and the
 * `MULTIVIEW_GRID` broadcast only happen while the production is still active
 * on `stromFlowId`, so a read that outlives a stop never resurrects a grid.
 * Never throws.
 */
async function storeActivationMultiviewGrid(
  productionId: string,
  stromFlowId: string,
  strom: Pick<StromClient, 'mixer'>,
  mixerBlockId: string,
  build: MultiviewBuild,
  log: { warn: (obj: unknown, msg: string) => void; info: (obj: unknown, msg: string) => void },
  signal: AbortSignal,
): Promise<void> {
  try {
    const grid = await readMultiviewGrid(strom, stromFlowId, mixerBlockId, build, log);
    if (grid === undefined || signal.aborted) return;
    const stored = await mutateProductionDoc(productionId, (doc) =>
      doc.status === 'active' && doc.stromFlowId === stromFlowId ? { ...doc, multiviewGrid: grid } : null,
    );
    if (!stored || signal.aborted) return;
    log.info({ productionId, rows: grid?.rows, cols: grid?.cols, layout: grid?.layout }, grid ? 'Multiview grid read from Strom' : 'Strom reports no multiview grid');
    broadcast(productionId, multiviewGridMessage(grid));
  } catch (err) {
    log.warn({ err: err instanceof Error ? err.message : String(err), productionId }, 'Could not store the multiview grid');
  }
}

/**
 * Async activation polling loop — runs fire-and-forget after the HTTP
 * response has already been sent.
 *
 * Lifecycle:
 *   1. Call activateStromFlow to create + start the Strom flow.
 *   2. Persist stromFlowId + mixerBlockId (status stays 'activating').
 *   3. Poll strom.flows.get(flowId) every FLOW_POLL_INTERVAL_MS.
 *   4. On flow.state === 'playing': fetch WHEP URL, set status 'active'.
 *   5. On timeout, error, or abort: best-effort cleanup, set status 'inactive'.
 */
async function runActivationFlow(
  productionId: string,
  signal: AbortSignal,
  log: {
    error: (obj: unknown, msg: string) => void;
    warn: (obj: unknown, msg: string) => void;
    info: (obj: unknown, msg: string) => void;
  },
  publicBaseUrl: string,
): Promise<void> {
  let stromFlowId: string | undefined;
  let mixerBlockId: string | undefined;
  let audioMixerBlockId: string | undefined;
  let loudnessMainBlockId: string | undefined;
  let whepOutputEntries: Array<{ outputId: string; endpointId: string }> | undefined;
  let pgmWhepEndpointId: string | undefined;
  // Keeps the recorder-event socket open from before flows.start until the
  // live sessions subscribe (spec §6): released in `finally` on every path.
  let recorderEventsHold: RecorderEventsHold | undefined;
  // The Strom PAT key this run pushed for TAMS capture (OL-81 #647), if any.
  // Every path below that deletes the flow before it goes live also discards
  // the key (DELETE on Strom, else retireAt = now for the sweep; security
  // consult req. 7). A normal deactivate retires it instead (spec §4.6, #648).
  let tamsCredentialKey: string | undefined;
  const discardDyingFlowTamsKey = async (strom: StromClient): Promise<void> => {
    if (stromFlowId) stopTamsCaptureTracking(productionId, stromFlowId);
    if (stromFlowId) stopAudioMapTracking(productionId, stromFlowId);
    if (!tamsCredentialKey) return;
    const key = tamsCredentialKey;
    tamsCredentialKey = undefined;
    await discardTamsKey(strom, productionId, key);
  };

  // Force-stop the meter and clip relays bound to this run's (dying) flow,
  // mirroring deactivate (issue #435). A controller connecting while status is
  // still 'activating' starts both relays on `stromFlowId` (the connect path
  // checks only the doc's stromFlowId). If this activation then fails or is
  // aborted, the relays would otherwise stay bound to the dead flow and the next
  // activation's reinit/connects would only ref-count the stale relay — so no
  // client gets METER_DATA / LOUDNESS_DATA / reactive CLIP_STATE until every
  // controller disconnects. Passing the flow id records it as retired so a later
  // start on it rebinds to the new flow. No-op before any flow was created.
  const forceStopRelaysForDyingFlow = (): void => {
    if (!stromFlowId) return;
    forceStopMeterRelay(productionId, stromFlowId);
    forceStopClipRelay(productionId, stromFlowId);
  };

  try {
    // Load the current production doc
    const doc = await getDb().get(productionId);

    // Record this build's audio channel layout and, when it changed since the
    // last build (a track added to an earlier source, an input added or
    // removed), move the persisted per-channel settings with it in the same
    // write (issue #681), before the flow is built from them.
    // A source lookup that fails for any reason other than 404 skips the
    // layout write for this activation: treating an unreachable source as
    // removed would delete its settings for good (#681 review W1).
    let layoutPatch: ReturnType<typeof audioChannelLayoutPatch> = null;
    // Whether an SRT source selects an audio stream k > 0, so the flow may get
    // an input with map_audio_by_pid whose MpegTsSrtAudioMap must be heard
    // from flows.start on (issue #591).
    let selectsAudioStream = false;
    try {
      const channels = await loadAudioChannels(doc.sources ?? [], { strict: true });
      selectsAudioStream = channels.some((c) => c.source.streamType === 'srt' && c.track > 0);
      layoutPatch = audioChannelLayoutPatch(doc, channels);
    } catch (err) {
      log.warn({ err, productionId }, 'Audio channel layout not updated: a source lookup failed; per-channel settings left as stored');
    }
    if (layoutPatch) {
      await updateProductionDoc(productionId, layoutPatch);
      Object.assign(doc, layoutPatch);
    }

    // Load assigned output docs; '__whep__' is a virtual output (no DB entry)
    const outputDocs: OutputDoc[] = [];
    for (const a of doc.outputAssignments ?? []) {
      if (a.outputId === '__whep__') {
        outputDocs.push({ _id: '__whep__', type: 'output', outputType: 'whep', name: VIRTUAL_WHEP_OUTPUT_NAME, createdAt: '', updatedAt: '' });
        continue;
      }
      try {
        const od = await getOutputsDb().get(a.outputId) as unknown as OutputDoc;
        outputDocs.push(od);
      } catch {
        // skip outputs that no longer exist
      }
    }

    const stromToken = await getStromToken(config.stromToken);
    const strom = new StromClient({ baseUrl: config.stromUrl, token: stromToken });

    // Part 0 of program and of every input opens as soon as the flow starts,
    // before this run reaches 'active' and starts the live sessions. Open the
    // recorder-event socket first, so those events are received and buffered
    // for the sessions to replay with their receipt times (spec §6, AC 3).
    // Best effort: if the socket is not up in time, part 0 falls back to the
    // later rules as before.
    // TAMS capture's events (OL-81 #648, spec tams-capture.md §4.6
    // step 4) come over the same socket from the first segment on.
    // Strom sends an input's MpegTsSrtAudioMap once its caller connects, which
    // can be right after flows.start (issue #591): same socket, same hold.
    if (selectsAudioStream || outputDocs.some((o) => o.outputType === 'recording' || o.outputType === 'tams')) {
      recorderEventsHold = holdRecorderEvents();
      await recorderEventsHold.ready(RECORDER_EVENTS_READY_MS);
    }

    // A source check of this production's sources yields to activation
    // (issue #738, spec source-check.md §2.6 rule 4): status is already
    // 'activating', so no new check can start; abort the running ones and wait
    // (at most 5 s) until their flows are deleted, so a listener port is free.
    await cancelSourceChecks((doc.sources ?? []).map((s) => s.sourceId), productionId, { timeoutMs: 5000, log });

    // Step 1: Start the Strom flow
    if (signal.aborted) return;
    // When the recorder block (if any) starts recording — the flow is created
    // and started by the call below.
    const activationStartedAt = new Date().toISOString();
    const activation = await activateStromFlow(doc, strom, config.stromUrl, outputDocs.length > 0 ? outputDocs : undefined, { signal });
    stromFlowId = activation.flowId;
    tamsCredentialKey = activation.tamsCredentialKey;
    mixerBlockId = activation.mixerBlockId ?? undefined;
    audioMixerBlockId = activation.audioMixerBlockId ?? undefined;
    loudnessMainBlockId = activation.loudnessMainBlockId ?? undefined;
    whepOutputEntries = activation.whepOutputEntries;
    pgmWhepEndpointId = activation.pgmWhepEndpointId;
    // mixerBlockId/audioMixerBlockId come directly from the flow generator — they are the
    // randomised IDs actually used in the live Strom flow, not the static template IDs.

    // Step 2: Persist stromFlowId + mixerBlockId + audioMixerBlockId
    if (signal.aborted) {
      forceStopRelaysForDyingFlow();
      await deactivateStromFlow(stromFlowId, strom).catch(() => undefined);
      await discardDyingFlowTamsKey(strom);
      return;
    }
    // Snapshot the recording's upload target when anything records (issue
    // #534): deactivate uploads to this, not to whatever the assignments say by
    // then. Program and input recorders are independent (OL-86, spec Q1): a
    // recording output with program off still records the inputs chosen with
    // `record`, to the same target. Written as undefined when nothing records
    // so a stale snapshot from an earlier activation never leaks into this one.
    const recordingOutput = activation.recorderOutputId
      ? outputDocs.find((o) => o._id === activation.recorderOutputId)
      : undefined;
    const inputRecordings = activation.inputRecorders ?? [];
    const records = activation.recorderBlockId !== undefined || inputRecordings.length > 0;
    const recording: ActiveRecording | undefined = records && recordingOutput
      ? {
          outputId: recordingOutput._id,
          ...(recordingOutput.connectionId ? { connectionId: recordingOutput.connectionId } : {}),
          startedAt: activationStartedAt,
        }
      : undefined;
    await updateProductionDoc(productionId, {
      stromFlowId,
      recording,
      ...(mixerBlockId !== undefined && { mixerBlockId }),
      ...(audioMixerBlockId !== undefined && { audioMixerBlockId }),
      ...(loudnessMainBlockId !== undefined && { loudnessMainBlockId }),
      // Always written, as undefined without a recorder, so a stale value from
      // an earlier activation never leaks into this one. `recorderBlockId` is
      // the program recorder only; `recorderType` is set whenever anything
      // records (program and/or inputs, OL-86).
      recorderBlockId: activation.recorderBlockId,
      recorderType: records ? activation.recorderType ?? 'recorder' : undefined,
      // The inputs recorded to their own files (OL-32); undefined when none, so
      // a stale list from an earlier activation never leaks into this one.
      inputRecordings: inputRecordings.length > 0 ? inputRecordings : undefined,
      ...(Object.keys(activation.sourceOffsetBlockIds).length > 0 && { sourceOffsetBlockIds: activation.sourceOffsetBlockIds }),
      ...(Object.keys(activation.sourceAudioOffsetBlockIds).length > 0 && { sourceAudioOffsetBlockIds: activation.sourceAudioOffsetBlockIds }),
      // Always written, as undefined without multi-track sources, so a stale map never leaks into this run.
      sourceAudioTrackOffsetBlockIds: Object.keys(activation.sourceAudioTrackOffsetBlockIds ?? {}).length > 0 ? activation.sourceAudioTrackOffsetBlockIds : undefined,
      // OL-105: always written, as undefined without a passthrough input, so a stale map never leaks into this run.
      sourceAudioTamsOffsetBlockIds: Object.keys(activation.sourceAudioTamsOffsetBlockIds ?? {}).length > 0 ? activation.sourceAudioTamsOffsetBlockIds : undefined,
      ...(Object.keys(activation.clipPlayerBlockIds).length > 0 && { clipPlayerBlockIds: activation.clipPlayerBlockIds }),
      ...(activation.returnBuses.length > 0 && { returnBuses: activation.returnBuses }),
      ...(Object.keys(activation.mixerInputMap).length > 0 && { mixerInputMap: activation.mixerInputMap }),
      ...(activation.warnings.length > 0 && { activationWarnings: activation.warnings }),
      // What TAMS capture this activation built (spec §4.6 step 3), in the
      // same write as the other block-id maps. Always written, as undefined
      // when nothing was built, so a stale run never leaks into this one.
      tamsCaptureRun: activation.tamsCaptureRun,
      // Block id → output part map for error attribution (issue #701, spec
      // output-failure-reporting.md §4.1), in the same write; always written so
      // a stale map never leaks into this run. No errors yet in this run.
      outputBlocks: Object.keys(activation.outputBlocks ?? {}).length > 0 ? activation.outputBlocks : undefined,
      outputErrors: undefined,
    });
    for (const w of activation.warnings) log.warn({ productionId, warning: w.type }, w.message);
    // Spec §4.6 step 4: listen for this flow's TAMS events, with the ones
    // received since flows.start replayed. Checked and started in the same
    // tick, so a deactivate that aborts this run either stops it or prevents it.
    if (activation.tamsCaptureRun && activation.tamsCaptureRun.flows.length > 0 && !signal.aborted) {
      startTamsCaptureTracking(productionId, stromFlowId);
    }
    // Issue #591: report each selected track the feed does not carry, from
    // Strom's MpegTsSrtAudioMap (buffered ones since flows.start replayed
    // first), and re-check on every new one: Strom re-sends it after each
    // caller reconnect. An older Strom never sends it, so nothing changes.
    if (activation.audioMapInputs && activation.audioMapInputs.length > 0 && !signal.aborted) {
      startAudioMapTracking(productionId, stromFlowId, activation.audioMapInputs, audioMapChangeHandler(productionId, log));
    }

    // Step 3: Poll until flow reaches 'playing' or we time out
    const deadline = Date.now() + FLOW_POLL_TIMEOUT_MS;

    while (Date.now() < deadline) {
      if (signal.aborted) {
        forceStopRelaysForDyingFlow();
        await deactivateStromFlow(stromFlowId, strom).catch(() => undefined);
        await discardDyingFlowTamsKey(strom);
        return;
      }

      const { flow } = await strom.flows.get(stromFlowId);

      if (flow.running === true) {
        // Resolve audioMixerBlockId from the running flow — this is the authoritative source.
        // Strom may assign a server-generated ID that differs from the template's block ID,
        // so always prefer the live flow value over the template-derived one.
        const runningAudioBlock = (flow.blocks ?? []).find(
          (b) => (b as unknown as { block_definition_id?: string }).block_definition_id === 'builtin.mixer',
        ) as { id?: string; properties?: Record<string, unknown> } | undefined;
        if (runningAudioBlock?.id) audioMixerBlockId = runningAudioBlock.id;


        // Re-resolve sourceOffsetBlockIds from the running flow — Strom may assign server-generated
        // IDs that differ from the template block IDs we stored at activation time.
        // Strategy: find all builtin.time_offset blocks and match their names to mixerInputs.
        // The flow generator names them "Offset V{padIndex}" where padIndex maps to video_in_{N},
        // so this is reliable without needing flow.links (which may be absent in the GET response).
        // `TAMS Offset A{N}[.{p}]` names the TAMS passthrough offsets (OL-105 §6).
        const resolved = resolveOffsetBlockIdsByName(flow.blocks ?? []);
        if (Object.keys(resolved.audioTams).length > 0) {
          activation.sourceAudioTamsOffsetBlockIds = resolved.audioTams;
        }
        if (Object.keys(resolved.audioTracks).length > 0) {
          activation.sourceAudioTrackOffsetBlockIds = resolved.audioTracks;
        }
        if (Object.keys(resolved.video).length > 0) {
          const resolvedOffsetBlockIds = resolved.video;
          activation.sourceOffsetBlockIds = resolvedOffsetBlockIds;
          log.info({ productionId, resolvedOffsetBlockIds }, 'Re-resolved sourceOffsetBlockIds from running flow');
        }
        if (Object.keys(resolved.audio).length > 0) {
          const resolvedAudioOffsetBlockIds = resolved.audio;
          activation.sourceAudioOffsetBlockIds = resolvedAudioOffsetBlockIds;
          log.info({ productionId, resolvedAudioOffsetBlockIds }, 'Re-resolved sourceAudioOffsetBlockIds from running flow');
        }

        // Step 4: Retrieve WHEP multiview endpoint
        let whepEndpoint: string | undefined;
        if (mixerBlockId) {
          const resp = await strom.mixer.multiviewEndpoint(stromFlowId, mixerBlockId).catch(() => null);
          // Guard: deactivate may have fired while multiviewEndpoint() was in-flight.
          // Without this check, updateProductionDoc would write status:'active' after
          // deactivate has already written status:'inactive'.
          if (signal.aborted) {
            forceStopRelaysForDyingFlow();
            await deactivateStromFlow(stromFlowId, strom).catch(() => {});
            await discardDyingFlowTamsKey(strom);
            return;
          }
          if (resp?.endpoint) whepEndpoint = `${stromBrowserBaseUrl()}${resp.endpoint}`;
        }

        if (signal.aborted) {
          forceStopRelaysForDyingFlow();
          await deactivateStromFlow(stromFlowId, strom).catch(() => {});
          await discardDyingFlowTamsKey(strom);
          return;
        }

        // Derive initial tally from first two source assignments so the
        // controller shows selected sources immediately on first connect.
        const reloadedDoc = await getDb().get(productionId);

        // Compute WHIP ingest endpoints for __whip__ source assignments.
        // URLs point to the Open Live WHIP proxy — Strom URL stays internal.
        const whipEndpoints = reloadedDoc.sources
          .filter((s) => s.sourceId === 'Whip')
          .map((s) => ({
            mixerInput: s.mixerInput,
            url: `${publicBaseUrl}/api/v1/productions/${productionId}/whip/${encodeURIComponent(s.mixerInput)}`,
          }));
        const sortedSources = [...reloadedDoc.sources].sort((a, b) =>
          a.mixerInput.localeCompare(b.mixerInput),
        );
        const initialTally = {
          pgm: sortedSources[0]?.mixerInput ?? null,
          pvw: sortedSources[1]?.mixerInput ?? null,
        };
        setTally(productionId, initialTally);

        // NOTE: Do NOT call strom.mixer.transition() here.
        // Strom's trigger_transition API ignores from_input/to_input — it always
        // transitions from the current PGM to the current PVW in its overlay state.
        // Strom initialises with PGM=0 and PVW=1 by default, which already matches
        // our initialTally (pgm=video_in_0, pvw=video_in_1). Calling transition()
        // would fire an unintended TAKE that swaps PGM and PVW, making the
        // multiview show the opposite of what the controller displays.

        // Build WHEP output URLs from endpoint IDs. Strom serves each WHEP
        // output at /whep/{endpoint_id} — construct the URL directly rather
        // than calling listStreams() whose response type lacks a url field.
        const whepOutputUrls: Array<{ outputId: string; url: string }> | undefined =
          whepOutputEntries && whepOutputEntries.length > 0
            ? whepOutputEntries.map(({ outputId, endpointId }) => ({
                outputId,
                url: `${stromBrowserBaseUrl()}/whep/${endpointId}`,
              }))
            : undefined;

        // Per-guest return WHEP endpoints (issue #300). Store the internal Strom
        // URL + endpointId; the return REST routes derive the guest-scoped,
        // endpoint-path-checked URL from these (never `/whep-proxy?target=`).
        const returnWhepUrls: Array<{ mixerInput: string; url: string; endpointId: string }> | undefined =
          activation.returnWhepEntries.length > 0
            ? activation.returnWhepEntries.map(({ mixerInput, endpointId }) => ({
                mixerInput,
                url: `${config.stromUrl}/whep/${endpointId}`,
                endpointId,
              }))
            : undefined;

        // Commentator preview WHEP endpoints — same shape and server-side-only
        // use as returnWhepUrls (the preview routes derive the Strom target from
        // these). Written unconditionally so a source unmarked since the last
        // activation never keeps a stale preview URL.
        const previewWhepUrls = (activation.previewWhepEntries ?? []).map(({ mixerInput, sourceId, endpointId }) => ({
          mixerInput,
          sourceId,
          url: `${config.stromUrl}/whep/${endpointId}`,
          endpointId,
        }));

        await updateProductionDoc(productionId, {
          status: 'active',
          // Shared-GPU accrual start (issue #500): the flow has reached 'playing',
          // so record when the GPU slot allocation began, in the SAME write that
          // sets status 'active'. Cleared on every stop path. A restart that finds
          // the flow still live preserves this, so accrual resumes from here.
          activatedAt: new Date().toISOString(),
          whepEndpoint,
          pgmWhepEndpoint: pgmWhepEndpointId ? `${stromBrowserBaseUrl()}/whep/${pgmWhepEndpointId}` : undefined,
          whipEndpoints: whipEndpoints.length > 0 ? whipEndpoints : undefined,
          srtOutputUri: undefined,
          whepOutputUrls: whepOutputUrls && whepOutputUrls.length > 0 ? whepOutputUrls : undefined,
          ...(returnWhepUrls && returnWhepUrls.length > 0 && { returnWhepUrls }),
          previewWhepUrls: previewWhepUrls.length > 0 ? previewWhepUrls : undefined,
          ...(activation.returnBuses.length > 0 && { returnBuses: activation.returnBuses }),
          tally: initialTally,
          ...(audioMixerBlockId !== undefined && { audioMixerBlockId }),
          ...(loudnessMainBlockId !== undefined && { loudnessMainBlockId }),
          ...(Object.keys(activation.sourceOffsetBlockIds).length > 0 && { sourceOffsetBlockIds: activation.sourceOffsetBlockIds }),
          ...(Object.keys(activation.sourceAudioOffsetBlockIds).length > 0 && { sourceAudioOffsetBlockIds: activation.sourceAudioOffsetBlockIds }),
          ...(Object.keys(activation.sourceAudioTrackOffsetBlockIds ?? {}).length > 0 && { sourceAudioTrackOffsetBlockIds: activation.sourceAudioTrackOffsetBlockIds }),
          ...(Object.keys(activation.sourceAudioTamsOffsetBlockIds ?? {}).length > 0 && { sourceAudioTamsOffsetBlockIds: activation.sourceAudioTamsOffsetBlockIds }),
          ...(Object.keys(activation.clipPlayerBlockIds).length > 0 && { clipPlayerBlockIds: activation.clipPlayerBlockIds }),
        });

        notifyProductionActivated(productionId);
        // The sources are live now: their last check no longer applies (issue
        // #738, spec source-check.md §3 rule 2). Best effort, not awaited.
        void clearLastCheckForSources(getSourcesDb(), (doc.sources ?? []).map((s) => s.sourceId), log).catch(() => undefined);
        // Watch the flow for a stop on error from now on (issue #697).
        trackProductionFlow(productionId, stromFlowId);
        // Upload closed recording parts while live (issue #556). Checked and
        // started in the same tick, so a deactivate that aborts this run either
        // stops it or prevents it.
        if (records && !signal.aborted) {
          startLiveRecordingUpload({
            _id: productionId,
            stromFlowId,
            ...(activation.recorderBlockId ? { recorderBlockId: activation.recorderBlockId } : {}),
            recorderType: activation.recorderType ?? 'recorder',
            recording,
            ...(inputRecordings.length > 0 ? { inputRecordings } : {}),
          }, log);
        }
        // Emit the PRODUCTION_STATUS lifecycle event for the active transition
        // (spec §3). Flow is playing, so all assigned outputs derive as healthy.
        emitProductionStatus({
          _id: productionId,
          status: 'active',
          stromFlowId,
          outputAssignments: doc.outputAssignments,
        });
        // Studio shows ERROR frames as a toast. Controllers that connect later get
        // the same frame from the connect-time snapshot in ws/controller.ts.
        if (!signal.aborted) {
          for (const w of activation.warnings) broadcast(productionId, { type: 'ERROR', error: w.message });
          // What this activation records (OL-32, spec §2.8), after the warnings.
          broadcast(productionId, recordingStateMessage({
            ...(activation.recorderBlockId ? { recorderBlockId: activation.recorderBlockId } : {}),
            inputRecordings,
          }));
        }
        log.info({ productionId, stromFlowId, whepEndpoint, initialTally, audioMixerBlockId }, 'Production activated — flow playing');

        // Multiview tile grid (OL-121, spec multiviewer-tile-layout.md §2.5
        // rule 3, §4): read once now the flow is playing, after the warnings
        // and RECORDING_STATE. Bounded and never throws, so it cannot fail or
        // stall activation; stored only while this run is still the active one.
        if (mixerBlockId && activation.multiviewBuild && !signal.aborted) {
          await storeActivationMultiviewGrid(productionId, stromFlowId, strom, mixerBlockId, activation.multiviewBuild, log, signal);
        }

        // Controllers that stayed connected across a deactivate→reactivate are
        // never re-run through the WS connect handler, so re-run first-connect
        // audio init once and restart the meter/clip relays against this new
        // flow for them (issue #416). Best-effort — it internally swallows its
        // own errors and is a no-op when nobody is connected.
        await reinitConnectedControllers(productionId);
        return;
      }

      // Wait before next poll
      await new Promise<void>((resolve) => setTimeout(resolve, FLOW_POLL_INTERVAL_MS));
    }

    // Timeout reached
    throw new Error(`Strom flow ${stromFlowId} did not reach 'playing' state within ${FLOW_POLL_TIMEOUT_MS}ms`);
  } catch (err) {
    if (signal.aborted) {
      // Deactivate called during activation — cleanup already handled by deactivate handler,
      // except this run's TAMS capture PAT key, which only this run knows about.
      if (stromFlowId) stopTamsCaptureTracking(productionId, stromFlowId);
      if (stromFlowId) stopAudioMapTracking(productionId, stromFlowId);
      if (tamsCredentialKey) {
        const stromToken = await getStromToken(config.stromToken).catch(() => undefined);
        await discardDyingFlowTamsKey(new StromClient({ baseUrl: config.stromUrl, token: stromToken }));
      }
      return;
    }

    log.error({ err, productionId, stromFlowId }, 'Activation flow failed — resetting to inactive');

    // Force-stop the meter and clip relays bound to the failed flow (issue
    // #435). Unlike the abort path above, nothing else cleans these up on a
    // genuine failure (poll timeout, Strom error, failed final doc write), so
    // without this they stay bound to the dead flow and the next successful
    // activation never moves them.
    forceStopRelaysForDyingFlow();
    await stopLiveRecordingUpload(productionId);
    if (stromFlowId) stopTamsCaptureTracking(productionId, stromFlowId);
    if (stromFlowId) stopAudioMapTracking(productionId, stromFlowId);

    // Best-effort flow cleanup
    if (stromFlowId) {
      const stromToken = await getStromToken(config.stromToken).catch((err) => { log.error({ errMsg: err instanceof Error ? err.message : String(err) }, "SAT exchange failed — proceeding without auth"); return undefined; });
      const strom = new StromClient({ baseUrl: config.stromUrl, token: stromToken });
      await deactivateStromFlow(stromFlowId, strom).catch(() => undefined);
      await discardDyingFlowTamsKey(strom);
    }

    // Settle any shared-GPU time accrued if the flow was briefly 'playing'
    // before the activation failed (issue #500), then clear the accrual start.
    // Re-read so the freshest activatedAt/gpuHours are settled; a no-op when the
    // flow never reached 'playing' (activatedAt was never set) or metering is off.
    const stopDoc = await getDb().get(productionId).catch(() => undefined);
    const settledGpuHours = stopDoc ? settleOnStop(stopDoc) : undefined;
    // The flow may have reached PLAYING and taken a WHIP publisher before the
    // failure, but it was never tracked, so no untrack clears the production's
    // WHIP sources: clear them here (issue #440).
    clearProductionWhipIngest(productionId, stromFlowId, stopDoc?.sources);

    // Reset production to inactive, clearing all flow-related fields
    await updateProductionDoc(productionId, {
      status: 'inactive',
      activatedAt: undefined,
      ...(settledGpuHours ? { gpuHours: settledGpuHours } : {}),
      stromFlowId: undefined,
      mixerBlockId: undefined,
      multiviewGrid: undefined,
      whepEndpoint: undefined,
      pgmWhepEndpoint: undefined,
      whipEndpoints: undefined,
      activationWarnings: undefined,
      recorderBlockId: undefined,
      recorderType: undefined,
      recording: undefined,
      inputRecordings: undefined,
      tamsCaptureRun: undefined,
      outputBlocks: undefined,
      outputErrors: undefined,
    }).catch((resetErr) => {
      log.error({ resetErr, productionId }, 'Failed to reset production to inactive after activation failure');
    });

    notifyProductionDeactivated(productionId);
  } finally {
    // The live sessions (if started) hold their own subscriptions by now.
    recorderEventsHold?.release();
    // Only remove the entry if it still points to *this* run's controller.
    // A slow aborted run can otherwise finish after a newer activation has
    // registered its own controller and delete that entry, leaving the newer
    // run uncancellable — deactivate finds nothing to abort and the run writes
    // status 'active' over the deactivated doc (see #371).
    if (activationAbortControllers.get(productionId)?.signal === signal) {
      activationAbortControllers.delete(productionId);
    }
  }
}

// ---------------------------------------------------------------------------
// Zod schemas
// ---------------------------------------------------------------------------

const ProductionInput = z.object({
  name: z.string().min(1).max(256),
});

// Format-specific allowlists for production `values` that are forwarded verbatim
// to Strom block properties by flow-generator.ts. Validated here so malformed
// values are rejected with a 400 (via the global ZodError handler) rather than
// being injected into Strom flow properties (issue #88).
//
// - resolution keys (pgm_resolution, multiview_resolution, viewer_resolution) → e.g. "1280x720"
//   (`viewer_resolution` also allows "" to clear an override back to the default cap)
// - framerate keys  (pgm_framerate, multiview_framerate)   → e.g. "30" or "30000/1001"
//   (fractions must allow NTSC-style rates like 30000/1001, so up to 6 digits/side)
// - clock → forwarded as the flow-level `clock_type` property; fixed set only.
// - pgm_codec / pgm_quality_preset → forwarded to `Enc PGM` (`""` resets to default).
// - multiview_layout → `standard` | `large` (OL-121); `""` resets to the default.
const RESOLUTION_RE = /^\d{3,5}x\d{3,5}$/;
const FRAMERATE_RE = /^\d{1,6}\/\d{1,6}$|^\d{1,3}$/;
const CLOCK_TYPES = new Set(['ntp', 'gst', 'system']);
const PGM_CODEC_SET = new Set<string>(PGM_CODECS);
const PGM_QUALITY_PRESET_SET = new Set<string>(PGM_QUALITY_PRESETS);
const MULTIVIEW_LAYOUT_SET = new Set<string>(MULTIVIEW_LAYOUTS);

const RESOLUTION_VALUE_KEYS = ['pgm_resolution', 'multiview_resolution', 'viewer_resolution'] as const;
const FRAMERATE_VALUE_KEYS = ['pgm_framerate', 'multiview_framerate'] as const;

const ProductionValues = z
  .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
  .superRefine((values, ctx) => {
    for (const key of RESOLUTION_VALUE_KEYS) {
      const v = values[key];
      if (typeof v === 'string' && !(key === 'viewer_resolution' && v === '') && !RESOLUTION_RE.test(v)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `${key} must match <width>x<height> (e.g. "1280x720")`,
        });
      }
    }
    for (const key of FRAMERATE_VALUE_KEYS) {
      const v = values[key];
      if (typeof v === 'string' && !FRAMERATE_RE.test(v)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `${key} must be an integer or fraction (e.g. "30" or "30000/1001")`,
        });
      }
    }
    const clock = values['clock'];
    if (typeof clock === 'string' && clock !== '' && !CLOCK_TYPES.has(clock)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['clock'],
        message: `clock must be one of: ${[...CLOCK_TYPES].join(', ')}`,
      });
    }
    const pgmCodec = values['pgm_codec'];
    if (
      pgmCodec !== undefined &&
      (typeof pgmCodec !== 'string' || (pgmCodec !== '' && !PGM_CODEC_SET.has(pgmCodec)))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['pgm_codec'],
        message: `pgm_codec must be one of: ${PGM_CODECS.join(', ')}`,
      });
    }
    const pgmQualityPreset = values['pgm_quality_preset'];
    if (
      pgmQualityPreset !== undefined &&
      (typeof pgmQualityPreset !== 'string' ||
        (pgmQualityPreset !== '' && !PGM_QUALITY_PRESET_SET.has(pgmQualityPreset)))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['pgm_quality_preset'],
        message: `pgm_quality_preset must be one of: ${PGM_QUALITY_PRESETS.join(', ')}`,
      });
    }
    const multiviewLayout = values['multiview_layout'];
    if (
      multiviewLayout !== undefined &&
      (typeof multiviewLayout !== 'string' || (multiviewLayout !== '' && !MULTIVIEW_LAYOUT_SET.has(multiviewLayout)))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['multiview_layout'],
        message: `multiview_layout must be one of: ${MULTIVIEW_LAYOUTS.join(', ')}`,
      });
    }
  });

const ProductionPatch = z.object({
  name: z.string().min(1).max(256).optional(),
  values: ProductionValues.optional(),
  airTime: z.string().datetime().nullable().optional(),
});

// mixerInput must match the Strom pad naming convention (e.g. "video_in_0", "video_in_15")
const mixerInputSchema = z.string().regex(/^video_in_\d{1,2}$/, 'mixerInput must match video_in_N format').max(20);

// dskInput must match the Strom DSK pad naming convention (e.g. "dsk_in_0"). It is
// forwarded verbatim into a Strom flow link `to` field by flow-generator.ts
// (`${mixerBlockId}:${assignment.dskInput}`), so an unvalidated value containing a
// `:` or other unexpected characters corrupts the flow topology (issue #61). Mirror
// the mixerInput allowlist so only well-formed pad names reach the Strom pipeline.
const dskInputSchema = z.string().regex(/^dsk_in_\d+$/, 'dskInput must match dsk_in_N format').max(20);

/**
 * Declares a source assignment as a guest slot (issue #381 item 1): a return
 * feed (program-minus by default) reserved for a guest and built into the flow
 * as a per-guest return bus at activation (`assignReturnBuses`,
 * `src/lib/flow-generator.ts`). Present ⇒ the input is a guest slot invites can
 * target; absent ⇒ an ordinary source assignment. v1 accepts `lowLatency: false`
 * only (the fast/low-latency return is a post-v1 feature).
 */
const ReturnFeedInput = z
  .object({
    synced: z.enum(['program', 'program-minus']).default('program-minus'),
    lowLatency: z.literal(false).optional(),
  })
  .optional();

/**
 * Record an input to its own files (OL-32, spec iso-input-recording.md §2.1).
 * `passthrough` is reserved: parsed so it can be refused with its own reason.
 */
const RecordModeInput = z.enum(['off', 'transcode', 'passthrough']);

const SourceAssignmentInput = z.object({
  sourceId: z.string().min(1).max(128),
  mixerInput: mixerInputSchema,
  returnFeed: ReturnFeedInput,
  /**
   * Opt-in commentator preview (`docs/specs/guest-calling-intercom.md`
   * §"Commentator preview"): an undelayed WHEP output of this source, before
   * its time offsets, built at activation. SRT, EFP and clip sources only —
   * any other source kind is rejected with 400.
   */
  commentatorPreview: z.boolean().optional(),
  record: RecordModeInput.optional(),
});

/**
 * OL-82 spec §3.5: a source assignment no longer takes the OL-81 TAMS capture
 * flag. A body that still sends it is refused (rather than silently stripped by
 * zod) so a stale Studio fails visibly. Checked on the raw body.
 */
export const SOURCE_CAPTURE_REMOVED_ERROR =
  "capture was removed; choose sources in the tams output assignment's feeds";

const RecordInput = z.object({ record: RecordModeInput });

type RecordRefusal = { status: 400 | 409 | 503; error: string; reason?: string };

const RECORD_MODE_UNSUPPORTED: RecordRefusal = {
  status: 400,
  reason: 'record-mode-unsupported',
  error: 'record "passthrough" is not supported yet; use "transcode"',
};

/**
 * Whether `record: 'transcode'` may be set on an assignment of `sourceId` at
 * `mixerInput` (spec §2.2, §2.3): the source must be WHIP, SRT or EFP (Q6) and
 * the production must stay within `RECORDING_MAX_INPUTS` recorded inputs (Q3).
 * Returns the refusal, or undefined when allowed. A source that does not exist
 * counts as unsupported.
 */
async function checkInputRecordable(
  production: ProductionDoc,
  sourceId: string,
  mixerInput: string,
): Promise<RecordRefusal | undefined> {
  let streamType: string | undefined = VIRTUAL_SOURCES[sourceId]?.streamType;
  if (streamType === undefined) {
    try {
      streamType = (await getSourcesDb().get(sourceId)).streamType;
    } catch (err) {
      if (!isDocNotFoundError(err)) return { status: 503, error: 'Database unavailable' };
    }
  }
  if (!isRecordableStreamType(streamType)) {
    return {
      status: 400,
      reason: 'record-source-unsupported',
      error: 'Only WHIP, SRT and EFP sources can be recorded to their own files',
    };
  }
  const others = recordedAssignments(production.sources).filter((s) => s.mixerInput !== mixerInput).length;
  if (others + 1 > config.recordingMaxInputs) {
    return {
      status: 409,
      reason: 'record-cap-reached',
      error: config.recordingMaxInputs === 0
        ? 'Input recording is turned off on this instance'
        : `At most ${config.recordingMaxInputs} inputs can be recorded per production`,
    };
  }
  return undefined;
}

function sendRecordRefusal(reply: FastifyReply, refusal: RecordRefusal): FastifyReply {
  return reply.status(refusal.status).send({
    error: refusal.error,
    statusCode: refusal.status,
    ...(refusal.reason ? { reason: refusal.reason } : {}),
  });
}

const GraphicAssignmentInput = z.object({
  graphicId: z.string().min(1),
  dskInput: dskInputSchema,
});

/**
 * `feeds` of a multi-feed output assignment (OL-82 spec §3.3), or the
 * program-only flag of a `recording` one (OL-86); an omitted field keeps (or
 * defaults).
 */
const OutputFeedsInput = z.object({
  program: z.boolean().optional(),
  sources: z.array(z.string().min(1).max(FEEDS_SOURCE_ID_MAX)).max(FEEDS_SOURCES_MAX).optional(),
});

const OutputAssignmentInput = z.object({
  outputId: z.string().min(1),
  feeds: OutputFeedsInput.optional(),
});

const OutputAssignmentPatchInput = z.object({
  feeds: OutputFeedsInput,
});

/** Why `feeds` is refused on an output type that takes none (OL-82 §3.3, OL-86). */
const FEEDS_NOT_VALID = 'feeds is only valid on a tams or recording output';
/** `feeds.sources` on a `recording` assignment (OL-86): the inputs it records are chosen per source. */
const RECORDING_FEEDS_SOURCES = "feeds.sources is not valid on a recording output: use the source's record setting to record an input";

/** A refusal decided on the freshly read doc inside `mutateProductionDoc`. */
class AssignmentRefusal extends Error {
  constructor(readonly statusCode: number, message: string, readonly reason?: string) {
    super(message);
    this.name = 'AssignmentRefusal';
  }
}

/**
 * Refuses a `tams` assignment whose `feeds.sources` would hold more sources
 * than `TAMS_MAX_INPUTS` (OL-89), the save-time twin of `record-cap-reached`.
 * Thrown inside `mutateProductionDoc`, so a refused write changes nothing.
 *
 * `stored` is the assignment's current list (empty on POST). A list over the
 * limit is refused only when it adds a source not already stored, so an
 * assignment stored above the limit (e.g. before OL-89, or the limit lowered
 * since) can still be re-sent unchanged or shrunk one source at a time. Such
 * assignments are still capped at activation (`tams-capture-skipped`
 * `capped`, src/lib/tams-flow.ts).
 */
function assertWithinTamsCap(sources: readonly string[], stored: readonly string[] = []): void {
  const max = config.tamsMaxInputs;
  if (sources.length <= max) return;
  const before = new Set(stored);
  if (sources.every((id) => before.has(id))) return;
  throw new AssignmentRefusal(
    409,
    max === 0
      ? 'Capturing inputs to TAMS is turned off on this instance'
      : `At most ${max} inputs can be captured to TAMS per production`,
    'tams-cap-reached',
  );
}

const VIRTUAL_WHEP_OUTPUT_ID = '__whep__';

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/**
 * An output's id and type, or null when it does not exist. `__whep__` is the
 * virtual WHEP output (no document). Other read errors are thrown.
 */
async function loadOutputType(outputId: string): Promise<Pick<OutputDoc, '_id' | 'outputType'> | null> {
  if (outputId === VIRTUAL_WHEP_OUTPUT_ID) return { _id: outputId, outputType: 'whep' };
  try {
    const od = await getOutputsDb().get(outputId);
    return { _id: od._id, outputType: od.outputType };
  } catch (err) {
    if (isDocNotFoundError(err)) return null;
    throw err;
  }
}

/** The response for a failed output-assignment write (refusal, gone, conflict, DB down). */
function sendAssignmentWriteError(reply: FastifyReply, log: FastifyBaseLogger, err: unknown, route: string) {
  if (err instanceof AssignmentRefusal) {
    return reply.status(err.statusCode).send({
      error: err.message,
      statusCode: err.statusCode,
      ...(err.reason ? { reason: err.reason } : {}),
    });
  }
  if (isDocNotFoundError(err)) return reply.status(404).send({ error: 'Production not found', statusCode: 404 });
  if (isConflict(err)) {
    return reply.status(409).send({ error: 'The production was changed concurrently; try again', statusCode: 409 });
  }
  log.warn({ err }, `${route} — DB write failed`);
  return reply.status(503).send({ error: 'Database unavailable', statusCode: 503 });
}

const productionsRoutes: FastifyPluginAsync = async (fastify) => {
  // List all productions
  fastify.get('/api/v1/productions', async (_req, reply) => {
    const db = getDb();
    let result: Awaited<ReturnType<typeof db.find>>;
    try {
      result = await db.find({ selector: { type: 'production' } });
    } catch (err) {
      fastify.log.warn({ err }, 'GET /api/v1/productions — DB query failed');
      return reply.status(503).send({ error: 'Database unavailable' });
    }
    const docs = (Array.isArray(result?.docs) ? (result.docs as ProductionDoc[]) : []).map((doc) => {
      if (doc.status !== 'active') return toProductionView(doc);
      const subscriberCount = getSubscriberCount(doc._id);
      const idleSinceAt = getIdleSince(doc._id);
      const idleExpiresAt = idleSinceAt !== undefined ? getIdleExpiresAt(idleSinceAt) : undefined;
      return { ...toProductionView(doc), subscriberCount, ...(idleExpiresAt !== undefined ? { idleExpiresAt } : {}) };
    });
    return reply.send(docs);
  });

  // Create a production
  fastify.post('/api/v1/productions', async (req, reply) => {
    const body = ProductionInput.parse(req.body);
    const now = new Date().toISOString();
    const doc: ProductionDoc = {
      _id: `prod-${randomUUID()}`,
      type: 'production',
      name: body.name,
      status: 'inactive',
      sources: [],
      pipeline: { stromConfig: null, status: 'stopped' },
      graphics: [],
      macros: [],
      tally: { pgm: null, pvw: null },
      createdAt: now,
      updatedAt: now,
    };
    const response = await getDb().insert(doc);
    return reply.status(201).send({ ...doc, _rev: response.rev });
  });

  // Get a production
  fastify.get<{ Params: { id: string } }>('/api/v1/productions/:id', async (req, reply) => {
    let doc: ProductionDoc;
    try {
      doc = await getDb().get(req.params.id);
    } catch {
      return reply.status(404).send({ error: 'Production not found', statusCode: 404 });
    }
    if (doc.status !== 'active' || !doc.stromFlowId || !doc.mixerBlockId) {
      return reply.send(toProductionView(doc));
    }
    try {
      const stromToken = await getStromToken(config.stromToken);
      const strom = new StromClient({ baseUrl: config.stromUrl, token: stromToken });
      const mixerState = await strom.mixer.getState(doc.stromFlowId, doc.mixerBlockId);
      // Strom returns input_resolutions indexed by the COMPACT mixer pad. The
      // client indexes by the stored mixerInput, so invert the pad compaction
      // (issue #463) and re-expand to a stored-pad-indexed array. Identity /
      // pass-through when no compaction map is present (older flows, or a
      // contiguous-from-0 production).
      const inputResolutions = expandToStoredPadIndex(mixerState.input_resolutions, doc.mixerInputMap);
      return reply.send({ ...toProductionView(doc), inputResolutions });
    } catch (err) {
      fastify.log.warn({ err }, 'GET /api/v1/productions/:id — failed to fetch input_resolutions from Strom');
      return reply.send(toProductionView(doc));
    }
  });

  // Update a production (name, templateId)
  fastify.patch<{ Params: { id: string } }>('/api/v1/productions/:id', async (req, reply) => {
    const body = ProductionPatch.parse(req.body);
    try {
      const doc = await getDb().get(req.params.id);
      const updated: ProductionDoc = {
        ...doc,
        ...(body.name !== undefined && { name: body.name }),
        ...(body.values !== undefined && { values: { ...(doc.values ?? {}), ...body.values } }),
        ...(body.airTime !== undefined && { airTime: body.airTime ?? undefined }),
        updatedAt: new Date().toISOString(),
      };
      const response = await getDb().insert(updated);
      return reply.send({ ...toProductionView(updated), _rev: response.rev });
    } catch {
      return reply.status(404).send({ error: 'Production not found', statusCode: 404 });
    }
  });

  // Delete a production
  fastify.delete<{ Params: { id: string } }>('/api/v1/productions/:id', async (req, reply) => {
    try {
      const doc = await getDb().get(req.params.id);

      // Cancel any in-progress activation loop
      const abortCtrl = activationAbortControllers.get(doc._id);
      if (abortCtrl) {
        abortCtrl.abort();
        activationAbortControllers.delete(doc._id);
      }

      // Its flow is being deleted: stop watching it (issue #697).
      untrackProductionFlow(doc._id);
      // Stop the live recording part upload with the production (issue #556).
      await stopLiveRecordingUpload(doc._id);
      // Stop listening for its TAMS capture events (OL-81 #648) and audio maps (#591).
      stopTamsCaptureTracking(doc._id);
      stopAudioMapTracking(doc._id);

      // Stop and delete the Strom flow if one is running; then delete every
      // Strom PAT key the production owns before the doc goes (spec
      // tams-capture.md §6 step 3) — parked segments are left to Strom.
      const hasTamsKeys = (doc.tamsCredentialKeys ?? []).length > 0;
      if (doc.stromFlowId || hasTamsKeys) {
        const stromToken = await getStromToken(config.stromToken).catch(() => undefined);
        const strom = new StromClient({ baseUrl: config.stromUrl, token: stromToken });
        if (doc.stromFlowId) await deactivateStromFlow(doc.stromFlowId, strom).catch(() => undefined);
        if (hasTamsKeys) await deleteAllTamsKeys(strom, doc._id, doc.tamsCredentialKeys);
      }

      // Preserve shared-GPU usage BEFORE destroying the doc (issue #500). A
      // production deleted right after a show is a normal, billable path, but
      // `gpuHours` lives only on this doc — so settle its final partial hour and
      // copy the buckets into a ledger record that survives the delete, keeping
      // `/api/v1/usage/gpu` + `/metrics` reporting them within the retention
      // window. Best-effort (never throws); a no-op when metering is off.
      await preserveGpuUsageOnDelete(doc, fastify.log);

      await getDb().destroy(doc._id, doc._rev!);
      return reply.status(204).send();
    } catch {
      return reply.status(404).send({ error: 'Production not found', statusCode: 404 });
    }
  });

  // Activate a production — immediately returns 'activating', then polls Strom
  // for flow state in a fire-and-forget async loop.
  fastify.post<{ Params: { id: string } }>(
    '/api/v1/productions/:id/activate',
    { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } },
    async (req, reply) => {
    try {
      const doc = await getDb().get(req.params.id);

      // Guard: reject if already active or activating
      if (doc.status === 'active' || doc.status === 'activating') {
        return reply.status(409).send({
          error: `Production is already '${doc.status}'`,
          statusCode: 409,
        });
      }

      // Guard (issue #523): a NEW production cannot start while the workspace
      // balance is zero or negative (metered instances only; fails open on a
      // lookup error). This is the only place the balance is consulted — a
      // running production is never stopped because of balance.
      const gate = await checkProductionStartAllowed(req.log);
      if (!gate.allowed) {
        return reply.status(402).send({ error: gate.message, statusCode: 402 });
      }

      // Guard: reject if any non-WHEP output is already active in another
      // production. A `tams` output is shared too: each production writes its
      // own flows (`tams_key` starts with the production id), so two may run
      // with the same one at once (OL-82 spec §3.3, OQ11).
      if (doc.outputAssignments && doc.outputAssignments.length > 0) {
        // findTrusted: literal selector written here, no request data (#257)
        const otherActiveProds = await getDb().findTrusted({
          selector: { type: 'production', status: { $in: ['active', 'activating'] } },
          fields: ['_id', 'name', 'outputAssignments'],
          limit: 200,
        });
        const activeOutputIds = new Set(
          otherActiveProds.docs.flatMap((p) =>
            ((p as unknown as ProductionDoc).outputAssignments ?? []).map((a) => a.outputId),
          ),
        );
        for (const assignment of doc.outputAssignments) {
          if (!activeOutputIds.has(assignment.outputId)) continue;
          let outputDoc: OutputDoc | undefined;
          try { outputDoc = await getOutputsDb().get(assignment.outputId); } catch { continue; }
          if (outputDoc.outputType === 'whep' || outputDoc.outputType === 'tams') continue;
          const conflictProd = otherActiveProds.docs.find((p) =>
            ((p as unknown as ProductionDoc).outputAssignments ?? []).some((a) => a.outputId === assignment.outputId),
          ) as unknown as ProductionDoc | undefined;
          return reply.status(409).send({
            error: `Output "${outputDoc.name}" is already active in production "${conflictProd?.name ?? 'another production'}"`,
            statusCode: 409,
          });
        }
      }

      // Resolve the public base URL for WHIP callback URLs BEFORE mutating any
      // state. Prefers the explicitly configured PUBLIC_BASE_URL; otherwise
      // derives it from trustProxy-aware request fields and validates the host
      // to prevent X-Forwarded-Host injection (#50). Throws UntrustedHostError
      // (→ 400) rather than persisting an attacker-controlled host into CouchDB.
      // Resolving here (before the 'activating' write) means a rejected host
      // does not leave the production stuck mid-activation.
      const publicBaseUrl = resolvePublicBaseUrl(req);

      // Transition to 'activating' immediately and respond; clear any deletion
      // warnings and any prior ended/auto-deactivated markers (cleared on next
      // activation, spec §Data Model).
      const activatingDoc: ProductionDoc = {
        ...doc,
        status: 'activating',
        deletionWarnings: undefined,
        activationWarnings: undefined,
        // OL-121: a stale grid never leaks into this run (deactivate clears it too).
        multiviewGrid: undefined,
        autoDeactivated: undefined,
        endedReason: undefined,
        endedError: undefined,
        updatedAt: new Date().toISOString(),
      };
      const insertResponse = await getDb().insert(activatingDoc);
      notifyProductionActivated(doc._id);
      emitProductionStatus(activatingDoc);

      // Set up AbortController so deactivate can cancel the polling loop
      const abortController = new AbortController();
      activationAbortControllers.set(doc._id, abortController);

      // Fire-and-forget — must never let a rejection escape to the global handler
      void runActivationFlow(doc._id, abortController.signal, fastify.log, publicBaseUrl).catch((err) => {
        fastify.log.error({ err, productionId: doc._id }, 'Unhandled error in runActivationFlow');
      });

      return reply.send({
        id: activatingDoc._id,
        name: activatingDoc.name,
        status: activatingDoc.status,
        stromFlowId: activatingDoc.stromFlowId,
        _rev: insertResponse.rev,
      });
    } catch (err) {
      // Untrusted / missing host for the WHIP callback URL is a client-input
      // problem (host-header injection attempt or misconfiguration), not a
      // server fault — surface it as a 400 rather than a generic 500.
      if (err instanceof UntrustedHostError) {
        return reply.status(400).send({ error: err.message, statusCode: 400 });
      }
      req.log.error({ err }, 'Activation failed');
      return reply.status(500).send({ error: 'Activation failed — check server logs', statusCode: 500 });
    }
  });

  // Deactivate a production — stops and deletes the Strom flow, cancels any
  // in-progress activation polling loop.
  //
  // Deactivate is idempotent: a request that arrives while another deactivate of
  // the same production is still running (the VOD upload alone can take tens of
  // seconds) joins that run and gets its result, instead of repeating the
  // teardown against the same stale revision and failing the final write.
  fastify.post<{ Params: { id: string } }>('/api/v1/productions/:id/deactivate', async (req, reply) => {
    try {
      return reply.send(await runDeactivation(req.params.id, req.log));
    } catch (err) {
      req.log.error({ err }, 'Deactivation failed');
      return reply.status(500).send({ error: 'Deactivation failed — check server logs', statusCode: 500 });
    }
  });

  // Assign a source to a mixer input
  fastify.post<{ Params: { id: string } }>('/api/v1/productions/:id/sources', async (req, reply) => {
    if (req.body !== null && typeof req.body === 'object' && Object.hasOwn(req.body, 'capture')) {
      return reply.status(400).send({ error: SOURCE_CAPTURE_REMOVED_ERROR });
    }
    const body = SourceAssignmentInput.parse(req.body);
    if (body.record === 'passthrough') return sendRecordRefusal(reply, RECORD_MODE_UNSUPPORTED);
    const assignment: ProductionSourceAssignment = {
      sourceId: body.sourceId,
      mixerInput: body.mixerInput,
      // A returnFeed makes this a guest slot (#381 item 1). Normalise lowLatency
      // to false — v1 builds only the synced (picture-switch) return.
      ...(body.returnFeed
        ? { returnFeed: { synced: body.returnFeed.synced, lowLatency: false as const } }
        : {}),
      ...(body.commentatorPreview ? { commentatorPreview: true } : {}),
      // Replace semantics, like returnFeed: absent (or 'off') turns recording
      // off for this input. 'off' is stored as absent (OL-32, spec §2.1).
      ...(body.record === 'transcode' ? { record: 'transcode' as const } : {}),
    };
    // A commentator preview taps the source's raw input block, which only SRT,
    // EFP and clip inputs have (PREVIEW_STREAM_TYPES) — reject it on any other
    // source kind (WHIP guest slots, HTML, test patterns) rather than silently
    // building nothing at activation.
    if (body.commentatorPreview) {
      let streamType: string | undefined = VIRTUAL_SOURCES[body.sourceId]?.streamType;
      if (!streamType) {
        try {
          streamType = (await getSourcesDb().get(body.sourceId)).streamType;
        } catch (err) {
          if (!isDocNotFoundError(err)) {
            return reply.status(503).send({ error: 'Database unavailable', statusCode: 503 });
          }
        }
      }
      if (!streamType || !PREVIEW_STREAM_TYPES.has(streamType)) {
        return reply.status(400).send({
          error: 'commentatorPreview is only supported on SRT, EFP and clip sources',
          statusCode: 400,
        });
      }
    }
    for (let attempt = 0; attempt < MAX_DB_WRITE_RETRIES; attempt++) {
      try {
        const doc = await getDb().get(req.params.id);
        // The running flow keeps the inputs it was built with, while channel
        // numbering follows the stored assignments. Re-posting the same source
        // on the same input is not a change. Checked on the doc this write is
        // based on, so a concurrent activation conflicts and is seen on retry.
        if (isLive(doc) && !doc.sources.some((s) => s.mixerInput === body.mixerInput && s.sourceId === body.sourceId)) {
          return reply.status(409).send({ error: LIVE_ASSIGNMENT_ERROR, statusCode: 409 });
        }
        if (assignment.record === 'transcode') {
          const refusal = await checkInputRecordable(doc, assignment.sourceId, assignment.mixerInput);
          if (refusal) return sendRecordRefusal(reply, refusal);
        }
        // Replace existing assignment for the same mixerInput, or add new
        const existing = doc.sources.findIndex((s) => s.mixerInput === body.mixerInput);
        const unsorted = existing !== -1
          ? doc.sources.map((s, i) => (i === existing ? assignment : s))
          : [...doc.sources, assignment];
        const sources = [...unsorted].sort((a, b) => a.mixerInput.localeCompare(b.mixerInput));
        // The replaced source leaves every `feeds.sources` in this same write
        // when it is on no other pad; the new one starts unticked (OL-82 spec §3.3).
        const updated: ProductionDoc = { ...withSourcesPruned(doc, sources), updatedAt: new Date().toISOString() };
        const response = await getDb().insert(updated);
        return reply.status(201).send({ ...assignment, _rev: response.rev });
      } catch (err) {
        if (err instanceof Error && 'statusCode' in err && (err as { statusCode?: number }).statusCode === 409) {
          if (attempt < MAX_DB_WRITE_RETRIES - 1) continue;
        }
        return reply.status(404).send({ error: 'Production not found', statusCode: 404 });
      }
    }
  });

  // Remove a source assignment by mixerInput
  fastify.delete<{ Params: { id: string; mixerInput: string } }>(
    '/api/v1/productions/:id/sources/:mixerInput',
    async (req, reply) => {
      const mixerInputParsed = mixerInputSchema.safeParse(req.params.mixerInput);
      if (!mixerInputParsed.success) {
        return reply.status(400).send({ error: 'Invalid mixerInput format', statusCode: 400 });
      }
      for (let attempt = 0; attempt < MAX_DB_WRITE_RETRIES; attempt++) {
        try {
          const doc = await getDb().get(req.params.id);
          const exists = doc.sources.some((s) => s.mixerInput === req.params.mixerInput);
          if (!exists) return reply.status(404).send({ error: 'Source assignment not found', statusCode: 404 });
          if (isLive(doc)) return reply.status(409).send({ error: LIVE_ASSIGNMENT_ERROR, statusCode: 409 });
          // A source on no other pad leaves every `feeds.sources` in this same
          // write (OL-82 spec §3.3).
          const updated: ProductionDoc = {
            ...withSourcesPruned(doc, doc.sources.filter((s) => s.mixerInput !== req.params.mixerInput)),
            updatedAt: new Date().toISOString(),
          };
          await getDb().insert(updated);
          return reply.status(204).send();
        } catch (err) {
          if (err instanceof Error && 'statusCode' in err && (err as { statusCode?: number }).statusCode === 409) {
            if (attempt < MAX_DB_WRITE_RETRIES - 1) continue;
          }
          return reply.status(404).send({ error: 'Production not found', statusCode: 404 });
        }
      }
    }
  );

  // Turn recording of one input on or off without touching the rest of its
  // assignment (OL-32, spec iso-input-recording.md §2.3). Read at activation:
  // a running production keeps recording what it was activated with.
  fastify.put<{ Params: { id: string; mixerInput: string } }>(
    '/api/v1/productions/:id/sources/:mixerInput/record',
    async (req, reply) => {
      const mixerInputParsed = mixerInputSchema.safeParse(req.params.mixerInput);
      if (!mixerInputParsed.success) {
        return reply.status(400).send({ error: 'Invalid mixerInput format', statusCode: 400 });
      }
      const mixerInput = mixerInputParsed.data;
      const body = RecordInput.parse(req.body);
      if (body.record === 'passthrough') return sendRecordRefusal(reply, RECORD_MODE_UNSUPPORTED);
      for (let attempt = 0; attempt < MAX_DB_WRITE_RETRIES; attempt++) {
        let doc: ProductionDoc;
        try {
          doc = await getDb().get(req.params.id);
        } catch (err) {
          if (isDocNotFoundError(err)) return reply.status(404).send({ error: 'Production not found', statusCode: 404 });
          req.log.warn({ err }, 'PUT /sources/:mixerInput/record — DB read failed');
          return reply.status(503).send({ error: 'Database unavailable', statusCode: 503 });
        }
        const current = doc.sources.find((s) => s.mixerInput === mixerInput);
        if (!current) return reply.status(404).send({ error: 'Source assignment not found', statusCode: 404 });
        if (body.record === 'transcode') {
          const refusal = await checkInputRecordable(doc, current.sourceId, mixerInput);
          if (refusal) return sendRecordRefusal(reply, refusal);
        }
        const { record: _previous, ...rest } = current;
        const updatedAssignment: ProductionSourceAssignment = body.record === 'transcode' ? { ...rest, record: 'transcode' } : rest;
        const updated: ProductionDoc = {
          ...doc,
          sources: doc.sources.map((s) => (s.mixerInput === mixerInput ? updatedAssignment : s)),
          updatedAt: new Date().toISOString(),
        };
        let rev: string;
        try {
          rev = (await getDb().insert(updated)).rev;
        } catch (err) {
          if (isConflict(err) && attempt < MAX_DB_WRITE_RETRIES - 1) continue;
          req.log.warn({ err }, 'PUT /sources/:mixerInput/record — DB write failed');
          return reply.status(503).send({ error: 'Database unavailable', statusCode: 503 });
        }
        const recordingOutputAssigned = !!(await firstRecordingOutput(doc, req.log));
        return reply.send({
          mixerInput,
          sourceId: current.sourceId,
          record: body.record,
          appliesFrom: 'next-activation',
          currentlyRecording: doc.status === 'active' && (doc.inputRecordings ?? []).some((r) => r.mixerInput === mixerInput),
          recordingOutputAssigned,
          _rev: rev,
        });
      }
      return reply.status(503).send({ error: 'Database unavailable', statusCode: 503 });
    },
  );

  // Assign a graphic to a DSK pad. Written through `mutateProductionDoc` so a
  // concurrent write to the same production (e.g. a source change saved right
  // before) is re-read and retried on 409 instead of failing the DSK write (#761).
  fastify.post<{ Params: { id: string } }>('/api/v1/productions/:id/graphics', async (req, reply) => {
    const body = GraphicAssignmentInput.parse(req.body);
    const assignment: ProductionGraphicAssignment = { graphicId: body.graphicId, dskInput: body.dskInput };
    try {
      const written = await mutateProductionDoc(req.params.id, (doc) => {
        const current = doc.graphicAssignments ?? [];
        const existing = current.findIndex((g) => g.dskInput === body.dskInput);
        const graphicAssignments = existing !== -1
          ? current.map((g, i) => (i === existing ? assignment : g))
          : [...current, assignment];
        return { ...doc, graphicAssignments };
      });
      return reply.status(201).send({ ...assignment, _rev: written?.rev });
    } catch (err) {
      return sendAssignmentWriteError(reply, req.log, err, 'POST /productions/:id/graphics');
    }
  });

  // Remove a graphic assignment by DSK pad (retry-on-409 as above, #761)
  fastify.delete<{ Params: { id: string; dskInput: string } }>(
    '/api/v1/productions/:id/graphics/:dskInput',
    async (req, reply) => {
      const dskInputParsed = dskInputSchema.safeParse(req.params.dskInput);
      if (!dskInputParsed.success) {
        return reply.status(400).send({ error: 'Invalid dskInput format', statusCode: 400 });
      }
      const dskInput = dskInputParsed.data;
      try {
        await mutateProductionDoc(req.params.id, (doc) => {
          const current = doc.graphicAssignments ?? [];
          if (!current.some((g) => g.dskInput === dskInput)) {
            throw new AssignmentRefusal(404, 'Graphic assignment not found');
          }
          return { ...doc, graphicAssignments: current.filter((g) => g.dskInput !== dskInput) };
        });
        return reply.status(204).send();
      } catch (err) {
        return sendAssignmentWriteError(reply, req.log, err, 'DELETE /productions/:id/graphics/:dskInput');
      }
    }
  );

  // Assign an output to a production. A multi-feed output (`tams`) carries
  // `feeds`, stored with the defaults filled in; at most one `tams` output per
  // production (OL-82 spec §3.3). A `recording` output takes `feeds.program`
  // only (OL-86), stored only when false: absent = program recorded.
  fastify.post<{ Params: { id: string } }>('/api/v1/productions/:id/outputs', async (req, reply) => {
    const body = OutputAssignmentInput.parse(req.body);
    let doc: ProductionDoc;
    try {
      doc = await getDb().get(req.params.id);
    } catch (err) {
      if (isDocNotFoundError(err)) return reply.status(404).send({ error: 'Production not found', statusCode: 404 });
      req.log.warn({ err }, 'POST /productions/:id/outputs — DB read failed');
      return reply.status(503).send({ error: 'Database unavailable', statusCode: 503 });
    }
    // The output, and the type of every output already assigned (for the one-tams check).
    let output: Pick<OutputDoc, '_id' | 'outputType'>;
    const assignedTypes = new Map<string, OutputDoc['outputType']>();
    try {
      const loaded = await loadOutputType(body.outputId);
      if (!loaded) return reply.status(400).send({ error: 'Output not found', statusCode: 400 });
      output = loaded;
      for (const a of doc.outputAssignments ?? []) {
        const t = await loadOutputType(a.outputId);
        if (t) assignedTypes.set(a.outputId, t.outputType);
      }
    } catch (err) {
      req.log.warn({ err }, 'POST /productions/:id/outputs — output read failed');
      return reply.status(503).send({ error: 'Database unavailable', statusCode: 503 });
    }
    const multiFeed = MULTI_FEED_OUTPUT_TYPES.has(output.outputType);
    const programFlag = PROGRAM_FLAG_OUTPUT_TYPES.has(output.outputType);
    try {
      const written = await mutateProductionDoc(req.params.id, (fresh) => {
        const current = fresh.outputAssignments ?? [];
        if (current.some((o) => o.outputId === body.outputId)) {
          throw new AssignmentRefusal(409, 'Output already assigned');
        }
        if (body.feeds !== undefined && !multiFeed && !programFlag) {
          throw new AssignmentRefusal(400, FEEDS_NOT_VALID);
        }
        if (programFlag && body.feeds?.sources !== undefined) {
          throw new AssignmentRefusal(400, RECORDING_FEEDS_SOURCES);
        }
        // By output type, not by whether an assignment carries `feeds`: a
        // recording's program flag is `feeds` too (OL-86).
        if (output.outputType === 'tams' && current.some((o) => assignedTypes.get(o.outputId) === 'tams')) {
          throw new AssignmentRefusal(409, 'Only one TAMS output can be assigned to a production');
        }
        const assignment: ProductionOutputAssignment = { outputId: body.outputId };
        if (multiFeed) {
          const feeds = mergeFeeds(undefined, body.feeds);
          const unknown = firstUnassignedFeedSource(feeds, fresh.sources);
          if (unknown !== null) throw new AssignmentRefusal(400, `feeds.sources: ${unknown} is not assigned to this production`);
          if (output.outputType === 'tams') assertWithinTamsCap(feeds.sources);
          assignment.feeds = feeds;
        } else if (programFlag) {
          const feeds = storedProgramFeeds(body.feeds?.program ?? true);
          if (feeds) assignment.feeds = feeds;
        }
        return { ...fresh, outputAssignments: [...current, assignment] };
      });
      const stored = written?.doc.outputAssignments?.find((o) => o.outputId === body.outputId);
      return reply.status(201).send({
        outputId: body.outputId,
        ...(multiFeed && stored?.feeds ? { feeds: stored.feeds } : {}),
        // The effective flag, so a client need not know that "absent" means on.
        ...(programFlag ? { feeds: { program: recordsProgram(stored) } } : {}),
        _rev: written?.rev,
      });
    } catch (err) {
      return sendAssignmentWriteError(reply, req.log, err, 'POST /productions/:id/outputs');
    }
  });

  // Change the feeds of a multi-feed output assignment (OL-82 spec §3.3), or
  // the program flag of a recording one (OL-86). Read at activation: a change
  // made while the production is on air applies from the next one.
  fastify.patch<{ Params: { id: string; outputId: string } }>(
    '/api/v1/productions/:id/outputs/:outputId',
    async (req, reply) => {
      const body = OutputAssignmentPatchInput.parse(req.body);
      let doc: ProductionDoc;
      try {
        doc = await getDb().get(req.params.id);
      } catch (err) {
        if (isDocNotFoundError(err)) return reply.status(404).send({ error: 'Production not found', statusCode: 404 });
        req.log.warn({ err }, 'PATCH /productions/:id/outputs/:outputId — DB read failed');
        return reply.status(503).send({ error: 'Database unavailable', statusCode: 503 });
      }
      if (!(doc.outputAssignments ?? []).some((o) => o.outputId === req.params.outputId)) {
        return reply.status(404).send({ error: 'Output assignment not found', statusCode: 404 });
      }
      let output: Pick<OutputDoc, '_id' | 'outputType'> | null;
      try {
        output = await loadOutputType(req.params.outputId);
      } catch (err) {
        req.log.warn({ err }, 'PATCH /productions/:id/outputs/:outputId — output read failed');
        return reply.status(503).send({ error: 'Database unavailable', statusCode: 503 });
      }
      const programFlag = !!output && PROGRAM_FLAG_OUTPUT_TYPES.has(output.outputType);
      if (!output || (!MULTI_FEED_OUTPUT_TYPES.has(output.outputType) && !programFlag)) {
        return reply.status(400).send({ error: FEEDS_NOT_VALID, statusCode: 400 });
      }
      if (programFlag && body.feeds.sources !== undefined) {
        return reply.status(400).send({ error: RECORDING_FEEDS_SOURCES, statusCode: 400 });
      }
      try {
        const written = await mutateProductionDoc(req.params.id, (fresh) => {
          const current = fresh.outputAssignments ?? [];
          const existing = current.find((o) => o.outputId === req.params.outputId);
          if (!existing) throw new AssignmentRefusal(404, 'Output assignment not found');
          if (programFlag) {
            // Stored only when program is off; on removes the key (OL-86).
            const feeds = storedProgramFeeds(body.feeds.program ?? recordsProgram(existing));
            const { feeds: _old, ...rest } = existing;
            const next: ProductionOutputAssignment = feeds ? { ...rest, feeds } : rest;
            return {
              ...fresh,
              outputAssignments: current.map((o) => (o.outputId === req.params.outputId ? next : o)),
            };
          }
          const feeds = mergeFeeds(existing.feeds, body.feeds);
          const unknown = firstUnassignedFeedSource(feeds, fresh.sources);
          if (unknown !== null) throw new AssignmentRefusal(400, `feeds.sources: ${unknown} is not assigned to this production`);
          // Only when the body sets sources, and only a list that adds a source
          // not already stored: an assignment stored above the limit (e.g.
          // before OL-89, or the limit lowered since) can still change
          // `program`, be re-sent or shrink; activation caps it as before.
          if (output.outputType === 'tams' && body.feeds.sources !== undefined) {
            assertWithinTamsCap(feeds.sources, isOutputFeeds(existing.feeds) ? existing.feeds.sources : []);
          }
          return {
            ...fresh,
            outputAssignments: current.map((o) => (o.outputId === req.params.outputId ? { ...o, feeds } : o)),
          };
        });
        const stored = written?.doc;
        const assignment = stored?.outputAssignments?.find((o) => o.outputId === req.params.outputId);
        const feeds = programFlag ? { program: recordsProgram(assignment) } : assignment?.feeds;
        const live = (stored ?? doc).status === 'active' || (stored ?? doc).status === 'activating';
        return reply.send({
          outputId: req.params.outputId,
          feeds,
          appliesFrom: live ? 'next-activation' : 'now',
        });
      } catch (err) {
        return sendAssignmentWriteError(reply, req.log, err, 'PATCH /productions/:id/outputs/:outputId');
      }
    },
  );

  // Remove an output assignment
  fastify.delete<{ Params: { id: string; outputId: string } }>(
    '/api/v1/productions/:id/outputs/:outputId',
    async (req, reply) => {
      try {
        const doc = await getDb().get(req.params.id);
        const exists = (doc.outputAssignments ?? []).some((o) => o.outputId === req.params.outputId);
        if (!exists) return reply.status(404).send({ error: 'Output assignment not found', statusCode: 404 });
        const updated: ProductionDoc = {
          ...doc,
          outputAssignments: (doc.outputAssignments ?? []).filter((o) => o.outputId !== req.params.outputId),
          updatedAt: new Date().toISOString(),
        };
        await getDb().insert(updated);
        return reply.status(204).send();
      } catch {
        return reply.status(404).send({ error: 'Production not found', statusCode: 404 });
      }
    }
  );
  // Connected controller count for a production (used by the companion module
  // to show a "peers connected" indicator on the landing page). `count` is
  // operators only; watch-only connections are reported separately.
  fastify.get<{ Params: { id: string } }>(
    '/api/v1/productions/:id/controllers',
    async (req, reply) => {
      return reply.send({ count: getSubscriberCount(req.params.id), watchers: getWatcherCount(req.params.id) });
    }
  );
};

export { activationAbortControllers };
export default productionsRoutes;
