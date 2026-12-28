/**
 * Strom blocks for capture to TAMS (OL-81 ticket 3, issue #647,
 * `docs/specs/tams-capture.md` §4.3, §4.5, ADR-015 D2-D5, A11, A12, A14).
 *
 * Pure: no I/O. `flow-generator.ts` resolves the connection and the taps, then
 * calls {@link selectTamsInputs} and {@link buildTamsBlocks} and appends what
 * they return to the flow it is building.
 *
 * Secrets: a `static` connection's decrypted token is passed in by the caller
 * and written ONLY to the TAMS Output's `api_token` property. An `osc`
 * connection's block carries `auth_mode: "osc"` and `osc_service_id` and never
 * an `api_token` (security consult req. 1): Strom resolves the PAT by the flow
 * id (`PUT /api/osc/pat/{flowId}`, pushed after create).
 */

import type { ActivationWarning, ProductionSourceAssignment, TamsCaptureRun } from '../db/types.js';
import { storedPadIndex } from './input-recording.js';

/** Tag names (ADR-015 D3 as amended by A12 and A14: no dot, so `GET /flows?tag.<name>=` filters work on the gateway). */
export const TAMS_TAG = {
  production: 'openlive-production',
  role: 'openlive-role',
  source: 'openlive-source',
  input: 'openlive-input',
  segmentMs: 'openlive-segment_ms',
} as const;

/** The container every TAMS Output writes (OL-93, issue #683): not a setting. */
export const TAMS_CAPTURE_CONTAINER = 'mpegts' as const;

/** Max `label` length (spec §4.5 rules). */
export const TAMS_LABEL_MAX = 200;

/** Leaky 1 s queue at the head of every TAMS branch (ADR-015 D5), as ISO recording uses. */
const LEAKY_QUEUE = { leaky: 'downstream', 'max-size-buffers': 0, 'max-size-bytes': 0, 'max-size-time': 1_000_000_000 } as const;

/** Program/multiview frame rate when a production stores none (OL-101, issue #711). */
export const DEFAULT_FRAMERATE = '25/1';
const DEFAULT_FPS = 25;

/**
 * Frames per second from `pgm_framerate` (`"30"`, `"25"`, `"30000/1001"`);
 * 25 when absent or unparsable, matching the mixer default (issue #711).
 */
export function parseFramerate(value: string | undefined): number {
  if (typeof value !== 'string' || value.trim() === '') return DEFAULT_FPS;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(?:\/\s*(\d+(?:\.\d+)?)\s*)?$/.exec(value);
  if (!m) return DEFAULT_FPS;
  const num = Number(m[1]);
  const den = m[2] !== undefined ? Number(m[2]) : 1;
  const fps = num / den;
  return Number.isFinite(fps) && fps > 0 ? fps : DEFAULT_FPS;
}

/** GOP length in frames: `max(1, round(segmentMs × fps / 1000))` (ADR-015 D5). */
export function tamsKeyframeInterval(segmentMs: number, fps: number): number {
  return Math.max(1, Math.round((segmentMs * fps) / 1000));
}

/**
 * An id or integer that goes into Strom's `tags` property. Strom splits `tags`
 * on `,` and then on the first `=` with no escaping, so a value holding either
 * is a bug upstream (ids are `prod-<uuid>` / `src-<uuid>`): throw rather than
 * write a tag that parses differently (spec §4.5 rules, ADR-015 Risks).
 */
function tagValue(name: string, value: string | number): string {
  const v = String(value);
  if (v.length === 0 || /[,=]/.test(v)) {
    throw new Error(`TAMS tag ${name} value must not be empty or contain "," or "="`);
  }
  return `${name}=${v}`;
}

/** The `tags` property of a TAMS Output (ADR-015 D3, A12, A14). `input` is the stored pad index, iso only. */
export function tamsTags(t: {
  productionId: string;
  role: 'pgm' | 'iso';
  sourceId?: string;
  input?: number;
  segmentMs: number;
}): string {
  const parts = [tagValue(TAMS_TAG.production, t.productionId), tagValue(TAMS_TAG.role, t.role)];
  if (t.role === 'iso') {
    if (t.sourceId === undefined || t.input === undefined) throw new Error('an iso TAMS flow needs a source id and an input number');
    parts.push(tagValue(TAMS_TAG.source, t.sourceId), tagValue(TAMS_TAG.input, t.input));
  }
  parts.push(tagValue(TAMS_TAG.segmentMs, t.segmentMs));
  return parts.join(', ');
}

