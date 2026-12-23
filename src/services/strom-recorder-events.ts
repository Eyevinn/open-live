/**
 * Shared Strom recorder-event listener (issue #556).
 *
 * One Strom WebSocket, opened while at least one subscriber exists, carries
 * `RecorderFileChanged` for every recording production. Consumers subscribe
 * instead of opening a socket per production, so the live part upload and a
 * future per-input recording index (draft PR #411) can share it.
 *
 * The socket reconnects with exponential backoff while anyone is subscribed,
 * taking a fresh Strom token each time (in OSC mode the token is a short-lived
 * SAT). After every (re)connect each subscriber's `onConnected` runs, so it can
 * catch up on events it missed while the socket was down. Lifecycle is the
 * caller's: subscribe on activate, unsubscribe on deactivate and on production
 * delete (the same rule as issue #426).
 *
 * Part 0 of an activation opens as soon as the flow starts, before activation
 * reaches `active` and the live sessions subscribe (spec iso-input-recording.md
 * §6). So the socket keeps a short buffer of recent events, and a subscriber
 * that names a flow gets that flow's buffered events replayed first, with the
 * time open-live originally received them. Activation holds the socket open
 * from before `flows.start` ({@link holdRecorderEvents}) so those events are
 * received at all.
 *
 * The same socket carries the TAMS Output events (OL-81 ticket 4, spec
 * tams-capture.md §4.6 step 4): `TamsSegmentRegistered` and `TamsError` are
 * passed to subscribers' `onTamsEvent`. A TAMS Output sends one event per
 * segment, so its replay buffer keeps only the newest segment and the newest
 * error per (flow, block) — all the capture status needs — and never crowds
 * the recorder events out of theirs.
 *
 * It also carries `MpegTsSrtAudioMap` (issue #591, strom#1397), passed to
 * subscribers' `onAudioMap`. Only the newest one per (flow, block) matters, so
 * that is all its replay buffer keeps.
 *
 * And the flow lifecycle events `FlowStopped`, `FlowStateChanged` and
 * `PipelineError` (issue #697), passed to subscribers' `onFlowEvent` for the
 * flow-health service. These are live-only: nothing is buffered or replayed
 * (a subscriber catches up with its own `onConnected`). A `PipelineWarning`
 * goes the same way, but only when it carries Strom's `contained` marker
 * (issue #704, Eyevinn/strom#1527); an ordinary warning is dropped here.
 *
 * And the WHIP ingest events `WhipSessionStarted`, `WhipSessionEnded` and
 * `BlockHealthChanged` (issue #440, strom#1702 / strom#1586), passed unchanged
 * to subscribers' `onWhipEvent` for the WHIP ingest relay. Live-only as well.
 */
import { config } from '../config.js';
import { StromClient, type FlowEvent } from '../lib/strom.js';
import { getStromToken } from '../lib/strom-token.js';

/** A recorder opened `filename`: its first file, or the next after a split. */
export interface RecorderFileEvent {
  flowId: string;
  blockId: string;
  /** Strom media path, relative to the media root. */
  filename: string;
  /** The file's t=0 in UTC microseconds, when Strom reports it (Eyevinn/strom#944). */
  startUtcUs?: number;
  /** Wall-clock ms when open-live received the event; kept on a replay from the buffer. */
  receivedAtMs: number;
}

/**
 * A TAMS Output event (Strom `types/src/events.rs` @ `1654bec`): a segment was
 * uploaded and registered, or an upload/registration failed.
 */
export type TamsOutputEvent =
  | {
      kind: 'segment';
      flowId: string;
      blockId: string;
      /** TAMS flow id the segment was registered on. */
      tamsFlowId: string;
      /** TAMS timerange `[<sec>:<ns>_<sec>:<ns>)`. */
      timerange: string;
      receivedAtMs: number;
    }
  | {
      kind: 'error';
      flowId: string;
      blockId: string;
      /** Strom's human-readable error text (upstream-controlled). */
      error: string;
      receivedAtMs: number;
    };

