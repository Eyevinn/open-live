/**
 * Background recording upload after deactivate (OL-96, issue #690).
 *
 * Deactivate stops the Strom flow, snapshots the recorder files it leaves
 * under `recordings/<productionId>/` (and each `<mixerInput>/` directory),
 * persists that snapshot as a `recording-upload-job` doc and ends the
 * production. This module then uploads the snapshot in the background and
 * records the outcome as `ProductionDoc.lastRecordingUpload`.
 *
 * Safety (the decision on the #366 `_rev` guard): ending the production
 * changes its doc, so the job cannot use "the doc changed" as "live again".
 * Instead it only ever touches the files of its own snapshot, each deleted from
 * Strom right after its own upload and `RecordingDoc` upsert succeeded. A
 * reactivated flow writes new session stems, which are never in a snapshot.
 * The snapshot files are claimed in memory (`recording-file-claims.ts`) so the
 * new activation's live part upload and the next deactivate's snapshot skip
 * them. A directory is removed only when the production is not
 * `activating`/`active`.
 *
 * Restart survival: the job doc holds everything a run needs except secrets
 * (the storage target is resolved again from `connectionId`). Progress is
 * written after every file. At startup every pending job is resumed; files
 * already gone from Strom count as done. A job is run at most
 * {@link RECORDING_UPLOAD_JOB_MAX_ATTEMPTS} times across restarts, then it
 * finishes with its remaining files recorded as failed (they stay on Strom for
 * the next deactivate's sweep).
 */
import { config } from '../config.js';
import { getDb, getRecordingUploadJobsDb, getRecordingsDb } from '../db/index.js';
import type {
  ProductionDoc, RecorderType, RecordingUploadJobDir, RecordingUploadJobDoc, RecordingUploadJobSession,
  RecordingUploadProgress, RecordingUploadSummary, ActiveInputRecording,
} from '../db/types.js';
import { inputRecordingFields } from '../lib/input-recording-metadata.js';
import { parsePartName, resolvePartTimings, type KnownPartStart, type PartOpenTime } from '../lib/recording-parts.js';
import { upsertRecordingDoc } from '../lib/recording-registry.js';
import { resolveRecordingUploadTarget } from '../lib/recording-upload-target.js';
import { S3AuthError, uploadRecordingFile, type MinioTarget, type UploadedSegment } from '../lib/recording-uploader.js';
import { StromClient } from '../lib/strom.js';
import { getStromToken } from '../lib/strom-token.js';
import { claimRecordingFiles, releaseRecordingFiles } from './recording-file-claims.js';
import { listParts, type LiveRecordingSession } from './live-recording-upload.js';
import { broadcast } from './tally.service.js';

/** Runs of one job, across restarts, before its remaining files are given up on. */
export const RECORDING_UPLOAD_JOB_MAX_ATTEMPTS = 3;
const MAX_WRITE_RETRIES = 5;

interface Log {
  info(obj: unknown, msg: string): void;
  warn(obj: unknown, msg: string): void;
  error(obj: unknown, msg: string): void;
}

/** A queued job: call `start()` once the production doc has been written. */
export interface RecordingUploadJob {
  readonly id: string;
  start(): void;
}

interface RunningJob {
  doc: RecordingUploadJobDoc;
  /** False when the job doc could not be written: the job still runs, but a restart loses it. */
  persisted: boolean;
  /** Resolves once the stopped live part upload's running passes have finished (#556). */
  liveSettled?: Promise<LiveRecordingSession | undefined>;
  log: Log;
  run?: Promise<void>;
}

const jobs = new Map<string, RunningJob>();

export function recordingUploadJobId(productionId: string, activationId: string): string {
  return `recupload:${productionId}:${activationId}`;
}

/** A live session's timing state, as the job doc stores it. */
export function serialiseSession(session: LiveRecordingSession | undefined): RecordingUploadJobSession | undefined {
  if (!session) return undefined;
  return {
    ...(session.stem !== undefined ? { stem: session.stem } : {}),
    openedAt: [...session.openedAt.entries()].map(([k, v]) => [k, { ...v }]),
    known: [...session.known.entries()].map(([k, v]) => [k, { ...v }]),
  };
}