/** `tams_key` (ADR-015 D3): stable across activations, so re-activation continues the same TAMS flows. */
export function tamsKey(productionId: string, sourceId?: string): string {
  return sourceId === undefined ? `${productionId}/pgm` : `${productionId}/src/${sourceId}`;
}

/** `label`: `<production name> – <name>`, `,` kept (Strom does not split it), trimmed to 200 chars. */
export function tamsLabel(productionName: string, name: string): string {
  return `${productionName} – ${name}`.slice(0, TAMS_LABEL_MAX);
}

/**
 * One track label as Strom can carry it in `audio_labels` (issue #682): the
 * operator label with every `,` removed, because Strom splits `audio_labels`
 * on `,` with no escaping (spec §4.5 rules), and every C0/C1 control character
 * removed, then trimmed; `A<stream + 1>` (the mixer strip's fallback) when
 * there is no label or nothing is left. The control characters go first because
 * Strom trims each entry with Rust `str::trim` (Unicode `White_Space`), which
 * also strips U+0085 (NEL) where JS `trim` does not: `video\u0085` would pass
 * the reserved check and the duplicate check here but not in Strom. Every
 * other character Rust trims, JS trims too.
 * Not unique on its own: {@link tamsAudioLabels} builds the list.
 */
export function tamsAudioLabel(label: string | undefined, stream: number): string {
  const cleaned = (label ?? '').replace(/[,\u0000-\u001f\u007f-\u009f]/g, '').trim();
  return cleaned.length > 0 ? cleaned : `A${stream + 1}`;
}

/** Strom `builtin.tams_output` reserves these labels for its own flows. */
const TAMS_RESERVED_AUDIO_LABEL = /^(video|audio-\d+)$/i;

/**
 * The `audio_labels` entries of a multi-track input, in track order (issue
 * #682, spec §4.5). Strom's `builtin.tams_output` refuses the whole block,
 * and with it TAMS capture for the production, when a label is used twice or
 * is `video` / `audio-<digits>`. So each entry is {@link tamsAudioLabel}, a
 * reserved one becomes `A<stream + 1>`, and a label already taken (compared
 * case-insensitively) gets ` (2)`, ` (3)`, … until it is free.
 */
export function tamsAudioLabels(tracks: ReadonlyArray<{ label?: string; stream: number }>): string[] {
  const taken = new Set<string>();
  return tracks.map(({ label, stream }) => {
    let base = tamsAudioLabel(label, stream);
    if (TAMS_RESERVED_AUDIO_LABEL.test(base)) base = `A${stream + 1}`;
    let candidate = base;
    for (let k = 2; taken.has(candidate.toLowerCase()); k++) candidate = `${base} (${k})`;
    taken.add(candidate.toLowerCase());
    return candidate;
  });
}

// ---------------------------------------------------------------------------
// OL-82 §5.2 (replaces tams-capture.md §4.3) — which sources are captured
// ---------------------------------------------------------------------------

export interface TamsInputSelection {
  /** The capturing assignment of each captured source, ascending stored pad index. */
  selected: ProductionSourceAssignment[];
  /** One `tams-capture-skipped` warning per reason with at least one source. */
  warnings: ActivationWarning[];
}

/**
 * OL-82 spec §5.2, from the assignments that are in the flow
 * (`liveAssignments`), for each source id in the `tams` assignment's
 * `feeds.sources` that is assigned:
 *  1. its pads in ascending stored pad index; the first pad with a
 *     post-offset video tap (`hasTap`) captures it. No pad has one:
 *     `not-in-flow`;
 *  2. the captured sources are ordered by that pad index and capped at
 *     `maxInputs` (0 = program only); the rest are `capped`.
 * A source on two pads is captured once, on the lowest pad with a tap (OL-81's
 * de-duplication, no longer a warning). An id that is not assigned is ignored
 * without a warning (`source-missing` covers a missing source document).
 */