/**
 * A `MpegTsSrtAudioMap` event (Strom `types/src/events.rs` @ `fac36ae6`): which
 * feed stream each audio output of an MPEG-TS/SRT input carries.
 */
export interface AudioMapEvent {
  flowId: string;
  blockId: string;
  /** One entry per audio output, `outputs[k]` = `audio_out_<k>`. */
  outputs: Array<{ pid: number | null; fallback: boolean }>;
  receivedAtMs: number;
}

/**
 * A Strom flow lifecycle event (Strom `types/src/events.rs`, issue #697): the
 * flow was stopped, its pipeline changed state, or a pipeline element failed.
 */
export type FlowLifecycleEvent =
  | { kind: 'stopped'; flowId: string }
  | {
      kind: 'state';
      flowId: string;
      /** Strom's `PipelineState` name: "Null" | "Ready" | "Paused" | "Playing". */
      state: string;
    }
  | {
      kind: 'error';
      flowId: string;
      /** GStreamer's human-readable message (upstream-controlled text). */
      error: string;
      /** The failing element, when GStreamer named one. */
      source?: string;
    }
  | {
      /**
       * A `PipelineWarning` that carries Strom's `contained` marker (issue #704,
       * Eyevinn/strom#1527): part of the flow failed, was cut off so the rest
       * keeps running, and stays off until the flow restarts. Ordinary
       * warnings are never dispatched.
       */
      kind: 'contained';
      flowId: string;
      /** GStreamer's human-readable warning text (upstream-controlled text). */
      warning: string;
      /** `contained.block_id`: the block that failed. */
      blockId: string;
      /** `contained.part`: the part inside the block, when not the whole block. */
      part?: string;
      /** The element that posted the warning, when GStreamer named one. */
      source?: string;
    };

/** The Strom frames the WHIP ingest relay consumes (issue #440). */
export type WhipIngestFlowEvent = Extract<FlowEvent, { type: 'WhipSessionStarted' | 'WhipSessionEnded' | 'BlockHealthChanged' }>;

export interface RecorderEventSubscriber {
  onFileChanged?(event: RecorderFileEvent): void;
  /** `TamsSegmentRegistered` / `TamsError` (spec tams-capture.md §4.6 step 4). */
  onTamsEvent?(event: TamsOutputEvent): void;
  /** `MpegTsSrtAudioMap` (issue #591). */
  onAudioMap?(event: AudioMapEvent): void;
  /**
   * `FlowStopped` / `FlowStateChanged` / `PipelineError` (issue #697) and a
   * `PipelineWarning` with `contained` (issue #704). Never replayed.
   */
  onFlowEvent?(event: FlowLifecycleEvent): void;
  /**
   * `WhipSessionStarted` / `WhipSessionEnded` / `BlockHealthChanged` (issue
   * #440), as received; the subscriber validates the payload. Never replayed.
   */
  onWhipEvent?(event: WhipIngestFlowEvent): void;
  /**
   * Runs after every (re)connect of the shared socket, and at subscribe time
   * when the socket is already open. Events sent while it was down are lost.
   */
  onConnected?(): void;
}

/** Callbacks the socket factory wires to one connection attempt. */
export interface RecorderSocketHandlers {
  onEvent(event: FlowEvent): void;
  onOpen(): void;
  onClose(): void;
}

/**
 * Opens one Strom event socket. Resolves to a function that closes it. A
 * rejection, or `onClose` without `onOpen`, counts as a failed attempt.
 */
export type RecorderSocketFactory = (handlers: RecorderSocketHandlers) => Promise<() => void>;

const defaultFactory: RecorderSocketFactory = async (h) => {
  const strom = new StromClient({ baseUrl: config.stromUrl, token: await getStromToken(config.stromToken) });
  return strom.connectWebSocket(h.onEvent, h.onClose, h.onOpen);
};

export const RECONNECT_BASE_MS = 1000;
export const RECONNECT_MAX_MS = 30_000;
/**
 * How long a received event stays in the replay buffer. Covers activation from
 * `flows.start` to `active`: the running-poll timeout (30 s) plus the
 * multiview lookup and the doc writes.
 */
