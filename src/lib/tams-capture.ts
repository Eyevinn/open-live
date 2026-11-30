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
  ProductionDoc,
  ProductionSourceAssignment,
  TamsCaptureRun,
  TamsCaptureSettings,
  TamsCaptureUnavailableReason,
  TamsContainer,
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

export interface TamsCaptureStatus {
  state: TamsCaptureState;
  /** `unavailable`: the `tams-capture-unavailable` warning reason, when one was recorded. */
  reason: TamsCaptureUnavailableReason | null;
  segmentMs: number | null;
  connectionId: string | null;
}

/**
 * The capture state from what the production document holds (spec §3.2):
 *  - `off`: not active, or capture not asked for;
 *  - `unavailable`: active, capture asked for, nothing built (`reason` from the
 *    activation's `tams-capture-unavailable` warning when there is one);
 *  - a built run (`tamsCaptureRun`) whose per-flow state is not known yet reads
 *    `degraded`: every flow is `starting` until its first segment event, and
 *    `capturing` needs every flow `writing`. Per-flow state from Strom events
 *    (`status.flows`) is OL-81 ticket 4 (#648).
 */
export function tamsCaptureStatus(doc: Pick<ProductionDoc, 'status' | 'tamsCapture' | 'tamsCaptureRun' | 'activationWarnings'>): TamsCaptureStatus {
  const run = doc.tamsCaptureRun;
  if (doc.status !== 'active') return { state: 'off', reason: null, segmentMs: null, connectionId: null };
  if (run && run.flows.length > 0) {
    return { state: 'degraded', reason: null, segmentMs: run.segmentMs, connectionId: run.connectionId };
  }
  const warning = doc.activationWarnings?.find((w) => w.type === 'tams-capture-unavailable');
  if (warning && warning.type === 'tams-capture-unavailable') {
    return { state: 'unavailable', reason: warning.reason, segmentMs: null, connectionId: doc.tamsCapture?.connectionId ?? null };
  }
  if (doc.tamsCapture?.enabled === true) {
    return { state: 'unavailable', reason: null, segmentMs: null, connectionId: doc.tamsCapture.connectionId ?? null };
  }
  return { state: 'off', reason: null, segmentMs: null, connectionId: null };
}

/** `tamsCaptureRun` without the internal `flows[].blockId` (spec §3.4). */
export function publicTamsCaptureRun(run: TamsCaptureRun): Omit<TamsCaptureRun, 'flows'> & { flows: Array<Omit<TamsCaptureRun['flows'][number], 'blockId'>> } {
  return {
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