export function selectTamsInputs(
  assignments: readonly ProductionSourceAssignment[],
  sourceIds: readonly string[],
  hasTap: (mixerInput: string) => boolean,
  maxInputs: number,
): TamsInputSelection {
  const byPad = [...assignments].sort((a, b) => storedPadIndex(a.mixerInput) - storedPadIndex(b.mixerInput));
  const captured: ProductionSourceAssignment[] = [];
  const notInFlow: { sourceIds: string[]; mixerInputs: string[] } = { sourceIds: [], mixerInputs: [] };
  for (const sourceId of new Set(sourceIds)) {
    const pads = byPad.filter((a) => a.sourceId === sourceId);
    if (pads.length === 0) continue;
    const via = pads.find((a) => hasTap(a.mixerInput));
    if (via) {
      captured.push(via);
    } else {
      notInFlow.sourceIds.push(sourceId);
      notInFlow.mixerInputs.push(...pads.map((a) => a.mixerInput));
    }
  }
  captured.sort((a, b) => storedPadIndex(a.mixerInput) - storedPadIndex(b.mixerInput));
  const selected = captured.slice(0, Math.max(0, maxInputs));
  const capped = captured.slice(selected.length);

  const warnings: ActivationWarning[] = [];
  const list = (xs: string[]) => xs.join(', ');
  if (notInFlow.mixerInputs.length > 0) {
    warnings.push({
      type: 'tams-capture-skipped',
      reason: 'not-in-flow',
      sourceIds: notInFlow.sourceIds,
      mixerInputs: notInFlow.mixerInputs,
      message: `TAMS capture skipped ${list(notInFlow.mixerInputs)}: the input is not wired to the mixer in this broadcast.`,
    });
  }
  if (capped.length > 0) {
    const mixerInputs = capped.map((a) => a.mixerInput);
    warnings.push({
      type: 'tams-capture-skipped',
      reason: 'capped',
      sourceIds: capped.map((a) => a.sourceId),
      mixerInputs,
      message: `TAMS capture skipped ${list(mixerInputs)}: at most ${maxInputs} input(s) are captured per production.`,
    });
  }
  return { selected, warnings };
}

// ---------------------------------------------------------------------------
// §4.5 — blocks
// ---------------------------------------------------------------------------

/** The resolved connection a TAMS Output writes to. `apiToken` only for `static` with a token. */
export type TamsBlockConnection =
  | { authMode: 'osc'; gatewayUrl: string; oscServiceId: string }
  | { authMode: 'static'; gatewayUrl: string; apiToken?: string };

export interface TamsBuildInput {
  productionId: string;
  productionName: string;
  endpointSuffix: string;
  segmentMs: number;
  retentionS: number;
  /**
   * H.264 bitrate (kbit/s) of every capture encode, program and inputs: the
   * storage encode rule (`storageEncodeBitrateKbps`, OL-93), computed once per
   * activation by the flow generator.
   */
  videoBitrateKbps: number;
  connection: TamsBlockConnection;
  /** `pgm_framerate` as stored (string), for the GOP length. */
  pgmFramerate?: string;
  /** Program taps; null when program capture is off or the flow has no vision mixer. */
  program: { videoPad: string; audioPad: string | null } | null;
  /** Captured inputs, from {@link selectTamsInputs}, with their post-offset pads. */
  inputs: Array<{
    mixerInput: string;
    sourceId: string;
    /** STORED pad index (`video_in_<n>`): keys the block ids and the `openlive-input` tag. */
    padIndex: number;
    /** Human name of the source (multiview label). */
    name: string;
    videoPad: string;
    /** `<b-audio-offset-n>:out`, or null when the input has no audio branch (A8). */
    audioPad: string | null;
    /**
     * Multi-track inputs only (issue #682): every audio track, in track
     * order, each AFTER its own time_offset block (ADR-015 D4), with its
     * 0-based audio stream index and operator label (`audioTrackLabels`
     * entry, raw; absent when unset); the first entry's pad is `audioPad`.
     * Absent, or one entry, for an input with one track: it is captured
     * exactly as before. `audio_labels` comes from {@link tamsAudioLabels}.
     */
    audioTracks?: Array<{ pad: string; stream: number; label?: string }>;
    /**
     * OL-105: set when this input records its sound from the SRT input's encoded
     * outputs (spec ol-105 D3). `blockId` is the builtin.mpegtssrt_input id;
     * `streams[p]` is the applied stream k of track p (audio_enc_out_<k>).
     * Absent: today's encoded path.
     */
    encodedAudio?: { blockId: string; streams: number[] };
  }>;
  /** Layout only. */
  position: { x: number; y: number; rowHeight: number };
}

