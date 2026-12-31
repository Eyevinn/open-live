import { randomUUID } from 'crypto';
import { PGM_CODECS, PGM_QUALITY_PRESETS } from '../db/types.js';
import {
  MULTIVIEW_LAYOUT_NOT_APPLIED_MESSAGE, STROM_MULTIVIEW_LAYOUT_PROPERTY, STROM_MULTIVIEW_LAYOUT_VALUE,
  requestedMultiviewLayout, stromHasMultiviewLayout, type MultiviewBuild,
} from './multiview-grid.js';
import type {
  ProductionDoc, SourceDoc, GraphicDoc, OutputDoc, ClipReference, ActivationWarning, AudioStreamNotAppliedReason,
  RecorderType, ActiveInputRecording, RecordingAudioTrack, TamsCaptureRun, OutputFeeds, ProductionSourceAssignment,
  OutputBlockRef,
} from '../db/types.js';
import { getSourcesDb, getGraphicsDb } from '../db/index.js';
import { deserializeClipReference } from './clip-reference.js';
import { StromClient, StromClientError, type BlockDefinition } from './strom.js';
import { config } from '../config.js';
import { DEFAULT_FLOW, type FlowTopology } from './default-flow.js';
import { decryptAddressPassphrase } from './srt-passphrase-crypto.js';
import { decryptStreamKey } from './rtmp-credentials-crypto.js';
import { composeRtmpUrl } from './rtmp.js';
import { safeFlowProjection } from './log-redact.js';
import { graphicRenderUrl } from './graphic-render-url.js';
import { MAX_DSK_INPUTS, dskInputIndex } from './dsk.js';
import { VIRTUAL_SOURCES, assignAudioChannels, audioChannelLabel, audioTrackLabel, sourceAudioTracks, type AudioChannel } from './audio-channels.js';
import type { AudioMapInput } from './audio-map.js';
import { assignReturnBuses, returnSendMatrix } from './return-feeds.js';
import { buildStromPropsFromStore } from './audio-processing.js';
import { withGuestSlotStudioInputSuffix } from './mixer-input-map.js';
import { PREVIEW_STREAM_TYPES } from './commentator-preview.js';
import { inputRecordingDir, inputRecordingPrefix, planInputRecordings } from './input-recording.js';
import { assignPortsToFlow, unassignPortsFromFlow } from '../services/port-reservation.js';
import { listenerPortRequest } from '../services/listener-ports.js';
import { effectiveTamsOutputSettings, stromHasTamsCapture, stromPassesTamsAudio } from './tams-capture.js';
import { DEFAULT_FRAMERATE, buildTamsBlocks, selectTamsInputs, type TamsFlowParts, type TamsBlockConnection, type TamsBuildInput } from './tams-flow.js';
import { storageEncodeBitrateKbps } from './storage-encode-bitrate.js';
import { discardTamsKey, pushTamsPat, resolveTamsConnection } from './tams-credentials.js';
import { mergeFeeds, recordsProgram } from './output-feeds.js';
import { scrubbedErrorMessage, truncateText } from './secret-scrub.js';

/**
 * Generates a Strom flow from a template + source assignments,
 * creates it in Strom, starts it, and returns the flow ID.
 *
 * Throws if no templateId is set, template is not found,
 * or Strom creation/start fails.
 */
export interface ActivationResult {
  flowId: string;
  mixerBlockId: string | null;
  audioMixerBlockId: string | null;
  /** ID of the builtin.loudness block inserted after the audio mixer main_out — used by meter relay */
  loudnessMainBlockId: string | null;
  whepOutputEntries?: Array<{ outputId: string; endpointId: string }>;
  pgmWhepEndpointId?: string;
  /**
   * ID of the program recorder block wired into the flow — set only when a
   * 'recording' output is assigned and records program (OL-86: not with
   * `feeds.program: false`). The block records local segments in Strom;
   * open-live uploads them to MinIO while live and after deactivate (see
   * recording-uploader.ts, services/live-recording-upload.ts).
   */
  recorderBlockId?: string;
  /**
   * Which recorder this activation uses (OL-32a, ADR-011): the program
   * recorder's block, and Live Recorder is what input recording needs. Set
   * whenever a 'recording' output is assigned, with program off too (OL-86).
   */
  recorderType?: RecorderType;
  /**
   * ID of the 'recording' OutputDoc this activation records to (issue #534):
   * program's and the inputs' upload target. Set whenever a 'recording'
   * output is assigned, with program off too (OL-86).
   */
  recorderOutputId?: string;
  /**
   * Relative media directory the recorder writes into (output_dir property). Used
   * post-deactivate to locate the recorded segments via Strom's media API.
   */
  recorderOutputDir?: string;
  /**
   * One entry per input recorded to its own files (OL-32, spec
   * iso-input-recording.md §4.3). Empty unless a 'recording' output is
   * assigned (program recorded or not, OL-86), Strom has Live Recorder and
   * some assignment has `record: 'transcode'`.
   */
  inputRecorders: ActiveInputRecording[];
  /**
   * Problems that did not stop the production from going on air but that the
   * operator needs to know about (e.g. a recording with no sound).
   */
  warnings: ActivationWarning[];
  /** WHEP endpoint ID for the mixer's monitor_out (headphone/monitor bus) — undefined if no audio mixer */
  monitorWhepEndpointId?: string;
  /** Maps mixerInput (e.g. 'video_in_1') → time_offset block ID — so the WS layer can apply live offset changes */
  sourceOffsetBlockIds: Record<string, string>;
  /** Maps mixerInput → audio time_offset block ID (one per source with audio, keyed same as sourceOffsetBlockIds) */
  sourceAudioOffsetBlockIds: Record<string, string>;
  /** Maps mixerInput → audio time_offset block IDs of a source's second and later tracks (issue #681); empty or absent without multi-track sources */
  sourceAudioTrackOffsetBlockIds?: Record<string, string[]>;
  /**
   * Maps mixerInput → the TAMS audio time_offset block IDs of a passthrough
   * input (OL-105 D2), in track order. Empty when no input records its sound
   * from the encoded outputs, or when the §4.6 fallback dropped the TAMS parts.
   */
  sourceAudioTamsOffsetBlockIds?: Record<string, string[]>;
  /** Maps mixerInput → builtin.media_player block ID (one per 'clip' source) — used by the clip cue/play control surface */
  clipPlayerBlockIds: Record<string, string>;
  /**
   * Per-guest return feed topology (epic #208, issue #300). Maps a guest's
   * mixerInput → the return's aux bus index + own audio channel, so the WS layer
   * can drive live send-level changes (mode switch + `to_main` mirroring). Only
   * assignments carrying a `returnFeed` (that resolve to an audio channel) appear.
   */
  returnBuses: Array<{ mixerInput: string; auxBus: number; ownChannel: number; mode: 'program' | 'program-minus' }>;
  /** WHEP endpoint IDs for per-guest return outputs, keyed by the guest's mixerInput. */
  returnWhepEntries: Array<{ mixerInput: string; endpointId: string }>;
  /**
   * WHEP endpoint IDs for commentator preview outputs, keyed by the previewed
   * source's mixerInput — one per assignment with `commentatorPreview: true`
   * whose source kind supports it (`PREVIEW_STREAM_TYPES`, commentator-preview.ts).
   * `sourceId` is the source the output was built for, so a later live swap of
   * that input to another source is not served the old source's tap.
   */
  previewWhepEntries: Array<{ mixerInput: string; sourceId: string; endpointId: string }>;
  /**
   * Maps a stored `mixerInput` (e.g. 'video_in_15') to the COMPACT vision-mixer
   * pad index actually wired in the live Strom flow (issue #463). Studio allocates
   * guest slots from the top of the mixer-input range down (video_in_15,
   * video_in_14, …), so sizing the mixer by the highest stored pad produced a
   * 16-input mixer full of empty tiles. The flow is instead sized to what the
   * production uses and the sparse stored pads are compacted to 0..N-1, while the
   * stored `mixerInput` stays the stable external identity (invites, return feeds,
   * the controller all key off it). The WS layer applies this map at the Strom
   * boundary (switch/PiP/effect) and inverts it for Strom state read-backs, so the
   * open-live↔Studio API contract is unchanged. Identity for contiguous-from-0
   * productions. Returned so the activation route can persist it on the doc.
   */
  mixerInputMap: Record<string, number>;
  /**
   * What the vision mixer was built with, for checking the multiview grid Strom
   * reports (OL-121, spec multiviewer-tile-layout.md §2.5 rule 4). Undefined
   * when the flow has no vision mixer.
   */
  multiviewBuild?: MultiviewBuild;
  /**
   * What TAMS capture (OL-81) this activation built (spec §4.6 step 3,
   * §5.1), persisted as `ProductionDoc.tamsCaptureRun`. Undefined when no TAMS
   * block is in the running flow (capture off, unavailable, or the §4.6
   * fallback ran). Holds no secret.
   */
  tamsCaptureRun?: TamsCaptureRun;
  /**
   * The Strom PAT key (= `flowId`) recorded in `tamsCredentialKeys` for this
   * flow, when one was (an `osc` capture). The activation route discards it
   * (DELETE on Strom, else `retireAt = now`) on every path that deletes the
   * flow before the production goes live (security consult req. 7).
   */
  tamsCredentialKey?: string;
  /**
   * SRT inputs built with `map_audio_by_pid` and their applied tracks k > 0
   * (issue #591): the activation route watches Strom's `MpegTsSrtAudioMap` for
   * these blocks and reports each track whose stream the feed does not carry.
   * Absent when no input selects a stream.
   */
  audioMapInputs?: AudioMapInput[];
  /**
   * Every block/element id this activation built for an output part (an
   * output, the program recording, one input recording, one TAMS flow) or for
   * a helper feeding it, mapped to the part(s) it belongs to (issue #701, spec
   * output-failure-reporting.md §4.1). Full ids, never the slug; an owning
   * block maps to exactly one ref, a helper (`Enc PGM`, `Enc View`, encoders,
   * queues) to every part it feeds. Persisted as `ProductionDoc.outputBlocks`.
   */
  outputBlocks: Record<string, OutputBlockRef[]>;
}

/** The fixed `outputName` of the virtual `__whep__` output, which has no OutputDoc (issue #701). */
export const VIRTUAL_WHEP_OUTPUT_NAME = 'WHEP Output';

function parseAllowedEnum<T extends string>(raw: unknown, allowed: readonly T[]): T | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = raw.trim().toLowerCase();
  return (allowed as readonly string[]).includes(normalized) ? (normalized as T) : undefined;
}

/** Key of one output part: `(outputId, mixerInput)`. */
function outputPartKey(ref: Pick<OutputBlockRef, 'outputId' | 'mixerInput'>): string {
  return `${ref.outputId}\n${ref.mixerInput ?? ''}`;
}

/** Map `id` to `ref` in `map`, once per output part. */
function addOutputBlock(map: Record<string, OutputBlockRef[]>, id: string, ref: OutputBlockRef): void {
  const refs = (map[id] ??= []);
  if (!refs.some((r) => outputPartKey(r) === outputPartKey(ref))) refs.push(ref);
}

/**
 * Map the template's shared encoders to the output parts they feed (issue
 * #701, spec §4.1): `Enc PGM` → every part whose owning block has a link from
 * it (program recorder, RTMP, SRT); `Enc View` → every `whep` output linked
 * from it. Guest returns and the template `PGM Output` also consume `Enc View`
 * but are not output parts, so they are not in `map` and are not listed.
 */
function mapSharedEncoders(flow: FlowTopology, map: Record<string, OutputBlockRef[]>): void {
  for (const name of ['Enc PGM', 'Enc View']) {
    const enc = flow.blocks.find(
      (b) =>
        (b as Record<string, unknown>)['block_definition_id'] === 'builtin.videoenc' &&
        (b as Record<string, unknown>)['name'] === name,
    ) as Record<string, unknown> | undefined;
    if (!enc) continue;
    const encId = enc['id'] as string;
    for (const link of flow.links) {
      const l = link as Record<string, unknown>;
      if (((l['from'] as string | undefined) ?? '').split(':')[0] !== encId) continue;
      const target = ((l['to'] as string | undefined) ?? '').split(':')[0]!;
      for (const ref of map[target] ?? []) {
        if (name === 'Enc View' && ref.outputType !== 'whep') continue;
        addOutputBlock(map, encId, ref);
      }
    }
    // When Enc View is preceded by a Format View downscaler, attribute any
    // Format View failure to the same WHEP outputs that Enc View feeds.
    if (name === 'Enc View' && map[encId]?.length) {
      const feedLink = flow.links.find(
        (l) => ((l as Record<string, unknown>)['to'] as string | undefined) === `${encId}:video_in`,
      ) as Record<string, unknown> | undefined;
      const upstreamId = ((feedLink?.['from'] as string | undefined) ?? '').split(':')[0];
      const upstream = upstreamId
        ? (flow.blocks.find((b) => (b as Record<string, unknown>)['id'] === upstreamId) as Record<string, unknown> | undefined)
        : undefined;
      if (upstream && upstream['block_definition_id'] === 'builtin.videoformat') {
        for (const ref of map[encId]!) addOutputBlock(map, upstreamId!, ref);
      }
    }
  }
}

/** Default maximum bounding box for the shared viewer/return encode (`Enc View`). */
export const DEFAULT_VIEWER_MAX_WIDTH = 1920;
export const DEFAULT_VIEWER_MAX_HEIGHT = 1080;

function parseResolution(raw: string): [number, number] | null {
  const m = /^\s*(\d+)\s*[xX]\s*(\d+)\s*$/.exec(raw);
  if (!m) return null;
  const w = Number(m[1]);
  const h = Number(m[2]);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
  return [w, h];
}

/**
 * Target resolution for `Enc View` (WHEP viewers and guest returns).
 *
 * When `viewer_resolution` is explicitly configured, use it (setting it equal
 * to `pgmResolution` opts out of downscaling). Otherwise cap inside 1920x1080
 * (or 1080x1920 for portrait programs), preserving aspect ratio with even
 * dimensions, so 1440p/4K productions do not run a second full-resolution
 * hardware encode solely for the 4 Mbit/s viewer feed while 1080p and smaller
 * programs pass through unchanged with no extra scaler block.
 */
export function resolveViewerResolution(
  pgmResolution: string,
  explicitViewerResolution?: string,
): string {
  const trimmedExplicit = typeof explicitViewerResolution === 'string' ? explicitViewerResolution.trim() : '';
  if (trimmedExplicit !== '') {
    const parsed = parseResolution(trimmedExplicit);
    return parsed ? `${parsed[0]}x${parsed[1]}` : trimmedExplicit;
  }
  const parsed = parseResolution(pgmResolution);
  if (!parsed) return pgmResolution.trim();
  const [w, h] = parsed;
  const portrait = w < h;
  const maxW = portrait ? DEFAULT_VIEWER_MAX_HEIGHT : DEFAULT_VIEWER_MAX_WIDTH;
  const maxH = portrait ? DEFAULT_VIEWER_MAX_WIDTH : DEFAULT_VIEWER_MAX_HEIGHT;
  if (w <= maxW && h <= maxH) return `${w}x${h}`;
  const scale = Math.min(maxW / w, maxH / h);
  const scaledW = Math.max(2, Math.round((w * scale) / 2) * 2);
  const scaledH = Math.max(2, Math.round((h * scale) / 2) * 2);
  return `${scaledW}x${scaledH}`;
}

/** Optional inputs of {@link activateStromFlow}. */
export interface ActivateStromFlowOptions {
  /** The activation run's abort signal: stops the TAMS credential retries (spec §4.6). */
  signal?: AbortSignal;
}

export type { ActivationWarning, AudioStreamNotAppliedReason };

/**
 * Highest `audioStreamIndex` that could ever be applied (spec §6 Q7): more than
 * 8 audio streams is beyond any realistic contribution feed, and building
 * `num_audio_tracks = k + 1` for a mistyped k would create k + 1 decode branches.
 */
export const MAX_APPLIED_AUDIO_STREAM_INDEX = 7;

/**
 * Strom's `builtin.whep_output` accepts `num_audio_tracks` in 0..=8 (issue #717).
 * Track 0 is PGM, track 1 is MON (when the audio mixer is present) and the rest
 * carry crew aux buses — so at most 6 crew aux buses fit on a WHEP output.
 */