export const RECENT_EVENT_TTL_MS = 120_000;
/** Most events the replay buffer keeps, over every flow. */
export const RECENT_EVENT_MAX = 1000;

let factory: RecorderSocketFactory = defaultFactory;
const subscribers = new Set<RecorderEventSubscriber>();
/** Bumped on every connect and on shutdown, so a stale socket's callbacks are ignored. */
let generation = 0;
let closeSocket: (() => void) | undefined;
let connected = false;
let failedAttempts = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
/** Recent events, oldest first, for replay to a new subscriber of the same flow. */
let recent: RecorderFileEvent[] = [];
/**
 * Newest TAMS segment and newest TAMS error per `flowId\nblockId`, for re-delivery
 * (Map order = first sighting; pruned by the same TTL and cap as `recent`).
 */
let recentTams = new Map<string, { segment?: TamsOutputEvent; error?: TamsOutputEvent }>();
/** Newest audio map per `flowId\nblockId` (same TTL and cap as `recent`). */
let recentAudioMaps = new Map<string, AudioMapEvent>();
/** Resolved on the next connect attempt's outcome (open or failure); see {@link holdRecorderEvents}. */
let attemptWaiters: Array<() => void> = [];

/** Delay before reconnect attempt `n` (from 0): 1 s doubling to 30 s. */
export function reconnectDelayMs(attempt: number): number {
  return Math.min(RECONNECT_BASE_MS * 2 ** attempt, RECONNECT_MAX_MS);
}

function settleAttemptWaiters(): void {
  const waiters = attemptWaiters;
  attemptWaiters = [];
  for (const w of waiters) w();
}

function pruneRecent(now: number): void {
  const firstFresh = recent.findIndex((e) => now - e.receivedAtMs <= RECENT_EVENT_TTL_MS);
  if (firstFresh < 0) recent = [];
  else if (firstFresh > 0) recent = recent.slice(firstFresh);
  if (recent.length > RECENT_EVENT_MAX) recent = recent.slice(recent.length - RECENT_EVENT_MAX);
  const fresh = (e: TamsOutputEvent | undefined) => (e && now - e.receivedAtMs <= RECENT_EVENT_TTL_MS ? e : undefined);
  for (const [key, entry] of recentTams) {
    const segment = fresh(entry.segment);
    const error = fresh(entry.error);
    if (!segment && !error) recentTams.delete(key);
    else recentTams.set(key, { ...(segment ? { segment } : {}), ...(error ? { error } : {}) });
  }
  // Oldest first sighting goes first.
  for (const key of recentTams.keys()) {
    if (recentTams.size <= RECENT_EVENT_MAX) break;
    recentTams.delete(key);
  }
  for (const [key, e] of recentAudioMaps) {
    if (now - e.receivedAtMs > RECENT_EVENT_TTL_MS) recentAudioMaps.delete(key);
  }
  for (const key of recentAudioMaps.keys()) {
    if (recentAudioMaps.size <= RECENT_EVENT_MAX) break;
    recentAudioMaps.delete(key);
  }
}

/** A well-formed `MpegTsSrtAudioMap` frame as an {@link AudioMapEvent}, else null. */
function toAudioMapEvent(event: FlowEvent, receivedAtMs: number): AudioMapEvent | null {
  if (event.type !== 'MpegTsSrtAudioMap') return null;
  const { flow_id, block_id, outputs } = event.data ?? ({} as Partial<typeof event.data>);
  if (typeof flow_id !== 'string' || typeof block_id !== 'string' || !Array.isArray(outputs)) return null;
  const mapped: AudioMapEvent['outputs'] = [];
  for (const o of outputs as unknown[]) {
    if (!o || typeof o !== 'object') return null;
    const { pid, fallback } = o as { pid?: unknown; fallback?: unknown };
    if (typeof fallback !== 'boolean') return null;
    mapped.push({ pid: typeof pid === 'number' && Number.isFinite(pid) ? pid : null, fallback });
  }
  return { flowId: flow_id, blockId: block_id, outputs: mapped, receivedAtMs };
}

