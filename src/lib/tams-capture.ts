/**
 * Per-production replay capture to TAMS (OL-81 ticket 2, issue #646,
 * `docs/specs/tams-capture.md` §3.2-§3.4, §5.1, §9.1, ADR-015).
 *
 * Pure helpers shared by the `/productions/:id/tams-capture` and
 * `/productions/:id/sources/:mixerInput/capture` routes, the production view
 * and (later tickets) the flow generator: instance defaults, effective
 * settings, the expected replay delay, the Strom capability predicate, which
 * mixer input captures a source after de-duplication, and the capture state.
 *
 * Nothing here holds or returns a secret: the settings reference a TAMS
 * connection by id only.
 */

import { config } from '../config.js';
import type {
  OutputFeeds,
  ProductionDoc,
  ProductionOutputAssignment,
  ProductionSourceAssignment,
  TamsCaptureRun,
  TamsCaptureSettings,
  TamsCaptureUnavailableReason,
  TamsContainer,
  TamsOutputSettings,
} from '../db/types.js';
import type { BlockDefinition } from './strom.js';
import { storedPadIndex } from './input-recording.js';

/** Setting ranges (spec §3.2 PUT table, §9.1). */
export const TAMS_SEGMENT_MS_MIN = 200;
export const TAMS_SEGMENT_MS_MAX = 10_000;
export const TAMS_RETENTION_S_MIN = 30;
export const TAMS_RETENTION_S_MAX = 2_592_000;
export const TAMS_VIDEO_BITRATE_KBPS_MIN = 500;
export const TAMS_VIDEO_BITRATE_KBPS_MAX = 50_000;
export const TAMS_CONTAINERS: readonly TamsContainer[] = ['mpegts', 'mp4'];
export const DEFAULT_TAMS_CONTAINER: TamsContainer = 'mpegts';

/** Instance defaults (`TAMS_*` env vars), returned as `defaults` by GET (spec §3.2). */
export interface TamsCaptureDefaults {
  segmentMs: number;
  retentionS: number;
  videoBitrateKbps: number;
  maxInputs: number;
}

export function tamsCaptureDefaults(
  cfg: Pick<typeof config, 'tamsSegmentMs' | 'tamsRetentionS' | 'tamsVideoBitrateKbps' | 'tamsMaxInputs'> = config,
): TamsCaptureDefaults {
  return {
    segmentMs: cfg.tamsSegmentMs,
    retentionS: cfg.tamsRetentionS,
    videoBitrateKbps: cfg.tamsVideoBitrateKbps,
    maxInputs: cfg.tamsMaxInputs,
  };
}

/** Stored settings with every absent field filled from the instance defaults (spec §3.2 `settings`). */
export interface EffectiveTamsCaptureSettings {
  enabled: boolean;
  connectionId: string | null;
  program: boolean;
  segmentMs: number;
  retentionS: number;
  container: TamsContainer;
  videoBitrateKbps: number;
}

export function effectiveTamsCaptureSettings(
  stored: TamsCaptureSettings | undefined,
  defaults: TamsCaptureDefaults = tamsCaptureDefaults(),
): EffectiveTamsCaptureSettings {
  return {
    enabled: stored?.enabled === true,
    connectionId: stored?.connectionId ?? null,
    program: stored?.program ?? true,
    segmentMs: stored?.segmentMs ?? defaults.segmentMs,
    retentionS: stored?.retentionS ?? defaults.retentionS,
    container: stored?.container ?? DEFAULT_TAMS_CONTAINER,
    videoBitrateKbps: stored?.videoBitrateKbps ?? defaults.videoBitrateKbps,
  };
}

/** A `tams` output's settings with every absent field filled from the instance defaults (OL-82 spec §3.2 `tamsEffective`). */
export interface EffectiveTamsOutputSettings {
  segmentMs: number;
  retentionS: number;
  container: TamsContainer;
  videoBitrateKbps: number;
}