function allFiles(doc: RecordingUploadJobDoc): string[] {
  return doc.dirs.flatMap((d) => d.files.map((f) => f.path));
}

function pendingFiles(doc: RecordingUploadJobDoc): string[] {
  const done = new Set(doc.progress.done);
  return allFiles(doc).filter((p) => !done.has(p));
}

/** `recordingUpload` for a production: its oldest running job, if any (API read model). */
export function recordingUploadProgress(productionId: string): RecordingUploadProgress | undefined {
  let oldest: RecordingUploadJobDoc | undefined;
  for (const job of jobs.values()) {
    if (job.doc.productionId !== productionId) continue;
    if (!oldest || job.doc.createdAt < oldest.createdAt) oldest = job.doc;
  }
  return oldest ? progressOf(oldest) : undefined;
}

function progressOf(doc: RecordingUploadJobDoc): RecordingUploadProgress {
  return {
    state: 'uploading',
    activationId: doc.activationId,
    startedAt: doc.createdAt,
    total: allFiles(doc).length,
    uploaded: doc.progress.uploaded,
    failed: doc.progress.failed.length,
  };
}

/**
 * Persists and registers the upload job of a deactivated activation and claims
 * its files. Call before the production is written as ended; start the job
 * with `start()` afterwards. Never throws: when the job doc cannot be written,
 * the job still runs, only not restart-safe.
 */
export async function createRecordingUploadJob(args: {
  doc: Pick<ProductionDoc, '_id' | 'recording' | 'updatedAt' | 'inputRecordings'>;
  activationId: string;
  recorderType: RecorderType;
  outputId?: string;
  connectionId?: string;
  dirs: RecordingUploadJobDir[];
  /** Directories that could not be listed for the snapshot. */
  failed?: RecordingUploadSummary['failed'];
  snapshotError?: string;
  liveSettled?: Promise<LiveRecordingSession | undefined>;
  log: Log;
}): Promise<RecordingUploadJob> {
  const { doc, log } = args;
  const now = new Date().toISOString();
  // One job per activation; a repeated deactivate of the same flow (its first
  // doc write failed) gets its own id rather than replacing the running job.
  let id = recordingUploadJobId(doc._id, args.activationId);
  if (jobs.has(id)) id = `${id}:${Date.now()}`;
  const jobDoc: RecordingUploadJobDoc = {
    _id: id,
    type: 'recording-upload-job',
    productionId: doc._id,
    activationId: args.activationId,
    recorderType: args.recorderType,
    ...(args.outputId ? { outputId: args.outputId } : {}),
    ...(args.connectionId ? { connectionId: args.connectionId } : {}),
    ...(doc.recording?.startedAt ? { recordingStartedAt: doc.recording.startedAt } : {}),
    productionUpdatedAt: doc.updatedAt,
    ...(doc.inputRecordings && doc.inputRecordings.length > 0 ? { inputRecordings: doc.inputRecordings } : {}),
    dirs: args.dirs,
    ...(args.snapshotError ? { snapshotError: args.snapshotError } : {}),
    progress: { uploaded: 0, done: [], failed: [...(args.failed ?? [])] },
    attempts: 0,
    createdAt: now,
    updatedAt: now,
  };
  claimRecordingFiles(doc._id, allFiles(jobDoc));
  const job: RunningJob = { doc: jobDoc, persisted: false, log, ...(args.liveSettled ? { liveSettled: args.liveSettled } : {}) };
  jobs.set(jobDoc._id, job);
  job.persisted = await saveJob(job);
  if (!job.persisted) {
    log.error({ productionId: doc._id, jobId: jobDoc._id }, 'recording upload job could not be stored — uploading anyway, but a restart before it ends leaves the files on Strom');
  }
  return {
    id: jobDoc._id,
    start: () => startJob(job),
  };
}

