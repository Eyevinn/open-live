/**
 * On-demand source check (issue #738, OL-120 step 2; spec
 * `docs/specs/source-check.md`, ADR-019).
 *
 * `POST /api/v1/sources/:id/check` opens a saved SRT (MPEG-TS) source for a few
 * seconds in a short-lived, ephemeral Strom flow (one `mpegtssrt_input` block
 * with both outputs drained), reads the decoded caps (`pad-caps`) and, when
 * nothing decoded, whether SRT data arrived (`srt-stats`), deletes the flow and
 * answers `sending`, `waiting-for-connection`, `unreachable`,
 * `unsupported-type` or `busy`. The whole request ends within 15 s: every
 * awaited call's timeout is clamped to an absolute mark from request receipt
 * (§2.5).
 *
 * The check never touches a running production: a source (or the same SRT
 * target) in an `active`/`activating` production answers `busy`, and
 * activation cancels a running check and waits for its delete before it
 * builds its own flow (`cancelSourceChecks`, §2.6).
 *
 * Cleanup (§2.7): the route always deletes the flow it may have created; a
 * delete that does not confirm is retried every 5 s for 60 s; a sweep deletes
 * this instance's `source-check:<ownerId>:` flows that are older than 30 s or
 * not registered (every 60 s while checks are recent, and once at startup);
 * shutdown aborts running checks and waits briefly for their deletes.
 *
 * Everything that talks to Strom or CouchDB is injected, so this module is
 * unit-tested against stubs (`src/__tests__/source-check.test.ts`).
 */

import { randomUUID } from 'crypto';
import type { FastifyBaseLogger } from 'fastify';
import type { ProductionDoc, SourceCheckSummary, SourceCheckVideo, SourceDoc } from '../db/types.js';
import { StromClientError, type CreateFlowRequest, type FlowListResponse, type SrtStatsResponse } from '../lib/strom.js';
import { decryptAddressPassphrase } from '../lib/srt-passphrase-crypto.js';
import { srtUrl } from '../lib/url-validation.js';
import { isSrtRelayAddress, parseSrtRelayAddress } from '../lib/srt-relay.js';
import { resolveSrtConnect, srtAddressMode, type SrtStromInfo } from '../lib/srt-connect.js';
import { scrubSecrets, scrubUrlSecrets, truncateText } from '../lib/secret-scrub.js';
import { isDocNotFoundError } from '../lib/db-errors.js';
import { audioStreamsFromPadCaps, type DiscoveredAudioStream } from './audio-stream-discovery.js';
import { saveAudioStreams, type SourcesDbLike } from './saved-audio-streams.js';

// ---------------------------------------------------------------------------
// Result types (spec §2.2)
// ---------------------------------------------------------------------------

/** How Strom reaches the source. `relay` = both sides dial the SRT relay. */
export type SourceCheckMode = 'caller' | 'listener' | 'rendezvous' | 'relay';
export type SourceCheckUnreachableReason = NonNullable<SourceCheckSummary['reason']>;
export type SourceCheckBusyReason = 'live' | 'address-in-use' | 'checking' | 'check-limit' | 'production-starting';
export type SourceCheckCleanup = 'done' | 'pending';

interface ResultCommon {
  sourceId: string;
  checkedAt: string;
  durationMs: number;
}

export type SourceCheckResult =
  | (ResultCommon & {
      result: 'sending';
      mode: SourceCheckMode;
      video: SourceCheckVideo | null;
      audioStreams: DiscoveredAudioStream[];
      cleanup: SourceCheckCleanup;
    })
  | (ResultCommon & { result: 'waiting-for-connection'; mode: SourceCheckMode; cleanup: SourceCheckCleanup })
  | (ResultCommon & {
      result: 'unreachable';
      mode: SourceCheckMode;
      reason: SourceCheckUnreachableReason;
      detail?: string;
      cleanup: SourceCheckCleanup;
    })
  | (ResultCommon & { result: 'unsupported-type'; streamType: SourceDoc['streamType'] })
  | (ResultCommon & { result: 'busy'; reason: SourceCheckBusyReason; productionId?: string; otherSourceId?: string });

export interface SourceCheckHttpError {
  error: string;
  statusCode: 404 | 503;
}

export type SourceCheckOutcome =
  /** `source` is the stored doc the check read (for the after-reply writes). */
  | { status: 200; body: SourceCheckResult; source: SourceDoc }
  | { status: 404 | 503; body: SourceCheckHttpError };

/** The result kinds that are saved as `SourceDoc.lastCheck` (they say something about the feed). */
export type RecordableSourceCheckResult = Extract<SourceCheckResult, { result: 'sending' | 'waiting-for-connection' | 'unreachable' }>;

// ---------------------------------------------------------------------------
// Timing (spec §2.5) — absolute marks from request receipt t0
// ---------------------------------------------------------------------------

export const SOURCE_CHECK_MARKS = {
  preFlow: 2_000,
  create: 5_000,
  start: 8_000,
  windowEnd: 11_500,
  srtStats: 12_500,
  delete: 15_000,
} as const;
const CAPABILITIES_CAP_MS = 1_000;
const CREATE_CAP_MS = 3_000;
const START_CAP_MS = 3_000;
const POLL_CAP_MS = 1_000;
const POLL_INTERVAL_MS = 500;
const MIN_POLL_MS = 100;
const SRT_STATS_CAP_MS = 1_000;
const DELETE_CAP_MS = 2_500;
/** A delete with less time left than this is not attempted in-request; the retry list owns it. */
const MIN_DELETE_MS = 50;