export function effectiveTamsOutputSettings(
  stored: TamsOutputSettings | undefined,
  defaults: TamsCaptureDefaults = tamsCaptureDefaults(),
): EffectiveTamsOutputSettings {
  return {
    segmentMs: stored?.segmentMs ?? defaults.segmentMs,
    retentionS: stored?.retentionS ?? defaults.retentionS,
    container: stored?.container ?? DEFAULT_TAMS_CONTAINER,
    videoBitrateKbps: stored?.videoBitrateKbps ?? defaults.videoBitrateKbps,
  };
}

/**
 * Expected replay delay behind live for segment length `segmentMs` (ADR-015
 * latency budget, spec §3.2): `low = S + 100 + M`, `high = 2·S + 300 + M`,
 * `M = clamp(S + 400, 800, 3000)`.
 */
export function expectedDelayMs(segmentMs: number): { low: number; high: number } {
  const m = Math.min(3000, Math.max(800, segmentMs + 400));
  return { low: segmentMs + 100 + m, high: 2 * segmentMs + 300 + m };
}

/**
 * Whether this Strom's `builtin.tams_output` has both `segment_duration_ms` and
 * `tams_key` (spec §4.1, ADR-015 A3). An unreadable list (`null`) answers
 * `false`: fail toward no capture, like `stromMapsAudioByPid`.
 */
export function stromHasTamsCapture(blocks: readonly BlockDefinition[] | null): boolean {
  const def = blocks?.find((b) => b.id === 'builtin.tams_output');
  const names = new Set(def?.exposed_properties?.map((p) => p.name) ?? []);
  return names.has('segment_duration_ms') && names.has('tams_key');
}

/**
 * The mixer input that captures `sourceId` after de-duplication (spec §3.3,
 * §4.3 rule 2): the lowest stored pad among the assignments of that source
 * flagged `capture`, or null when none is flagged.
 */
export function capturedVia(sources: readonly ProductionSourceAssignment[], sourceId: string): string | null {
  let best: ProductionSourceAssignment | undefined;
  for (const s of sources) {
    if (s.sourceId !== sourceId || s.capture !== true) continue;
    if (!best || storedPadIndex(s.mixerInput) < storedPadIndex(best.mixerInput)) best = s;
  }
  return best?.mixerInput ?? null;
}

/** `status.state` / `tamsCaptureState` (spec §3.2, §3.4). */
export type TamsCaptureState = 'off' | 'unavailable' | 'capturing' | 'degraded';

/** Per captured flow (spec §3.2 `status.flows[].state`). */
export type TamsFlowState = 'starting' | 'writing' | 'stalled' | 'error';

/**
 * What open-live knows about one TAMS Output block from Strom's events
 * (kept in memory by `services/tams-capture-state.ts`, spec §5.1).
 */
export interface TamsBlockRuntime {
  /** TAMS flow id from the newest `TamsSegmentRegistered`. */
  tamsFlowId: string | null;
  /** End of the newest registered segment's timerange, `<sec>:<ns>`. */
  lastSegmentEnd: string | null;
  /** When open-live received the newest `TamsSegmentRegistered` (ms). */
  lastSegmentAtMs: number | null;
  /** Text of the newest `TamsError` (scrubbed, truncated to 500 chars). */
  lastError: string | null;
  /** Which kind the newest event for this block was. */
  newest: 'segment' | 'error' | null;
  /** When open-live received that newest event (ms). */
  newestAtMs: number | null;
}

/** Read access to that state; `tamsRuntimeLookup` in `services/tams-capture-state.ts`. */
export interface TamsRuntimeLookup {
  block(stromFlowId: string, blockId: string): TamsBlockRuntime | undefined;
  /** When open-live started listening for `stromFlowId`'s events (ms), if it does. */
  trackedSinceMs(stromFlowId: string): number | undefined;
}

/** A lookup that knows nothing: every flow reads `starting`, then `stalled`. */
export const NO_TAMS_RUNTIME: TamsRuntimeLookup = { block: () => undefined, trackedSinceMs: () => undefined };

/**
 * How long a flow may go without a registered segment before it reads
 * `stalled`: `max(3 × segmentMs, 5000)` ms (spec §3.2).
 */