function startJob(job: RunningJob): void {
  if (job.run) return;
  emit(job.doc);
  job.run = runJob(job).catch((err: unknown) => {
    job.log.error({ err, productionId: job.doc.productionId, jobId: job.doc._id }, 'recording upload job failed');
    finishBookkeeping(job);
  });
}

/** Writes the job doc. Returns false (logged) on failure. */
async function saveJob(job: RunningJob): Promise<boolean> {
  try {
    job.doc.updatedAt = new Date().toISOString();
    const res = await getRecordingUploadJobsDb().insert(job.doc);
    job.doc._rev = res.rev;
    return true;
  } catch (err) {
    job.log.warn({ err, productionId: job.doc.productionId, jobId: job.doc._id }, 'recording upload job progress not stored');
    return false;
  }
}

function emit(doc: RecordingUploadJobDoc, summary?: RecordingUploadSummary): void {
  const p = progressOf(doc);
  broadcast(doc.productionId, {
    type: 'RECORDING_UPLOAD',
    productionId: doc.productionId,
    ...p,
    state: summary ? 'finished' : 'uploading',
    ...(summary ? { lastRecordingUpload: summary } : {}),
  });
}

interface DirState {
  openedAt: Map<string, PartOpenTime>;
  known: Map<string, KnownPartStart>;
  stem?: string;
  /** Segments uploaded by this run, for part start times (spec §6). */
  uploaded: UploadedSegment[];
  /** Every snapshot file of the directory is gone from Strom. */
  allDeleted: boolean;
}

function dirState(dir: RecordingUploadJobDir): DirState {
  return {
    openedAt: new Map(dir.session?.openedAt ?? []),
    known: new Map(dir.session?.known ?? []),
    ...(dir.session?.stem !== undefined ? { stem: dir.session.stem } : {}),
    uploaded: [],
    allDeleted: true,
  };
}

/** The final live session view, once the stopped passes are done, replaces the one taken at deactivate. */
function applySettledSession(doc: RecordingUploadJobDoc, session: LiveRecordingSession): void {
  for (const dir of doc.dirs) {
    const s = dir.mixerInput ? session.inputs?.get(dir.mixerInput) : session;
    const serialised = serialiseSession(s);
    if (serialised) dir.session = serialised;
  }
}