function dispatchAudioMap(audioMap: AudioMapEvent): void {
  const key = `${audioMap.flowId}\n${audioMap.blockId}`;
  // Re-inserted so Map order stays oldest-first for the cap.
  recentAudioMaps.delete(key);
  recentAudioMaps.set(key, audioMap);
  pruneRecent(audioMap.receivedAtMs);
  for (const sub of [...subscribers]) {
    if (!sub.onAudioMap) continue;
    try {
      sub.onAudioMap(audioMap);
    } catch (err) {
      console.error('[strom-recorder-events] subscriber failed on MpegTsSrtAudioMap', err);
    }
  }
}

/** A well-formed `TamsSegmentRegistered` / `TamsError` frame as a {@link TamsOutputEvent}, else null. */
function toTamsEvent(event: FlowEvent, receivedAtMs: number): TamsOutputEvent | null {
  if (event.type === 'TamsSegmentRegistered') {
    const { flow_id, block_id, tams_flow_id, timerange } = event.data ?? ({} as Partial<typeof event.data>);
    if (typeof flow_id !== 'string' || typeof block_id !== 'string' || typeof tams_flow_id !== 'string' || typeof timerange !== 'string') {
      return null;
    }
    return { kind: 'segment', flowId: flow_id, blockId: block_id, tamsFlowId: tams_flow_id, timerange, receivedAtMs };
  }
  if (event.type === 'TamsError') {
    const { flow_id, block_id, error } = event.data ?? ({} as Partial<typeof event.data>);
    if (typeof flow_id !== 'string' || typeof block_id !== 'string' || typeof error !== 'string') return null;
    return { kind: 'error', flowId: flow_id, blockId: block_id, error, receivedAtMs };
  }
  return null;
}

function dispatchTams(tamsEvent: TamsOutputEvent): void {
  const key = `${tamsEvent.flowId}\n${tamsEvent.blockId}`;
  recentTams.set(key, { ...recentTams.get(key), [tamsEvent.kind]: tamsEvent });
  pruneRecent(tamsEvent.receivedAtMs);
  for (const sub of [...subscribers]) {
    if (!sub.onTamsEvent) continue;
    try {
      sub.onTamsEvent(tamsEvent);
    } catch (err) {
      console.error('[strom-recorder-events] subscriber failed on a TAMS event', err);
    }
  }
}

/** A well-formed flow lifecycle frame as a {@link FlowLifecycleEvent}, else null. */
function toFlowLifecycleEvent(event: FlowEvent): FlowLifecycleEvent | null {
  if (event.type === 'FlowStopped') {
    const { flow_id } = event.data ?? ({} as Partial<typeof event.data>);
    return typeof flow_id === 'string' ? { kind: 'stopped', flowId: flow_id } : null;
  }
  if (event.type === 'FlowStateChanged') {
    const { flow_id, state } = event.data ?? ({} as Partial<typeof event.data>);
    if (typeof flow_id !== 'string' || typeof state !== 'string') return null;
    return { kind: 'state', flowId: flow_id, state };
  }
  if (event.type === 'PipelineError') {
    const { flow_id, error, source } = event.data ?? ({} as Partial<typeof event.data>);
    if (typeof flow_id !== 'string' || typeof error !== 'string') return null;
    return { kind: 'error', flowId: flow_id, error, ...(typeof source === 'string' ? { source } : {}) };
  }
  if (event.type === 'PipelineWarning') {
    // Only a contained failure (issue #704): an ordinary warning stays ignored.
    const { flow_id, warning, source, contained } = event.data ?? ({} as Partial<typeof event.data>);
    if (typeof flow_id !== 'string' || typeof warning !== 'string') return null;
    if (!contained || typeof contained !== 'object' || typeof contained.block_id !== 'string' || !contained.block_id) return null;
    return {
      kind: 'contained',
      flowId: flow_id,
      warning,
      blockId: contained.block_id,
      ...(typeof contained.part === 'string' ? { part: contained.part } : {}),
      ...(typeof source === 'string' ? { source } : {}),
    };
  }
  return null;
}