export interface TamsFlowParts {
  blocks: Array<Record<string, unknown>>;
  elements: Array<Record<string, unknown>>;
  links: Array<{ from: string; to: string }>;
  /** `tamsCaptureRun.flows` for this build. */
  flows: TamsCaptureRun['flows'];
  /**
   * Every block/element id built for `flows[i]` (its queues, encoders and the
   * TAMS Output block), index-aligned with `flows` (issue #701, spec
   * output-failure-reporting.md §4.1): the flow generator maps each to that
   * TAMS flow's output part.
   */
  flowIds: string[][];
  /** OL-105 D4: properties merged into existing blocks, only in createFlow(true). */
  inputProperties: Record<string, Record<string, unknown>>;
  /** OL-105 D2: per mixerInput, the TAMS audio time_offset block ids, track order. */
  audioOffsetBlockIds: Record<string, string[]>;
}

/**
 * The properties a passthrough input's builtin.mpegtssrt_input gets (OL-105
 * §4.2): its encoded outputs on, each guaranteed AAC-LC 48 kHz by Strom (D1).
 */
export const TAMS_ENCODED_AUDIO_INPUT_PROPERTIES = {
  encoded_audio_outputs: true,
  encoded_audio_codec: 'aac',
} as const;

function outputProperties(
  input: TamsBuildInput,
  t: { key: string; label: string; tags: string; audioTracks: number; audioLabels?: string },
): Record<string, unknown> {
  const c = input.connection;
  return {
    gateway_url: c.gatewayUrl,
    auth_mode: c.authMode,
    ...(c.authMode === 'osc' ? { osc_service_id: c.oscServiceId } : {}),
    // Static only, and only when a token is set. NEVER for osc (consult req. 1).
    ...(c.authMode === 'static' && c.apiToken ? { api_token: c.apiToken } : {}),
    // Capture always writes MPEG-TS (OL-93): `container` is no longer a setting.
    container: TAMS_CAPTURE_CONTAINER,
    segment_duration_ms: input.segmentMs,
    retention_s: input.retentionS,
    tams_key: t.key,
    label: t.label,
    tags: t.tags,
    num_video_tracks: 1,
    num_audio_tracks: t.audioTracks,
    ...(t.audioLabels !== undefined ? { audio_labels: t.audioLabels } : {}),
  };
}

/**
 * The TAMS branches for program and each captured input (spec §4.5 tables, as
 * amended by A17: an input is captured at its own size, with no scaling step
 * between its leaky queue and its encoder). Nothing here is shared with another
 * output: every branch has its own queue(s) and encoder(s) (ADR-015 A2).
 */