async function runJob(job: RunningJob): Promise<void> {
  const { doc, log } = job;
  if (job.liveSettled) {
    const settled = await job.liveSettled.catch(() => undefined);
    if (settled) applySettledSession(doc, settled);
  }
  doc.attempts += 1;
  await saveProgress(job);
  log.info(
    { productionId: doc.productionId, jobId: doc._id, files: allFiles(doc).length, attempt: doc.attempts },
    'background recording upload started',
  );

  const summarise = (fields: Partial<RecordingUploadSummary>): RecordingUploadSummary => ({
    finishedAt: new Date().toISOString(),
    ...(doc.outputId ? { outputId: doc.outputId } : {}),
    ...(doc.connectionId ? { connectionId: doc.connectionId } : {}),
    uploaded: doc.progress.uploaded,
    failed: doc.progress.failed,
    ...fields,
  });

  if (doc.attempts > RECORDING_UPLOAD_JOB_MAX_ATTEMPTS) {
    for (const path of pendingFiles(doc)) {
      doc.progress.failed.push({ file: path, error: `The upload was interrupted ${RECORDING_UPLOAD_JOB_MAX_ATTEMPTS} times; the file stays on Strom.` });
      doc.progress.done.push(path);
    }
    log.warn({ productionId: doc.productionId, jobId: doc._id }, 'recording upload job gave up after repeated restarts — remaining files stay on Strom');
    await finishJob(job, summarise({ reason: 'upload-error', message: 'The upload was interrupted by restarts too many times. The remaining files stay on Strom.' }));
    return;
  }

  const resolved = await resolveRecordingUploadTarget(doc.connectionId);
  if ('reason' in resolved) {
    if (resolved.err !== undefined) log.error({ err: resolved.err, productionId: doc.productionId }, 'could not resolve storage target for recording upload');
    log.warn({ productionId: doc.productionId, reason: resolved.reason }, `VOD recording not uploaded — ${resolved.message}`);
    await finishJob(job, summarise({ reason: resolved.reason, message: `${resolved.message} The recording stays on Strom.` }));
    return;
  }
  const { target } = resolved;
  const stromToken = await getStromToken(config.stromToken).catch(() => undefined);
  const strom = new StromClient({ baseUrl: config.stromUrl, token: stromToken });

  const states = doc.dirs.map(dirState);
  let aborted: { file: string; code: string } | undefined;
  for (const [i, dir] of doc.dirs.entries()) {
    if (aborted) break;
    const state = states[i]!;
    const done = new Set(doc.progress.done);
    if (dir.files.every((f) => done.has(f.path))) continue;
    // Files already gone (uploaded by the stopped live pass, or by a run cut
    // short by a restart) count as done.
    let present: Set<string> | undefined;
    try {
      present = new Set(listParts((await strom.media.list(dir.outputDir)).entries).map((p) => p.entry.path));
    } catch (err) {
      log.warn({ err, productionId: doc.productionId, dir: dir.outputDir }, 'could not list recording directory — uploading the snapshot as it is');
    }
    for (const file of dir.files) {
      if (done.has(file.path)) continue;
      if (present && !present.has(file.path)) {
        doc.progress.uploaded += 1;
        doc.progress.done.push(file.path);
        await saveProgress(job);
        continue;
      }
      const res = await uploadOne(doc, dir, file, state, target, stromToken, strom, log);
      if (res.aborted) aborted = res.aborted;
      doc.progress.done.push(file.path);
      if (aborted) break;
      dir.session = {
        ...(state.stem !== undefined ? { stem: state.stem } : {}),
        openedAt: [...state.openedAt.entries()],
        known: [...state.known.entries()],
      };
      await saveProgress(job);
    }
  }

  // Empty directories go, input directories first (spec §5.4) — never under a
  // production that is live again, whose recorder may be about to write there.
  if (!aborted && !(await isLiveAgain(doc.productionId))) {
    const order = doc.dirs.map((d, i) => ({ d, s: states[i]! })).sort((a, b) => Number(!a.d.mixerInput) - Number(!b.d.mixerInput));
    const done = new Set(doc.progress.done);
    const failed = new Set(doc.progress.failed.map((f) => f.file));
    for (const { d, s } of order) {
      if (!s.allDeleted || d.files.some((f) => !done.has(f.path) || failed.has(f.path))) continue;
      await strom.media.deleteDirectory(d.outputDir).catch(() => undefined);
    }
  }

  let reason: RecordingUploadSummary['reason'];
  let message: string | undefined;
  if (aborted) {
    reason = 'auth-error';
    message =
      `The object store rejected the credentials or permission (${aborted.code}); ` +
      'the upload stopped and the remaining files stay on Strom.';
    log.warn(
      { productionId: doc.productionId, code: aborted.code, file: aborted.file },
      'VOD recording upload aborted on object-store auth/permission error — remaining files stay on Strom',
    );
  } else if (doc.snapshotError) {
    reason = 'upload-error';
    message = `The recording upload failed: ${doc.snapshotError}. The recording stays on Strom.`;
  }
  log.info(
    { productionId: doc.productionId, uploaded: doc.progress.uploaded, failed: doc.progress.failed.length },
    'VOD recordings uploaded to object storage',
  );
  await finishJob(job, summarise({
    bucket: target.bucket,
    ...(reason ? { reason } : {}),
    ...(message ? { message } : {}),
  }));
}

async function saveProgress(job: RunningJob): Promise<void> {
  if (job.persisted) job.persisted = await saveJob(job);
}

/**
 * Uploads one snapshot file, registers it and deletes it from Strom — in that
 * order, each only when the step before succeeded (issue #366, OL-96).
 */