function dispatchFlowEvent(flowEvent: FlowLifecycleEvent): void {
  for (const sub of [...subscribers]) {
    if (!sub.onFlowEvent) continue;
    try {
      sub.onFlowEvent(flowEvent);
    } catch (err) {
      console.error('[strom-recorder-events] subscriber failed on a flow lifecycle event', err);
    }
  }
}

function dispatchWhipEvent(event: WhipIngestFlowEvent): void {
  for (const sub of [...subscribers]) {
    if (!sub.onWhipEvent) continue;
    try {
      sub.onWhipEvent(event);
    } catch (err) {
      console.error(`[strom-recorder-events] subscriber failed on ${event.type}`, err);
    }
  }
}

function dispatch(event: FlowEvent): void {
  if (event.type === 'WhipSessionStarted' || event.type === 'WhipSessionEnded' || event.type === 'BlockHealthChanged') {
    dispatchWhipEvent(event);
    return;
  }
  if (event.type === 'FlowStopped' || event.type === 'FlowStateChanged' || event.type === 'PipelineError' || event.type === 'PipelineWarning') {
    const flowEvent = toFlowLifecycleEvent(event);
    if (flowEvent) dispatchFlowEvent(flowEvent);
    return;
  }
  if (event.type === 'MpegTsSrtAudioMap') {
    const audioMap = toAudioMapEvent(event, Date.now());
    if (audioMap) dispatchAudioMap(audioMap);
    return;
  }
  if (event.type === 'TamsSegmentRegistered' || event.type === 'TamsError') {
    const tamsEvent = toTamsEvent(event, Date.now());
    if (tamsEvent) dispatchTams(tamsEvent);
    return;
  }
  if (event.type !== 'RecorderFileChanged') return;
  const { flow_id, block_id, filename, start_utc_us } = event.data ?? ({} as Partial<typeof event.data>);
  if (typeof flow_id !== 'string' || typeof block_id !== 'string' || typeof filename !== 'string') return;
  const fileEvent: RecorderFileEvent = {
    flowId: flow_id,
    blockId: block_id,
    filename,
    ...(typeof start_utc_us === 'number' && Number.isFinite(start_utc_us) ? { startUtcUs: start_utc_us } : {}),
    receivedAtMs: Date.now(),
  };
  recent.push(fileEvent);
  pruneRecent(fileEvent.receivedAtMs);
  for (const sub of [...subscribers]) {
    if (!sub.onFileChanged) continue;
    try {
      sub.onFileChanged(fileEvent);
    } catch (err) {
      console.error('[strom-recorder-events] subscriber failed on RecorderFileChanged', err);
    }
  }
}

function notifyConnected(sub: RecorderEventSubscriber): void {
  try {
    sub.onConnected?.();
  } catch (err) {
    console.error('[strom-recorder-events] subscriber failed on connect', err);
  }
}

function scheduleReconnect(): void {
  if (subscribers.size === 0 || reconnectTimer) return;
  const delay = reconnectDelayMs(failedAttempts);
  failedAttempts++;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    connect();
  }, delay);
  reconnectTimer.unref?.();
}

function connect(): void {
  if (subscribers.size === 0) return;
  const gen = ++generation;
  connected = false;
  factory({
    onEvent: (event) => {
      if (gen === generation) dispatch(event);
    },
    onOpen: () => {
      if (gen !== generation) return;
      connected = true;
      failedAttempts = 0;
      settleAttemptWaiters();
      for (const sub of [...subscribers]) notifyConnected(sub);
    },
    onClose: () => {
      if (gen !== generation) return;
      connected = false;
      closeSocket = undefined;
      settleAttemptWaiters();
      scheduleReconnect();
    },
  }).then(
    (close) => {
      if (gen !== generation) {
        close();
        return;
      }
      closeSocket = close;
    },
    (err: unknown) => {
      if (gen !== generation) return;
      console.warn('[strom-recorder-events] cannot open the Strom event socket, retrying', err instanceof Error ? err.message : err);
      settleAttemptWaiters();
      scheduleReconnect();
    },
  );
}