export const MAX_WHEP_AUDIO_TRACKS = 8;

/**
 * How many crew aux buses fit on a shared WHEP output after PGM (and MON, when
 * present): `min(numCrewAuxBuses, MAX_WHEP_AUDIO_TRACKS - 1 - (monitor ? 1 : 0))`.
 * Aux buses beyond that still exist on the mixer; they are just not fanned out
 * to the WHEP outputs, so no link ever targets a WHEP pad Strom did not create.
 */
export function whepAuxTrackCount(numCrewAuxBuses: number, hasMonitor: boolean): number {
  return Math.max(0, Math.min(numCrewAuxBuses, MAX_WHEP_AUDIO_TRACKS - 1 - (hasMonitor ? 1 : 0)));
}

/**
 * Decide whether an SRT/EFP source's selected audio stream can be applied
 * (spec §5.4). Returns `null` when nothing needs reporting (k = 0, or applied),
 * otherwise the reason the input is clamped to the first stream. A `null` for
 * k > 0 means "apply k": `num_audio_tracks = k + 1` + `map_audio_by_pid`,
 * `audio_out_<k>` linked and every other output drained (spec §5.3). `capability`
 * is {@link stromMapsAudioByPid}.
 */
export function audioStreamNotAppliedReason(
  streamType: SourceDoc['streamType'],
  audioStreamIndex: number | undefined,
  capability: boolean,
): AudioStreamNotAppliedReason | null {
  const k = audioStreamIndex ?? 0;
  if (k <= 0) return null;
  if (streamType === 'efp') return 'stream-type-unsupported';
  if (k > MAX_APPLIED_AUDIO_STREAM_INDEX) return 'stream-not-present';
  if (!capability) return 'strom-capability-missing';
  return null;
}

const AUDIO_STREAM_REASON_TEXT: Record<AudioStreamNotAppliedReason, string> = {
  'stream-type-unsupported': 'Audio stream selection is only supported for MPEG-TS/SRT sources.',
  'strom-capability-missing': 'This Strom cannot select an audio stream by PID yet.',
  'stream-not-present': `Only audio streams 1-${MAX_APPLIED_AUDIO_STREAM_INDEX + 1} can be selected.`,
};

/**
 * The block definitions Strom offers, or `null` when the list cannot be read.
 * Fetched at most once per activation, and only when something needs it: a
 * recorder (OL-32a, spec §4.1) or an SRT source selecting audio stream k > 0
 * (spec §5.3 rule 3).
 */
async function readStromBlocks(strom: Pick<StromClient, 'blocks'>): Promise<readonly BlockDefinition[] | null> {
  try {
    const { blocks } = await strom.blocks.list();
    return blocks;
  } catch {
    return null;
  }
}

/**
 * Whether Strom's `builtin.mpegtssrt_input` can map `audio_out_<k>` to the k-th
 * audio stream in ascending PID order (spec §5.3 rule 3, ADR-010). The
 * capability is the opt-in Bool property `map_audio_by_pid` in the block's
 * `exposed_properties` (Eyevinn/strom#1081, shipped by strom#1120 in
 * v0.8.0-alpha.1). An unreadable block list answers `false` — the opposite
 * default to {@link stromHasAudioEncoder}, on purpose: wiring an unordered
 * `audio_out_k` is the #510 failure mode, so without proof the selection is
 * clamped and reported instead.
 */
export function stromMapsAudioByPid(blocks: readonly BlockDefinition[] | null): boolean {
  const def = blocks?.find((b) => b.id === 'builtin.mpegtssrt_input');
  return def?.exposed_properties?.some((p) => p.name === 'map_audio_by_pid') ?? false;
}

/**
 * Whether Strom has the builtin.audioenc block (added in Strom 0.6.9). If the
 * block list can't be read, assume it does: the flow create/start that follows
 * reports an unreachable Strom better than a guess here would.
 */
function stromHasAudioEncoder(blockIds: ReadonlySet<string> | null): boolean {
  return blockIds ? blockIds.has('builtin.audioenc') : true;
}

/**
 * Which block records this activation (OL-32a, spec iso-input-recording.md
 * §4.1, ADR-011): `liverecorder` when `RECORDING_BLOCK` is `auto` and Strom's
 * block list (`blockIds`) has `builtin.liverecorder`, else `recorder`.
 * Detection is by capability, not version. If the block list could not be
 * read (`null`) the answer is `recorder` — the opposite default to
 * {@link stromHasAudioEncoder}, on purpose: every supported Strom has
 * `builtin.recorder`, while naming a block Strom does not have makes it refuse
 * the whole flow, so program recording is never lost to a guess.
 */
export function chooseRecorderType(
  blockIds: ReadonlySet<string> | null,
  setting: 'auto' | 'recorder' = config.recordingBlock,
): RecorderType {
  if (setting === 'recorder' || !blockIds) return 'recorder';
  return blockIds.has('builtin.liverecorder') ? 'liverecorder' : 'recorder';
}

/** `builtin.mixer`'s own `min_upstream_latency` default (strom `types/src/mixer.rs`). */
const STROM_MIXER_MIN_UPSTREAM_LATENCY_MS = 30;

function findPgmFeedPad(flow: FlowTopology): string | null {
  const existingOutput = flow.blocks.find(
    (b) => (b as Record<string, unknown>)['block_definition_id'] === 'builtin.mpegtssrt_output',
  ) as Record<string, unknown> | undefined;
  if (existingOutput) {
    const outputId = existingOutput['id'] as string;
    const feedLink = flow.links.find((link) => {
      const l = link as Record<string, unknown>;
      return ((l['to'] as string | undefined) ?? '').startsWith(`${outputId}:`);
    }) as Record<string, unknown> | undefined;
    if (feedLink) return feedLink['from'] as string;
  }
  const encPgm = flow.blocks.find(
    (b) =>
      (b as Record<string, unknown>)['block_definition_id'] === 'builtin.videoenc' &&
      (b as Record<string, unknown>)['name'] === 'Enc PGM',
  ) as Record<string, unknown> | undefined;
  if (encPgm) return `${encPgm['id'] as string}:encoded_out`;
  return null;
}

/**
 * Drops the template's full-rate `Enc PGM` encode when nothing consumes it
 * (issue #684). Its only static consumer is the template `SRT Output`, which is
 * stripped; only recorder/liverecorder, RTMP and SRT outputs link it back in.
 * Without one of those it would encode the program at 10 Mbit/s into nothing.
 */
function dropUnusedEncPgm(flow: FlowTopology): void {
  const encPgm = flow.blocks.find(
    (b) =>
      (b as Record<string, unknown>)['block_definition_id'] === 'builtin.videoenc' &&
      (b as Record<string, unknown>)['name'] === 'Enc PGM',
  ) as Record<string, unknown> | undefined;
  if (!encPgm) return;
  const encPgmId = encPgm['id'] as string;
  const blockIdOf = (end: unknown) => ((end as string | undefined) ?? '').split(':')[0];
  const consumed = flow.links.some((link) => blockIdOf((link as Record<string, unknown>)['from']) === encPgmId);
  if (consumed) return;
  flow.blocks = flow.blocks.filter((b) => b !== encPgm);
  flow.links = flow.links.filter((link) => blockIdOf((link as Record<string, unknown>)['to']) !== encPgmId);
}

/**
 * Feed pad for WHEP viewers and guest returns: the shared low-bitrate program
 * encode (`Enc View`, issue #413). Kept separate from `findPgmFeedPad` so the
 * recorder, RTMP and SRT outputs stay on the full-rate `Enc PGM` encode while
 * WHEP consumers avoid whepserversink's GCC pacing of the 10 Mbit/s stream.
 *
 * Prefers the feed link of the template's static `PGM Output` WHEP block (which
 * default-flow.ts wires from `Enc View`), falling back to the `Enc View` block's
 * `encoded_out` pad so this tracks the template wiring.
 */
function findViewerFeedPad(flow: FlowTopology): string | null {
  const pgmOutput = flow.blocks.find(
    (b) =>
      (b as Record<string, unknown>)['block_definition_id'] === 'builtin.whep_output' &&
      (b as Record<string, unknown>)['name'] === 'PGM Output',
  ) as Record<string, unknown> | undefined;
  if (pgmOutput) {
    const outputId = pgmOutput['id'] as string;
    const feedLink = flow.links.find((link) => {
      const l = link as Record<string, unknown>;
      return ((l['to'] as string | undefined) ?? '') === `${outputId}:video_in`;
    }) as Record<string, unknown> | undefined;
    if (feedLink) return feedLink['from'] as string;
  }
  const encView = flow.blocks.find(
    (b) =>
      (b as Record<string, unknown>)['block_definition_id'] === 'builtin.videoenc' &&
      (b as Record<string, unknown>)['name'] === 'Enc View',
  ) as Record<string, unknown> | undefined;
  if (encView) return `${encView['id'] as string}:encoded_out`;
  return null;
}

/** `console` in the shape the port services log through. */
const portLog = {
  debug: (obj: object, msg?: string) => console.debug('[flow-generator]', msg ?? '', obj),
  warn: (obj: object, msg?: string) => console.warn('[flow-generator]', msg ?? '', obj),
};

/**
 * The production's `tams` output and the feeds chosen for it (OL-82 spec
 * §5.1 step 1): the first assignment, in `outputAssignments` order, whose
 * output is of type `tams`. The assignment route allows one (`409`); a second
 * one, possible only through a direct database edit, is ignored with a log
 * line. An assignment without `feeds` (assigned before OL-82 ticket 3) reads
 * as the defaults: program on, no sources.
 */
export function selectTamsOutput(
  production: Pick<ProductionDoc, '_id' | 'outputAssignments'>,
  outputDocs: readonly OutputDoc[] | undefined,
): { output: OutputDoc; feeds: OutputFeeds } | null {
  const byId = new Map((outputDocs ?? []).map((o) => [o._id, o]));
  let found: { output: OutputDoc; feeds: OutputFeeds } | null = null;
  for (const a of production.outputAssignments ?? []) {
    const output = byId.get(a.outputId);
    if (output?.outputType !== 'tams') continue;
    if (found) {
      console.warn('[flow-generator] More than one tams output assigned — using the first', {
        productionId: production._id,
        used: found.output._id,
        ignored: output._id,
      });
      continue;
    }
    found = { output, feeds: mergeFeeds(a.feeds, undefined) };
  }
  return found;
}