async function uploadOne(
  doc: RecordingUploadJobDoc,
  dir: RecordingUploadJobDir,
  file: { path: string; name: string; size?: number },
  state: DirState,
  target: MinioTarget,
  stromToken: string | undefined,
  strom: StromClient,
  log: Log,
): Promise<{ aborted?: { file: string; code: string } }> {
  const logCtx = { productionId: doc.productionId, file: file.path, ...(dir.mixerInput ? { mixerInput: dir.mixerInput } : {}) };
  let seg: UploadedSegment;
  try {
    seg = await uploadRecordingFile({
      stromUrl: config.stromUrl, stromToken, productionId: doc.productionId, target,
      ...(dir.mixerInput ? { mixerInput: dir.mixerInput } : {}),
    }, file);
  } catch (err) {
    state.allDeleted = false;
    doc.progress.failed.push({ file: file.path, error: err instanceof Error ? err.message : String(err) });
    log.warn({ ...logCtx, err }, 'recording upload failed — left on Strom for the next sweep');
    // A rejected credential fails every other file the same way (#465).
    return err instanceof S3AuthError ? { aborted: { file: file.path, code: err.code } } : {};
  }
  if (typeof file.size === 'number' && seg.sizeBytes !== file.size) {
    state.allDeleted = false;
    doc.progress.failed.push({ file: file.path, error: `Uploaded ${seg.sizeBytes} bytes but Strom lists ${file.size}` });
    log.warn({ ...logCtx, uploadedBytes: seg.sizeBytes, listedBytes: file.size }, 'recording upload size does not match Strom — left on Strom');
    return {};
  }

  const finalizedAt = new Date().toISOString();
  const timings = resolvePartTimings([...state.uploaded, seg], {
    segmentSecs: config.recordingSegmentSecs,
    openedAt: state.openedAt,
    known: state.known,
    recorderType: doc.recorderType,
  });
  const timing = timings[timings.length - 1]!;
  const part = parsePartName(file.name);
  // Only parts of the session the live upload saw are this activation's (#556).
  const activationId = state.stem !== undefined && part?.stem === state.stem ? doc.activationId : undefined;
  const startedAt = timing.startedAt ?? doc.recordingStartedAt ?? doc.productionUpdatedAt;
  const endedAt = timing.endedAt ?? finalizedAt;
  const input: ActiveInputRecording | undefined = dir.mixerInput && activationId
    ? doc.inputRecordings?.find((r) => r.mixerInput === dir.mixerInput)
    : undefined;
  try {
    const kindFields = dir.mixerInput
      ? await inputRecordingFields(doc.productionId, dir.mixerInput, input, { startedAt, endedAt })
      : { kind: 'program' as const };
    // Keyed by bucket+key and upserted (issue #554).
    await upsertRecordingDoc(getRecordingsDb(), {
      type: 'recording',
      productionId: doc.productionId,
      ...(doc.outputId ? { outputId: doc.outputId } : {}),
      ...(doc.connectionId ? { connectionId: doc.connectionId } : {}),
      bucket: target.bucket,
      key: seg.key,
      sizeBytes: seg.sizeBytes,
      ...(seg.durationMs !== undefined ? { durationMs: seg.durationMs } : {}),
      startedAt,
      ...(timing.startedAtSource ? { startedAtSource: timing.startedAtSource } : {}),
      endedAt,
      ...(activationId ? { activationId } : {}),
      ...(part ? { partIndex: part.index } : {}),
      ...kindFields,
      ...(activationId ? { recorderType: doc.recorderType } : {}),
      createdAt: finalizedAt,
      updatedAt: finalizedAt,
    });
  } catch (err) {
    state.allDeleted = false;
    doc.progress.failed.push({ file: file.path, error: `Uploaded but not registered: ${err instanceof Error ? err.message : String(err)}` });
    log.error({ ...logCtx, err }, 'recording uploaded but not registered — left on Strom for the next sweep');
    return {};
  }
  state.uploaded.push(seg);
  doc.progress.uploaded += 1;
  try {
    await strom.media.deleteFile(file.path);
  } catch (err) {
    // Stored and listed; the next sweep re-uploads it and updates the same RecordingDoc.
    state.allDeleted = false;
    log.warn({ ...logCtx, err }, 'recording uploaded but not deleted from Strom');
  }
  return {};
}