export function tamsStallThresholdMs(segmentMs: number): number {
  return Math.max(3 * segmentMs, 5000);
}

/**
 * One flow's state (spec §3.2):
 *  - `error` when the newest event for the block is a `TamsError`;
 *  - `writing` while the newest `TamsSegmentRegistered` is younger than
 *    {@link tamsStallThresholdMs};
 *  - `stalled` once it is older: the gateway answers but nothing lands (its
 *    storage refuses every write, #648 comment), or Strom stopped sending;
 *  - `starting` before the first segment, but only for that same threshold
 *    after `sinceMs` (the later of the production going active and open-live
 *    listening for the flow). A flow that never registers a segment is
 *    `stalled` after that, not `starting` forever.
 */
export function tamsFlowState(
  rt: TamsBlockRuntime | undefined,
  segmentMs: number,
  nowMs: number,
  sinceMs: number,
): TamsFlowState {
  if (rt?.newest === 'error') return 'error';
  const threshold = tamsStallThresholdMs(segmentMs);
  if (rt?.lastSegmentAtMs != null) return nowMs - rt.lastSegmentAtMs < threshold ? 'writing' : 'stalled';
  return nowMs - sinceMs < threshold ? 'starting' : 'stalled';
}

/** One entry of `status.flows` (spec §3.2). */
export interface TamsCaptureFlowStatus {
  role: 'pgm' | 'iso';
  sourceId: string | null;
  mixerInput: string | null;
  tamsKey: string;
  label: string;
  tamsFlowId: string | null;
  lastSegmentEnd: string | null;
  lastSegmentAt: string | null;
  state: TamsFlowState;
  /** The newest `TamsError` text while `state` is `error`, else null. */
  lastError: string | null;
}

export interface TamsCaptureStatus {
  state: TamsCaptureState;
  /** `unavailable`: the `tams-capture-unavailable` warning reason, when one was recorded. */
  reason: TamsCaptureUnavailableReason | null;
  segmentMs: number | null;
  connectionId: string | null;
  /** The `tams` output the run writes for, or the assigned one (OL-82 spec §3.4). */
  outputId: string | null;
  flows: TamsCaptureFlowStatus[];
}

/**
 * The production's `tams` assignment as far as the status needs it (OL-82
 * spec §3.4, §5.1): the output and its connection. Callers that have read the
 * `OutputDoc` pass it; without it the status falls back to the assignment that
 * carries `feeds` (only `tams` assignments do, `MULTI_FEED_OUTPUT_TYPES`).
 */
export interface TamsStatusOutput {
  outputId: string;
  connectionId: string | null;
  /** The assignment's feeds with the defaults filled in. */
  feeds?: OutputFeeds;
}

/**
 * The first output assignment with `feeds` (a `tams` one: `feeds` is only
 * stored on `MULTI_FEED_OUTPUT_TYPES`, and `tams` is the only one).
 */
export function feedsAssignment(
  doc: Pick<ProductionDoc, 'outputAssignments'>,
): (ProductionOutputAssignment & { feeds: OutputFeeds }) | undefined {
  return (doc.outputAssignments ?? []).find(
    (a): a is ProductionOutputAssignment & { feeds: OutputFeeds } => a.feeds !== undefined,
  );
}

/**
 * Whether the production asks for capture through its `tams` assignment:
 * program on, or a chosen source still on one of its pads (OL-82 spec §5.1
 * step 5: neither = nothing asked for, status `off`).
 */
export function tamsCaptureAsked(
  feeds: OutputFeeds | undefined,
  sources: readonly ProductionSourceAssignment[],
): boolean {
  if (!feeds) return false;
  if (feeds.program) return true;
  const assigned = new Set(sources.map((s) => s.sourceId));
  return feeds.sources.some((id) => assigned.has(id));
}