export async function activateStromFlow(
  production: ProductionDoc,
  strom: StromClient,
  stromUrl?: string,
  outputDocs?: OutputDoc[],
  options: ActivateStromFlowOptions = {},
): Promise<ActivationResult> {
  // Load all assigned real sources — skip any whose source doc no longer exists
  // (e.g. source was deleted while assigned to this production).
  const sourcesDb = getSourcesDb();
  const sourceMap = new Map<string, SourceDoc>();
  for (const assignment of production.sources) {
    if (assignment.sourceId in VIRTUAL_SOURCES) continue;
    try {
      const src = await sourcesDb.get(assignment.sourceId) as unknown as SourceDoc;
      // Decrypt the at-rest SRT passphrase so Strom receives a usable srt_uri.
      // Legacy plaintext addresses pass through unchanged (issue #160).
      src.address = decryptAddressPassphrase(src.address);
      sourceMap.set(assignment.sourceId, src);
    } catch {
      console.warn(`[flow-generator] Source ${assignment.sourceId} (${assignment.mixerInput}) not found — skipping`);
    }
  }
  // Assignments whose source doc is gone are left out of the flow ENTIRELY
  // (issue #633): no input block, no mixer pad, no `mixerInputMap` entry, no
  // multiview label. Keeping them in the pad compaction built a dead tile that
  // Strom labelled with the raw source id. Every build step below works off
  // `liveAssignments`; each dropped slot is reported as a `source-missing`
  // activation warning.
  const liveAssignments = production.sources.filter(
    (a) => a.sourceId in VIRTUAL_SOURCES || sourceMap.has(a.sourceId),
  );
  const missingSourceWarnings: ActivationWarning[] = production.sources
    .filter((a) => !(a.sourceId in VIRTUAL_SOURCES) && !sourceMap.has(a.sourceId))
    .map((a) => ({
      type: 'source-missing' as const,
      mixerInput: a.mixerInput,
      sourceId: a.sourceId,
      message: `Input ${a.mixerInput} is assigned to source ${a.sourceId}, which no longer exists; the input was left out of this broadcast.`,
    }));

  // Strom's block catalog, read lazily and at most once per activation: an
  // activation with no recorder and no SRT audio-stream selection never asks.
  let stromBlocks: Promise<readonly BlockDefinition[] | null> | undefined;
  const getStromBlocks = () => (stromBlocks ??= readStromBlocks(strom));

  // Deep-clone the default flow so we don't mutate the module-level constant
  const flow = JSON.parse(JSON.stringify(DEFAULT_FLOW)) as FlowTopology;

  // Derive a per-production suffix from the production ID so that WHEP endpoint
  // names and SRT output ports are unique — multiple productions can run
  // simultaneously without conflicting on shared resources.
  const endpointSuffix = production._id.replace(/^prod-/, '').slice(0, 8);

  // Remap all template block/element IDs to fresh random values so that two
  // productions running concurrently don't share element names in Strom's
  // global GStreamer pipeline context, which requires unique element names.
  {
    const idMap = new Map<string, string>();
    for (const b of flow.blocks) {
      const old = (b as Record<string, unknown>)['id'] as string | undefined;
      if (old) { const n = randomUUID().replace(/-/g, ''); idMap.set(old, n); (b as Record<string, unknown>)['id'] = n; }
    }
    for (const e of flow.elements) {
      const old = (e as Record<string, unknown>)['id'] as string | undefined;
      if (old) { const n = randomUUID().replace(/-/g, ''); idMap.set(old, n); (e as Record<string, unknown>)['id'] = n; }
    }
    // Patch links: "blockId:pad" → "newId:pad"
    for (const link of flow.links) {
      const l = link as Record<string, unknown>;
      for (const side of ['from', 'to'] as const) {
        const val = l[side] as string | undefined;
        if (!val) continue;
        const colonIdx = val.indexOf(':');
        const blockId = colonIdx >= 0 ? val.slice(0, colonIdx) : val;
        const pad = colonIdx >= 0 ? val.slice(colonIdx) : '';
        const mapped = idMap.get(blockId);
        if (mapped) l[side] = mapped + pad;
      }
    }
  }

  // Resolve pgm_resolution: production.values takes precedence over the template
  // mixer block's default — avoids in-mixer upscaling on static inputs (test
  // sources) which causes QoS/videoconvert falling-behind events.
  const pgmResolution = (() => {
    if (typeof production.values?.pgm_resolution === 'string') return production.values.pgm_resolution;
    const mixer = flow.blocks.find(
      (b) => (b as Record<string, unknown>)['block_definition_id'] === 'builtin.vision_mixer',
    ) as Record<string, unknown> | undefined;
    const p = (mixer?.['properties'] ?? {}) as Record<string, unknown>;
    return typeof p['pgm_resolution'] === 'string' ? p['pgm_resolution'] : '1280x720';
  })();

  const pgmBitrate = typeof production.values?.bitrate === 'number' ? production.values.bitrate : undefined;
  const requestedPgmCodec = parseAllowedEnum(production.values?.pgm_codec, PGM_CODECS);
  const pgmQualityPreset = parseAllowedEnum(production.values?.pgm_quality_preset, PGM_QUALITY_PRESETS);
  const multiviewBitrate = typeof production.values?.multiview_bitrate === 'number' ? production.values.multiview_bitrate : undefined;
  const viewerBitrate = typeof production.values?.viewer_bitrate === 'number' ? production.values.viewer_bitrate : undefined;
  const viewerResolution =
    typeof production.values?.viewer_resolution === 'string' && production.values.viewer_resolution.trim() !== ''
      ? production.values.viewer_resolution.trim()
      : undefined;
  const targetViewerResolution = resolveViewerResolution(pgmResolution, viewerResolution);
  // 25 fps when the production stores no frame rate (OL-101, issue #711): Open
  // Replay plays at 25/1 and Open Playout's default channel is 720p25, so the
  // mixer must not fall back to Strom's 30 fps default. A stored value wins.
  const pgmFramerate = typeof production.values?.pgm_framerate === 'string' ? production.values.pgm_framerate : DEFAULT_FRAMERATE;
  // One bitrate for every storage re-encode (OL-93, issue #683): each recorded
  // input and every TAMS capture encode, program and inputs, sized from program.
  // Program streams and the S3 program recording keep the production `bitrate`.
  const storageEncodeKbps = storageEncodeBitrateKbps(pgmResolution, pgmFramerate);
  const multiviewResolution = typeof production.values?.multiview_resolution === 'string' ? production.values.multiview_resolution : undefined;
  const multiviewFramerate = typeof production.values?.multiview_framerate === 'string' ? production.values.multiview_framerate : DEFAULT_FRAMERATE;
  const numAuxBuses = (() => {
    const v = production.values?.num_aux_buses;
    if (typeof v === 'number') return v;
    if (typeof v === 'string') { const n = parseInt(v, 10); return isNaN(n) ? undefined : n; }
    return undefined;
  })();
  const numGroups = (() => {
    const v = production.values?.num_groups;
    if (typeof v === 'number') return v;
    if (typeof v === 'string') { const n = parseInt(v, 10); return isNaN(n) ? undefined : n; }
    return undefined;
  })();
  const mixLatency = (() => {
    const v = production.values?.mix_latency;
    if (typeof v === 'number' && Number.isFinite(v)) return Math.max(0, Math.round(v));
    if (typeof v === 'string') { const n = parseInt(v, 10); return isNaN(n) ? 100 : Math.max(0, n); }
    return 100;
  })();
  const clockType = typeof production.values?.clock === 'string' && production.values.clock !== '' ? production.values.clock : undefined;

  // Per-guest return feeds (epic #208, issue #300). Crew aux buses come first;
  // return buses are numbered strictly AFTER them so the every-aux→every-WHEP
  // loops (below) can cap at numCrewAuxBuses and never fan a return out to every
  // viewer — a return goes to exactly one guest's own WHEP output.
  const numCrewAuxBuses = numAuxBuses ?? 0;
  const returnBuses = assignReturnBuses(
    liveAssignments,
    (id) => sourceMap.get(id) ?? (VIRTUAL_SOURCES[id] as SourceDoc | undefined),
    numCrewAuxBuses,
  );
  const numReturnBuses = returnBuses.length;
  // Total aux buses the mixer must allocate: crew buses + one per return.
  const totalAuxBuses = numCrewAuxBuses + numReturnBuses;

  // Multiview tile layout (OL-121, spec multiviewer-tile-layout.md §2.5 rules
  // 1-2). Standard sends nothing, so its flow is unchanged. Large is sent when
  // Strom offers it, or when its block list cannot be read (Strom ignores an
  // unknown block property, issue #612); a list that proves the layout is
  // missing keeps the standard layout and reports it.
  const multiviewLayoutWarnings: ActivationWarning[] = [];
  let multiviewLayout = requestedMultiviewLayout(production.values);
  if (multiviewLayout === 'large') {
    const blocks = await getStromBlocks();
    if (blocks !== null && !stromHasMultiviewLayout(blocks)) {
      multiviewLayout = 'standard';
      multiviewLayoutWarnings.push({
        type: 'multiview-layout-not-applied',
        requestedLayout: 'large',
        appliedLayout: 'standard',
        reason: 'strom-capability-missing',
        message: MULTIVIEW_LAYOUT_NOT_APPLIED_MESSAGE,
      });
    }
  }

  for (const block of flow.blocks) {
    const b = block as Record<string, unknown>;
    const props = (b['properties'] ?? {}) as Record<string, unknown>;

    if (b['block_definition_id'] === 'builtin.vision_mixer') {
      if (multiviewLayout === 'large') {
        props[STROM_MULTIVIEW_LAYOUT_PROPERTY] = STROM_MULTIVIEW_LAYOUT_VALUE.large;
      }
      props['pgm_resolution'] = pgmResolution;
      // num_inputs and input labels are set after source assignment is known (see below).
      props['pgm_framerate'] = pgmFramerate;
      if (multiviewResolution !== undefined) props['multiview_resolution'] = multiviewResolution;
      props['multiview_framerate'] = multiviewFramerate;
      // swap_pvw_pgm (PR #637): non-live property — only applied at pipeline build time.
      const swapPvwPgm = production.values?.swap_pvw_pgm === true || production.values?.swap_pvw_pgm === 'true';
      if (swapPvwPgm) props['swap_pvw_pgm'] = true;
      b['properties'] = props;
    }

    if (b['block_definition_id'] === 'builtin.videoformat') {
      props['resolution'] = pgmResolution;
      b['properties'] = props;
    }

    if (b['block_definition_id'] === 'builtin.videoenc') {
      const name = b['name'] as string | undefined;
      if (name === 'Enc PGM' && pgmBitrate !== undefined) {
        props['bitrate'] = pgmBitrate;
        b['properties'] = props;
      }
      if (name === 'Enc MV' && multiviewBitrate !== undefined) {
        props['bitrate'] = multiviewBitrate;
        b['properties'] = props;
      }
      if (name === 'Enc View' && viewerBitrate !== undefined) {
        props['bitrate'] = viewerBitrate;
        b['properties'] = props;
      }
    }

    if (b['block_definition_id'] === 'builtin.mixer') {
      // num_aux_buses now covers crew aux buses PLUS one per guest return bus.
      // Set it whenever there are returns even if the crew configured none.
      if (numAuxBuses !== undefined || numReturnBuses > 0) props['num_aux_buses'] = totalAuxBuses;
      if (numGroups !== undefined) props['num_groups'] = numGroups;
      b['properties'] = props;
    }

    // Uniquify WHEP endpoint_ids per production so concurrent productions don't
    // collide on the same WHEP stream name.
    if (b['block_definition_id'] === 'builtin.whep_output') {
      if (typeof props['endpoint_id'] === 'string') {
        props['endpoint_id'] = `${props['endpoint_id']}-${endpointSuffix}`;
      }
      b['properties'] = props;
    }
  }

  // Insert a Format View scaler ahead of Enc View whenever the target viewer
  // resolution differs from pgmResolution (e.g. capping 1440p/4K program feeds
  // to 1080p for the 4 Mbit/s WHEP viewer encode, or applying an explicit
  // viewer_resolution override). Inserted AFTER the template loop above so
  // Format View's resolution is not overwritten with pgmResolution. Omit
  // `framerate` so Strom scales purely in GLMemory without needing videorate.
  const pgmDims = parseResolution(pgmResolution);
  const normalizedPgmResolution = pgmDims ? `${pgmDims[0]}x${pgmDims[1]}` : pgmResolution.trim();
  if (targetViewerResolution.toLowerCase() !== normalizedPgmResolution.toLowerCase()) {
    const encView = flow.blocks.find(
      (b) =>
        (b as Record<string, unknown>)['block_definition_id'] === 'builtin.videoenc' &&
        (b as Record<string, unknown>)['name'] === 'Enc View',
    ) as Record<string, unknown> | undefined;
    if (encView) {
      const encViewId = encView['id'] as string;
      const feedLink = flow.links.find(
        (l) => ((l as Record<string, unknown>)['to'] as string | undefined) === `${encViewId}:video_in`,
      ) as Record<string, unknown> | undefined;
      if (feedLink) {
        const formatViewId = `b-fmt-view-${endpointSuffix}`;
        flow.blocks.push({
          id: formatViewId,
          block_definition_id: 'builtin.videoformat',
          name: 'Format View',
          properties: { resolution: targetViewerResolution },
          position: { x: 400.0, y: 300.0 },
        });
        feedLink['to'] = `${formatViewId}:video_in`;
        flow.links.push({ from: `${formatViewId}:video_out`, to: `${encViewId}:video_in` });
      }
    }
  }

  // Extract the PGM WHEP endpoint_id (now uniquified to 'pgm-{suffix}') so the
  // activation route can construct the full WHEP URL for the production doc.
  let pgmWhepEndpointId: string | undefined;
  for (const block of flow.blocks) {
    const b = block as Record<string, unknown>;
    if (
      b['block_definition_id'] === 'builtin.whep_output' &&
      (b['name'] as string | undefined) === 'PGM Output'
    ) {
      const props = (b['properties'] ?? {}) as Record<string, unknown>;
      if (typeof props['endpoint_id'] === 'string') pgmWhepEndpointId = props['endpoint_id'];
      break;
    }
  }

  // Find the PGM feed pad before stripping program output blocks.
  // builtin.whep_output is intentionally kept — it carries the multiview stream
  // that the controller's WHEP viewer connects to via /blocks/{id}/multiview-endpoint.
  const pgmFeedPad = findPgmFeedPad(flow);
  // WHEP viewers + guest returns feed from the low-bitrate Enc View encode (issue
  // #413); recorder/RTMP/SRT stay on pgmFeedPad (Enc PGM). Falls back to pgmFeedPad
  // if the template ever lacks an Enc View block, so viewers never lose video.
  const viewerFeedPad = findViewerFeedPad(flow) ?? pgmFeedPad;

  // Strip only SRT/EFP program output blocks from the template.
  // User-assigned outputs are injected below; the template's WHEP block stays.
  const OUTPUT_BLOCK_DEFS = new Set([
    'builtin.mpegtssrt_output',
    'builtin.efpsrt_output',
  ]);
  const strippedOutputIds = new Set<string>(
    (flow.blocks as Record<string, unknown>[])
      .filter((b) => OUTPUT_BLOCK_DEFS.has(b['block_definition_id'] as string))
      .map((b) => b['id'] as string),
  );
  flow.blocks = flow.blocks.filter((b) => !strippedOutputIds.has((b as Record<string, unknown>)['id'] as string));
  flow.links = flow.links.filter((link) => {
    const l = link as Record<string, unknown>;
    const fromId = ((l['from'] as string | undefined) ?? '').split(':')[0];
    const toId = ((l['to'] as string | undefined) ?? '').split(':')[0];
    return !strippedOutputIds.has(fromId) && !strippedOutputIds.has(toId);
  });

  // Find the vision mixer block
  const mixerBlock = flow.blocks.find(
    (b) => (b as Record<string, unknown>)['block_definition_id'] === 'builtin.vision_mixer',
  ) as Record<string, unknown> | undefined;
  const mixerBlockId = typeof mixerBlock?.['id'] === 'string' ? mixerBlock['id'] : null;

  // Find the audio mixer block (may not exist in older templates)
  const audioMixerBlock = flow.blocks.find(
    (b) => (b as Record<string, unknown>)['block_definition_id'] === 'builtin.mixer',
  ) as Record<string, unknown> | undefined;
  const audioMixerBlockId = typeof audioMixerBlock?.['id'] === 'string' ? audioMixerBlock['id'] : null;

  // Inject a builtin.loudness block as a parallel tap on the audio mixer main_out.
  // The loudness block is NOT in series — main audio flows directly to all consumers.
  // loudness:audio_out drains into a raw fakesink element so Strom doesn't stall.
  // The block is pushed to flow.blocks after the output loop so its y position
  // lands below the output/encoder blocks in the same Strom GUI column.
  let loudnessMainBlockId: string | null = null;
  const ebuMainEnabled = production.values?.ebu_main === true;
  if (audioMixerBlockId && ebuMainEnabled) {
    loudnessMainBlockId = `b-loudness-main-${endpointSuffix}`;
  }
  // Main audio goes directly from the mixer — loudness is a side tap, not in the chain.
  const mainAudioSource = audioMixerBlockId ? `${audioMixerBlockId}:main_out` : null;

  // Wire all template WHEP outputs:
  //   audio_in   (track 0) ← main programme mix
  //   audio_in_1 (track 1) ← monitor_out (headphone/monitor bus) when audio mixer present
  // num_audio_tracks=2 creates the second audio input pad on the WHEP output block.
  const monitorAudioSource = audioMixerBlockId ? `${audioMixerBlockId}:monitor_out` : null;
  for (const block of flow.blocks) {
    const b = block as Record<string, unknown>;
    if (b['block_definition_id'] !== 'builtin.whep_output') continue;
    const whepId = b['id'] as string;
    const props = ((b['properties'] ?? {}) as Record<string, unknown>);
    // Remove any existing audio links to this block — we rebuild them below.
    flow.links = (flow.links as Array<Record<string, unknown>>).filter(
      (l) => !((l['to'] as string | undefined) ?? '').startsWith(`${whepId}:audio`),
    );
    if (mainAudioSource) {
      // Crew aux buses only — return buses are excluded from the every-aux→every-WHEP
      // fan-out (they carry one guest's mix-minus to that guest's own output).
      // Capped at Strom's WHEP track limit (issue #717).
      const auxCount = whepAuxTrackCount(numCrewAuxBuses, monitorAudioSource !== null);
      props['num_audio_tracks'] = 1 + (monitorAudioSource ? 1 : 0) + auxCount;
      b['properties'] = props;
      flow.links.push({ from: mainAudioSource, to: `${whepId}:audio_in` });
      let audioTrack = 1;
      if (monitorAudioSource) {
        flow.links.push({ from: monitorAudioSource, to: `${whepId}:audio_in_${audioTrack}` });
        audioTrack++;
      }
      for (let i = 1; i <= auxCount; i++) {
        if (audioMixerBlockId) {
          flow.links.push({ from: `${audioMixerBlockId}:aux_out_${i}`, to: `${whepId}:audio_in_${audioTrack}` });
          audioTrack++;
        }
      }
    }
  }

  // Strip ALL inputs wired to video_in_N pads on the mixer (dynamic blocks AND
  // static template placeholders like videotestsrc). We rebuild all video inputs
  // from production.sources, so the template's static elements must be removed.
  const DYNAMIC_INPUT_BLOCK_DEFS = new Set(['builtin.mpegtssrt_input', 'builtin.efpsrt_input', 'builtin.whip_input']);
  const strippedVideoInputIds = new Set<string>();

  // Collect dynamic block IDs (mpegtssrt_input, whip_input)
  for (const block of flow.blocks) {
    const b = block as Record<string, unknown>;
    if (DYNAMIC_INPUT_BLOCK_DEFS.has(b['block_definition_id'] as string)) {
      strippedVideoInputIds.add(b['id'] as string);
    }
  }

  // Collect static elements/blocks directly wired to video_in_N (e.g. format blocks)
  if (mixerBlockId) {
    const videoInPattern = new RegExp(`^${mixerBlockId}:video_in_\\d+$`);
    for (const link of flow.links) {
      const l = link as Record<string, unknown>;
      if (videoInPattern.test((l['to'] as string | undefined) ?? '')) {
        strippedVideoInputIds.add(((l['from'] as string | undefined) ?? '').split(':')[0]);
      }
    }
    // One more level back: strip raw elements wired INTO those format blocks
    for (const link of flow.links) {
      const l = link as Record<string, unknown>;
      const toId = ((l['to'] as string | undefined) ?? '').split(':')[0];
      if (strippedVideoInputIds.has(toId)) {
        strippedVideoInputIds.add(((l['from'] as string | undefined) ?? '').split(':')[0]);
      }
    }
  }

  flow.blocks = flow.blocks.filter((b) => !strippedVideoInputIds.has((b as Record<string, unknown>)['id'] as string));
  flow.elements = flow.elements.filter((el) => !strippedVideoInputIds.has((el as Record<string, unknown>)['id'] as string));
  flow.links = flow.links.filter((link) => {
    const l = link as Record<string, unknown>;
    const fromId = ((l['from'] as string | undefined) ?? '').split(':')[0];
    const toId = ((l['to'] as string | undefined) ?? '').split(':')[0];
    return !strippedVideoInputIds.has(fromId) && !strippedVideoInputIds.has(toId);
  });

  // Dynamically generate input blocks based on each source's streamType and wire
  // them to the correct mixer pad.
  const sortedAssignments = [...liveAssignments].sort((a, b) =>
    a.mixerInput.localeCompare(b.mixerInput),
  );

  // Compact stored mixer-input pads to a contiguous 0..N-1 range for the live
  // Strom flow (issue #463). Studio allocates guest slots from the top of the
  // mixer-input range DOWN (video_in_15, video_in_14, …; see the "Guest N"
  // labelling below and open-live-studio#171), so a production with e.g. 4
  // sources (video_in_0..3) and 2 guest slots (video_in_15/14) would, if the
  // mixer were sized by the highest stored pad, get a 16-input mixer whose tiles
  // video_in_4..13 are empty. Instead we size the mixer to exactly what the
  // production uses and renumber every assigned pad to a dense index, ordered by
  // the NUMERIC stored pad index ascending (NOT the lexical `localeCompare` order
  // `sortedAssignments` uses — "video_in_15" sorts before "video_in_4" as a
  // string). The STORED mixerInput stays the stable external identity: invites,
  // return feeds and the controller all key off it, and the WS layer translates
  // stored↔compact only at the Strom boundary (see `mixerInputMap` in
  // controller.ts). Identity for a contiguous-from-0 production.
  const storedPadIndexOf = (mixerInput: string): number | null => {
    const m = /video_in_(\d+)$/.exec(mixerInput);
    return m ? parseInt(m[1], 10) : null;
  };
  const mixerInputMap: Record<string, number> = {};
  [...liveAssignments]
    .filter((a) => storedPadIndexOf(a.mixerInput) !== null)
    .sort((a, b) => storedPadIndexOf(a.mixerInput)! - storedPadIndexOf(b.mixerInput)!)
    .forEach((a, i) => { mixerInputMap[a.mixerInput] = i; });
  /** Compact Strom pad index for an assignment (falls back to the stored index). */
  const stromPadOf = (mixerInput: string): number | null =>
    mixerInputMap[mixerInput] ?? storedPadIndexOf(mixerInput);

  // Set num_inputs on the vision mixer so that EVERY (compacted) assigned pad
  // exists. All static template video inputs are stripped above, so no static pad
  // count needed. Allowed values: any integer 2–16 (Strom MIN_NUM_INPUTS=2,
  // MAX_NUM_INPUTS=16 — strom#488; non-live property — must be set at
  // creation). Also set input_{N}_label for each assigned source so Strom
  // renders the name in the multiview overlay (verified: property format from
  // strom/backend/src/blocks/builtin/vision_mixer/properties.rs).
  //
  // The vision mixer exposes pads video_in_0 … video_in_{num_inputs-1}
  // (strom-block-config.md), so a mixer with num_inputs=N only has pads 0..N-1.
  // Because the pads are now compacted to 0..N-1 (above), sizing by the compacted
  // count is both sufficient (every wired pad exists — the #436 "guest picture
  // never reaches the mixer" invariant) and tight (no empty tiles — issue #463).
  const numSourceInputs = Math.max(2, Object.keys(mixerInputMap).length);

  // Guest-slot numbering (issues #458, #464). A guest slot is a source assignment
  // carrying a `returnFeed` (the same definition the guest routes and
  // assignReturnBuses use). A WHIP guest slot's source resolves only to the
  // generic virtual-source name ("WHIP Input", audio-channels.ts), so both the
  // Strom multiviewer (input_{N}_label, below) and the audio mixer strips
  // (ch{N}_label, in the per-source loop) would otherwise show that generic name
  // instead of the Studio controller's "Guest N" tile (open-live-studio#171).
  // Number the guest slots exactly the way the controller does — returnFeed
  // assignments ordered by trailing pad index DESCENDING (slots are allocated
  // from the top of the input range down, so the highest index is Guest 1) — so
  // the multiviewer AND the audio mixer agree with the controller. This single
  // shared map is the source of truth for both labels; do not re-derive the
  // numbering (e.g. from returnBuses order, which is ascending) anywhere else.
  // Updating the label to the invite/guest name live while a guest is joined is a
  // separate (live) concern and out of scope here.
  const guestSlotPadIndex = (mixerInput: string): number =>
    parseInt(/(\d+)$/.exec(mixerInput)?.[1] ?? '0', 10);
  const guestSlotNumber = new Map<string, number>();
  // Numbered over ALL assignments (not `liveAssignments`) so the numbering stays
  // identical to the controller's, which counts every returnFeed slot.
  [...production.sources]
    .filter((a) => !!a.returnFeed)
    .sort((a, b) => guestSlotPadIndex(b.mixerInput) - guestSlotPadIndex(a.mixerInput))
    .forEach((a, i) => guestSlotNumber.set(a.mixerInput, i + 1));

  // The label each input's multiviewer tile shows, by stored mixerInput — an
  // input recording's `sourceName` snapshot (OL-32, spec §3.1).
  const multiviewLabels = new Map<string, string>();
  let multiviewBuild: MultiviewBuild | undefined;
  if (mixerBlock && mixerBlockId) {
    // Strom accepts any integer 2–16 (strom#488), so use the exact compacted count
    // clamped to [MIN_NUM_INPUTS=2, MAX_NUM_INPUTS=16]. Do NOT round up to an even
    // number: the extra pad renders as an unconfigured "In N" multiview tile
    // (issue #676). A single source still gets 2 pads (Strom's minimum).
    // PiPs are a separate first-class concept in Strom 0.5+ — set via num_pips, NOT
    // by expanding num_inputs.
    const numTotalInputs = Math.max(2, Math.min(16, numSourceInputs));
    const props = (mixerBlock['properties'] ?? {}) as Record<string, unknown>;
    props['num_inputs'] = String(numTotalInputs);

    // num_pips: 0–4 (Strom MAX_NUM_PIPS = 4, DEFAULT_NUM_PIPS = 0).
    // Taken directly from production config — validated against the max at runtime by Strom.
    const configuredPips = Number(production.values?.num_pips ?? 0);
    const numPips = Math.min(4, Math.max(0, configuredPips));
    props['num_pips'] = String(numPips);
    multiviewBuild = { layout: multiviewLayout, inputs: numTotalInputs, pips: numPips, mixerInputMap: { ...mixerInputMap } };

    // Label source inputs on the multiviewer — at the COMPACT pad the input is
    // actually wired to (issue #463), so the overlay labels line up with the real
    // tiles. A WHIP guest slot takes the controller's "Guest N" label (from the
    // shared guestSlotNumber map above) in preference to the generic "WHIP Input"
    // virtual-source name; Strom would otherwise fall back to its default "In N+1".
    // Every other input keeps its own source name. (issues #458, #463, #464)
    for (const assignment of sortedAssignments) {
      const padIndex = stromPadOf(assignment.mixerInput);
      if (padIndex === null) continue;
      const src = sourceMap.get(assignment.sourceId) ?? (VIRTUAL_SOURCES[assignment.sourceId] as SourceDoc | undefined);
      const guestNum = assignment.returnFeed && src?.streamType === 'whip'
        ? guestSlotNumber.get(assignment.mixerInput)
        : undefined;
      if (guestNum !== undefined) {
        // ADR-007 Option C (guest tiles only): carry the operator's stored Studio
        // slot number into the overlay label (e.g. "Guest 1 · In 6") so it matches
        // the slot the guest was placed in, while the physical pad stays the
        // #463-compacted index. Sources (the `src.name` branch) are unchanged.
        props[`input_${padIndex}_label`] = withGuestSlotStudioInputSuffix(
          `Guest ${guestNum}`,
          assignment.mixerInput,
        );
        multiviewLabels.set(assignment.mixerInput, props[`input_${padIndex}_label`] as string);
      } else if (src?.name) {
        props[`input_${padIndex}_label`] = src.name;
        multiviewLabels.set(assignment.mixerInput, src.name);
      }
    }

    mixerBlock['properties'] = props;
  }

  // Set num_channels on the audio mixer = number of audio tracks: one per
  // audio-bearing source, or one per selected track for a source with several
  // `audioTracks` (issue #681). test1/test2 sources get a silent audiotestsrc
  // below, so they count here too. num_channels is a UInt.
  if (audioMixerBlock) {
    const audioTrackCount = sortedAssignments.reduce((n, a) => {
      const src = sourceMap.get(a.sourceId) ?? (VIRTUAL_SOURCES[a.sourceId] as SourceDoc | undefined);
      return src != null ? n + sourceAudioTracks(src).tracks.length : n;
    }, 0);
    const numChannels = Math.max(1, audioTrackCount);
    const props = (audioMixerBlock['properties'] ?? {}) as Record<string, unknown>;
    props['num_channels'] = numChannels;
    // ch{N}_aux{M}_pre is a build-time topology property — must be set here at flow
    // generation time; attempts to change it on a running pipeline are rejected by Strom
    // (issue #395). Resolution order, most specific first:
    //   1. per-channel override: ch{N}_aux{M}_pre — set by the crew via the WS
    //      AUX_SEND_SET `pre` field, persisted here (not live) by controller.ts since
    //      it can't be applied to a running pipeline.
    //   2. per-bus setting: aux1_pre, aux2_pre, …
    //   3. legacy aux_pre_fader key, for older productions.
    //   4. default true (pre-fader).
    if (typeof numAuxBuses === 'number' && numAuxBuses > 0) {
      const legacyPre = production.values?.aux_pre_fader;
      for (let aux = 1; aux <= numAuxBuses; aux++) {
        const perBusKey = `aux${aux}_pre`;
        const perBusValue = production.values?.[perBusKey];
        const isPre = typeof perBusValue === 'boolean' ? perBusValue
          : typeof legacyPre === 'boolean' ? legacyPre
          : true; // default pre-fader
        for (let ch = 1; ch <= numChannels; ch++) {
          const perChannelKey = `ch${ch}_aux${aux}_pre`;
          const perChannelValue = production.values?.[perChannelKey];
          props[`ch${ch}_aux${aux}_pre`] = typeof perChannelValue === 'boolean' ? perChannelValue : isPre;
        }
      }
    }
    // Guest return buses are post-fader (spec §"Return feed design": sends follow
    // the crew's faders and mutes) and start with their mode's send matrix so a
    // program-minus guest never hears their own channel from the very first frame.
    for (const rb of returnBuses) {
      for (let ch = 1; ch <= numChannels; ch++) {
        props[`ch${ch}_aux${rb.auxBus}_pre`] = false;
      }
      Object.assign(props, returnSendMatrix(rb.auxBus, rb.ownChannel, rb.mode, numChannels));
    }
    // The main limiter is on unless an operator turns it off (defaultStageParams).
    // Set it explicitly, since Strom's own default differs between versions; a
    // stored operator choice below, or a template's own, wins.
    props['main_limiter_enabled'] ??= true;
    // Seed persisted audio processing (issue #527, OL-25) at flow BUILD time so
    // it survives deactivate/reactivate. This includes the construction-time
    // ch{N}_hpf_enabled flag (Strom marks it live:false), which is why it must
    // be applied here rather than over the live block-properties PATCH — hence
    // the "takes effect on next activation" note on the HPF on/off control.
    Object.assign(props, buildStromPropsFromStore(production.audioProcessing));
    audioMixerBlock['properties'] = props;
  }

  // Compute the highest latency across all SRT/EFP sources. Each source keeps its
  // own configured latency; the max is used only to set min_upstream_latency on the
  // mixers so the aggregators never starve waiting for the slowest source.
  //
  // min_upstream_latency is a floor: program delay pays for it whenever it is above
  // what the mixer inputs report. Without SRT/EFP sources the inputs report next to
  // nothing (a WHIP slot's jitterbuffer runs before Strom restamps its buffers), so
  // a 125 ms floor would be pure added delay. Use Strom's own mixer default instead.
  const srtLatencies = sortedAssignments
    .map((a) => sourceMap.get(a.sourceId) ?? (VIRTUAL_SOURCES[a.sourceId] as SourceDoc | undefined))
    .filter((s): s is SourceDoc => !!s && s.streamType !== 'test1' && s.streamType !== 'test2' && s.streamType !== 'whip' && s.streamType !== 'html')
    .map((s) => s.latency ?? 125);
  const maxSourceLatency = srtLatencies.length > 0 ? Math.max(...srtLatencies) : STROM_MIXER_MIN_UPSTREAM_LATENCY_MS;

  if (mixerBlock) {
    const props = (mixerBlock['properties'] ?? {}) as Record<string, unknown>;
    props['latency'] = mixLatency;
    props['min_upstream_latency'] = maxSourceLatency;
    mixerBlock['properties'] = props;
  }
  if (audioMixerBlock) {
    const props = (audioMixerBlock['properties'] ?? {}) as Record<string, unknown>;
    props['latency'] = mixLatency;
    props['min_upstream_latency'] = maxSourceLatency;
    audioMixerBlock['properties'] = props;
  }

  // Every audio channel of an assignment, in track order (one, unless the
  // source selects several `audioTracks`, issue #681).
  const audioChannelsByAssignment = new Map<ProductionSourceAssignment, AudioChannel<SourceDoc>[]>();
  for (const c of assignAudioChannels(sortedAssignments, (id) => sourceMap.get(id) ?? (VIRTUAL_SOURCES[id] as SourceDoc | undefined))) {
    const list = audioChannelsByAssignment.get(c.assignment) ?? [];
    list.push(c);
    audioChannelsByAssignment.set(c.assignment, list);
  }
  const ROW_H = 150;        // vertical spacing between rows
  const ROW_START = 50;     // y of first input row
  const COL_ELEM = -500;    // col 1: cefsrc / videotestsrc elements
  const COL_INPUT = -250;   // col 2: input blocks (mpegtssrt_input, whip_input, videoformat)
  const COL_OFFSET = 0;     // col 3: time_offset blocks (between source and mixer)
  const COL_OUTPUT = 850;   // col 5: output blocks

  // Maps mixerInput → time_offset block ID — returned so the WS layer can apply live changes.
  const sourceOffsetBlockIds: Record<string, string> = {};
  const sourceAudioOffsetBlockIds: Record<string, string> = {};
  // Maps mixerInput → the audio time_offset blocks of a source's second and later tracks (issue #681).
  const sourceAudioTrackOffsetBlockIds: Record<string, string[]> = {};
  // Each SRT input's builtin.mpegtssrt_input id and the applied stream of each
  // audio track position, by mixerInput (OL-105 §5.3): what a TAMS passthrough
  // branch links audio_enc_out_<k> from. No behaviour change on its own.
  const srtAudioInputs = new Map<string, { blockId: string; streams: number[] }>();
  const warnings: ActivationWarning[] = [...missingSourceWarnings, ...multiviewLayoutWarnings];
  // SRT inputs built with map_audio_by_pid (issue #591).
  const audioMapInputs: AudioMapInput[] = [];
  // Maps mixerInput → builtin.media_player block ID for 'clip' sources — returned so the
  // clip cue/play control surface (#277/#278) can target the player block by mixer input.
  const clipPlayerBlockIds: Record<string, string> = {};
  // Raw (pre-offset) pads of each source marked for a commentator preview. The
  // preview encoder + WHEP output are emitted after the return outputs so they
  // stack in the same output column.
  const previewTaps: Array<{ mixerInput: string; sourceId: string; padIndex: number; videoPad: string; audioPad: string }> = [];
  // The pads that feed each arriving input's time_offset blocks, by stored
  // mixerInput: where an input recorder taps the feed as it arrived (OL-32,
  // spec §4.3). Only WHIP, SRT and EFP inputs are recordable. `audio` has one
  // pad per audio track, in track order; `audioTracks` (the recorded tracks
  // and their labels) only for an input with more than one (issue #682).
  const inputTaps = new Map<string, {
    video: string;
    audio: string[];
    audioTracks?: RecordingAudioTrack[];
    padIndex: number;
    y: number;
  }>();

  for (const assignment of sortedAssignments) {
    const padMatch = /video_in_(\d+)$/.exec(assignment.mixerInput);
    if (!padMatch || !mixerBlockId) continue;
    // `padIndex` is the STORED pad index — it keys the deterministic block/element
    // IDs (`b-input-N`, `b-offset-N`, `e-html-N`, the `Offset V{N}` block names the
    // activation route re-resolves by) so those reconstruction paths keep working.
    // `stromPad` is the COMPACT index the input is actually wired to on the mixer
    // (issue #463) — used for the mixer pad link targets and layout only.
    const padIndex = parseInt(padMatch[1], 10);
    const stromPad = mixerInputMap[assignment.mixerInput] ?? padIndex;

    const source = sourceMap.get(assignment.sourceId) ?? (VIRTUAL_SOURCES[assignment.sourceId] as SourceDoc | undefined);
    if (!source) continue;
    const audioChannels = audioChannelsByAssignment.get(assignment)!;
    const audioChannel = audioChannels[0].channel;

    const yPos = ROW_START + stromPad * ROW_H;
    const inputId = `b-input-${padIndex}-${endpointSuffix}`;

    // Insert a time_offset block between this source and the vision mixer.
    // Starts at 0 ms; operators adjust it live via SOURCE_OFFSET_SET WS messages.
    const offsetId = `b-offset-${padIndex}-${endpointSuffix}`;
    flow.blocks.push({
      id: offsetId,
      block_definition_id: 'builtin.time_offset',
      name: `Offset V${padIndex}`,
      properties: { offset_ms: 0.0 },
      position: { x: COL_OFFSET, y: yPos },
    });
    sourceOffsetBlockIds[assignment.mixerInput] = offsetId;
    // Final link: offset → mixer compact pad (applies to all source types below).
    flow.links.push({ from: `${offsetId}:out`, to: `${mixerBlockId}:video_in_${stromPad}` });

    const TEST_PATTERNS: Record<string, string> = { test1: 'Pinwheel', test2: 'Colors' }
    if (source.streamType === 'test1' || source.streamType === 'test2') {
      const elemId = `e-test-${padIndex}-${endpointSuffix}`;
      const fmtId = `b-fmt-${padIndex}-${endpointSuffix}`;
      const audioElemId = `e-test-audio-${padIndex}-${endpointSuffix}`;
      const audioOffsetId = `b-audio-offset-${padIndex}-${endpointSuffix}`;
      flow.elements.push({
        id: elemId,
        element_type: 'videotestsrc',
        properties: { pattern: TEST_PATTERNS[source.streamType] },
        position: [COL_ELEM, yPos],
      });
      flow.blocks.push({
        id: fmtId,
        block_definition_id: 'builtin.videoformat',
        name: `Format V${padIndex}`,
        properties: { resolution: '1920x1080' },
        position: { x: COL_INPUT, y: yPos },
      });
      flow.links.push(
        { from: `${elemId}:src`, to: `${fmtId}:video_in` },
        { from: `${fmtId}:video_out`, to: `${offsetId}:in` },
      );
      // Add a silent audio branch so every test pattern has a linked audio producer.
      // Without this, the audio mixer ends up with channels that have no source,
      // causing the aggregator to stall waiting for buffers that never arrive.
      flow.elements.push({
        id: audioElemId,
        element_type: 'audiotestsrc',
        properties: { wave: 'silence', 'is-live': true },
        position: [COL_ELEM, yPos - 80],
      });
      flow.blocks.push({
        id: audioOffsetId,
        block_definition_id: 'builtin.time_offset',
        name: `Offset A${padIndex}`,
        properties: { offset_ms: 0.0 },
        position: { x: COL_OFFSET, y: yPos - 80 },
      });
      sourceAudioOffsetBlockIds[assignment.mixerInput] = audioOffsetId;
      flow.links.push({ from: `${audioElemId}:src`, to: `${audioOffsetId}:in` });
      flow.links.push({ from: `${audioOffsetId}:out`, to: `${mixerBlockId}:audio_in_${stromPad}` });
      if (audioMixerBlock && audioMixerBlockId) {
        flow.links.push({ from: `${audioOffsetId}:out`, to: `${audioMixerBlockId}:input_${audioChannel + 1}` });
        if (source.name) {
          const props = (audioMixerBlock['properties'] ?? {}) as Record<string, unknown>;
          props[`ch${audioChannel + 1}_label`] = source.name;
          audioMixerBlock['properties'] = props;
        }
      }
    } else if (source.streamType === 'html') {
      const elemId = `e-html-${padIndex}-${endpointSuffix}`;
      const demuxId = `e-cefdemux-${padIndex}-${endpointSuffix}`;
      flow.elements.push({
        id: elemId,
        element_type: 'cefsrc',
        properties: { url: source.address },
        position: [COL_ELEM, yPos],
      });
      flow.elements.push({
        id: demuxId,
        element_type: 'cefdemux',
        properties: {},
        position: [COL_INPUT, yPos],
      });
      // cefsrc:src → cefdemux:sink; cefdemux splits into video and audio pads.
      // Skipping builtin.videoformat avoids autovideoconvert trying to use GL,
      // which conflicts with cefsrc's X11/Xvfb rendering context on GPU hosts.
      flow.links.push({ from: `${elemId}:src`, to: `${demuxId}:sink` });
      flow.links.push({ from: `${demuxId}:video`, to: `${offsetId}:in` });
      const audioOffsetId = `b-audio-offset-${padIndex}-${endpointSuffix}`;
      flow.blocks.push({
        id: audioOffsetId,
        block_definition_id: 'builtin.time_offset',
        name: `Offset A${padIndex}`,
        properties: { offset_ms: 0.0 },
        position: { x: COL_OFFSET, y: yPos - 80 },
      });
      sourceAudioOffsetBlockIds[assignment.mixerInput] = audioOffsetId;
      flow.links.push({ from: `${demuxId}:audio`, to: `${audioOffsetId}:in` });
      // Audio to vision mixer and audio mixer both come from the delay block.
      flow.links.push({ from: `${audioOffsetId}:out`, to: `${mixerBlockId}:audio_in_${stromPad}` });
      if (audioMixerBlock && audioMixerBlockId) {
        flow.links.push({ from: `${audioOffsetId}:out`, to: `${audioMixerBlockId}:input_${audioChannel + 1}` });
        if (source.name) {
          const props = (audioMixerBlock['properties'] ?? {}) as Record<string, unknown>;
          props[`ch${audioChannel + 1}_label`] = source.name;
          audioMixerBlock['properties'] = props;
        }
      }
    } else if (source.streamType === 'clip') {
      // Clip source: inject a builtin.media_player block (block_definition_id
      // 'builtin.media_player') that the clip cue/play control surface (#277/#278)
      // drives via Strom's player API. The block's playlist is empty at activation;
      // the ClipReference resolved from SourceDoc.address is loaded on `cue`.
      // Properties mirror the media_player definition (decode / sync / loop_playlist
      // / position_update_interval). Video and audio pads feed the same offset/mixer
      // wiring every other source type uses, so lipsync trims and audio-mixer
      // channels behave identically regardless of byte source.
      //
      // The clip's ClipReference (serialized in SourceDoc.address) is validated here so
      // an unresolvable reference is surfaced as an activation warning, but the playlist
      // itself is loaded later on `cue` (#277) — the block is injected with an empty
      // playlist regardless so cue/play has a target that avoids the prior 409/502.
      let clipRef: ClipReference | undefined;
      if (source.address) {
        try {
          clipRef = deserializeClipReference(source.address);
        } catch {
          // A malformed/unresolvable reference must not abort activation of the whole
          // production — the player block is still injected (empty playlist) and the
          // clip simply fails to cue later. Validation happens at the REST/WS layer.
          clipRef = undefined;
        }
      }
      const playerId = `b-clip-${padIndex}-${endpointSuffix}`;
      flow.blocks.push({
        id: playerId,
        block_definition_id: 'builtin.media_player',
        name: `Clip Player (V${padIndex})`,
        properties: {
          decode: true,
          sync: true,
          loop_playlist: false,
          position_update_interval: 500,
        },
        position: { x: COL_INPUT, y: yPos },
      });
      clipPlayerBlockIds[assignment.mixerInput] = playerId;
      void clipRef;
      flow.links.push({ from: `${playerId}:video_out`, to: `${offsetId}:in` });
      if (assignment.commentatorPreview && PREVIEW_STREAM_TYPES.has(source.streamType)) {
        previewTaps.push({ mixerInput: assignment.mixerInput, sourceId: assignment.sourceId, padIndex, videoPad: `${playerId}:video_out`, audioPad: `${playerId}:audio_out` });
      }
      const audioOffsetIdClip = `b-audio-offset-${padIndex}-${endpointSuffix}`;
      flow.blocks.push({
        id: audioOffsetIdClip,
        block_definition_id: 'builtin.time_offset',
        name: `Offset A${padIndex}`,
        properties: { offset_ms: 0.0 },
        position: { x: COL_OFFSET, y: yPos + 80 },
      });
      sourceAudioOffsetBlockIds[assignment.mixerInput] = audioOffsetIdClip;
      flow.links.push({ from: `${playerId}:audio_out`, to: `${audioOffsetIdClip}:in` });
      flow.links.push({ from: `${audioOffsetIdClip}:out`, to: `${mixerBlockId}:audio_in_${stromPad}` });
      if (audioMixerBlock && audioMixerBlockId) {
        flow.links.push({ from: `${audioOffsetIdClip}:out`, to: `${audioMixerBlockId}:input_${audioChannel + 1}` });
        if (source.name) {
          const props = (audioMixerBlock['properties'] ?? {}) as Record<string, unknown>;
          props[`ch${audioChannel + 1}_label`] = source.name;
          audioMixerBlock['properties'] = props;
        }
      }
    } else if (source.streamType === 'whip') {
      const endpointId = `whip-${padIndex}-${endpointSuffix}`;
      flow.blocks.push({
        id: inputId,
        block_definition_id: 'builtin.whip_input',
        name: `WHIP Input (V${padIndex})`,
        properties: { endpoint_id: endpointId },
        position: { x: COL_INPUT, y: yPos },
      });
      flow.links.push({ from: `${inputId}:video_out`, to: `${offsetId}:in` });
      inputTaps.set(assignment.mixerInput, { video: `${inputId}:video_out`, audio: [`${inputId}:audio_out`], padIndex, y: yPos });
      const audioOffsetIdWhip = `b-audio-offset-${padIndex}-${endpointSuffix}`;
      flow.blocks.push({
        id: audioOffsetIdWhip,
        block_definition_id: 'builtin.time_offset',
        name: `Offset A${padIndex}`,
        properties: { offset_ms: 0.0 },
        position: { x: COL_OFFSET, y: yPos + 80 },
      });
      sourceAudioOffsetBlockIds[assignment.mixerInput] = audioOffsetIdWhip;
      flow.links.push({ from: `${inputId}:audio_out`, to: `${audioOffsetIdWhip}:in` });
      flow.links.push({ from: `${audioOffsetIdWhip}:out`, to: `${mixerBlockId}:audio_in_${stromPad}` });
      if (audioMixerBlock && audioMixerBlockId) {
        flow.links.push({ from: `${audioOffsetIdWhip}:out`, to: `${audioMixerBlockId}:input_${audioChannel + 1}` });
        // A WHIP guest slot's audio strip takes the same "Guest N" label as its
        // multiviewer tile (from the shared guestSlotNumber map) in preference to
        // the generic "WHIP Input" virtual-source name, so the audio mixer agrees
        // with the multiviewer and the Studio controller. A plain WHIP input with
        // no returnFeed keeps its own source name. (issue #464)
        const guestNum = assignment.returnFeed ? guestSlotNumber.get(assignment.mixerInput) : undefined;
        const label = guestNum !== undefined ? `Guest ${guestNum}` : source.name;
        if (label) {
          const props = (audioMixerBlock['properties'] ?? {}) as Record<string, unknown>;
          props[`ch${audioChannel + 1}_label`] = label;
          audioMixerBlock['properties'] = props;
        }
      }
    } else {
      // srt → builtin.mpegtssrt_input, efp → builtin.efpsrt_input
      // Audio-stream selection (spec §5.3/§5.4, ADR-010) and multi-track audio
      // (issue #681): every selected track (`audioTracks`, else the single
      // `audioStreamIndex`) is resolved on its own. A track 0 < k <= 7 on an
      // srt source, on a Strom that maps audio_out_<k> by PID order
      // (map_audio_by_pid, strom#1081), uses audio_out_<k>; every other k > 0 is
      // clamped to the first stream and the operator gets a warning on this
      // input naming the track. The input gets highest applied index + 1 audio
      // outputs. A source without `audioTracks` builds byte-identically to
      // before. Strom's block list is only read when it can matter.
      const { tracks } = sourceAudioTracks(source);
      const capability = source.streamType === 'srt' && tracks.some((t) => t.track > 0 && t.track <= MAX_APPLIED_AUDIO_STREAM_INDEX)
        ? stromMapsAudioByPid(await getStromBlocks())
        : false;
      const label = `${source.name} (${source.streamType === 'efp' ? 'EFP' : 'SRT'})`;
      // The stream each track position actually uses.
      const appliedStreams = tracks.map((t) => {
        const notApplied = audioStreamNotAppliedReason(source.streamType, t.track, capability);
        if (notApplied) {
          warnings.push({
            type: 'audio-stream-not-applied',
            sourceId: assignment.sourceId,
            mixerInput: assignment.mixerInput,
            requestedIndex: t.track,
            appliedIndex: 0,
            reason: notApplied,
            message:
              `${label}: audio stream ${t.track + 1}${t.label ? ` (${t.label})` : ''} was not applied, using stream 1. ` +
              AUDIO_STREAM_REASON_TEXT[notApplied],
          });
        }
        return t.track > 0 && !notApplied ? t.track : 0;
      });
      const highestStream = Math.max(...appliedStreams);
      if (highestStream > 0) {
        audioMapInputs.push({
          blockId: inputId,
          sourceId: assignment.sourceId,
          mixerInput: assignment.mixerInput,
          label,
          tracks: tracks
            .filter((_, i) => appliedStreams[i]! > 0)
            .map((t) => (t.label ? { index: t.track, label: t.label } : { index: t.track })),
        });
      }
      const audioPad = `${inputId}:audio_out_${appliedStreams[0]}`;
      flow.blocks.push({
        id: inputId,
        block_definition_id: source.streamType === 'efp' ? 'builtin.efpsrt_input' : 'builtin.mpegtssrt_input',
        name: `${source.streamType === 'efp' ? 'EFP' : 'SRT'} Input (V${padIndex})`,
        properties: {
          srt_uri: source.address || 'srt://127.0.0.1:5005?mode=caller',
          latency: source.latency ?? 125,
          ...(highestStream > 0 && { num_audio_tracks: highestStream + 1, map_audio_by_pid: true }),
        },
        position: { x: COL_INPUT, y: yPos },
      });
      flow.links.push({ from: `${inputId}:video_out`, to: `${offsetId}:in` });
      // Input recording carries every selected track, each from the stream the
      // mixer actually gets (issue #682); the commentator preview the first.
      inputTaps.set(assignment.mixerInput, {
        video: `${inputId}:video_out`,
        audio: appliedStreams.map((k) => `${inputId}:audio_out_${k}`),
        ...(tracks.length > 1 ? { audioTracks: tracks.map((t, i) => ({ index: i, label: audioTrackLabel(t) })) } : {}),
        padIndex,
        y: yPos,
      });
      // The preview carries the same (selected) audio stream the mixer gets, before its offset.
      if (assignment.commentatorPreview && PREVIEW_STREAM_TYPES.has(source.streamType)) {
        previewTaps.push({ mixerInput: assignment.mixerInput, sourceId: assignment.sourceId, padIndex, videoPad: `${inputId}:video_out`, audioPad });
      }
      // Every audio output Strom creates must be linked at least once (spec §5.3
      // rule 1, the group_out_N precedent): drain the unselected ones. async:
      // false so a drain that never gets a buffer cannot hold up preroll.
      for (let j = 0; j < highestStream; j++) {
        if (appliedStreams.includes(j)) continue;
        const drainId = `e-audio-drain-${padIndex}-${j}-${endpointSuffix}`;
        flow.elements.push({
          id: drainId,
          element_type: 'fakesink',
          properties: { sync: false, async: false },
          position: [COL_ELEM, yPos + 40 * j],
        } as unknown as typeof flow.elements[number]);
        flow.links.push({ from: `${inputId}:audio_out_${j}`, to: `${drainId}:sink` });
      }
      // Each track goes via its own delay block to its own audio mixer channel,
      // so operators can trim lipsync (one offset per source, applied to every
      // track's block). The vision mixer's single audio_in pad gets the first
      // track. The first track keeps the pre-#681 block id and name.
      audioChannels.forEach((ch, p) => {
        const trackOffsetId = p === 0
          ? `b-audio-offset-${padIndex}-${endpointSuffix}`
          : `b-audio-offset-${padIndex}-t${p}-${endpointSuffix}`;
        flow.blocks.push({
          id: trackOffsetId,
          block_definition_id: 'builtin.time_offset',
          name: p === 0 ? `Offset A${padIndex}` : `Offset A${padIndex}.${p}`,
          properties: { offset_ms: 0.0 },
          position: { x: COL_OFFSET, y: yPos + 80 + 40 * p },
        });
        flow.links.push({ from: `${inputId}:audio_out_${appliedStreams[p]}`, to: `${trackOffsetId}:in` });
        if (p === 0) {
          sourceAudioOffsetBlockIds[assignment.mixerInput] = trackOffsetId;
          flow.links.push({ from: `${trackOffsetId}:out`, to: `${mixerBlockId}:audio_in_${stromPad}` });
        } else {
          (sourceAudioTrackOffsetBlockIds[assignment.mixerInput] ??= []).push(trackOffsetId);
        }
        if (source.streamType === 'srt') {
          const entry = srtAudioInputs.get(assignment.mixerInput) ?? { blockId: inputId, streams: [] };
          entry.streams.push(appliedStreams[p] ?? 0);
          srtAudioInputs.set(assignment.mixerInput, entry);
        }
        if (audioMixerBlock && audioMixerBlockId) {
          flow.links.push({ from: `${trackOffsetId}:out`, to: `${audioMixerBlockId}:input_${ch.channel + 1}` });
          if (source.name) {
            const props = (audioMixerBlock['properties'] ?? {}) as Record<string, unknown>;
            props[`ch${ch.channel + 1}_label`] = audioChannelLabel(source.name, ch);
            audioMixerBlock['properties'] = props;
          }
        }
      });
    }
  }

  // Strip any cefsrc elements (and any intermediate videoformat blocks) from the template
  // that are wired to dsk_in_N pads. These are replaced by graphicAssignments at activation.
  if (mixerBlockId) {
    const dskLinkPattern = new RegExp(`^${mixerBlockId}:dsk_in_\\d+$`);
    const stripIds = new Set<string>();

    // First pass: collect IDs directly connected to dsk_in_N (may be videoformat blocks or cefsrc)
    for (const link of flow.links) {
      const l = link as Record<string, unknown>;
      const to = (l['to'] as string | undefined) ?? '';
      if (dskLinkPattern.test(to)) {
        stripIds.add(((l['from'] as string | undefined) ?? '').split(':')[0]);
      }
    }

    // Second pass: follow one more hop back to catch cefsrc feeding into a videoformat block
    const firstPassIds = new Set(stripIds);
    for (const link of flow.links) {
      const l = link as Record<string, unknown>;
      const toId = ((l['to'] as string | undefined) ?? '').split(':')[0];
      if (firstPassIds.has(toId)) {
        stripIds.add(((l['from'] as string | undefined) ?? '').split(':')[0]);
      }
    }

    if (stripIds.size > 0) {
      flow.elements = flow.elements.filter(
        (el) => !stripIds.has((el as Record<string, unknown>)['id'] as string),
      );
      flow.blocks = flow.blocks.filter(
        (b) => !stripIds.has((b as Record<string, unknown>)['id'] as string),
      );
      flow.links = flow.links.filter((link) => {
        const l = link as Record<string, unknown>;
        const fromId = ((l['from'] as string | undefined) ?? '').split(':')[0];
        const toId = ((l['to'] as string | undefined) ?? '').split(':')[0];
        return !stripIds.has(fromId) && !stripIds.has(toId);
      });
    }
  }

  // Build cefsrc elements for each graphic assignment (DSK overlays).
  const graphicAssignments = production.graphicAssignments ?? [];
  if (graphicAssignments.length > 0 && mixerBlockId) {
    const graphicsDb = getGraphicsDb();
    let maxDskIndex = -1;
    // Programme size a raster graphic is laid out in (its native size in
    // programme pixels); the template default when pgm_resolution is unparseable.
    const [dskPgmWidth, dskPgmHeight] = parseResolution(pgmResolution) ?? [1280, 720];
    const cefsrcDskIndexes: number[] = [];

    // Assignments stored before issue #764 may name a pad the mixer does not
    // have (dsk_in_4+, dsk_in_01) or repeat a pad. Skip them: linking one
    // would point at a missing pad, push num_dsk_inputs past the mixer's
    // MAX_DSK_INPUTS, or repeat the DSK element and block ids.
    const usedDskIndexes = new Set<number>();
    for (const assignment of graphicAssignments) {
      const dskIndex = dskInputIndex(assignment.dskInput);
      if (dskIndex === null) {
        console.warn(`[flow-generator] DSK pad ${JSON.stringify(assignment.dskInput)} is not one of dsk_in_0 … dsk_in_${MAX_DSK_INPUTS - 1} — skipping graphic ${assignment.graphicId}`);
        continue;
      }
      if (usedDskIndexes.has(dskIndex)) {
        console.warn(`[flow-generator] DSK pad ${assignment.dskInput} is assigned more than once — skipping graphic ${assignment.graphicId}`);
        continue;
      }
      usedDskIndexes.add(dskIndex);
      maxDskIndex = Math.max(maxDskIndex, dskIndex);

      let graphic: GraphicDoc;
      try {
        graphic = await graphicsDb.get(assignment.graphicId) as unknown as GraphicDoc;
      } catch {
        continue; // skip graphics that no longer exist
      }

      const elemId = `e-dsk-${dskIndex}-${endpointSuffix}`;
      const fmtId = `b-dsk-fmt-${dskIndex}-${endpointSuffix}`;
      const dskY = ROW_START + (sortedAssignments.length + dskIndex) * ROW_H;
      flow.elements.push({
        id: elemId,
        element_type: 'cefsrc',
        // A raster image URL gets a transparent HTML wrapper page so it keys
        // over the programme instead of opening in Chromium's opaque image
        // viewer (issue #760). HTML graphics are passed through unchanged.
        properties: { url: graphicRenderUrl(graphic.url, dskPgmWidth, dskPgmHeight) },
        position: [COL_ELEM, dskY],
      });
      // Resolution only — deliberately no framerate. cefsrc advertises
      // framerate=0/1 (variable), and builtin.videoformat is
      // videoscale -> videoconvert -> capsfilter with no videorate, so pinning
      // a fixed framerate here cannot be satisfied: the capsfilter fails to
      // negotiate, cefsrc's task pauses on not-negotiated, and the DSK renders
      // nothing at all. The source-side format blocks above already pass
      // resolution only. The mixer still emits pgm_framerate downstream.
      // Keep this block even though the mixer can scale: resizing to program
      // resolution here, before the mixer converts the premultiplied graphic,
      // avoids a dark edge on the CPU mixer (Eyevinn/strom#822).
      const fmtProps: Record<string, unknown> = { resolution: pgmResolution };
      flow.blocks.push({
        id: fmtId,
        block_definition_id: 'builtin.videoformat',
        name: `Format DSK${dskIndex}`,
        properties: fmtProps,
        position: { x: COL_INPUT, y: dskY },
      });
      flow.links.push(
        { from: `${elemId}:src`, to: `${fmtId}:video_in` },
        { from: `${fmtId}:video_out`, to: `${mixerBlockId}:${assignment.dskInput}` },
      );
      cefsrcDskIndexes.push(dskIndex);
    }

    // Set num_dsk_inputs on the vision mixer so DSK pads are available
    if (maxDskIndex >= 0 && mixerBlock) {
      const props = (mixerBlock['properties'] ?? {}) as Record<string, unknown>;
      props['num_dsk_inputs'] = maxDskIndex + 1;
      // cefsrc paints premultiplied alpha; the mixer assumes straight alpha
      // unless told otherwise, which composites partly transparent pixels too
      // dark. Do not also set cefsrc's `unpremultiply`: that converts twice.
      for (const dskIndex of cefsrcDskIndexes) {
        props[`dsk_${dskIndex}_alpha_mode`] = 'premultiplied';
      }
      mixerBlock['properties'] = props;
    }
  }

  // Inject output blocks for each assigned OutputDoc
  const whepOutputEntries: Array<{ outputId: string; endpointId: string }> = [];
  let recorderBlockId: string | undefined;
  let recorderType: RecorderType | undefined;
  let recorderOutputId: string | undefined;
  let recorderOutputDir: string | undefined;
  let outputBlockIndex = 0;
  // Block/element id → output part(s) (issue #701, spec §4.1).
  const outputBlocks: Record<string, OutputBlockRef[]> = {};
  // Output id slugs used in this flow: a repeat gets a suffix (spec §4.1 slug collision guard).
  const usedSlugs = new Set<string>();
  if (outputDocs && outputDocs.length > 0) {
    for (const storedOutputDoc of outputDocs) {
      // SRT output URLs are stored with the passphrase encrypted (encv1:…, issue
      // #260), exactly like source addresses. Decrypt a copy so Strom receives a
      // usable srt_uri and the caller's doc is left as stored.
      const outputDoc: OutputDoc = storedOutputDoc.url && (storedOutputDoc.outputType === 'mpegtssrt' || storedOutputDoc.outputType === 'efpsrt')
        ? { ...storedOutputDoc, url: decryptAddressPassphrase(storedOutputDoc.url) }
        : storedOutputDoc;
      // Sanitize the output doc ID for use in block/endpoint IDs: strip non-alphanumeric chars,
      // take the last 8 chars. This matters for '__whep__' (virtual) which contains underscores
      // that Strom may reject in endpoint_id.
      // Two outputs whose ids end in the same 8 alphanumerics would get the same
      // block id: the repeat gets `-<outputBlockIndex>` appended (issue #701).
      const baseSlug = outputDoc._id.replace(/[^a-z0-9]/gi, '').slice(-8) || 'out';
      let idSlug = baseSlug;
      for (let n = outputBlockIndex; usedSlugs.has(idSlug); n++) idSlug = `${baseSlug}-${n}`;
      usedSlugs.add(idSlug);
      const blockId = `b-out-${idSlug}-${endpointSuffix}`;
      const outputRef: OutputBlockRef = {
        outputId: outputDoc._id,
        outputType: outputDoc.outputType,
        outputName: outputDoc._id === '__whep__' ? VIRTUAL_WHEP_OUTPUT_NAME : outputDoc.name,
        mixerInput: null,
        sourceId: null,
        sourceName: null,
      };
      if (outputDoc.outputType === 'recording') {
        // VOD recording: emit a single recorder block that writes local
        // segments in Strom. open-live uploads them to object storage while
        // live and after deactivate (live-recording-upload.ts,
        // recording-uploader.ts). Only one recording output is used per
        // production — extra 'recording' assignments are ignored so we never
        // fan-out writes.
        if (recorderOutputId) continue;
        // Per-production output directory: recorder writes
        // {media_path}/{output_dir}/{filename_prefix}_{timestamp}_%05d.{ext} (Strom recorder.rs). We key
        // it by production id so segments are trivially locatable + uploadable.
        const outputDir = `recordings/${production._id}`;
        // Cut the recording into time-based parts (RECORDING_SEGMENT_SECS,
        // #553). 0 leaves it unset: one file per activation.
        const segmentProps = config.recordingSegmentSecs > 0
          ? { max_size_time_secs: config.recordingSegmentSecs }
          : {};
        // Live Recorder or Recorder, chosen once per activation (OL-32a, spec §4.1).
        const catalog = await getStromBlocks();
        const blockIds = catalog ? new Set(catalog.map((b) => b.id)) : null;
        const useType = chooseRecorderType(blockIds);
        if (!recordsProgram(production.outputAssignments?.find((a) => a.outputId === outputDoc._id))) {
          // Program off (OL-86, `feeds.program: false`): no program recorder.
          // The output still picks the storage the input recordings upload
          // to, and the recorder type decides whether inputs can record.
          recorderType = useType;
          recorderOutputId = outputDoc._id;
          continue;
        }
        if (useType === 'liverecorder') {
          // Live Recorder (spec §4.2): fragmented MP4 through a live muxer, so a
          // quiet track never stalls the recording. It encodes raw audio to AAC
          // itself, so main_out is linked raw — no builtin.audioenc, and no
          // recording-no-audio case. Video arrives encoded from Enc PGM.
          flow.blocks.push({
            id: blockId,
            block_definition_id: 'builtin.liverecorder',
            name: outputDoc.name,
            properties: {
              output_dir: outputDir,
              filename_prefix: production._id,
              ...segmentProps,
              num_video_tracks: 1,
              num_audio_tracks: mainAudioSource ? 1 : 0,
            },
            position: { x: COL_OUTPUT, y: ROW_START + outputBlockIndex * ROW_H },
          });
          if (pgmFeedPad) flow.links.push({ from: pgmFeedPad, to: `${blockId}:video_in_0` });
          if (mainAudioSource) flow.links.push({ from: mainAudioSource, to: `${blockId}:audio_in_0` });
          addOutputBlock(outputBlocks, blockId, outputRef);
          recorderBlockId = blockId;
          recorderType = 'liverecorder';
          recorderOutputId = outputDoc._id;
          recorderOutputDir = outputDir;
          outputBlockIndex++;
          continue;
        }
        // Fallback (no Live Recorder, unreadable block list, RECORDING_BLOCK=recorder):
        // builtin.recorder exactly as before OL-32a.
        flow.blocks.push({
          id: blockId,
          block_definition_id: 'builtin.recorder',
          name: outputDoc.name,
          properties: {
            output_dir: outputDir,
            filename_prefix: production._id,
            ...segmentProps,
          },
          position: { x: COL_OUTPUT, y: ROW_START + outputBlockIndex * ROW_H },
        });
        if (pgmFeedPad) flow.links.push({ from: pgmFeedPad, to: `${blockId}:video_in_0` });
        // The recorder refuses raw audio (Strom refusal.rs), and main_out is raw,
        // so audio needs builtin.audioenc. Strom older than 0.6.9 lacks it and
        // refuses to start the whole flow if it is referenced; record picture
        // only rather than keep the production off air.
        if (mainAudioSource && !stromHasAudioEncoder(blockIds)) {
          warnings.push({
            type: 'recording-no-audio',
            message:
              `Recording "${outputDoc.name}" has no sound: this Strom has no builtin.audioenc block. ` +
              'Upgrade Strom to 0.6.9 or later to record audio.',
          });
        } else if (mainAudioSource) {
          const audioEncId = `b-rec-aenc-${idSlug}-${endpointSuffix}`;
          flow.blocks.push({
            id: audioEncId,
            block_definition_id: 'builtin.audioenc',
            name: `${outputDoc.name} Audio`,
            properties: { codec: 'aac' },
            position: { x: COL_OUTPUT - 200, y: ROW_START + outputBlockIndex * ROW_H },
          });
          flow.links.push({ from: mainAudioSource, to: `${audioEncId}:audio_in` });
          flow.links.push({ from: `${audioEncId}:encoded_out`, to: `${blockId}:audio_in_0` });
          addOutputBlock(outputBlocks, audioEncId, outputRef);
        }
        addOutputBlock(outputBlocks, blockId, outputRef);
        recorderBlockId = blockId;
        recorderType = 'recorder';
        recorderOutputId = outputDoc._id;
        recorderOutputDir = outputDir;
        outputBlockIndex++;
      } else if (outputDoc.outputType === 'whep') {
        const endpointId = `whep-out-${idSlug}-${endpointSuffix}`;
        // Crew aux buses only — return buses stay off the shared WHEP outputs.
        // Capped at Strom's WHEP track limit (issue #717).
        const auxCount = whepAuxTrackCount(numCrewAuxBuses, monitorAudioSource !== null);
        flow.blocks.push({
          id: blockId,
          block_definition_id: 'builtin.whep_output',
          name: outputDoc.name,
          properties: {
            endpoint_id: endpointId,
            ...(mainAudioSource && { num_audio_tracks: 1 + (monitorAudioSource ? 1 : 0) + auxCount }),
          },
          position: { x: COL_OUTPUT, y: ROW_START + outputBlockIndex * ROW_H },
        });
        // WHEP viewers get the low-bitrate Enc View encode (issue #413).
        if (viewerFeedPad) flow.links.push({ from: viewerFeedPad, to: `${blockId}:video_in` });
        if (mainAudioSource) {
          flow.links.push({ from: mainAudioSource, to: `${blockId}:audio_in` });
          let audioTrack = 1;
          if (monitorAudioSource) {
            flow.links.push({ from: monitorAudioSource, to: `${blockId}:audio_in_${audioTrack}` });
            audioTrack++;
          }
          for (let i = 1; i <= auxCount; i++) {
            if (audioMixerBlockId) {
              flow.links.push({ from: `${audioMixerBlockId}:aux_out_${i}`, to: `${blockId}:audio_in_${audioTrack}` });
              audioTrack++;
            }
          }
        }
        whepOutputEntries.push({ outputId: outputDoc._id, endpointId });
        addOutputBlock(outputBlocks, blockId, outputRef);
        outputBlockIndex++;
      } else if (outputDoc.outputType === 'rtmp') {
        // RTMP multi-destination (spec: rtmp-multi-destination.md, ADR-004).
        // One builtin.rtmp_output per assigned rtmp output, wired from the
        // program feed pad + main audio bus exactly like the SRT output. The
        // stream key is decrypted and composed into `location` ONLY here, at
        // generation time — never persisted composed. Skip a destination with
        // no key/ingestUrl (nothing to publish), mirroring the SRT no-url skip.
        const rtmp = outputDoc.rtmp;
        if (!rtmp || !rtmp.ingestUrl || !rtmp.streamKeyEnc) continue;
        const rtmpUrl = composeRtmpUrl(rtmp.ingestUrl, decryptStreamKey(rtmp.streamKeyEnc));
        flow.blocks.push({
          id: blockId,
          block_definition_id: 'builtin.rtmp_output',
          name: outputDoc.name,
          properties: {
            // Composed key-bearing URL — NEVER logged (safeFlowProjection strips
            // all block properties) and NEVER persisted (spec §Configuration).
            // Property name and pads (`video_in`, `audio_in` — single audio pad,
            // no `_0` suffix) follow Strom's builtin.rtmp_output definition
            // (Eyevinn/strom backend/src/blocks/builtin/rtmp.rs, Strom#827).
            location: rtmpUrl,
          },
          position: { x: COL_OUTPUT, y: ROW_START + outputBlockIndex * ROW_H },
        });
        outputBlockIndex++;
        if (pgmFeedPad) flow.links.push({ from: pgmFeedPad, to: `${blockId}:video_in` });
        if (mainAudioSource) flow.links.push({ from: mainAudioSource, to: `${blockId}:audio_in` });
        addOutputBlock(outputBlocks, blockId, outputRef);
      } else if (outputDoc.outputType === 'tams') {
        // A tams output is not an output block on the program feed: its TAMS
        // blocks are built from the output's settings and the assignment's
        // feeds (OL-82 ticket 3, spec tams-storage-output.md §5). Nothing here.
        continue;
      } else {
        // mpegtssrt or efpsrt — both use the MPEG-TS/SRT output block.
        // Skip if no URL — an empty srt_uri fails at GStreamer READY state.
        if (!outputDoc.url) continue;
        flow.blocks.push({
          id: blockId,
          block_definition_id: 'builtin.mpegtssrt_output',
          name: outputDoc.name,
          properties: {
            srt_uri: outputDoc.url,
            // Single audio track — MPEG-TS muxer stalls when monitor_out has no data (idle monitor bus),
            // causing pipeline-wide back-pressure. Multi-track SRT requires Strom to guarantee continuous
            // audio on monitor_out even when the monitor bus is silent.
          },
          position: { x: COL_OUTPUT, y: ROW_START + outputBlockIndex * ROW_H },
        });
        outputBlockIndex++;
        if (pgmFeedPad) flow.links.push({ from: pgmFeedPad, to: `${blockId}:video_in` });
        if (mainAudioSource) flow.links.push({ from: mainAudioSource, to: `${blockId}:audio_in_0` });
        addOutputBlock(outputBlocks, blockId, outputRef);
      }
    }
  }

  // ISO input recorders (OL-32, spec iso-input-recording.md §4.3, ADR-011). Only
  // on the Live Recorder path: one builtin.liverecorder per recorded input,
  // holding the input's video (re-encoded to H.264 for clean splits) and raw
  // audio (the block encodes AAC) in one file, tapped before the time_offset
  // blocks so the file holds the feed as it arrived. A leaky queue in front of
  // each branch drops frames from the recording rather than back-pressuring the
  // tee that feeds the mixers: a recording may drop, the program must not.
  //
  // The video branch feeds builtin.videoenc straight from its queue. On a GPU
  // Strom the input decodes to video/x-raw(memory:CUDAMemory); Strom v0.7.2+
  // (strom#1111) adapts that memory inside videoenc, so no system-memory
  // capsfilter is needed (#588, which removed the #569 workaround). On an
  // older GPU Strom the input files come out audio-only.
  const inputRecorders: ActiveInputRecording[] = [];
  // The recording output the input recordings belong to (issue #701).
  const recordingOutputDoc = recorderOutputId ? outputDocs?.find((o) => o._id === recorderOutputId) : undefined;
  {
    const plan = planInputRecordings(
      liveAssignments,
      (id) => sourceMap.get(id) ?? (VIRTUAL_SOURCES[id] as SourceDoc | undefined),
      { recorderType, maxInputs: config.recordingMaxInputs, programRecorded: recorderBlockId !== undefined },
    );
    warnings.push(...plan.warnings);
    const segmentProps = config.recordingSegmentSecs > 0
      ? { max_size_time_secs: config.recordingSegmentSecs }
      : {};
    const leakyQueue = { leaky: 'downstream', 'max-size-buffers': 0, 'max-size-bytes': 0, 'max-size-time': 1_000_000_000 };
    const COL_INREC = COL_OUTPUT - 400;
    for (const { assignment, streamType } of plan.record) {
      const tap = inputTaps.get(assignment.mixerInput);
      if (!tap) {
        // Planned but not wired into this flow (e.g. no mixer input for it):
        // not recorded. Say so rather than drop it silently (PR #573 review).
        console.warn(`[flow-generator] input ${assignment.mixerInput} asked to record but has no tap in this flow — not recorded`);
        continue;
      }
      // Keyed by the STORED pad index, like b-offset-N — never the compacted one.
      const n = tap.padIndex;
      const vqId = `e-inrec-vq-${n}-${endpointSuffix}`;
      const aqId = `e-inrec-aq-${n}-${endpointSuffix}`;
      const vencId = `b-inrec-venc-${n}-${endpointSuffix}`;
      const recId = `b-inrec-${n}-${endpointSuffix}`;
      const outputDir = inputRecordingDir(production._id, assignment.mixerInput);
      flow.elements.push(
        { id: vqId, element_type: 'queue', properties: { ...leakyQueue }, position: [COL_INREC - 200, tap.y] },
        { id: aqId, element_type: 'queue', properties: { ...leakyQueue }, position: [COL_INREC - 200, tap.y + 60] },
      );
      flow.blocks.push(
        {
          id: vencId,
          block_definition_id: 'builtin.videoenc',
          name: `Record ${assignment.mixerInput} video encoder`,
          // A 60-frame GOP (2 s at the 30 fps browsers send): browser H.264 has
          // irregular keyframes and Strom's WHIP bridge cannot ask for one.
          properties: { codec: 'h264', bitrate: storageEncodeKbps, keyframe_interval: 60 },
          position: { x: COL_INREC, y: tap.y },
        },
        {
          id: recId,
          block_definition_id: 'builtin.liverecorder',
          name: `Record ${assignment.mixerInput}`,
          properties: {
            output_dir: outputDir,
            filename_prefix: inputRecordingPrefix(production._id, assignment.mixerInput),
            ...segmentProps,
            num_video_tracks: 1,
            num_audio_tracks: tap.audio.length,
          },
          position: { x: COL_INREC + 200, y: tap.y },
        },
      );
      flow.links.push(
        { from: tap.video, to: `${vqId}:sink` },
        { from: `${vqId}:src`, to: `${vencId}:video_in` },
        { from: `${vencId}:encoded_out`, to: `${recId}:video_in_0` },
        { from: tap.audio[0]!, to: `${aqId}:sink` },
        { from: `${aqId}:src`, to: `${recId}:audio_in_0` },
      );
      // A multi-track input (issue #682): each further track through its own
      // leaky queue into its own recorder track, so one stalled track drops
      // from the file rather than back-pressuring the mixers.
      const trackQueueIds: string[] = [];
      for (let p = 1; p < tap.audio.length; p++) {
        const trackQueueId = `e-inrec-aq-${n}-t${p}-${endpointSuffix}`;
        trackQueueIds.push(trackQueueId);
        flow.elements.push({ id: trackQueueId, element_type: 'queue', properties: { ...leakyQueue }, position: [COL_INREC - 200, tap.y + 60 + 40 * p] });
        flow.links.push(
          { from: tap.audio[p]!, to: `${trackQueueId}:sink` },
          { from: `${trackQueueId}:src`, to: `${recId}:audio_in_${p}` },
        );
      }
      const source = sourceMap.get(assignment.sourceId) ?? (VIRTUAL_SOURCES[assignment.sourceId] as SourceDoc | undefined);
      const sourceName = multiviewLabels.get(assignment.mixerInput) ?? source?.name ?? assignment.mixerInput;
      if (recordingOutputDoc) {
        const inputRef: OutputBlockRef = {
          outputId: recordingOutputDoc._id,
          outputType: recordingOutputDoc.outputType,
          outputName: recordingOutputDoc.name,
          mixerInput: assignment.mixerInput,
          sourceId: assignment.sourceId,
          sourceName,
        };
        for (const id of [vqId, aqId, ...trackQueueIds, vencId, recId]) addOutputBlock(outputBlocks, id, inputRef);
      }
      inputRecorders.push({
        mixerInput: assignment.mixerInput,
        sourceId: assignment.sourceId,
        sourceName,
        streamType,
        recorderBlockId: recId,
        outputDir,
        ...(tap.audioTracks ? { audioTracks: tap.audioTracks } : {}),
      });
    }
  }

  // Per-guest return WHEP outputs (epic #208, issue #300). One builtin.whep_output
  // per guest carrying the program video (v1 picture source = program output over
  // WHEP, OQ7) plus exactly one audio track — that guest's return aux bus. A mode
  // change is a single live send-level update on the mixer, never a re-wire here.
  const returnWhepEntries: Array<{ mixerInput: string; endpointId: string }> = [];
  if (audioMixerBlockId) {
    for (const rb of returnBuses) {
      const padMatch = /video_in_(\d+)$/.exec(rb.assignment.mixerInput);
      const padIndex = padMatch ? parseInt(padMatch[1], 10) : returnWhepEntries.length;
      const endpointId = `whep-return-${padIndex}-${endpointSuffix}`;
      const blockId = `b-return-${padIndex}-${endpointSuffix}`;
      flow.blocks.push({
        id: blockId,
        block_definition_id: 'builtin.whep_output',
        name: `Return (${rb.assignment.mixerInput})`,
        properties: { endpoint_id: endpointId, low_latency: true, mode: 'audio_video', num_audio_tracks: 1 },
        position: { x: COL_OUTPUT, y: ROW_START + outputBlockIndex * ROW_H },
      });
      // Guest returns get the low-bitrate Enc View encode (issue #413).
      if (viewerFeedPad) flow.links.push({ from: viewerFeedPad, to: `${blockId}:video_in` });
      flow.links.push({ from: `${audioMixerBlockId}:aux_out_${rb.auxBus}`, to: `${blockId}:audio_in` });
      returnWhepEntries.push({ mixerInput: rb.assignment.mixerInput, endpointId });
      outputBlockIndex++;
    }
  }

  // Commentator preview outputs (`docs/specs/guest-calling-intercom.md`
  // §"Commentator preview"). One builtin.videoenc + builtin.whep_output per
  // marked source, fed from the input block's RAW pads — the same pads that
  // feed the source's time_offset blocks (a pad may fan out to several links) —
  // so the preview is neither delayed by the operator's offsets nor switched by
  // the mixer. Audio is the source's own (undelayed) track: the one selected for
  // the mixer (SRT/EFP audio-stream selection), or the clip's audio.
  const previewWhepEntries: Array<{ mixerInput: string; sourceId: string; endpointId: string }> = [];
  for (const tap of previewTaps) {
    const endpointId = `whep-preview-${tap.padIndex}-${endpointSuffix}`;
    const encId = `b-preview-enc-${tap.padIndex}-${endpointSuffix}`;
    const blockId = `b-preview-${tap.padIndex}-${endpointSuffix}`;
    const y = ROW_START + outputBlockIndex * ROW_H;
    flow.blocks.push({
      id: encId,
      block_definition_id: 'builtin.videoenc',
      name: `Enc Preview (${tap.mixerInput})`,
      properties: { bitrate: 4000 },
      position: { x: COL_OUTPUT - 200, y },
    });
    flow.blocks.push({
      id: blockId,
      block_definition_id: 'builtin.whep_output',
      name: `Preview (${tap.mixerInput})`,
      properties: { endpoint_id: endpointId, low_latency: true, mode: 'audio_video', num_audio_tracks: 1 },
      position: { x: COL_OUTPUT, y },
    });
    flow.links.push({ from: tap.videoPad, to: `${encId}:video_in` });
    flow.links.push({ from: `${encId}:encoded_out`, to: `${blockId}:video_in` });
    flow.links.push({ from: tap.audioPad, to: `${blockId}:audio_in` });
    previewWhepEntries.push({ mixerInput: tap.mixerInput, sourceId: tap.sourceId, endpointId });
    outputBlockIndex++;
  }

  // All outputs are wired: drop Enc PGM if none of them feeds from it (#684).
  dropUnusedEncPgm(flow);
  // Apply optional Enc PGM codec / quality_preset after outputs are wired so we
  // know whether an RTMP output (which requires H.264 in FLV) is present.
  if (requestedPgmCodec !== undefined || pgmQualityPreset !== undefined) {
    const encPgm = flow.blocks.find(
      (b) =>
        (b as Record<string, unknown>)['block_definition_id'] === 'builtin.videoenc' &&
        (b as Record<string, unknown>)['name'] === 'Enc PGM',
    ) as Record<string, unknown> | undefined;
    if (encPgm) {
      const props = (encPgm['properties'] ?? {}) as Record<string, unknown>;
      if (pgmQualityPreset !== undefined) {
        props['quality_preset'] = pgmQualityPreset;
      }
      if (requestedPgmCodec === 'h265') {
        const hasRtmpOutput = flow.blocks.some(
          (b) => (b as Record<string, unknown>)['block_definition_id'] === 'builtin.rtmp_output',
        );
        if (hasRtmpOutput) {
          warnings.push({
            type: 'pgm-codec-not-applied',
            requestedCodec: 'h265',
            appliedCodec: 'h264',
            reason: 'rtmp-requires-h264',
            message: 'Program codec h265 cannot be used with RTMP outputs (RTMP requires H.264); using H.264 instead.',
          });
        } else {
          props['codec'] = 'h265';
        }
      } else if (requestedPgmCodec !== undefined) {
        props['codec'] = requestedPgmCodec;
      }
      encPgm['properties'] = props;
    }
  }
  // ...and map the shared encoders to the output parts they feed (issue #701).
  mapSharedEncoders(flow, outputBlocks);

  // Compute encoder block positions — shared by loudness block and group drain placement.
  const encBlocks = flow.blocks.filter(
    (b) => (b as Record<string, unknown>)['block_definition_id'] === 'builtin.videoenc',
  ) as Record<string, unknown>[];
  const encX = encBlocks.length > 0
    ? (encBlocks[0]!['position'] as { x: number; y: number }).x
    : COL_OUTPUT;
  const maxEncY = encBlocks.reduce((max, b) => {
    const y = (b['position'] as { x: number; y: number }).y;
    return y > max ? y : max;
  }, ROW_START);

  // Loudness block — parallel tap, NOT in series. Placed below the video encoders.
  // mixer:main_out → loudness:audio_in → loudness:audio_out → fakesink (drain).
  if (loudnessMainBlockId && audioMixerBlockId) {
    flow.blocks.push({
      id: loudnessMainBlockId,
      block_definition_id: 'builtin.loudness',
      name: 'Main Loudness',
      properties: { interval: '100' },
      position: { x: encX, y: maxEncY + ROW_H },
    });
    const fakesinkId = `e-loudness-sink-${endpointSuffix}`;
    flow.elements.push({
      id: fakesinkId,
      element_type: 'fakesink',
      properties: { sync: false },
      position: [encX, maxEncY + ROW_H * 2],
    } as unknown as typeof flow.elements[number]);
    flow.links.push({ from: `${audioMixerBlockId}:main_out`, to: `${loudnessMainBlockId}:audio_in` });
    flow.links.push({ from: `${loudnessMainBlockId}:audio_out`, to: `${fakesinkId}:sink` });
  }

  // Group output drains — must be wired regardless of whether EBU metering is enabled.
  // Strom crashes at pipeline startup (502) if any group_out_N pad is left unconnected.
  if (audioMixerBlockId && numGroups && numGroups > 0) {
    // Place drains below the loudness block if present, otherwise below the encoders.
    const drainBaseY = maxEncY + ROW_H * (loudnessMainBlockId ? 3 : 2);
    for (let i = 1; i <= numGroups; i++) {
      const drainId = `e-grp-drain-${i}-${endpointSuffix}`;
      flow.elements.push({
        id: drainId,
        element_type: 'fakesink',
        // async: false — this drain may never receive a buffer (group bus with
        // nothing routed to it), so it must not block pipeline preroll.
        properties: { sync: false, async: false },
        position: [encX, drainBaseY + ROW_H * (i - 1)],
      } as unknown as typeof flow.elements[number]);
      flow.links.push({ from: `${audioMixerBlockId}:group_out_${i}`, to: `${drainId}:sink` });
    }
  }

  // Capture to TAMS (OL-81, spec §4.1-§4.5). Built as a separate set of
  // blocks/elements/links appended to the flow, so the §4.6 fallback can create
  // the very same flow without them. Since OL-82 (tams-storage-output.md §5.1)
  // the settings come from the production's `tams` output and what is captured
  // from that assignment's `feeds`; read only when one is assigned and asks
  // for something.
  let tamsParts: TamsFlowParts | null = null;
  // Each captured input's name (multiview label), for its output part (issue #701).
  const tamsInputNames = new Map<string, string>();
  let tamsConnection: TamsBlockConnection | null = null;
  let tamsConnectionId: string | null = null;
  const tamsOutput = selectTamsOutput(production, outputDocs);
  const tamsFeeds = tamsOutput?.feeds;
  const tamsSettings = effectiveTamsOutputSettings(tamsOutput?.output.tams);
  const tamsAsked = tamsFeeds !== undefined
    && (tamsFeeds.program || tamsFeeds.sources.some((id) => liveAssignments.some((a) => a.sourceId === id)));
  if (tamsOutput && tamsFeeds && tamsAsked) {
    if (!stromHasTamsCapture(await getStromBlocks())) {
      warnings.push({
        type: 'tams-capture-unavailable',
        reason: 'strom-capability-missing',
        message:
          'TAMS capture is off for this broadcast: this Strom has no TAMS Output with segment_duration_ms ' +
          'and tams_key (needs a Strom release after v0.8.4).',
      });
    } else {
      const resolved = await resolveTamsConnection(tamsOutput.output.connectionId, {
        productionId: production._id,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (!resolved.ok) {
        warnings.push({ type: 'tams-capture-unavailable', reason: resolved.reason, message: resolved.message });
      } else {
        // Taps are AFTER the input's time_offset blocks (ADR-015 D4): what the
        // mixer sees, so every angle and PGM line up at one TAI instant.
        const selection = selectTamsInputs(
          liveAssignments,
          tamsFeeds.sources,
          (mixerInput) => mixerInput in sourceOffsetBlockIds,
          config.tamsMaxInputs,
        );
        warnings.push(...selection.warnings);
        const program = tamsFeeds.program && mixerBlockId
          ? { videoPad: `${mixerBlockId}:pgm_out`, audioPad: mainAudioSource }
          : null;
        const inputs: TamsBuildInput['inputs'] = selection.selected.map((a) => {
          const source = sourceMap.get(a.sourceId) ?? (VIRTUAL_SOURCES[a.sourceId] as SourceDoc | undefined);
          const audioOffset = sourceAudioOffsetBlockIds[a.mixerInput];
          // A multi-track input (issue #682): every track after its own
          // time_offset block, the first track's block first, with its label.
          const trackOffsets = sourceAudioTrackOffsetBlockIds[a.mixerInput] ?? [];
          const tracks = source ? sourceAudioTracks(source).tracks : [];
          const audioTracks = audioOffset && trackOffsets.length > 0 && tracks.length === trackOffsets.length + 1
            ? [audioOffset, ...trackOffsets].map((id, p) => ({
              pad: `${id}:out`,
              stream: tracks[p]!.track,
              ...(tracks[p]!.label !== undefined ? { label: tracks[p]!.label } : {}),
            }))
            : undefined;
          return {
            mixerInput: a.mixerInput,
            sourceId: a.sourceId,
            padIndex: parseInt(/video_in_(\d+)$/.exec(a.mixerInput)?.[1] ?? '0', 10),
            name: multiviewLabels.get(a.mixerInput) ?? source?.name ?? a.mixerInput,
            videoPad: `${sourceOffsetBlockIds[a.mixerInput]}:out`,
            audioPad: audioOffset ? `${audioOffset}:out` : null,
            ...(audioTracks ? { audioTracks } : {}),
          };
        });
        // OL-105 D3: a captured SRT input with an audio branch records its
        // sound from the input's encoded outputs, when the env allows it and
        // the Strom advertises the AAC guarantee. The block list is read only
        // when some selected input could qualify.
        const passthroughCandidates = config.tamsAudioPassthrough === 'auto'
          ? inputs.filter((inp) => inp.audioPad !== null && srtAudioInputs.has(inp.mixerInput))
          : [];
        if (passthroughCandidates.length > 0 && stromPassesTamsAudio(await getStromBlocks())) {
          for (const inp of passthroughCandidates) {
            const srt = srtAudioInputs.get(inp.mixerInput)!;
            inp.encodedAudio = { blockId: srt.blockId, streams: [...srt.streams] };
          }
        }
        for (const inp of inputs) tamsInputNames.set(inp.mixerInput, inp.name);
        if (program || inputs.length > 0) {
          tamsConnection = resolved.connection;
          tamsConnectionId = resolved.connectionId;
          tamsParts = buildTamsBlocks({
            productionId: production._id,
            productionName: production.name,
            endpointSuffix,
            segmentMs: tamsSettings.segmentMs,
            retentionS: tamsSettings.retentionS,
            videoBitrateKbps: storageEncodeKbps,
            connection: resolved.connection,
            pgmFramerate,
            program,
            inputs,
            position: { x: COL_OUTPUT + 800, y: ROW_START, rowHeight: ROW_H },
          });
        }
      }
    }
  }
  // A static connection's decrypted token, scrubbed by value from any Strom
  // error text below (consult req. 3). Local to this activation only.
  const tamsSecrets = tamsConnection?.authMode === 'static' && tamsConnection.apiToken ? [tamsConnection.apiToken] : [];

  // Tell Strom which of our reserved ports a flow binds, so they are not
  // reclaimed under a running pipeline if this instance dies without releasing
  // its reservation. Read back off the blocks we send rather than off the
  // source documents, so what is declared is exactly what the flow contains.
  // Best effort — the reservation is what actually holds the ports.
  const boundPorts = [
    ...new Set(
      (flow.blocks as Array<{ properties?: Record<string, unknown> }>)
        .map((b) => b.properties?.['srt_uri'])
        .filter((uri): uri is string => typeof uri === 'string')
        .map((uri) => listenerPortRequest(uri))
        .filter((port): port is number => port !== null && port > 0),
    ),
  ];

  // POST /api/flows takes the full Flow struct. The server requires 'id' in the
  // body but overwrites it with a new UUID — always use created.flow.id for
  // all subsequent calls.
  const createFlow = async (withTams: boolean): Promise<{ id: string; topology: Record<string, unknown> }> => {
    const parts = withTams ? tamsParts : null;
    // OL-105 D4: the input properties travel with the TAMS parts. Each named
    // block is cloned with them merged; `flow.blocks` itself is never mutated,
    // so createFlow(false) builds the very same flow without them.
    const inputProperties = parts?.inputProperties ?? {};
    const baseBlocks = Object.keys(inputProperties).length > 0
      ? (flow.blocks as Array<Record<string, unknown>>).map((b) => {
        const extra = inputProperties[b['id'] as string];
        return extra
          ? { ...b, properties: { ...((b['properties'] as Record<string, unknown> | undefined) ?? {}), ...extra } }
          : b;
      }) as typeof flow.blocks
      : flow.blocks;
    const topology = {
      elements: parts ? [...flow.elements, ...parts.elements] : flow.elements,
      blocks: parts ? [...baseBlocks, ...parts.blocks] : flow.blocks,
      links: parts ? [...flow.links, ...parts.links] : flow.links,
    };
    const flowName = `${production.name}-${randomUUID().slice(0, 8)}`;
    let created: Awaited<ReturnType<StromClient['flows']['create']>>;
    try {
      created = await strom.flows.create({
        id: randomUUID(),
        name: flowName,
        properties: {
          description: `prod:${production._id}`,
          ephemeral: true,
          ...(clockType ? { clock_type: clockType } : {}),
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        elements: topology.elements as any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        blocks: topology.blocks as any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        links: topology.links as any,
      });
    } catch (err) {
      // This request body holds a static connection's token in `api_token`,
      // and Strom's error text may echo block properties. The caller logs what
      // is thrown raw (`runActivationFlow`), so scrub it here (consult req. 3).
      if (parts && tamsSecrets.length > 0) throw withTamsSecretsScrubbed(err, tamsSecrets);
      throw err;
    }
    void assignPortsToFlow(portLog, created.flow.id, boundPorts);
    return { id: created.flow.id, topology };
  };

  const first = await createFlow(tamsParts !== null);
  let flowId = first.id;

  // Spec §4.6 step 1: an osc capture needs the instance PAT registered on
  // Strom under this flow id before the flow starts. The key is recorded in
  // the production doc first; a failed push leaves capture `pending` (Strom
  // parks the segments) and never holds the program back.
  let tamsCredential: TamsCaptureRun['credential'] = 'n/a';
  let tamsKeyRecorded = false;
  if (tamsParts && tamsConnection?.authMode === 'osc') {
    const push = await pushTamsPat(strom, production._id, flowId, options.signal);
    tamsCredential = push.result;
    tamsKeyRecorded = push.keyRecorded;
  }

  try {
    await strom.flows.start(flowId);
  } catch (err) {
    // Log a sanitized flow projection — never log block properties (may contain SRT URIs, tokens, passphrases)
    const safeFlow = safeFlowProjection(first.topology);
    if (!tamsParts) {
      console.error('[flow-generator] Flow start failed. Flow topology (properties redacted):',
        JSON.stringify(safeFlow, null, 2));
      // Start failed — clean up the created flow so the endpoint isn't left registered
      try {
        await strom.flows.delete(flowId);
      } catch {
        // ignore cleanup errors
      }
      throw err;
    }

    // Spec §4.6 step 2 (ADR-015 D8 / A4): the flow holds TAMS blocks, which
    // can make Strom refuse it (a tams_key claim conflict, a TAMS-only build
    // error). Delete it with its PAT key, and start the same flow once more
    // without them: the program is never held back for TAMS capture.
    const firstErr = truncateText(scrubbedErrorMessage(err, tamsSecrets), 200);
    console.error('[flow-generator] Flow start failed with TAMS capture blocks; retrying without them', {
      productionId: production._id,
      stromFlowId: flowId,
      firstErr,
      flow: safeFlow,
    });
    try {
      await strom.flows.delete(flowId);
    } catch {
      // ignore cleanup errors
    }
    // Flow B below declares the same reserved ports: drop flow A's declaration
    // first, as deactivateStromFlow does (the program stays on air on B).
    void unassignPortsFromFlow(portLog, flowId);
    if (tamsKeyRecorded) await discardTamsKey(strom, production._id, flowId);
    tamsParts = null;
    tamsCredential = 'n/a';
    tamsKeyRecorded = false;

    let retryFlowId: string | undefined;
    try {
      // No PAT push for the fallback flow: it has no TAMS block (consult req. 7).
      retryFlowId = (await createFlow(false)).id;
      await strom.flows.start(retryFlowId);
    } catch (retryErr) {
      console.error('[flow-generator] Flow start without TAMS capture failed too', {
        productionId: production._id,
        firstErr,
        retryErr: truncateText(scrubbedErrorMessage(retryErr, tamsSecrets), 200),
      });
      if (retryFlowId) {
        try {
          await strom.flows.delete(retryFlowId);
        } catch {
          // ignore cleanup errors
        }
        void unassignPortsFromFlow(portLog, retryFlowId);
      }
      throw retryErr;
    }
    flowId = retryFlowId;
    warnings.push({
      type: 'tams-capture-unavailable',
      reason: 'strom-refused',
      message: `TAMS capture is off for this broadcast: Strom refused the flow with TAMS capture (${firstErr}).`,
    });
  }

  // Every id of each TAMS flow in the running flow → that flow's output part
  // (issue #701). None when the §4.6 fallback dropped the TAMS blocks.
  if (tamsParts && tamsOutput) {
    tamsParts.flows.forEach((f, i) => {
      const ref: OutputBlockRef = {
        outputId: tamsOutput.output._id,
        outputType: tamsOutput.output.outputType,
        outputName: tamsOutput.output.name,
        mixerInput: f.mixerInput,
        sourceId: f.sourceId,
        sourceName: f.mixerInput !== null ? tamsInputNames.get(f.mixerInput) ?? null : null,
      };
      for (const id of tamsParts!.flowIds[i] ?? []) addOutputBlock(outputBlocks, id, ref);
    });
  }

  const tamsCaptureRun: TamsCaptureRun | undefined = tamsParts && tamsConnectionId && tamsOutput
    ? {
        outputId: tamsOutput.output._id,
        connectionId: tamsConnectionId,
        segmentMs: tamsSettings.segmentMs,
        credential: tamsCredential,
        flows: tamsParts.flows,
      }
    : undefined;

  return {
    flowId,
    mixerBlockId,
    audioMixerBlockId,
    loudnessMainBlockId,
    whepOutputEntries: whepOutputEntries.length > 0 ? whepOutputEntries : undefined,
    pgmWhepEndpointId,
    recorderBlockId,
    ...(recorderType ? { recorderType } : {}),
    recorderOutputId,
    recorderOutputDir,
    inputRecorders,
    warnings,
    sourceOffsetBlockIds,
    sourceAudioOffsetBlockIds,
    sourceAudioTrackOffsetBlockIds,
    // Empty when the §4.6 fallback dropped the TAMS parts (tamsParts = null).
    sourceAudioTamsOffsetBlockIds: tamsParts?.audioOffsetBlockIds ?? {},
    clipPlayerBlockIds,
    returnBuses: returnBuses.map((rb) => ({
      mixerInput: rb.assignment.mixerInput,
      auxBus: rb.auxBus,
      ownChannel: rb.ownChannel,
      mode: rb.mode,
    })),
    returnWhepEntries,
    previewWhepEntries,
    mixerInputMap,
    ...(multiviewBuild ? { multiviewBuild } : {}),
    ...(tamsCaptureRun ? { tamsCaptureRun } : {}),
    ...(tamsKeyRecorded ? { tamsCredentialKey: flowId } : {}),
    ...(audioMapInputs.length > 0 ? { audioMapInputs } : {}),
    outputBlocks,
  };
}

/**
 * `err` with `secrets` scrubbed by value from its message and stack, and no
 * `cause` (OL-81 #647, consult req. 3). A `StromClientError` keeps its class
 * and status; anything else becomes a plain `Error` of the same name.
 */
function withTamsSecretsScrubbed(err: unknown, secrets: ReadonlyArray<string>): Error {
  if (err instanceof StromClientError) return StromClientError.withExtraScrubbed(err, secrets);
  const copy = new Error(scrubbedErrorMessage(err, secrets));
  if (err instanceof Error) copy.name = err.name;
  return copy;
}

/**
 * Stops and deletes the Strom flow associated with a production.
 * Silently ignores errors (flow may already be gone).
 */
export async function deactivateStromFlow(
  stromFlowId: string,
  strom: StromClient,
): Promise<void> {
  try {
    await strom.flows.stop(stromFlowId);
  } catch {
    // ignore — flow may not be running
  }
  try {
    await strom.flows.delete(stromFlowId);
  } catch {
    // ignore — flow may not exist
  }
  // The ports go back to our reservation, not to Strom's pool. Strom drops the
  // association on its own once the flow is gone, so this only makes it prompt.
  void unassignPortsFromFlow(portLog, stromFlowId);
}