async function isLiveAgain(productionId: string): Promise<boolean> {
  try {
    const current = await getDb().get(productionId);
    return current.status === 'active' || current.status === 'activating';
  } catch {
    return false;
  }
}

async function finishJob(job: RunningJob, summary: RecordingUploadSummary): Promise<void> {
  const { doc, log } = job;
  await writeLastRecordingUpload(doc.productionId, summary, log);
  if (doc._rev) {
    try {
      await getRecordingUploadJobsDb().destroy(doc._id, doc._rev);
    } catch (err) {
      log.warn({ err, jobId: doc._id }, 'finished recording upload job doc not deleted — a restart re-checks its files');
    }
  }
  finishBookkeeping(job);
  emit(doc, summary);
}

function finishBookkeeping(job: RunningJob): void {
  if (jobs.get(job.doc._id) !== job) return;
  jobs.delete(job.doc._id);
  releaseRecordingFiles(job.doc.productionId, allFiles(job.doc));
}

/** Sets `lastRecordingUpload` alone on the production, retrying on a revision conflict. */
async function writeLastRecordingUpload(productionId: string, summary: RecordingUploadSummary, log: Log): Promise<void> {
  for (let attempt = 0; attempt < MAX_WRITE_RETRIES; attempt++) {
    let current: ProductionDoc;
    try {
      current = await getDb().get(productionId);
    } catch (err) {
      log.warn({ err, productionId }, 'production not found for the recording upload outcome — not recorded');
      return;
    }
    try {
      await getDb().insert({ ...current, lastRecordingUpload: summary });
      return;
    } catch (err) {
      const conflict = err instanceof Error && (err as { statusCode?: number }).statusCode === 409;
      if (!conflict) {
        log.error({ err, productionId }, 'recording upload outcome not stored');
        return;
      }
    }
  }
  log.error({ productionId }, 'recording upload outcome not stored — repeated revision conflicts');
}

/**
 * At startup, resumes every pending upload job (OL-96). Claims are taken for
 * all of them before any run starts, so call this before the live part upload
 * resumes. Best-effort: a failure is logged.
 */
export async function resumeRecordingUploadJobs(log: Log): Promise<void> {
  let docs: RecordingUploadJobDoc[];
  try {
    const result = await getRecordingUploadJobsDb().find({ selector: { type: 'recording-upload-job' }, limit: 1000 });
    docs = result.docs as RecordingUploadJobDoc[];
  } catch (err) {
    log.warn({ err }, 'could not resume background recording uploads after restart');
    return;
  }
  const resumed: RunningJob[] = [];
  for (const doc of docs) {
    if (jobs.has(doc._id)) continue;
    const job: RunningJob = { doc, persisted: true, log };
    jobs.set(doc._id, job);
    // Every file, finished ones too, so the release at the end matches.
    claimRecordingFiles(doc.productionId, allFiles(doc));
    resumed.push(job);
  }
  for (const job of resumed) {
    log.info({ productionId: job.doc.productionId, jobId: job.doc._id, attempts: job.doc.attempts }, 'resuming background recording upload');
    startJob(job);
  }
}

/** Resolves once every running job has finished. Tests only. */
export async function waitForRecordingUploadJobs(): Promise<void> {
  for (;;) {
    const running = [...jobs.values()].map((j) => j.run).filter((r): r is Promise<void> => !!r);
    if (running.length === 0) return;
    await Promise.all(running);
  }
}

/** Forgets every job without running it. Tests only. */
export function resetRecordingUploadJobsForTests(): void {
  for (const job of [...jobs.values()]) finishBookkeeping(job);
  jobs.clear();
}