export function buildTamsBlocks(input: TamsBuildInput): TamsFlowParts {
  const sfx = input.endpointSuffix;
  const gop = tamsKeyframeInterval(input.segmentMs, parseFramerate(input.pgmFramerate));
  const venc = { codec: 'h264', bitrate: input.videoBitrateKbps, keyframe_interval: gop };
  const parts: TamsFlowParts = {
    blocks: [], elements: [], links: [], flows: [], flowIds: [], inputProperties: {}, audioOffsetBlockIds: {},
  };
  const { x, rowHeight } = input.position;
  let y = input.position.y;

  if (input.program) {
    const vqId = `e-tams-pgm-vq-${sfx}`;
    const vencId = `b-tams-pgm-venc-${sfx}`;
    const aqId = `e-tams-pgm-aq-${sfx}`;
    const aencId = `b-tams-pgm-aenc-${sfx}`;
    const outId = `b-tams-pgm-${sfx}`;
    const key = tamsKey(input.productionId);
    const label = tamsLabel(input.productionName, 'PGM');
    const hasAudio = input.program.audioPad !== null;
    parts.elements.push({ id: vqId, element_type: 'queue', properties: { ...LEAKY_QUEUE }, position: [x - 400, y] });
    parts.blocks.push({
      id: vencId,
      block_definition_id: 'builtin.videoenc',
      name: 'Enc TAMS PGM',
      properties: { ...venc },
      position: { x: x - 200, y },
    });
    parts.links.push(
      { from: input.program.videoPad, to: `${vqId}:sink` },
      { from: `${vqId}:src`, to: `${vencId}:video_in` },
      { from: `${vencId}:encoded_out`, to: `${outId}:video_in_0` },
    );
    if (hasAudio) {
      parts.elements.push({ id: aqId, element_type: 'queue', properties: { ...LEAKY_QUEUE }, position: [x - 400, y + 60] });
      parts.blocks.push({
        id: aencId,
        block_definition_id: 'builtin.audioenc',
        name: 'TAMS PGM Audio',
        properties: { codec: 'aac' },
        position: { x: x - 200, y: y + 60 },
      });
      parts.links.push(
        { from: input.program.audioPad!, to: `${aqId}:sink` },
        { from: `${aqId}:src`, to: `${aencId}:audio_in` },
        { from: `${aencId}:encoded_out`, to: `${outId}:audio_in_0` },
      );
    }
    parts.blocks.push({
      id: outId,
      block_definition_id: 'builtin.tams_output',
      name: 'TAMS PGM',
      properties: outputProperties(input, {
        key,
        label,
        tags: tamsTags({ productionId: input.productionId, role: 'pgm', segmentMs: input.segmentMs }),
        audioTracks: hasAudio ? 1 : 0,
        ...(hasAudio ? { audioLabels: 'PGM' } : {}),
      }),
      position: { x, y },
    });
    parts.flows.push({ role: 'pgm', sourceId: null, mixerInput: null, tamsKey: key, label, blockId: outId });
    parts.flowIds.push(hasAudio ? [vqId, vencId, aqId, aencId, outId] : [vqId, vencId, outId]);
    y += rowHeight;
  }

  for (const inp of input.inputs) {
    const n = inp.padIndex;
    const vqId = `e-tams-vq-${n}-${sfx}`;
    const vencId = `b-tams-venc-${n}-${sfx}`;
    const aqId = `e-tams-aq-${n}-${sfx}`;
    const aencId = `b-tams-aenc-${n}-${sfx}`;
    const outId = `b-tams-${n}-${sfx}`;
    const key = tamsKey(input.productionId, inp.sourceId);
    const label = tamsLabel(input.productionName, inp.name);
    const hasAudio = inp.audioPad !== null;
    const ids: string[] = [vqId, vencId];
    parts.elements.push({ id: vqId, element_type: 'queue', properties: { ...LEAKY_QUEUE }, position: [x - 600, y] });
    parts.blocks.push(
      {
        id: vencId,
        block_definition_id: 'builtin.videoenc',
        name: `TAMS ${inp.mixerInput} video`,
        properties: { ...venc },
        position: { x: x - 200, y },
      },
    );
    parts.links.push(
      { from: inp.videoPad, to: `${vqId}:sink` },
      { from: `${vqId}:src`, to: `${vencId}:video_in` },
      { from: `${vencId}:encoded_out`, to: `${outId}:video_in_0` },
    );
    // Multi-track (issue #682): one queue + AAC encoder per track into
    // audio_in_<p>. The first track keeps the single-track ids and name.
    const multiTrack = hasAudio && inp.audioTracks !== undefined && inp.audioTracks.length > 1
      ? inp.audioTracks
      : null;
    // OL-105 (spec §5.2): a passthrough input records each track from the
    // SRT input's audio_enc_out_<k>, through its own TAMS time_offset block
    // (lipsync, D2) and the leaky queue, with no audio encoder.
    const trackCount = multiTrack ? multiTrack.length : hasAudio ? 1 : 0;
    const encoded = hasAudio && inp.encodedAudio && inp.encodedAudio.streams.length >= trackCount
      ? inp.encodedAudio
      : null;
    if (encoded) {
      const offsetIds: string[] = [];
      for (let p = 0; p < trackCount; p++) {
        const k = encoded.streams[p]!;
        const trackAqId = p === 0 ? aqId : `e-tams-aq-${n}-t${p}-${sfx}`;
        const aoffId = p === 0 ? `b-tams-aoff-${n}-${sfx}` : `b-tams-aoff-${n}-t${p}-${sfx}`;
        ids.push(aoffId, trackAqId);
        offsetIds.push(aoffId);
        parts.blocks.push({
          id: aoffId,
          block_definition_id: 'builtin.time_offset',
          name: p === 0 ? `TAMS Offset A${n}` : `TAMS Offset A${n}.${p}`,
          properties: { offset_ms: 0.0 },
          position: { x: x - 800, y: y + 60 + 40 * p },
        });
        parts.elements.push({ id: trackAqId, element_type: 'queue', properties: { ...LEAKY_QUEUE }, position: [x - 600, y + 60 + 40 * p] });
        parts.links.push(
          { from: `${encoded.blockId}:audio_enc_out_${k}`, to: `${aoffId}:in` },
          { from: `${aoffId}:out`, to: `${trackAqId}:sink` },
          { from: `${trackAqId}:src`, to: `${outId}:audio_in_${p}` },
        );
      }
      parts.inputProperties[encoded.blockId] = { ...TAMS_ENCODED_AUDIO_INPUT_PROPERTIES };
      parts.audioOffsetBlockIds[inp.mixerInput] = offsetIds;
    } else if (multiTrack) {
      multiTrack.forEach((track, p) => {
        const trackAqId = p === 0 ? aqId : `e-tams-aq-${n}-t${p}-${sfx}`;
        const trackAencId = p === 0 ? aencId : `b-tams-aenc-${n}-t${p}-${sfx}`;
        ids.push(trackAqId, trackAencId);
        parts.elements.push({ id: trackAqId, element_type: 'queue', properties: { ...LEAKY_QUEUE }, position: [x - 600, y + 60 + 40 * p] });
        parts.blocks.push({
          id: trackAencId,
          block_definition_id: 'builtin.audioenc',
          name: p === 0 ? `TAMS ${inp.mixerInput} audio` : `TAMS ${inp.mixerInput} audio ${p + 1}`,
          properties: { codec: 'aac' },
          position: { x: x - 200, y: y + 60 + 40 * p },
        });
        parts.links.push(
          { from: track.pad, to: `${trackAqId}:sink` },
          { from: `${trackAqId}:src`, to: `${trackAencId}:audio_in` },
          { from: `${trackAencId}:encoded_out`, to: `${outId}:audio_in_${p}` },
        );
      });
    } else if (hasAudio) {
      ids.push(aqId, aencId);
      parts.elements.push({ id: aqId, element_type: 'queue', properties: { ...LEAKY_QUEUE }, position: [x - 600, y + 60] });
      parts.blocks.push({
        id: aencId,
        block_definition_id: 'builtin.audioenc',
        name: `TAMS ${inp.mixerInput} audio`,
        properties: { codec: 'aac' },
        position: { x: x - 200, y: y + 60 },
      });
      parts.links.push(
        { from: inp.audioPad!, to: `${aqId}:sink` },
        { from: `${aqId}:src`, to: `${aencId}:audio_in` },
        { from: `${aencId}:encoded_out`, to: `${outId}:audio_in_0` },
      );
    }
    parts.blocks.push({
      id: outId,
      block_definition_id: 'builtin.tams_output',
      name: `TAMS ${inp.mixerInput}`,
      properties: outputProperties(input, {
        key,
        label,
        tags: tamsTags({ productionId: input.productionId, role: 'iso', sourceId: inp.sourceId, input: n, segmentMs: input.segmentMs }),
        audioTracks: multiTrack ? multiTrack.length : hasAudio ? 1 : 0,
        // One track: a fixed token, since the source name is in `label` and
        // may hold commas, which `audio_labels` splits on (spec §4.5 rules).
        // Several (issue #682): the track labels, comma-free, unique and not
        // reserved, or Strom refuses the block (tamsAudioLabels).
        ...(multiTrack
          ? { audioLabels: tamsAudioLabels(multiTrack).join(',') }
          : hasAudio ? { audioLabels: 'SRC' } : {}),
      }),
      position: { x, y },
    });
    parts.flows.push({ role: 'iso', sourceId: inp.sourceId, mixerInput: inp.mixerInput, tamsKey: key, label, blockId: outId });
    parts.flowIds.push([...ids, outId]);
    y += rowHeight;
  }

  return parts;
}