/** The single input block of a check flow. */
export const CHECK_INPUT_BLOCK_ID = 'b-check-input';

const ERR_COULD_NOT_START = 'Source check could not start';
const ERR_STROM_UNAVAILABLE = 'Strom unavailable';
const ERR_INTERRUPTED = 'Source check interrupted';

class DeadlineError extends Error {
  constructor() {
    super('deadline');
    this.name = 'DeadlineError';
  }
}

/** `p`, or a `DeadlineError` once `mark` (absolute ms) has passed. */
function beforeMark<T>(p: Promise<T>, mark: number, now: () => number): Promise<T> {
  const ms = mark - now();
  if (ms <= 0) {
    p.catch(() => undefined);
    return Promise.reject(new DeadlineError());
  }
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new DeadlineError()), ms);
    p.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e: unknown) => { clearTimeout(timer); reject(e); },
    );
  });
}

/** `p`, or `fallback` after `ms`. Never rejects when `p` rejects late; rejects only if `p` rejects in time. */
function orAfter<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  if (ms <= 0) {
    p.catch(() => undefined);
    return Promise.resolve(fallback);
  }
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    p.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e: unknown) => { clearTimeout(timer); reject(e); },
    );
  });
}

/** Wait `ms`, or until `signal` aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** How Strom reaches a stored SRT address (its `mode` query is never encrypted). */
export function sourceCheckMode(address: string): SourceCheckMode {
  if (isSrtRelayAddress(address)) return 'relay';
  return srtAddressMode(address) ?? 'caller';
}

function capsField(caps: string, name: string, type: string, value: string): RegExpExecArray | null {
  return new RegExp(`(?:^|[,\\s])${name}=(?:\\(${type}\\))?${value}`).exec(caps);
}

/** Picture parameters from one `video/` caps string, or null when width/height are not negotiated yet. */
function videoFromCaps(caps: string): SourceCheckVideo | null {
  const w = capsField(caps, 'width', 'int', '(\\d+)');
  const h = capsField(caps, 'height', 'int', '(\\d+)');
  if (!w || !h) return null;
  const fr = capsField(caps, 'framerate', 'fraction', '(\\d+)\\/(\\d+)');
  const framerate = fr && fr[1] !== '0' && fr[2] !== '0' ? `${fr[1]}/${fr[2]}` : null;
  const il = capsField(caps, 'interlace-mode', 'string', '([A-Za-z-]+)');
  const interlaced = il !== null && (il[1] === 'interleaved' || il[1] === 'mixed');
  return { width: parseInt(w[1]!, 10), height: parseInt(h[1]!, 10), framerate, interlaced };
}

/** The `<blockId>:decodebin` `src_N` pads of a pad-caps response, ordered by N. */
function decodebinSrcPads(padCaps: unknown, blockId: string): Array<{ pad: string; n: number; caps: string }> {
  if (!padCaps || typeof padCaps !== 'object') return [];
  const pads = (padCaps as Record<string, unknown>)[`${blockId}:decodebin`];
  if (!Array.isArray(pads)) return [];
  const out: Array<{ pad: string; n: number; caps: string }> = [];
  for (const entry of pads) {
    if (!entry || typeof entry !== 'object') continue;
    const { pad, direction, caps } = entry as { pad?: unknown; direction?: unknown; caps?: unknown };
    if (typeof pad !== 'string' || typeof caps !== 'string') continue;
    if (direction !== undefined && direction !== 'src') continue;
    const m = /^src_(\d+)$/.exec(pad);
    if (!m) continue;
    out.push({ pad, n: parseInt(m[1]!, 10), caps });
  }
  return out.sort((a, b) => a.n - b.n);
}

/**
 * The first decoded video stream of an input block from a pad-caps response:
 * the first `<blockId>:decodebin` `src_N` pad whose caps start with `video/`
 * and state width and height. Accepts `(type)`-prefixed or bare values and the
 * `video/x-raw(memory:CUDAMemory)` form. Null when none is negotiated.
 */
export function videoFromPadCaps(padCaps: unknown, blockId: string): SourceCheckVideo | null {
  for (const { caps } of decodebinSrcPads(padCaps, blockId)) {
    if (!caps.startsWith('video/')) continue;
    const video = videoFromCaps(caps);
    if (video) return video;
  }
  return null;
}

/** What one pad-caps poll shows: the decoded streams and a signature of the negotiated pads. */
export interface PadCapsSnapshot {
  video: SourceCheckVideo | null;
  audioStreams: DiscoveredAudioStream[];
  /** Number of negotiated elementary streams (video with dimensions, audio). */
  count: number;
  /** Equal for two polls with the same negotiated pads and caps. */
  signature: string;
}

export function padCapsSnapshot(padCaps: unknown, blockId: string): PadCapsSnapshot {
  const negotiated = decodebinSrcPads(padCaps, blockId).filter(({ caps }) =>
    caps.startsWith('audio/') || (caps.startsWith('video/') && videoFromCaps(caps) !== null));
  const video = videoFromPadCaps(padCaps, blockId);
  const audioStreams = audioStreamsFromPadCaps(padCaps, blockId);
  return {
    video,
    audioStreams,
    count: negotiated.length,
    signature: negotiated.map(({ pad, caps }) => `${pad}=${caps}`).join('\n'),
  };
}