/**
 * The capture state (spec §3.2, OL-82 spec §3.4):
 *  - `off`: not active, or capture not asked for (no `tams` output assigned,
 *    or its `feeds` choose nothing);
 *  - `unavailable`: active, capture asked for, nothing built (`reason` from the
 *    activation's `tams-capture-unavailable` warning when there is one);
 *  - a built run (`tamsCaptureRun`): `capturing` when every flow is `writing`,
 *    else `degraded` — so a production that is `active` while its gateway's
 *    storage refuses every write reads `degraded`, never `capturing`.
 * Per-flow state comes from Strom events through `runtime` (callers pass
 * `tamsRuntimeLookup`); without it every flow reads `starting`/`stalled`.
 * `output` is the assigned `tams` output when the caller has read it.
 */
export function tamsCaptureStatus(
  doc: Pick<ProductionDoc, 'status' | 'sources' | 'outputAssignments' | 'tamsCaptureRun' | 'activationWarnings' | 'stromFlowId' | 'activatedAt'>,
  runtime: TamsRuntimeLookup = NO_TAMS_RUNTIME,
  nowMs: number = Date.now(),
  output?: TamsStatusOutput | null,
): TamsCaptureStatus {
  const run = doc.tamsCaptureRun;
  const assignment = feedsAssignment(doc);
  const outputId = run?.outputId ?? output?.outputId ?? assignment?.outputId ?? null;
  const off: TamsCaptureStatus = { state: 'off', reason: null, segmentMs: null, connectionId: null, outputId, flows: [] };
  if (doc.status !== 'active') return off;
  if (run && run.flows.length > 0) {
    const activeMs = doc.activatedAt ? Date.parse(doc.activatedAt) : NaN;
    const trackedMs = doc.stromFlowId ? runtime.trackedSinceMs(doc.stromFlowId) : undefined;
    const sinceMs = Math.max(Number.isFinite(activeMs) ? activeMs : -Infinity, trackedMs ?? -Infinity);
    const anchorMs = Number.isFinite(sinceMs) ? sinceMs : nowMs;
    const flows = run.flows.map((f): TamsCaptureFlowStatus => {
      const rt = doc.stromFlowId ? runtime.block(doc.stromFlowId, f.blockId) : undefined;
      const state = tamsFlowState(rt, run.segmentMs, nowMs, anchorMs);
      return {
        role: f.role,
        sourceId: f.sourceId,
        mixerInput: f.mixerInput,
        tamsKey: f.tamsKey,
        label: f.label,
        tamsFlowId: rt?.tamsFlowId ?? null,
        lastSegmentEnd: rt?.lastSegmentEnd ?? null,
        lastSegmentAt: rt?.lastSegmentAtMs != null ? new Date(rt.lastSegmentAtMs).toISOString() : null,
        state,
        lastError: state === 'error' ? rt?.lastError ?? null : null,
      };
    });
    return {
      state: flows.every((f) => f.state === 'writing') ? 'capturing' : 'degraded',
      reason: null,
      segmentMs: run.segmentMs,
      connectionId: run.connectionId,
      outputId,
      flows,
    };
  }
  const connectionId = output?.connectionId ?? null;
  const warning = doc.activationWarnings?.find((w) => w.type === 'tams-capture-unavailable');
  if (warning && warning.type === 'tams-capture-unavailable') {
    return { state: 'unavailable', reason: warning.reason, segmentMs: null, connectionId, outputId, flows: [] };
  }
  if (tamsCaptureAsked(output?.feeds ?? assignment?.feeds, doc.sources ?? [])) {
    return { state: 'unavailable', reason: null, segmentMs: null, connectionId, outputId, flows: [] };
  }
  return off;
}

/** `tamsCaptureRun` without the internal `flows[].blockId` (spec §3.4). */
export function publicTamsCaptureRun(run: TamsCaptureRun): Omit<TamsCaptureRun, 'flows'> & { flows: Array<Omit<TamsCaptureRun['flows'][number], 'blockId'>> } {
  return {
    ...(run.outputId !== undefined ? { outputId: run.outputId } : {}),
    connectionId: run.connectionId,
    segmentMs: run.segmentMs,
    credential: run.credential,
    flows: run.flows.map((f) => ({
      role: f.role,
      sourceId: f.sourceId,
      mixerInput: f.mixerInput,
      tamsKey: f.tamsKey,
      label: f.label,
    })),
  };
}