function shutdown(): void {
  generation++;
  connected = false;
  failedAttempts = 0;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
  const close = closeSocket;
  closeSocket = undefined;
  close?.();
  // Nothing is received while closed, so nothing older may be replayed later
  // as if it were recent.
  recent = [];
  recentTams = new Map();
  recentAudioMaps = new Map();
  settleAttemptWaiters();
}

export interface SubscribeOptions {
  /**
   * Replay this flow's buffered events to the subscriber first, in arrival
   * order and with their original `receivedAtMs`, before any live event.
   */
  replayFlowId?: string;
}

/**
 * Subscribes to recorder events. Opens the shared socket for the first
 * subscriber; returns an unsubscribe function that closes it after the last.
 */
export function subscribeRecorderEvents(sub: RecorderEventSubscriber, opts: SubscribeOptions = {}): () => void {
  subscribers.add(sub);
  if (opts.replayFlowId !== undefined) {
    pruneRecent(Date.now());
    if (sub.onFileChanged) {
      for (const event of recent.filter((e) => e.flowId === opts.replayFlowId)) {
        try {
          sub.onFileChanged(event);
        } catch (err) {
          console.error('[strom-recorder-events] subscriber failed on a replayed RecorderFileChanged', err);
        }
      }
    }
    if (sub.onTamsEvent) {
      const replay = [...recentTams.values()]
        .flatMap((e) => [e.segment, e.error])
        .filter((e): e is TamsOutputEvent => e !== undefined && e.flowId === opts.replayFlowId)
        .sort((a, b) => a.receivedAtMs - b.receivedAtMs);
      for (const event of replay) {
        try {
          sub.onTamsEvent(event);
        } catch (err) {
          console.error('[strom-recorder-events] subscriber failed on a re-delivered buffered TAMS event', err);
        }
      }
    }
    if (sub.onAudioMap) {
      for (const event of [...recentAudioMaps.values()].filter((e) => e.flowId === opts.replayFlowId)) {
        try {
          sub.onAudioMap(event);
        } catch (err) {
          console.error('[strom-recorder-events] subscriber failed on a replayed MpegTsSrtAudioMap', err);
        }
      }
    }
  }
  if (subscribers.size === 1 && !closeSocket && !reconnectTimer && !connected) {
    connect();
  } else if (connected) {
    notifyConnected(sub);
  }
  return () => {
    if (!subscribers.delete(sub)) return;
    if (subscribers.size === 0) shutdown();
  };
}

/** A hold on the shared socket, from {@link holdRecorderEvents}. */
export interface RecorderEventsHold {
  /**
   * Resolves once the socket is open, once the current connect attempt has
   * failed, or after `timeoutMs` — whichever comes first. Never rejects.
   */
  ready(timeoutMs: number): Promise<void>;
  /** Releases the hold; closes the socket when nobody else is subscribed. Idempotent. */
  release(): void;
}

/**
 * Keeps the shared socket open (and its replay buffer filling) without
 * consuming events. Activation takes a hold before `flows.start`, so the
 * events for part 0 are received and can be replayed to the live sessions it
 * starts once the flow is `active` (spec §6).
 */
export function holdRecorderEvents(): RecorderEventsHold {
  const release = subscribeRecorderEvents({});
  return {
    ready(timeoutMs: number): Promise<void> {
      if (connected || subscribers.size === 0) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const timer = setTimeout(done, timeoutMs);
        timer.unref?.();
        function done(): void {
          clearTimeout(timer);
          attemptWaiters = attemptWaiters.filter((w) => w !== done);
          resolve();
        }
        attemptWaiters.push(done);
      });
    },
    release,
  };
}

/** Number of current subscribers (for tests and diagnostics). */
export function recorderEventSubscriberCount(): number {
  return subscribers.size;
}

/** Replaces the socket factory; `undefined` restores the Strom one. Tests only. */
export function setRecorderSocketFactory(next: RecorderSocketFactory | undefined): void {
  factory = next ?? defaultFactory;
}

/** Drops every subscriber and closes the socket. Tests only. */
export function resetRecorderEvents(): void {
  subscribers.clear();
  shutdown();
}