/** Whether `srt-stats` reports SRT data received on the check input (any connection of its block). */
export function srtDataReceived(stats: SrtStatsResponse | undefined | null, blockId: string): boolean {
  const connections = stats?.stats?.connections;
  if (!connections || typeof connections !== 'object') return false;
  return Object.entries(connections).some(
    ([key, conn]) => (key === blockId || key.startsWith(`${blockId}:`)) && conn?.connected === true,
  );
}

/**
 * The SRT target a decrypted address points at, for "same camera" detection
 * (§2.6 rule 2): the relay id for a relay address, the port for a listener,
 * otherwise the address without its `passphrase`/`pbkeylen` keys (authority
 * lower-cased, remaining query keys sorted). Null for anything else.
 */
export function srtTargetKey(address: string): string | null {
  const trimmed = address.trim();
  if (isSrtRelayAddress(trimmed)) {
    const parsed = parseSrtRelayAddress(trimmed);
    return parsed ? `relay:${parsed.id}` : null;
  }
  if (!trimmed.toLowerCase().startsWith('srt://')) return null;
  const rest = trimmed.slice('srt://'.length);
  const authority = rest.split(/[/?#]/, 1)[0] ?? '';
  if (srtAddressMode(trimmed) === 'listener') {
    const port = /:(\d+)$/.exec(authority)?.[1];
    return port ? `listener:${parseInt(port, 10)}` : null;
  }
  const q = trimmed.indexOf('?');
  const params = q === -1 ? [] : [...new URLSearchParams(trimmed.slice(q + 1)).entries()];
  const kept = params
    .filter(([k]) => k.toLowerCase() !== 'passphrase' && k.toLowerCase() !== 'pbkeylen')
    .map(([k, v]) => `${k.toLowerCase()}=${v}`)
    .sort();
  return `srt://${authority.toLowerCase()}${kept.length > 0 ? `?${kept.join('&')}` : ''}`;
}

/** Every passphrase value in a decrypted address, as written and URL-decoded (for scrubbing by value). */
function passphrasesOf(address: string): string[] {
  const out: string[] = [];
  for (const m of address.matchAll(/[?&]passphrase=([^&]*)/gi)) {
    const value = m[1] ?? '';
    if (!value) continue;
    out.push(value);
    try {
      const decoded = decodeURIComponent(value);
      if (decoded !== value) out.push(decoded);
    } catch {
      // not percent-encoded: the raw value is enough
    }
  }
  return out;
}

/** The `description` prefix of every check flow this instance owns. */
export function checkFlowDescriptionPrefix(ownerId: string): string {
  return `source-check:${ownerId}:`;
}

/** The Strom flow of one check (spec §2.4 "Check flow shape"). */
export function buildCheckFlow(opts: {
  flowId: string;
  sourceId: string;
  ownerId: string;
  startedAtMs: number;
  /** Decrypted stored address. */
  address: string;
  latency: number;
}): CreateFlowRequest {
  const flow = {
    id: opts.flowId,
    name: `source-check-${opts.sourceId}`,
    properties: {
      ephemeral: true,
      description: `${checkFlowDescriptionPrefix(opts.ownerId)}${opts.startedAtMs}:${opts.sourceId}`,
    },
    blocks: [
      {
        id: CHECK_INPUT_BLOCK_ID,
        block_definition_id: 'builtin.mpegtssrt_input',
        name: 'Source check input',
        // latency must be a JSON number: Strom ignores any other type silently.
        properties: { srt_uri: opts.address, latency: opts.latency },
        position: { x: 0, y: 0 },
      },
    ],
    elements: [
      { id: 'e-check-video-drain', element_type: 'fakesink', properties: { sync: false, async: false }, position: [300, 0] },
      { id: 'e-check-audio-drain', element_type: 'fakesink', properties: { sync: false, async: false }, position: [300, 60] },
    ],
    links: [
      { from: `${CHECK_INPUT_BLOCK_ID}:video_out`, to: 'e-check-video-drain:sink' },
      { from: `${CHECK_INPUT_BLOCK_ID}:audio_out_0`, to: 'e-check-audio-drain:sink' },
    ],
  };
  return flow as unknown as CreateFlowRequest;
}

/**
 * Which listed flows a sweep deletes: this owner's check flows (by
 * `description` prefix) that are older than 30 s by their tagged start time,
 * or whose id is not registered. `all` (startup) takes every one of them.
 */
export function selectSweepTargets(
  flows: ReadonlyArray<{ id: string; properties?: { description?: string } }>,
  ownerId: string,
  registeredFlowIds: ReadonlySet<string>,
  nowMs: number,
  opts: { all?: boolean; maxAgeMs?: number } = {},
): string[] {
  const prefix = checkFlowDescriptionPrefix(ownerId);
  const maxAge = opts.maxAgeMs ?? 30_000;
  const out: string[] = [];
  for (const flow of flows) {
    const description = flow.properties?.description;
    if (typeof description !== 'string' || !description.startsWith(prefix)) continue;
    if (opts.all) { out.push(flow.id); continue; }
    const startedAt = Number(description.slice(prefix.length).split(':', 1)[0]);
    const old = !Number.isFinite(startedAt) || nowMs - startedAt > maxAge;
    if (old || !registeredFlowIds.has(flow.id)) out.push(flow.id);
  }
  return out;
}

/** The `lastCheck` summary of a recordable result. */
export function checkSummary(result: RecordableSourceCheckResult): SourceCheckSummary {
  if (result.result === 'sending') return { result: 'sending', video: result.video, checkedAt: result.checkedAt };
  if (result.result === 'unreachable') return { result: 'unreachable', reason: result.reason, checkedAt: result.checkedAt };
  return { result: 'waiting-for-connection', checkedAt: result.checkedAt };
}

export function isRecordableResult(result: SourceCheckResult): result is RecordableSourceCheckResult {
  return result.result === 'sending' || result.result === 'waiting-for-connection' || result.result === 'unreachable';
}

// ---------------------------------------------------------------------------
// Persistence (spec §3)
// ---------------------------------------------------------------------------

/** Whether two stored addresses are the same feed: compared in plaintext; undecryptable = different. */
function sameStoredAddress(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return decryptAddressPassphrase(a) === decryptAddressPassphrase(b);
  } catch {
    return false;
  }
}

/**
 * Save a check's result on the source after the reply: `lastCheck`, and for a
 * `sending` result with audio the step-1 saved list (`saveAudioStreams`). The
 * doc is read again and nothing is written when its address or stream type
 * changed since the check read it, or it is gone. Never throws.
 */
export async function persistCheckResult(
  db: SourcesDbLike,
  read: SourceDoc,
  result: SourceCheckResult,
  log: Pick<FastifyBaseLogger, 'warn'>,
): Promise<void> {
  if (!isRecordableResult(result)) return;
  try {
    const fresh = await db.get(read._id);
    if (fresh.streamType !== read.streamType || !sameStoredAddress(fresh.address, read.address)) return;
    await db.insert({ ...fresh, lastCheck: checkSummary(result) });
  } catch (err: unknown) {
    if (!isDocNotFoundError(err)) {
      log.warn({ sourceId: read._id, err: err instanceof Error ? err.message : String(err) }, 'could not save source check result');
    }
    return;
  }
  if (result.result === 'sending' && result.audioStreams.length > 0) {
    await saveAudioStreams(db, read, result.audioStreams, log);
  }
}

/**
 * Remove `lastCheck` because the source has been live since (§3): an
 * `available` live read (`read` is the doc that read ran against; skipped when
 * address or stream type changed since). Never throws.
 */
export async function clearLastCheck(
  db: SourcesDbLike,
  read: SourceDoc,
  log: Pick<FastifyBaseLogger, 'warn'>,
): Promise<void> {
  try {
    const fresh = await db.get(read._id);
    if (fresh.lastCheck === undefined) return;
    if (fresh.streamType !== read.streamType || !sameStoredAddress(fresh.address, read.address)) return;
    const { lastCheck: _drop, ...rest } = fresh;
    await db.insert(rest as SourceDoc);
  } catch (err: unknown) {
    if (!isDocNotFoundError(err)) {
      log.warn({ sourceId: read._id, err: err instanceof Error ? err.message : String(err) }, 'could not clear source check result');
    }
  }
}

/**
 * Remove `lastCheck` from every listed source that has one: a production
 * with them reached `active` (§3 rule 2). Best effort, never throws.
 */
export async function clearLastCheckForSources(
  db: SourcesDbLike,
  sourceIds: ReadonlyArray<string>,
  log: WarnLogger,
): Promise<void> {
  for (const id of new Set(sourceIds)) {
    try {
      const fresh = await db.get(id);
      if (fresh.lastCheck === undefined) continue;
      const { lastCheck: _drop, ...rest } = fresh;
      await db.insert(rest as SourceDoc);
    } catch (err: unknown) {
      if (!isDocNotFoundError(err)) {
        log.warn({ sourceId: id, err: err instanceof Error ? err.message : String(err) }, 'could not clear source check result');
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Registry, cleanup and the check itself
// ---------------------------------------------------------------------------

/** The part of the Strom client the check needs. */
export interface SourceCheckStrom {
  flows: {
    create: (body: CreateFlowRequest, timeoutMs?: number) => Promise<unknown>;
    start: (id: string, timeoutMs?: number) => Promise<unknown>;
    padCaps: (id: string, timeoutMs?: number) => Promise<Record<string, unknown>>;
    srtStats: (id: string, timeoutMs?: number) => Promise<SrtStatsResponse>;
    delete: (id: string, timeoutMs?: number) => Promise<unknown>;
    list: (timeoutMs?: number) => Promise<FlowListResponse>;
  };
}

type Log = Pick<FastifyBaseLogger, 'warn' | 'info' | 'debug'>;
/** The logger shape activation passes (`runActivationFlow`'s `log`). */
export interface WarnLogger {
  warn: (obj: unknown, msg: string) => void;
}

export interface SourceCheckDeps {
  strom: () => Promise<SourceCheckStrom>;
  /** The stored source; rejects with a 404-shaped error when there is none. */
  getSource: (id: string) => Promise<SourceDoc>;
  /** Productions with status `active` or `activating` (`_id`, `sources`). */
  findLiveProductions: () => Promise<Array<Pick<ProductionDoc, '_id' | 'sources'>>>;
  /** The stored sources with these ids; missing ones are left out. */
  getSources: (ids: string[]) => Promise<SourceDoc[]>;
  /** Strom's SRT capabilities (cached; a cold read may be slow). */
  capabilities: () => Promise<SrtStromInfo>;
  ownerId: string;
  stromUrl: string;
  srtPublicHost?: string | undefined;
  /** `SOURCE_CHECK_TIMEOUT_MS`. */
  windowMs: number;
  /** `SOURCE_CHECK_MAX_CONCURRENT`. */
  maxConcurrent: number;
  log: Log;
}

interface CheckEntry {
  flowId: string;
  abort: AbortController;
  done: Promise<void>;
  resolveDone: () => void;
  /** Set when a starting production cancelled the check. */
  cancelledBy?: string;
}

const UNKNOWN_CAPABILITIES: SrtStromInfo = {
  state: 'unknown',
  srt: { modes: { listener: true, caller: true, rendezvous: true }, relays: [] },
};

/** `resolveSrtConnect` results that mean Strom says it cannot receive the address. */
const CANNOT_RECEIVE: ReadonlySet<string> = new Set(['srt-listener-unsupported', 'srt-rendezvous-unsupported', 'srt-relay-not-configured', 'srt-relay-unknown']);

export interface SourceChecksOptions {
  now?: () => number;
  retryIntervalMs?: number;
  retryForMs?: number;
  sweepIntervalMs?: number;
  /** The periodic sweep runs while a check ran within this long (or a delete is pending). */
  sweepActiveForMs?: number;
}

/**
 * The running checks of this process (one process per instance, as the
 * tally/PFL/clip state already assume), their pending deletes and the sweeps.
 */
export class SourceChecks {
  private readonly entries = new Map<string, CheckEntry>();
  private readonly pending = new Map<string, { sourceId: string; entry: CheckEntry; until: number }>();
  private readonly now: () => number;
  private readonly retryIntervalMs: number;
  private readonly retryForMs: number;
  private readonly sweepIntervalMs: number;
  private readonly sweepActiveForMs: number;
  private retryTimer: NodeJS.Timeout | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private lastCheckAt = -Infinity;
  private cleanup: { strom: () => Promise<SourceCheckStrom>; ownerId: string; log: Log } | null = null;

  constructor(opts: SourceChecksOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.retryIntervalMs = opts.retryIntervalMs ?? 5_000;
    this.retryForMs = opts.retryForMs ?? 60_000;
    this.sweepIntervalMs = opts.sweepIntervalMs ?? 60_000;
    this.sweepActiveForMs = opts.sweepActiveForMs ?? 600_000;
  }

  /** Number of registered checks (running, or waiting for their delete to confirm). */
  get size(): number {
    return this.entries.size;
  }

  /** Flow ids of every registered check. */
  registeredFlowIds(): Set<string> {
    return new Set([...this.entries.values()].map((e) => e.flowId));
  }

  /** Flow ids whose delete is waiting for a retry. */
  pendingFlowIds(): string[] {
    return [...this.pending.keys()];
  }

  /**
   * Register a check synchronously, choosing its flow id (§2.6 rule 1), or
   * say why not.
   */
  register(sourceId: string, maxConcurrent: number): { ok: true; entry: CheckEntry } | { ok: false; reason: 'checking' | 'check-limit' } {
    if (this.entries.has(sourceId)) return { ok: false, reason: 'checking' };
    if (this.entries.size >= maxConcurrent) return { ok: false, reason: 'check-limit' };
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });
    const entry: CheckEntry = { flowId: randomUUID(), abort: new AbortController(), done, resolveDone };
    this.entries.set(sourceId, entry);
    this.lastCheckAt = this.now();
    return { ok: true, entry };
  }

  private release(sourceId: string, entry: CheckEntry): void {
    if (this.entries.get(sourceId) === entry) this.entries.delete(sourceId);
    entry.resolveDone();
  }

  /**
   * Abort every registered check of these sources for the starting production
   * and wait (at most `timeoutMs`) until their flows are deleted. Resolves
   * true when they all finished in time. Never throws.
   */
  async cancel(sourceIds: ReadonlyArray<string>, productionId: string, opts: { timeoutMs: number; log?: WarnLogger }): Promise<boolean> {
    const waits: Promise<void>[] = [];
    for (const id of new Set(sourceIds)) {
      const entry = this.entries.get(id);
      if (!entry) continue;
      if (!entry.abort.signal.aborted) {
        entry.cancelledBy = productionId;
        entry.abort.abort();
      }
      waits.push(entry.done);
    }
    if (waits.length === 0) return true;
    const finished = await orAfter(Promise.all(waits).then(() => true), opts.timeoutMs, false);
    if (!finished) {
      opts.log?.warn({ productionId, sourceIds }, 'source check flows not deleted within the wait; activation goes on');
    }
    return finished;
  }

  /** Abort every running check and wait (at most `timeoutMs`) for their deletes (shutdown). */
  async shutdown(timeoutMs: number): Promise<void> {
    const waits: Promise<void>[] = [];
    for (const entry of this.entries.values()) {
      if (!entry.abort.signal.aborted) entry.abort.abort();
      waits.push(entry.done);
    }
    this.stopTimers();
    if (waits.length > 0) await orAfter(Promise.all(waits).then(() => undefined), timeoutMs, undefined);
  }

  /** Stop the retry and sweep timers (shutdown, tests). */
  stopTimers(): void {
    if (this.retryTimer) clearInterval(this.retryTimer);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.retryTimer = null;
    this.sweepTimer = null;
  }

  // -- cleanup layers 2 and 3 ------------------------------------------------

  private addPending(sourceId: string, entry: CheckEntry): void {
    this.pending.set(entry.flowId, { sourceId, entry, until: this.now() + this.retryForMs });
    if (!this.retryTimer) {
      this.retryTimer = setInterval(() => { void this.retryPendingDeletes(); }, this.retryIntervalMs);
      this.retryTimer.unref?.();
    }
    this.ensureSweepTimer();
  }

  /** One pass of the delete retry list (layer 2). Exposed for tests. */
  async retryPendingDeletes(): Promise<void> {
    const deps = this.cleanup;
    if (!deps) return;
    let strom: SourceCheckStrom;
    try {
      strom = await deps.strom();
    } catch {
      return;
    }
    for (const [flowId, item] of [...this.pending]) {
      const cleanup = await deleteCheckFlow(strom, flowId, DELETE_CAP_MS);
      if (cleanup === 'done') {
        this.pending.delete(flowId);
        this.release(item.sourceId, item.entry);
      } else if (this.now() >= item.until) {
        // Give up retrying; the sweep deletes it (older than 30 s) and the
        // source can be checked again.
        this.pending.delete(flowId);
        this.release(item.sourceId, item.entry);
        deps.log.warn({ flowId, sourceId: item.sourceId }, 'source check flow delete still failing after retries; left to the sweep');
      }
    }
    if (this.pending.size === 0 && this.retryTimer) {
      clearInterval(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private ensureSweepTimer(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      if (this.pending.size === 0 && this.now() - this.lastCheckAt > this.sweepActiveForMs) {
        if (this.sweepTimer) clearInterval(this.sweepTimer);
        this.sweepTimer = null;
        return;
      }
      const deps = this.cleanup;
      if (!deps) return;
      void deps.strom()
        .then((strom) => this.sweep(strom, deps.ownerId, deps.log))
        .catch(() => undefined);
    }, this.sweepIntervalMs);
    this.sweepTimer.unref?.();
  }

  /**
   * Delete this owner's check flows that are older than 30 s or not
   * registered (layer 3), or all of them (`all`, startup, layer 4). A
   * registered check whose flow is gone is released. Strom unreachable =
   * skipped. Never throws. Returns the deleted flow ids.
   */
  async sweep(strom: SourceCheckStrom, ownerId: string, log: Pick<FastifyBaseLogger, 'warn' | 'info'>, opts: { all?: boolean } = {}): Promise<string[]> {
    let flows: FlowListResponse['flows'];
    try {
      flows = (await strom.flows.list(5_000))?.flows ?? [];
    } catch (err: unknown) {
      log.warn({ err: err instanceof Error ? err.message : String(err) }, 'source check sweep skipped: Strom flow list failed');
      return [];
    }
    const targets = selectSweepTargets(flows, ownerId, this.registeredFlowIds(), this.now(), opts);
    const deleted: string[] = [];
    for (const flowId of targets) {
      if ((await deleteCheckFlow(strom, flowId, DELETE_CAP_MS)) === 'done') deleted.push(flowId);
    }
    if (deleted.length > 0) log.info({ flowIds: deleted }, 'source check sweep deleted leftover check flows');
    // Pending deletes whose flow is gone (deleted now, or no longer listed) are done.
    const listed = new Set(flows.map((f) => f.id));
    for (const [flowId, item] of [...this.pending]) {
      if (deleted.includes(flowId) || !listed.has(flowId)) {
        this.pending.delete(flowId);
        this.release(item.sourceId, item.entry);
      }
    }
    return deleted;
  }

  // -- the check ---------------------------------------------------------------

  /** Run one check of a saved source (spec §2). Never leaves a flow unowned. */
  async check(sourceId: string, deps: SourceCheckDeps): Promise<SourceCheckOutcome> {
    const now = this.now;
    const t0 = now();
    const mark = (offset: number): number => t0 + offset;
    /** Timeout for a call: its step cap, clamped to the time left before its mark. */
    const budget = (cap: number, offset: number): number => Math.max(1, Math.min(cap, mark(offset) - now()));
    const common = (): ResultCommon => ({ sourceId, checkedAt: new Date().toISOString(), durationMs: Math.max(0, now() - t0) });
    let doc!: SourceDoc;
    const ok = (body: SourceCheckResult): SourceCheckOutcome => ({ status: 200, body, source: doc });
    const httpError = (statusCode: 404 | 503, error: string): SourceCheckOutcome => ({ status: statusCode, body: { error, statusCode } });
    this.cleanup = { strom: deps.strom, ownerId: deps.ownerId, log: deps.log };

    // Load the saved source (inside the pre-flow mark).
    try {
      doc = await beforeMark(deps.getSource(sourceId), mark(SOURCE_CHECK_MARKS.preFlow), now);
    } catch (err: unknown) {
      if (err instanceof DeadlineError) return httpError(503, ERR_COULD_NOT_START);
      if (isDocNotFoundError(err)) return httpError(404, 'Source not found');
      deps.log.warn({ sourceId, err: err instanceof Error ? err.message : String(err) }, 'source check: source read failed');
      return httpError(503, ERR_COULD_NOT_START);
    }
    if (doc.streamType !== 'srt') {
      return ok({ ...common(), result: 'unsupported-type', streamType: doc.streamType });
    }

    // 1. Register first (synchronously, before any await).
    const reg = this.register(sourceId, deps.maxConcurrent);
    if (!reg.ok) return ok({ ...common(), result: 'busy', reason: reg.reason });
    const entry = reg.entry;
    this.ensureSweepTimer();
    const mode = sourceCheckMode(doc.address);

    type PreFlow =
      | { kind: 'result'; body: SourceCheckResult }
      | { kind: 'go'; address: string };
    const preFlow = async (): Promise<PreFlow> => {
      // 2. Then read productions.
      const live = await deps.findLiveProductions();
      const inLive = live.find((p) => (p.sources ?? []).some((s) => s.sourceId === sourceId));
      if (inLive) return { kind: 'result', body: { ...common(), result: 'busy', reason: 'live', productionId: inLive._id } };
      let address: string;
      try {
        address = decryptAddressPassphrase(doc.address);
      } catch {
        return { kind: 'result', body: { ...common(), result: 'unreachable', mode, reason: 'passphrase-unreadable', cleanup: 'done' } };
      }
      // Same SRT target live through another source doc.
      const target = srtTargetKey(address);
      const otherIds = [...new Set(live.flatMap((p) => (p.sources ?? []).map((s) => s.sourceId)))].filter((id) => id !== sourceId);
      if (target && otherIds.length > 0) {
        const others = await deps.getSources(otherIds);
        for (const other of others) {
          if (other.streamType !== 'srt' && other.streamType !== 'efp') continue;
          let otherAddress: string;
          try {
            otherAddress = decryptAddressPassphrase(other.address);
          } catch {
            continue;
          }
          if (srtTargetKey(otherAddress) !== target) continue;
          const prod = live.find((p) => (p.sources ?? []).some((s) => s.sourceId === other._id));
          return {
            kind: 'result',
            body: { ...common(), result: 'busy', reason: 'address-in-use', ...(prod ? { productionId: prod._id } : {}), otherSourceId: other._id },
          };
        }
      }
      // The stored-value rules, re-applied at check time (§2.3).
      try {
        srtUrl(address);
      } catch {
        return { kind: 'result', body: { ...common(), result: 'unreachable', mode, reason: 'address-not-allowed', cleanup: 'done' } };
      }
      // Strom's capability report, raced against at most 1 s (a cold read counts as unknown).
      const capsMs = Math.min(CAPABILITIES_CAP_MS, mark(SOURCE_CHECK_MARKS.preFlow) - now());
      const caps = await orAfter(deps.capabilities().catch(() => UNKNOWN_CAPABILITIES), capsMs, UNKNOWN_CAPABILITIES);
      const connect = resolveSrtConnect(address, { stromUrl: deps.stromUrl, srtPublicHost: deps.srtPublicHost, strom: caps });
      const cannot = [connect?.warning, connect?.reason].find((c) => c !== undefined && CANNOT_RECEIVE.has(c));
      if (cannot) {
        return { kind: 'result', body: { ...common(), result: 'unreachable', mode, reason: 'strom-cannot-receive', detail: cannot, cleanup: 'done' } };
      }
      return { kind: 'go', address };
    };

    let pre: PreFlow;
    try {
      pre = await beforeMark(preFlow(), mark(SOURCE_CHECK_MARKS.preFlow), now);
    } catch (err: unknown) {
      this.release(sourceId, entry);
      if (!(err instanceof DeadlineError)) {
        deps.log.warn({ sourceId, err: err instanceof Error ? err.message : String(err) }, 'source check: pre-flow step failed');
      }
      return httpError(503, ERR_COULD_NOT_START);
    }
    if (pre.kind === 'result') {
      this.release(sourceId, entry);
      return ok(pre.body);
    }

    const { address } = pre;
    const flowId = entry.flowId;
    const signal = entry.abort.signal;
    const secrets = passphrasesOf(address);
    const scrub = (msg: string): string => truncateText(scrubUrlSecrets(scrubSecrets(msg, secrets)), 300);

    let strom: SourceCheckStrom;
    try {
      strom = await beforeMark(deps.strom(), mark(SOURCE_CHECK_MARKS.create), now);
    } catch {
      this.release(sourceId, entry);
      return httpError(503, ERR_STROM_UNAVAILABLE);
    }

    let result: SourceCheckResult | null = null;
    let unavailable = false;
    const failed = (detail: string): SourceCheckResult =>
      ({ ...common(), result: 'unreachable', mode, reason: 'flow-failed', detail, cleanup: 'done' });

    // 3. Then create the flow. From here on, the flow may exist: the delete below always runs.
    try {
      await strom.flows.create(
        buildCheckFlow({ flowId, sourceId, ownerId: deps.ownerId, startedAtMs: t0, address, latency: doc.latency ?? 125 }),
        budget(CREATE_CAP_MS, SOURCE_CHECK_MARKS.create),
      );
    } catch (err: unknown) {
      if (isStromRefusal(err, true)) result = failed(scrub((err as Error).message));
      else unavailable = true;
    }
    if (!result && !unavailable && !signal.aborted) {
      try {
        await strom.flows.start(flowId, budget(START_CAP_MS, SOURCE_CHECK_MARKS.start));
      } catch (err: unknown) {
        if (isStromRefusal(err, false)) result = failed(scrub((err as Error).message));
        else unavailable = true;
      }
    }
    if (!result && !unavailable && !signal.aborted) {
      result = await this.observe(strom, flowId, mode, now() /* flow started */, deps.windowMs, t0, signal, common, failed);
    }

    // Delete (layer 1). `done` once Strom confirmed (204/404); otherwise the retry list owns it.
    const left = mark(SOURCE_CHECK_MARKS.delete) - now();
    const cleanup: SourceCheckCleanup = left >= MIN_DELETE_MS
      ? await deleteCheckFlow(strom, flowId, Math.min(DELETE_CAP_MS, left))
      : 'pending';
    if (cleanup === 'done') {
      this.release(sourceId, entry);
    } else {
      deps.log.warn({ flowId, sourceId }, 'source check flow delete not confirmed; retrying in the background');
      this.addPending(sourceId, entry);
    }

    if (signal.aborted) {
      if (entry.cancelledBy) {
        return ok({ ...common(), result: 'busy', reason: 'production-starting', productionId: entry.cancelledBy });
      }
      return httpError(503, ERR_INTERRUPTED);
    }
    if (unavailable || !result) return httpError(503, ERR_STROM_UNAVAILABLE);
    if ('cleanup' in result) result = { ...result, cleanup };
    return ok({ ...result, checkedAt: new Date().toISOString(), durationMs: Math.max(0, now() - t0) });
  }

  /** The observation window and the outcome mapping (§2.5). Null when aborted. */
  private async observe(
    strom: SourceCheckStrom,
    flowId: string,
    mode: SourceCheckMode,
    flowStartedAt: number,
    windowMs: number,
    t0: number,
    signal: AbortSignal,
    common: () => ResultCommon,
    failed: (detail: string) => SourceCheckResult,
  ): Promise<SourceCheckResult | null> {
    const now = this.now;
    const windowEnd = Math.min(flowStartedAt + windowMs, t0 + SOURCE_CHECK_MARKS.windowEnd);
    const sending = (s: PadCapsSnapshot): SourceCheckResult =>
      ({ ...common(), result: 'sending', mode, video: s.video, audioStreams: s.audioStreams, cleanup: 'done' });
    let last: PadCapsSnapshot | null = null;
    let previousSignature: string | null = null;
    for (;;) {
      if (signal.aborted) return null;
      const pollStart = now();
      if (windowEnd - pollStart < MIN_POLL_MS) break;
      let padCaps: Record<string, unknown> | null = null;
      try {
        padCaps = await strom.flows.padCaps(flowId, Math.min(POLL_CAP_MS, windowEnd - pollStart));
      } catch (err: unknown) {
        // 404 once started = the flow stopped by itself; anything else = no new caps.
        if (err instanceof StromClientError && err.status === 404) return failed('the check flow stopped');
      }
      if (padCaps) {
        const snap = padCapsSnapshot(padCaps, CHECK_INPUT_BLOCK_ID);
        if (snap.count > 0) {
          // Early exit: something decoded and the negotiated pads did not change between two polls.
          if (snap.signature === previousSignature) return sending(snap);
          last = snap;
          previousSignature = snap.signature;
        }
      }
      await sleep(Math.min(pollStart + POLL_INTERVAL_MS, windowEnd) - now(), signal);
    }
    if (signal.aborted) return null;
    if (last && last.count > 0) return sending(last);

    // Nothing decoded: did SRT data arrive at all?
    let received = false;
    const statsLeft = t0 + SOURCE_CHECK_MARKS.srtStats - now();
    if (statsLeft > 0) {
      try {
        received = srtDataReceived(await strom.flows.srtStats(flowId, Math.min(SRT_STATS_CAP_MS, statsLeft)), CHECK_INPUT_BLOCK_ID);
      } catch {
        received = false; // unreadable (or an older Strom without the route) = not connected
      }
    }
    if (received) return { ...common(), result: 'unreachable', mode, reason: 'no-media', cleanup: 'done' };
    if (mode === 'listener' || mode === 'relay') return { ...common(), result: 'waiting-for-connection', mode, cleanup: 'done' };
    return { ...common(), result: 'unreachable', mode, reason: 'no-connection', cleanup: 'done' };
  }
}

/**
 * Whether a Strom error is Strom refusing the flow (`flow-failed`) rather than
 * Strom not answering (503). Start: a `400`/`500` JSON error body. Create:
 * any 4xx other than 401/403 (Strom refused the flow) as well.
 */
function isStromRefusal(err: unknown, create: boolean): boolean {
  if (!(err instanceof StromClientError)) return false;
  if (err.message.includes('non-JSON response')) return false;
  if (err.status === 400 || err.status === 500) return true;
  return create && err.status > 400 && err.status < 500 && err.status !== 401 && err.status !== 403;
}

/** `DELETE` a check flow: `done` on 204 or 404, `pending` on anything else (error, timeout). */
async function deleteCheckFlow(strom: SourceCheckStrom, flowId: string, timeoutMs: number): Promise<SourceCheckCleanup> {
  try {
    await strom.flows.delete(flowId, timeoutMs);
    return 'done';
  } catch (err: unknown) {
    if (err instanceof StromClientError && err.status === 404) return 'done';
    return 'pending';
  }
}

/** The process-wide check registry (one Open Live process per instance). */
export const sourceChecks = new SourceChecks();

/**
 * Called by activation before it builds its flow (§2.6 rule 4): abort every
 * check of these sources and wait (at most `timeoutMs`) for their deletes.
 */
export function cancelSourceChecks(
  sourceIds: ReadonlyArray<string>,
  productionId: string,
  opts: { timeoutMs: number; log?: WarnLogger },
): Promise<boolean> {
  return sourceChecks.cancel(sourceIds, productionId, opts);
}
