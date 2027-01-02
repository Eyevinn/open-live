import type { PipConfig } from '../lib/strom.js';

// --------------- Macro types ---------------

export type MacroActionType = 'CUT' | 'TRANSITION' | 'TAKE' | 'GRAPHIC_ON' | 'GRAPHIC_OFF' | 'DSK_TOGGLE';

export interface MacroAction {
  type: MacroActionType;
  sourceId?: string;
  transitionType?: string;
  durationMs?: number;
  overlayId?: string;
  layer?: number;
  visible?: boolean;
}

export interface Macro {
  id: string;      // "macro-<uuid>"
  slot: number;    // 0-7 (F1-F8)
  label: string;
  color: string;   // hex color, e.g. "#3B82F6"
  actions: MacroAction[];
}

// --------------- Source types ---------------

export type StreamType = 'srt' | 'efp' | 'whip' | 'test1' | 'test2' | 'html' | 'clip';

export type SourceStatus = 'active' | 'inactive';

// --------------- Clip reference types (issue #275, epic #206) ---------------

/**
 * Typed, versioned clip reference for `streamType: 'clip'` sources.
 *
 * A discriminated union so new byte sources can be added without breaking the
 * contract or overloading a bare `address` string (per PM direction on #206).
 * The reference is a *contract-level* (API/zod) concern; it is stored serialized
 * as a JSON string in the existing optional `SourceDoc.address` field, so no
 * persisted schema migration is introduced. See
 * `docs/specs/clip-story-playback.md` §"Clip source model" / §"Migration".
 *
 * v1 implements `url` and `s3`; `tams` is accepted at the type level but rejected
 * at runtime (501/not-implemented). No variant assumes a fixed media length — any
 * reference may carry an optional `timerange`.
 */

/** Any fetchable file / object-storage URL. A presigned URL reduces to this. */
export interface ClipReferenceUrl {
  type: 'url';
  url: string;
  /** Optional; nothing in the model assumes a fixed file length. */
  timerange?: string;
}

/** Object storage (MinIO / S3 objects from epic #5). */
export interface ClipReferenceS3 {
  type: 's3';
  bucket: string;
  key: string;
  timerange?: string;
  /**
   * Optional id of the {@link StorageConnectionDoc} whose endpoint/region/
   * credentials presign this object (issue #520, OL-21). Absent = the implicit
   * default connection built from the `MINIO_*` / `S3_ENDPOINT` env — exactly
   * today's behaviour. A `connectionId` that no longer resolves is a Cue-time
   * error, the same place a bad bucket surfaces today.
   */
  connectionId?: string;
}

/** BBC Time-Addressable Media Store (flow + timerange). Reserved — not v1. */
export interface ClipReferenceTams {
  type: 'tams';
  store: string;
  flowId: string;
  timerange: string;
}

export type ClipReference = ClipReferenceUrl | ClipReferenceS3 | ClipReferenceTams;

/**
 * Live clip playback state for a `clip` source assigned to a mixer input
 * (epic #206, issues #277/#278). CamelCased mirror of Strom's
 * `PlayerStateResponse` plus the cue/play/completed clip state machine
 * (spec `docs/specs/clip-story-playback.md` §"State machine").
 *
 * Live playback state (`playing`/`paused`/`completed`/`error` and playhead
 * position) is held in the in-memory `clip-state` service (mirroring tally) and
 * driven reactively from Strom's pushed media_player events (issue #307 / OQ2).
 * The CUE POINT, however, is persisted on the doc (`ProductionDoc.clipCues`) so a
 * cued clip survives deactivate/reactivate and server restart, restored to
 * `cued` and never auto-playing (issue #307 / OQ3).
 */
export interface ClipState {
  mixerInput: string;
  state: 'idle' | 'cued' | 'playing' | 'paused' | 'stopped' | 'completed' | 'error';
  clipId?: string;
  positionMs?: number;
  durationMs?: number;
  error?: string;
}

/**
 * A persisted clip cue (epic #206, issue #307 / OQ3). Records which clip is cued
 * on a mixerInput and where its cue point sits, so the cue can be restored to the
 * `cued` state (never auto-playing) after deactivate/reactivate or a restart.
 */
export interface PersistedClipCue {
  /** The cued clip source id. */
  clipId: string;
  /** Cue-point position in ms (defaults to 0 — start of media). */
  positionMs?: number;
  /** Media duration in ms, when known at cue time (for connect-time snapshot). */
  durationMs?: number;
}

/**
 * Authenticated-HTML-source auth material (issue #314,
 * `docs/specs/authenticated-html-sources.md`, ADR-003).
 *
 * Additive and present only for `streamType: 'html'`; absent = today's
 * anonymous rendering behaviour (purely additive, no migration).
 *
 * Discriminated by `mode`:
 *  - `header`  → Design B: a static credential applied to the top-level
 *    navigation request. The credential VALUE is write-only over the API
 *    (accepted on write, never returned; encrypted at rest via
 *    `src/lib/html-auth-crypto.ts`, masked on read as `valueSet: true`).
 *  - `profile` → Design C: a named, persisted, isolated renderer profile,
 *    with a passive `status` so Studio can warn before activation.
 *
 * v1 scope note (ADR-003 OQ2 → CONFIRMED-NO): stock upstream `cefsrc` exposes
 * neither a per-navigation request header nor a per-source isolated user-data
 * dir, so Designs B and C **cannot render** yet — they are an upstream-gated
 * fast-follow. The `auth` field is accepted and stored at the contract level
 * (like the reserved `ClipReferenceTams` above), and the interactive-login
 * provisioning endpoint returns 501 until its channel is decided and
 * security-reviewed. The shipped v1 authentication path is Design D
 * (token-in-URL) — a token carried inside the source `address`, which needs no
 * new field and is redacted in logs (`src/lib/log-redact.ts`, issue #315).
 */
export interface HtmlSourceAuthHeader {
  /** Header name, e.g. "Authorization". Validated: token-header allowlist, max 64. */
  name: string;
  /**
   * Read-only echo of whether a credential value is stored. The value itself is
   * WRITE-ONLY over the API — accepted on write, never returned — and encrypted
   * at rest. Never contains the plaintext.
   */
  valueSet?: boolean;
}

export interface HtmlSourceAuthProfile {
  /** Server-issued profile id, "hprof-<uuid>". */
  profileId: string;
  /** Passive session status surfaced to Studio (ADR-003 OQ4). */
  status: 'unprovisioned' | 'provisioned' | 'expired';
  /** ISO 8601 UTC timestamp of the last successful provisioning, when any. */
  lastProvisionedAt?: string;
}

export interface HtmlSourceAuth {
  mode: 'header' | 'profile';
  header?: HtmlSourceAuthHeader;
  profile?: HtmlSourceAuthProfile;
}

export interface SourceDoc {
  _id: string;
  _rev?: string;
  type: 'source';
  name: string;
  address: string;
  streamType: StreamType;
  status: SourceStatus;
  liveCamera?: boolean;
  /** SRT receiver buffer latency in ms. Only applies to srt/efp stream types. Default 125. */
  latency?: number;
  /**
   * 0-based audio elementary-stream index an SRT/EFP input uses (ADR-006).
   * Additive, no migration: absent => 0. Only valid for srt/efp stream types.
   */
  audioStreamIndex?: number;
  /**
   * Multi-track audio (issue #681, OL-91): 0-based audio elementary-stream
   * indexes this SRT source brings into the production, in strip order, each on
   * its own audio mixer channel. At most 8 distinct
   * entries. Absent => one track, `audioStreamIndex ?? 0`, exactly as before
   * (no migration). Writing it also sets `audioStreamIndex = audioTracks[0]`;
   * writing `audioStreamIndex` alone clears it. Only valid for srt (and, with a
   * single entry, efp) sources.
   */
  audioTracks?: number[];
  /**
   * Optional per-track strip labels, same length and order as `audioTracks`
   * (e.g. "Commentary", "English"). A track without a label is shown as
   * `A<index + 1>`.
   */
  audioTrackLabels?: string[];
  /**
   * Authenticated-HTML-source auth material (issue #314). Present only for
   * `streamType: 'html'`. Additive and defaulted-absent — every existing source
   * stays valid unchanged. See {@link HtmlSourceAuth}.
   *
   * The stored form differs from the API form: `header.value` is held encrypted
   * (`encv1:` bundle) on an internal field and never appears in `HtmlSourceAuth`
   * itself, which only echoes `valueSet`.
   */
  auth?: HtmlSourceAuth;
  /**
   * Internal-only ciphertext store for a Design-B header credential value
   * (issue #314). Encrypted at rest (`src/lib/html-auth-crypto.ts`), bound to
   * this source id via GCM AAD. Never returned by the API, never logged. Kept
   * separate from `auth.header` so the API-facing `auth` object can be echoed
   * back to clients without any risk of leaking the ciphertext.
   */
  authHeaderValueEnc?: string;
  /**
   * Optional id of the Gateway (`GatewayDoc._id`) that registered this source
   * (issue #263). Absent for manually-created sources. Enables the
   * forget-gateway cascade and Studio's Sources chip. Additive and
   * defaulted-absent — every existing source stays valid unchanged.
   */
  gatewayId?: string;
  /**
   * The audio streams this source had when it was last live (issue #736,
   * OL-120 step 1; ADR-006 addendum), saved whenever live discovery
   * (`GET /api/v1/sources/:id/audio-streams`) answers `available` with a list
   * different from this one. Given back, marked as saved, while the source is
   * not live. Internal: never part of the source representation. Removed when
   * a PATCH changes `address` or `streamType`. Additive, no migration: absent
   * => nothing saved.
   */
  lastAudioStreams?: SavedAudioStreams;
  /**
   * Summary of the last on-demand source check (issue #738, spec
   * source-check.md §3). Written after a `sending`, `waiting-for-connection`
   * or `unreachable` check; removed when the address or stream type changes
   * and when the source has been live since (an `available` live read, or a
   * production with it reaching `active`). Read-only on the API; absent =>
   * never checked (or superseded by live state).
   */
  lastCheck?: SourceCheckSummary;
  createdAt: string;
  updatedAt: string;
}

/** One saved audio stream: the same shape live discovery reports. */
export interface SavedAudioStream {
  /** 0-based audio-stream index, the `audioStreamIndex` numbering. */
  index: number;
  /** Channel count from the decoded caps; absent when the caps did not state it. */
  channels?: number;
}

/** Picture parameters read from a source check's decoded video caps. */
export interface SourceCheckVideo {
  width: number;
  height: number;
  /** GStreamer fraction as in the caps (`"50/1"`), null when `0/1` or not stated. */
  framerate: string | null;
  interlaced: boolean;
}

/** What `SourceDoc.lastCheck` keeps of a source check (spec source-check.md §3). */
export interface SourceCheckSummary {
  result: 'sending' | 'waiting-for-connection' | 'unreachable';
  /** Only for `unreachable`. */
  reason?: 'no-connection' | 'no-media' | 'flow-failed' | 'strom-cannot-receive' | 'address-not-allowed' | 'passphrase-unreadable';
  /** Only for `sending`; null = the feed has no video stream. */
  video?: SourceCheckVideo | null;
  checkedAt: string;
}

/** A source's saved audio-stream list and when it was read from the live flow. */
export interface SavedAudioStreams {
  streams: SavedAudioStream[];
  /** ISO 8601 time the list was read (it is re-saved only when it changes). */
  readAt: string;
}

// --------------- Gateway types (issue #263, OL-5 Studio Gateways Phase 1) ---------------

/**
 * Gateway health, reusing the OL-4 vocabulary (`docs/specs/production-lifecycle-health.md`).
 * Deliberately NO `degraded` value — matching the OL-4 decision (no verified
 * per-signal source from an ingest box). Derived on read from `lastSeenAt`
 * (compute-on-read); never persisted on the `GatewayDoc`.
 */
export type GatewayHealth = 'healthy' | 'down' | 'unknown';

/** Strom FlowState vocabulary (`src/lib/strom.ts`) as reported per gateway input. */
export type GatewayInputFlowState = 'idle' | 'playing' | 'paused';

export interface GatewayInputStatus {
  inputId: string;
  name: string;
  flowState: GatewayInputFlowState;
  /** References SourceDoc._id when this input registered a source; null otherwise. */
  sourceId: string | null;
  uplink: { bitrateKbps: number; rtt_ms: number; dropped: number } | null;
}

export interface GatewayDoc {
  _id: string;                     // "gw-<uuid>"
  _rev?: string;
  type: 'gateway';
  name: string;
  /** SHA-256 hash of the per-gateway bearer token. Raw token is never persisted (ADR-001). */
  tokenHash: string;
  /** ISO 8601 UTC time of the most recent heartbeat/online frame; null until first contact. */
  lastSeenAt: string | null;
  // ---- last-heartbeat snapshot (all optional; absent until first heartbeat) ----
  host?: string;
  stromVersion?: string;
  deviceCount?: number;
  streamingCount?: number;
  inputs?: GatewayInputStatus[];
  createdAt: string;
  updatedAt: string;
}

// --------------- Graphic types ---------------

export interface GraphicDoc {
  _id: string;        // "gfx-{uuid}"
  _rev?: string;
  type: 'graphic';
  name: string;
  url: string;
  createdAt: string;
  updatedAt: string;
}

// --------------- Output types ---------------

export type OutputType = 'mpegtssrt' | 'efpsrt' | 'whep' | 'recording' | 'rtmp' | 'tams';

// Record keyed by the union, so adding an OutputType without listing it here fails to compile.
const OUTPUT_TYPE_KEYS: Record<OutputType, true> = { mpegtssrt: true, efpsrt: true, whep: true, recording: true, rtmp: true, tams: true };

/** Whether `value` is a known {@link OutputType} (for data read back from the DB). */
export function isOutputType(value: unknown): value is OutputType {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(OUTPUT_TYPE_KEYS, value);
}

/**
 * `OutputDoc.tams` — the stored writing settings of a `tams` output (OL-82,
 * `docs/specs/tams-storage-output.md` §3.2, §4.1). An absent field means the
 * instance default (`TAMS_SEGMENT_MS`, `TAMS_RETENTION_S`). Holds no secret.
 *
 * `container` and `videoBitrateKbps` are no longer settings (OL-93, issue
 * #683): capture always writes MPEG-TS at the storage encode rule's bitrate.
 * A document stored before that may still carry them; they are ignored on read
 * and dropped on the next save.
 */
export interface TamsOutputSettings {
  /** 200 to 10 000. */
  segmentMs?: number;
  /** 0 (keep all) or 30 to 2 592 000. */
  retentionS?: number;
}

/**
 * Platform preset for an RTMP destination (spec: rtmp-multi-destination.md,
 * ADR-004; Resolved Decision 1). The three named presets resolve their ingest
 * URL from a static server-side table; `'custom'` carries an operator-supplied
 * `rtmp(s)://` ingest URL validated for scheme + SSRF at the API boundary.
 */
export type RtmpPlatform = 'youtube' | 'twitch' | 'facebook' | 'custom';

/**
 * RTMP destination fields on an `OutputDoc` (present only when
 * `outputType === 'rtmp'`). Each RTMP destination is its own `OutputDoc`
 * (ADR-004 Decision 1); multiple destinations per production are expressed
 * through `ProductionDoc.outputAssignments[]`.
 */
export interface RtmpDestination {
  /** Which platform preset supplied (or, for 'custom', framed) the ingest URL. */
  platform: RtmpPlatform;
  /**
   * The resolved RTMP(S) ingest URL, WITHOUT the stream key, e.g.
   * "rtmps://a.rtmp.youtube.com/live2". For a named preset it is resolved
   * server-side from the static preset table at write time; for 'custom' it is
   * the validated operator-supplied URL. Never carries the key.
   */
  ingestUrl: string;
  /**
   * The platform stream key, encrypted at rest with the `encv1:` bundle
   * (`src/lib/rtmp-credentials-crypto.ts`, dedicated `RTMP_CREDENTIALS_KEY` —
   * ADR-004 Resolved Decision 2). WRITE-ONLY over the API: accepted on
   * create/patch, never returned. Stored on the doc, never composed into
   * `ingestUrl` or `OutputDoc.url`.
   */
  streamKeyEnc?: string; // encv1:<...> — never the plaintext, never returned
}

/**
 * Output health surfaced to single-source downstream consumers (issue #255).
 *
 * `degraded` (issue #701, spec output-failure-reporting.md §3.2): the output is
 * assigned to an `active` production with a running flow, and at least one
 * {@link OutputError} exists for it (program feed or any input feed). It
 * resolves `production-lifecycle-health.md` OQ-2. `unknown` is also the
 * absent-value semantics: an omitted `status` is equivalent to `unknown`.
 */
export type OutputStatus = 'healthy' | 'degraded' | 'down' | 'unknown';

/**
 * One output part (an output, the program recording, one input recording, one
 * TAMS flow) that reported a Strom PipelineError while the production runs
 * (issue #701, spec output-failure-reporting.md §3.1). One entry per
 * `(outputId, mixerInput)` per activation. Returned as `outputErrors`.
 */
export interface OutputError {
  /** OutputDoc._id; '__whep__' for the virtual WHEP output. */
  outputId: string;
  outputType: OutputType;
  /** OutputDoc.name at activation. */
  outputName: string;
  /** null = the program feed; else the STORED mixer input (e.g. 'video_in_3'), never the compacted Strom pad. */
  mixerInput: string | null;
  /** The input's source; null for the program feed. */
  sourceId: string | null;
  /** Multiview label at activation; null for program. */
  sourceName: string | null;
  /**
   * 'error' — Strom reported a PipelineError from this part; it may have
   * recovered. 'stopped' — Strom reported a contained failure of this part (a
   * `PipelineWarning` with `contained`, Eyevinn/strom#1527, issue #704): it was
   * cut off and stays off until the production is restarted. Once 'stopped',
   * an entry stays 'stopped' for the rest of the activation.
   */
  state: 'error' | 'stopped';
  /** First error for this part in this activation (ISO 8601 UTC). */
  firstAt: string;
  /** Newest error for this part (ISO 8601 UTC). */
  lastAt: string;
  /** Strom failures (PipelineErrors and contained-failure warnings) attributed to this part in this activation (>= 1). */
  count: number;
  /** Newest error text: secrets scrubbed, at most 500 characters. */
  error: string;
}

/**
 * The output part a flow block/element belongs to or feeds (issue #701, spec
 * output-failure-reporting.md §4.1). Values of `ProductionDoc.outputBlocks`.
 */
export interface OutputBlockRef {
  outputId: string;
  outputType: OutputType;
  outputName: string;
  mixerInput: string | null;
  sourceId: string | null;
  sourceName: string | null;
}

export interface OutputDoc {
  _id: string;           // "output-{uuid}"
  _rev?: string;
  type: 'output';
  name: string;
  outputType: OutputType;
  // SRT URI for mpegtssrt/efpsrt; undefined for whep. A 'recording' output
  // carries no url — its destination is derived from the MinIO config plus the
  // production id (spec: vod-recording-minio.md). NEVER populated for 'rtmp'
  // outputs — the ingest URL + key live in the structured `rtmp` object so the
  // key is never smeared into a free-text URL or the derived `connect` field.
  url?: string;
  /**
   * RTMP destination fields (spec: rtmp-multi-destination.md, ADR-004). Present
   * only when `outputType === 'rtmp'`; absent on all other output types and on
   * all pre-existing docs (additive, no migration).
   */
  rtmp?: RtmpDestination;
  /**
   * Optional id of the {@link StorageConnectionDoc} a `recording` output writes
   * its segments to (issue #520, OL-21). Present only on `recording` outputs;
   * absent = the implicit default connection built from the env, exactly as
   * today. Stamped onto each {@link RecordingDoc} written by this output.
   * Required on a `tams` output, where it names a `kind: 'tams'` storage
   * connection (OL-82).
   */
  connectionId?: string;
  /**
   * Writing settings of a `tams` output (OL-82). Present only when
   * `outputType === 'tams'`; absent field = instance default.
   */
  tams?: TamsOutputSettings;
  /**
   * Derived output health (issue #255). Optional; when absent, read as
   * `unknown`. Computed on read from the owning production's live flow state
   * rather than persisted (see `src/lib/production-health.ts`).
   */
  status?: OutputStatus;
  createdAt: string;
  updatedAt: string;
}

/**
 * Output types that take more than one feed, so their production assignment
 * carries {@link OutputFeeds} (OL-82, `docs/specs/tams-storage-output.md`
 * §3.3). `recording` does not: it takes the program-only flag
 * ({@link PROGRAM_FLAG_OUTPUT_TYPES}, OL-86), and the inputs it records are
 * chosen with each source's `record`.
 */
export const MULTI_FEED_OUTPUT_TYPES: ReadonlySet<OutputType> = new Set<OutputType>(['tams']);

/**
 * Output types whose production assignment may carry {@link ProgramFeeds}
 * (OL-86, open-live#671): whether the output records program. Stored only when
 * program is off; absent = program on, so no migration is needed.
 */
export const PROGRAM_FLAG_OUTPUT_TYPES: ReadonlySet<OutputType> = new Set<OutputType>(['recording']);

/**
 * `feeds` of a {@link PROGRAM_FLAG_OUTPUT_TYPES} assignment (OL-86): only the
 * program switch. Never has `sources` (refused with 400: the inputs a
 * recording output records are chosen with each source's `record`).
 */
export interface ProgramFeeds {
  program: boolean;
}

/**
 * What a multi-feed output receives from the production (OL-82 spec §3.3):
 * the program and/or any of the production's sources.
 */
export interface OutputFeeds extends ProgramFeeds {
  /**
   * Source ids (`SourceDoc._id` or a built-in id: 'Whip', '__test1__',
   * '__test2__'), not mixer inputs, so swapping the source on a pad never
   * sends a different source into a ticked slot. De-duplicated, in the order
   * given; an id leaves this list in the same write that unassigns it from the
   * production's last pad.
   */
  sources: string[];
}

export interface ProductionOutputAssignment {
  outputId: string;      // references OutputDoc._id
  /**
   * On outputs in {@link MULTI_FEED_OUTPUT_TYPES}: {@link OutputFeeds}, always
   * present (defaults filled in: program on, no sources) on a `tams`
   * assignment. On outputs in {@link PROGRAM_FLAG_OUTPUT_TYPES}:
   * {@link ProgramFeeds}, stored only as `{ program: false }`; absent =
   * program on. Absent on every other output. Read at activation (OL-82 spec
   * §3.3, §5; OL-86).
   */
  feeds?: OutputFeeds | ProgramFeeds;
}

// --------------- Recording (VOD) types ---------------

/**
 * A recorded VOD asset archived to object storage (epic #5, issue #42).
 *
 * Written on production deactivate: after open-live uploads Strom's local
 * recorder segments to MinIO/S3 (issue #41), one `RecordingDoc` is persisted
 * per uploaded object so the listing/playback endpoint can enumerate and
 * presign recordings without round-tripping the bucket on every request. The
 * listing endpoint still reconciles against the bucket prefix so a crash
 * between upload and persist does not permanently hide an object (spec §Risks).
 */
export interface RecordingDoc {
  _id: string;            // "recording-<hash of bucket+key>" (#554); older docs: "recording-<uuid>"
  _rev?: string;
  type: 'recording';
  productionId: string;   // references ProductionDoc._id
  outputId?: string;      // the 'recording' OutputDoc that produced it, when known
  /**
   * Id of the {@link StorageConnectionDoc} this asset was written to (issue
   * #520, OL-21). Absent = the implicit default (env) connection — no backfill
   * runs on existing recordings, and "absent" and `"default"` resolve
   * identically for playback presigning (spec §3.3).
   */
  connectionId?: string;
  bucket: string;
  key: string;            // object key, e.g. "<productionId>/<segment>.mp4"
  sizeBytes?: number;
  /** Media duration read from the MP4 movie header at upload (issue #534); absent when unreadable. */
  durationMs?: number;
  startedAt: string;      // ISO 8601 — when the recording session began, from the segment's file name
  endedAt?: string;       // ISO 8601 — when the segment was finalized/uploaded
  /**
   * The activation that recorded this part: its Strom flow id (issue #556).
   * Absent on older docs and on leftovers an earlier activation left on Strom.
   */
  activationId?: string;
  /** Part number from the file name's `_%05d` suffix, from 0 (issue #556); absent when the name has none. */
  partIndex?: number;
  /**
   * Program or one input's own recording (OL-32, spec iso-input-recording.md
   * §3.1). Set on every new doc; docs written before it are backfilled to
   * `program` by `migration:recording-kind-v1`, and readers treat a missing
   * value as `program`.
   */
  kind?: RecordingKind;
  /** Which Strom block wrote the file (OL-32a). Absent on older docs (= `recorder`). */
  recorderType?: RecorderType;
  /** How `startedAt` was derived (OL-32a, spec §6). Absent on older docs (= `filename`). */
  startedAtSource?: RecordingStartSource;
  /** Input recordings only (OL-32): the stored assignment key, e.g. `video_in_2`. */
  mixerInput?: string;
  /** Input recordings only: the recorded `SourceDoc._id` (or the virtual `Whip` id). */
  sourceId?: string;
  /**
   * Input recordings only: the label the multiviewer showed at activation
   * (`Guest N · In M` for a WHIP guest slot, else `SourceDoc.name`). A snapshot:
   * a later rename does not change it.
   */
  sourceName?: string;
  /** Input recordings only: the source's `streamType` at activation. */
  streamType?: RecordableStreamType;
  /**
   * Input recordings of a multi-track input only (issue #682, OL-92): the
   * file's audio tracks, in file order, with the track labels the input had at
   * activation. Absent for an input with one audio track (the file has one).
   */
  audioTracks?: RecordingAudioTrack[];
  /** WHIP inputs only: the guest sessions on this `mixerInput` that overlap the part. */
  guests?: RecordingGuest[];
  /** The first of {@link guests} with a label — a ready list column. */
  guestLabel?: string;
  createdAt: string;
  updatedAt: string;
}

/** One audio track of a multi-track input recording (issue #682, spec iso-input-recording.md §3.1). */
export interface RecordingAudioTrack {
  /** 0-based audio track in the file (the recorder's `audio_in_<index>`). */
  index: number;
  /** The track's label: its `audioTrackLabels` entry, else `A<stream + 1>` (issue #681). */
  label: string;
}

/** A guest session that overlaps an input recording part (OL-32, spec §3.1). */
export interface RecordingGuest {
  inviteId: string;
  /** The invite's label, when it has one. */
  label?: string;
  /** ISO 8601 — the session's `createdAt`. */
  joinedAt: string;
  /** ISO 8601 — the session's `updatedAt` once it is `left`; absent while joined. */
  leftAt?: string;
}

/** Source types whose input can be recorded to its own files (OL-32, spec Q6). */
export type RecordableStreamType = 'whip' | 'srt' | 'efp';

/**
 * `ProductionSourceAssignment.record`: whether to record the input to its own
 * files (OL-32). `passthrough` is reserved and refused in v1.
 */
export type InputRecordMode = 'off' | 'transcode';

/**
 * One input the running activation records (OL-32, spec §3.2). Written on
 * activate (with or without a program recorder, OL-86), cleared on deactivate. `recorderBlockId` and
 * `outputDir` are internal and stripped from production responses.
 */
export interface ActiveInputRecording {
  /** Stored assignment key, never the compacted Strom pad. */
  mixerInput: string;
  sourceId: string;
  /** Multiviewer label at activation (see {@link RecordingDoc.sourceName}). */
  sourceName: string;
  streamType: RecordableStreamType;
  /** The input's `builtin.liverecorder` block id. Internal. */
  recorderBlockId: string;
  /** `recordings/<productionId>/<mixerInput>`. Internal. */
  outputDir: string;
  /**
   * The recorded audio tracks of a multi-track input (issue #682), taken at
   * activation; copied to each part's {@link RecordingDoc.audioTracks}. Absent
   * for an input with one audio track.
   */
  audioTracks?: RecordingAudioTrack[];
}

/** `RecordingDoc.kind`: the program recording, or one input's own recording (OL-32). */
export type RecordingKind = 'program' | 'input';

/** The Strom block that records: Live Recorder (`builtin.liverecorder`) or Recorder (`builtin.recorder`). */
export type RecorderType = 'liverecorder' | 'recorder';

/**
 * Where a recording part's `startedAt` came from, best first (spec §6):
 *  - `strom`: the file's t=0 reported by Strom (`RecorderFileChanged.start_utc_us`);
 *  - `event`: when open-live received `RecorderFileChanged` for the file;
 *  - `chained`: the previous part's start + duration;
 *  - `filename`: the session stamp in the file name + earlier parts' durations.
 */
export type RecordingStartSource = 'strom' | 'event' | 'chained' | 'filename';

/**
 * The recording output a production's recorder block was wired for, captured
 * at activation (issue #534).
 */
export interface ActiveRecording {
  /** The `recording` OutputDoc wired into the recorder block. */
  outputId: string;
  /** That output's storage connection at activation; absent = the default (env) connection. */
  connectionId?: string;
  /** ISO 8601 — when the activation that built the recorder block started. */
  startedAt: string;
}

/**
 * Why a deactivate's recording upload uploaded nothing or stopped early (issue #534):
 *  - `no-storage-target`: no connection on the output and the `MINIO_*` env is incomplete;
 *  - `connection-not-found`: the output's storage connection no longer exists;
 *  - `connection-no-bucket`: the connection has no default bucket to write to;
 *  - `auth-error`: the store rejected the credentials or permission (sweep aborted);
 *  - `upload-error`: listing the recordings on Strom or the upload pass itself failed.
 */
export type RecordingUploadReason =
  | 'no-storage-target'
  | 'connection-not-found'
  | 'connection-no-bucket'
  | 'auth-error'
  | 'upload-error';

/** Summary of a deactivate's recording upload, stored on the production (issue #534). */
export interface RecordingUploadSummary {
  /** ISO 8601 — when the upload step finished. */
  finishedAt: string;
  /** The recording output the upload was for, when known. */
  outputId?: string;
  /** Storage connection used; absent = the default (env) connection. */
  connectionId?: string;
  /** Bucket written to, when a target was resolved. */
  bucket?: string;
  /** Number of files uploaded (and listed as recordings). */
  uploaded: number;
  /**
   * Files that failed to upload; they stay on Strom for the next sweep.
   * `error` includes up to the first 200 characters of the S3 error body. It
   * never holds the secret key or a presigned URL (PUT uses header auth). For
   * some codes S3 echoes `<AWSAccessKeyId>`/`<StringToSign>` later in the body;
   * the 200-character cut normally drops those.
   */
  failed: Array<{ file: string; error: string }>;
  /** Set when nothing was attempted or the sweep stopped early. */
  reason?: RecordingUploadReason;
  /** Human-readable explanation accompanying `reason`. */
  message?: string;
}

/**
 * What the live part upload knew about one recorder's files when deactivate
 * stopped it (issue #556, spec §6), in a form CouchDB can store (OL-96 #690).
 */
export interface RecordingUploadJobSession {
  /** Session stem of the activation's files, once one had been seen. */
  stem?: string;
  /** `[file base name, { openedAtMs, startUtcUs? }]` — when each file was seen opening. */
  openedAt: Array<[string, { openedAtMs: number; startUtcUs?: number }]>;
  /** `[partKey, { startedAtMs, durationMs?, anchor? }]` — parts whose start is known, for chaining. */
  known: Array<[string, { startedAtMs: number; durationMs?: number; anchor?: RecordingStartSource }]>;
}

/** One recorder directory of a background upload job: the files it owns on Strom. */
export interface RecordingUploadJobDir {
  /** `recordings/<productionId>` (program) or `recordings/<productionId>/<mixerInput>`. */
  outputDir: string;
  /** Set for an input's own recording directory (OL-32). */
  mixerInput?: string;
  /** The snapshot taken after the flow stopped, in part order. Only these files are uploaded or deleted. */
  files: Array<{ path: string; name: string; size?: number }>;
  /** The live session of this directory's recorder, when one ran. */
  session?: RecordingUploadJobSession;
}

/**
 * A deactivate's recording upload, run in the background after the production
 * has ended (OL-96 #690, spec vod-recording-minio.md "Background upload").
 * Written before the production is marked ended and deleted once the upload
 * finishes, so a restart resumes it. Holds no secrets: the storage target is
 * resolved again from `connectionId` on every run.
 */
export interface RecordingUploadJobDoc {
  /** `recupload:<productionId>:<activationId>`. */
  _id: string;
  _rev?: string;
  type: 'recording-upload-job';
  productionId: string;
  /** The Strom flow id of the activation that recorded (`RecordingDoc.activationId`). */
  activationId: string;
  recorderType: RecorderType;
  /** The recording output, when known. */
  outputId?: string;
  /** Storage connection; absent = the default (env) connection. */
  connectionId?: string;
  /** `ProductionDoc.recording.startedAt` of the activation — fallback part start. */
  recordingStartedAt?: string;
  /** `ProductionDoc.updatedAt` at deactivate — legacy fallback part start. */
  productionUpdatedAt: string;
  /** The activation's input recordings (OL-32), for each input part's metadata. */
  inputRecordings?: ActiveInputRecording[];
  /** Input directories first, then program (spec iso-input-recording.md §5.4). */
  dirs: RecordingUploadJobDir[];
  /** Set when the program directory could not be listed for the snapshot. */
  snapshotError?: string;
  progress: {
    /** Files uploaded and registered (or already gone from Strom). */
    uploaded: number;
    /** Strom paths that are finished: uploaded, failed, or gone. */
    done: string[];
    failed: Array<{ file: string; error: string }>;
  };
  /** Runs started, across restarts; capped at 3. */
  attempts: number;
  createdAt: string;
  updatedAt: string;
}

/**
 * `recordingUpload` on a production (OL-96 #690): set while a background upload
 * of an earlier activation's recordings is running. Read-only; derived, never stored.
 */
export interface RecordingUploadProgress {
  state: 'uploading';
  activationId: string;
  /** ISO 8601 — when the deactivate queued the upload. */
  startedAt: string;
  total: number;
  uploaded: number;
  failed: number;
}

// --------------- Guest calling types (issue #299, epic #208) ---------------

/**
 * A production-scoped, expiring invite for a remote guest to join via a browser
 * (epic #208, issue #299, `docs/specs/guest-calling-intercom.md` §"Data Model").
 *
 * Lives in its own logical collection (`type: 'guest-invite'`). Only the SHA-256
 * hash of the HMAC-signed invite token is persisted — the raw token is returned
 * to the operator exactly once on create and NEVER stored, so a database read
 * can never recover a live token (spec §Risks: "hashed storage … mandatory").
 */
export interface GuestInviteDoc {
  _id: string;              // "guest-invite-<uuid>"
  _rev?: string;
  type: 'guest-invite';
  productionId: string;
  tokenHash: string;        // SHA-256 hash of the raw token; raw token never persisted
  label?: string;
  /** Input the guest will occupy; allocated on join if absent. */
  mixerInput?: string;
  expiresAt: string;        // ISO 8601
  createdAt: string;
  updatedAt: string;
}

/** Lifecycle state of a joined guest. `invited`/`left`/`error` are transient. */
export type GuestSessionState = 'joined' | 'previewing' | 'on-air' | 'left' | 'error';

/**
 * A live guest session created when a guest redeems an invite (epic #208,
 * issue #299, `docs/specs/guest-calling-intercom.md` §"Data Model").
 * `previewing`/`on-air` are DERIVED from the vision mixer's PVW/PGM
 * contribution in a later sub-issue; v1 persists `joined`/`left`/`error`.
 */
export interface GuestSessionDoc {
  _id: string;              // "guest-session-<uuid>"
  _rev?: string;
  type: 'guest-session';
  productionId: string;
  inviteId: string;
  mixerInput: string;
  state: GuestSessionState;
  /** Reference into intercom-manager, when a talkback line is provisioned (later sub-issue). */
  intercomLineId?: string;
  /**
   * The intercom production grouping `intercomLineId` belongs to (issue #617).
   * After the intercom connection is repointed, the production gets a new
   * grouping on the new manager; a session whose line belongs to the old one
   * must not be proxied there. Absent on sessions written before #617.
   */
  intercomLineProductionId?: string;
  /**
   * Whether the guest has muted their microphone from the guest page (issue #382).
   * The guest reports every mute change via `PUT /guests/:inviteId/session/mute`;
   * this is surfaced to the operator in `GUEST_STATE` and the guests projection.
   * A rejoin resets it to unmuted.
   */
  muted?: boolean;
  /**
   * Absolute Strom WHIP **session-resource** URL for this guest's live publish
   * (`/whip/{endpoint_id}/resource/{resource_id}`), captured from the `Location`
   * header Strom returns on the WHIP offer POST (`proxyWhipOffer`, issue #467).
   * Server-side teardown (`teardownGuestWhip` on leave/kick) DELETEs THIS URL —
   * a DELETE on the bare endpoint URL does not end the session, so without this
   * Strom kept the guest session until its 10 s inactivity reaper. Absent on a
   * return-only slot or before the guest has published; stale after a reconnect
   * until the next offer overwrites it. Internal — stripped from `sessionToApi`.
   */
  whipSessionUrl?: string;
  /**
   * Strom WHEP session id of this guest's most recent return-picture feed
   * (issue #380). Bound on `POST .../returns/:mixerInput/picture/whep` so the
   * matching `DELETE .../picture/whep/:sessionId` can verify a guest caller is
   * tearing down THEIR OWN return session rather than an arbitrary
   * caller-supplied :sessionId for another guest's feed.
   */
  returnWhepSessionId?: string;
  /**
   * Strom WHEP session ids of this guest's commentator preview feeds, keyed by
   * the previewed source's mixerInput. Bound on
   * `POST /api/v1/guests/:inviteId/previews/:mixerInput/whep` so the matching
   * DELETE can verify the guest tears down only THEIR OWN preview session
   * (same binding as `returnWhepSessionId`, issue #380). Kept separate from
   * the return binding because a commentator may watch the return and one or
   * more previews at the same time.
   */
  previewWhepSessionIds?: Record<string, string>;
  /**
   * intercom-manager WHIP session id of this guest's talkback publish
   * (guest-talkback spec §3.2/§4, issue #599). Bound on `POST
   * /guests/:inviteId/talkback/whip` so the matching DELETE can verify the
   * guest owns it, and replaced (old manager session DELETEd) on a new POST.
   * Internal — stripped from `sessionToApi`.
   */
  talkbackWhipSessionId?: string;
  /** intercom-manager WHEP session id of this guest's talkback listen (as above). Internal. */
  talkbackWhepSessionId?: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * The backend-generated HMAC signing key for guest invite tokens (issue #391).
 *
 * Stored under a SINGLE FIXED id (`GUEST_SIGNING_KEY_DOC_ID`) so there is at most
 * one key per instance. The backend generates it the first time guest calling
 * needs a key and reads it back on every subsequent start, so restarts keep
 * existing invites valid. `GUEST_INVITE_SECRET` (env) still overrides it.
 *
 * `signingSecret` is a credential: it is NEVER logged (the `secret` substring is
 * matched by `src/lib/log-redact.ts` and the Fastify logger redact paths in
 * `src/server.ts`) and NEVER returned by any route.
 */
export interface GuestSigningKeyDoc {
  _id: string;              // fixed: "guest-invite-signing-key"
  _rev?: string;
  type: 'guest-signing-key';
  /** Randomly generated HMAC signing key (base64url). Never logged or returned. */
  signingSecret: string;
  createdAt: string;        // ISO 8601
}

/**
 * The backend-generated AES-256 credential encryption key (issue #438).
 *
 * On OSC no `SRT_PASSPHRASE_KEY` / `HTML_AUTH_KEY` is provisioned, so saving an
 * SRT passphrase or an authenticated-HTML-source credential failed closed with a
 * 503 (`Credential storage is not configured`). Mirroring the guest-invite
 * signing key (#391), the backend now generates this key on first start and
 * stores it under a SINGLE FIXED id (`CREDENTIAL_ENCRYPTION_KEY_DOC_ID`), reading
 * it back on every subsequent start so restarts still decrypt existing
 * credentials. It is the fallback key for the SRT passphrase crypto and the
 * HTML-auth crypto; `SRT_PASSPHRASE_KEY` / `HTML_AUTH_KEY` (env) still override it
 * when set, so self-hosted deployments are unchanged. RTMP stream keys keep their
 * dedicated `RTMP_CREDENTIALS_KEY` and NEVER fall back here (ADR-004 Decision 2).
 *
 * `encryptionSecret` is a credential: it is NEVER logged (the `secret` substring
 * is matched by `src/lib/log-redact.ts` and the Fastify logger redact paths in
 * `src/server.ts`) and NEVER returned by any route.
 */
export interface CredentialEncryptionKeyDoc {
  _id: string;              // fixed: "credential-encryption-key"
  _rev?: string;
  type: 'credential-encryption-key';
  /** Randomly generated 32-byte AES-256 key (base64). Never logged or returned. */
  encryptionSecret: string;
  createdAt: string;        // ISO 8601
}

/**
 * The backend-generated AES-256 RTMP stream-key encryption key (issue #447).
 *
 * This is the RTMP analogue of `CredentialEncryptionKeyDoc` (#438/#446), kept
 * DELIBERATELY SEPARATE: ADR-004 Resolved Decision 2 requires a dedicated
 * `RTMP_CREDENTIALS_KEY` with NO reuse of / fallback to the SRT/credential key,
 * so RTMP stream-key rotation stays isolated from SRT-passphrase / HTML-auth key
 * rotation. On OSC `RTMP_CREDENTIALS_KEY` is never provisioned, so saving an RTMP
 * stream key previously failed closed with a 503 and RTMP publishing was
 * unavailable on every OSC instance.
 *
 * Mirroring `CredentialEncryptionKeyDoc`, the backend now generates this key on
 * first start and stores it under its OWN single fixed id
 * (`RTMP_CREDENTIAL_KEY_DOC_ID`, distinct from
 * `CREDENTIAL_ENCRYPTION_KEY_DOC_ID`), reading it back on every subsequent start
 * so restarts still decrypt existing RTMP stream keys. It is the fallback key for
 * the RTMP stream-key crypto ONLY (`src/lib/rtmp-credentials-crypto.ts`);
 * `RTMP_CREDENTIALS_KEY` (env) still overrides it when set, so self-hosted
 * deployments are unchanged.
 *
 * `encryptionSecret` is a credential: it is NEVER logged (the `secret` substring
 * is matched by `src/lib/log-redact.ts` and the Fastify logger redact paths in
 * `src/server.ts`) and NEVER returned by any route.
 */
export interface RtmpCredentialKeyDoc {
  _id: string;              // fixed: "rtmp-credentials-key"
  _rev?: string;
  type: 'rtmp-credentials-key';
  /** Randomly generated 32-byte AES-256 key (base64). Never logged or returned. */
  encryptionSecret: string;
  createdAt: string;        // ISO 8601
}

// --------------- Storage connections (issue #520, OL-21) ---------------

/** Advisory least-privilege tag; NOT enforced by the backend in v1 (spec §2.1). */
export type StorageConnectionRole = 'clip' | 'recording' | 'both';

/**
 * A named, operator-managed object-storage connection (issue #520, OL-21,
 * `docs/specs/storage-connections.md`, ADR-009). Clip sources and recording
 * targets each OPTIONALLY choose a connection; absent means the implicit default
 * connection built from the `MINIO_*` / `S3_ENDPOINT` env, so existing
 * instances, `s3` references, and recordings keep working unchanged.
 *
 * A `StorageConnectionDoc` maps 1:1 onto a `MinioTarget`
 * (`src/lib/recording-uploader.ts`) once `secretKeyEnc` is decrypted and a bucket
 * is supplied, so the existing presign / putObject / list code paths are reused
 * with a per-connection target instead of `minioTargetFromConfig()`.
 *
 * The reserved id `"default"` is NEVER a stored document — it denotes the
 * env-derived connection, materialised on demand from `minioTargetFromConfig()`.
 *
 * `secretKeyEnc` is a credential: it is encrypted at rest (`encv1:` AES-256-GCM,
 * `src/lib/storage-connection-crypto.ts`), NEVER returned by any route (the API
 * exposes only `secretKeySet: boolean`), and NEVER logged (`secret` substring
 * redaction in `src/lib/log-redact.ts` and the Fastify logger redact paths).
 *
 * OL-82 (`docs/specs/tams-storage-output.md` §4.1): the document is a union on
 * `kind` — `s3` (absent on every older document) or `tams` (a TAMS gateway).
 * Code decides the kind only through {@link storageKind}; every S3 path throws
 * `StorageConnectionKindError` for a `tams` document.
 */
export type StorageConnectionKind = 's3' | 'tams';

/** Fields shared by every storage-connection kind (OL-82, `docs/specs/tams-storage-output.md` §4.1). */
interface StorageConnectionBase {
  _id: string;              // "stconn-<uuid>" (same id scheme for both kinds)
  _rev?: string;
  type: 'storage-connection';
  name: string;
  createdAt: string;        // ISO 8601
  updatedAt: string;        // ISO 8601
}

/** An S3-compatible object store. `kind` is absent on every document written before OL-82 = 's3'. */
export interface S3StorageConnectionDoc extends StorageConnectionBase {
  kind?: 's3';
  endpoint: string;         // host[:port], scheme stripped (as MinioTarget.endpoint)
  useSsl: boolean;
  region: string;
  accessKey: string;        // access key id — not secret, stored/returned in clear
  secretKeyEnc: string;     // "encv1:<base64url(iv|tag|ciphertext)>" — NEVER plaintext, NEVER returned
  defaultBucket?: string;
  role: StorageConnectionRole;
}

/**
 * A TAMS gateway (OL-82 ticket 1; the fields of the removed OL-81 TAMS connection document).
 * `kind` is immutable after create. `tokenEnc` is a credential: `encv1:`
 * ciphertext under the storage-connection key source
 * (`src/lib/storage-connection-crypto.ts`), NEVER plaintext, NEVER returned (the
 * view exposes only `tokenSet`), redacted in logs (`tokenEnc`).
 */
export interface TamsStorageConnectionDoc extends StorageConnectionBase {
  kind: 'tams';
  gatewayUrl: string;        // normalised, no trailing slash
  authMode: 'osc' | 'static';
  /**
   * Legacy (before OL-84): true when `authMode` was given explicitly. No longer
   * written; documents that still carry it load as before and it is ignored —
   * `authMode` always follows the gateway host.
   */
  modeOverridden?: boolean;
  oscServiceId?: string;     // osc only; default 'eyevinn-tams-gateway'
  tokenEnc?: string;         // static only; "encv1:…", NEVER plaintext, NEVER returned
}

export type StorageConnectionDoc = S3StorageConnectionDoc | TamsStorageConnectionDoc;

/** The only way code decides a connection's kind (absent = `s3`). */
export function storageKind(doc: Pick<StorageConnectionDoc, 'kind'>): StorageConnectionKind {
  return doc.kind === 'tams' ? 'tams' : 's3';
}

/** Type guard over {@link storageKind}. */
export function isTamsStorageConnection(doc: StorageConnectionDoc): doc is TamsStorageConnectionDoc {
  return storageKind(doc) === 'tams';
}

/** Type guard over {@link storageKind}. */
export function isS3StorageConnection(doc: StorageConnectionDoc): doc is S3StorageConnectionDoc {
  return storageKind(doc) === 's3';
}

// --------------- Intercom connection (issue #617, OL-47) ---------------

/**
 * The instance's intercom-manager connection, set at runtime through
 * `/api/v1/intercom-connection` (issue #617, OL-47,
 * `docs/specs/intercom-connection.md`, ADR-013). A singleton: one document
 * under the fixed id `intercom-connection`. When present it wins over the
 * `INTERCOM_MANAGER_*` env vars.
 *
 * Secrets are `encv1:` AES-256-GCM ciphertext in the shared credential-
 * encryption key family (ADR-009 D1, ADR-013; `src/lib/intercom-connection.ts`),
 * NEVER plaintext, NEVER returned by the API (only `tokenSet` / `whipKeySet`)
 * and redacted in logs (`tokenEnc` / `whipKeyEnc`, `src/lib/log-redact.ts`).
 */
export interface IntercomConnectionDoc {
  _id: string;              // always "intercom-connection"
  _rev?: string;
  type: 'intercom-connection';
  /** Normalised manager base URL, always ending in `/api/v1`, no trailing slash. */
  url: string;
  /** `osc`: the instance OSC PAT is exchanged for a SAT; `direct`: `tokenEnc` is the Bearer. */
  mode: 'osc' | 'direct';
  /** True when `mode` was set explicitly rather than inferred from the host. */
  modeOverridden: boolean;
  /** Manager API key (direct mode only) — "encv1:…", NEVER plaintext, NEVER returned. */
  tokenEnc?: string;
  /** Manager WHIP/WHEP key (direct mode only, optional) — "encv1:…", NEVER plaintext, NEVER returned. */
  whipKeyEnc?: string;
  createdAt: string;        // ISO 8601
  updatedAt: string;        // ISO 8601
}

// --------------- Shared-GPU usage ledger (issue #500) ---------------

/**
 * A surviving snapshot of a deleted production's settled shared-GPU buckets
 * (issue #500).
 *
 * `gpuHours` normally lives ONLY on the owning `ProductionDoc`, so destroying a
 * production — a normal path, e.g. deleting it right after a show — would
 * permanently lose every retained closed-hour bucket AND the final partial hour,
 * making those billable hours unrecoverable. Before the production doc is
 * destroyed (`DELETE /api/v1/productions/:id`), its final partial hour is settled
 * (`settleOnStop`) and the resulting buckets are copied here as a ledger record
 * that OUTLIVES the production. The usage read path folds these records back in,
 * keyed by the SAME `production-<id>` resource, so `/api/v1/usage/gpu` and
 * `/metrics` keep reporting them until their buckets age past
 * `GPU_USAGE_RETENTION_HOURS` (pruned on read exactly like `ProductionDoc.gpuHours`).
 *
 * Kept under a deterministic id (`gpu-ledger-<productionId>`) so a re-delete (or a
 * delete after a settle wrote more buckets) upserts the same record rather than
 * duplicating it.
 */
export interface GpuUsageLedgerDoc {
  _id: string;              // "gpu-ledger-<productionId>"
  _rev?: string;
  type: 'gpu-usage-ledger';
  /** The deleted production's id — the usage read reuses its stable resource id. */
  productionId: string;
  /** Settled closed + final-partial UTC-hour buckets inherited from the production. */
  gpuHours: Record<string, number>;
  createdAt: string;        // ISO 8601
  updatedAt: string;        // ISO 8601
}

// --------------- Shared-GPU metering enablement marker ---------------

/**
 * Instance-wide record of when shared-GPU metering was first enabled on this
 * instance (issue #535, part of #526). Written once by `startGpuUsageSweep` under
 * a fixed id and never overwritten on later restarts. GPU accrual starts at
 * `max(activatedAt, enabledAt)`, so a production that was already live when
 * metering was switched on is never back-charged for the time before the switch.
 */
export interface GpuMeteringStateDoc {
  _id: string;              // fixed: "gpu-metering-state"
  _rev?: string;
  type: 'gpu-metering-state';
  /** First time metering was enabled on this instance — the accrual floor. */
  enabledAt: string;        // ISO 8601
}

// --------------- One-time data migration marker ---------------

/**
 * Marker for a completed one-time, instance-wide data migration. Each migration
 * has a fixed id (e.g. `audio-channel-order-v2`); the presence of its doc means
 * the migration has already run on this instance, so a later restart skips it.
 * Kept as a singleton-per-migration doc (mirroring the stored-key docs) rather
 * than a per-production flag so productions created AFTER the migration — which
 * are already in the new shape — are never re-migrated and corrupted.
 */
export interface MigrationStateDoc {
  _id: string;              // fixed per migration, e.g. "migration:audio-channel-order-v2"
  _rev?: string;
  type: 'migration-state';
  /** Stable migration identifier (same as the `_id` suffix). */
  migration: string;
  /** How many documents the migration actually changed (diagnostics only). */
  migratedCount: number;
  completedAt: string;      // ISO 8601
}

// --------------- Production config types ---------------

export interface ProductionConfigDoc {
  _id: string;         // "cfg-<uuid>"
  _rev?: string;
  type: 'production-config';
  name: string;
  values: Record<string, string | number | boolean>;
  createdAt: string;
  updatedAt: string;
}

// --------------- Production types ---------------

/**
 * Maps a source from the sources catalogue to a mixer input in the template.
 */
export interface ProductionSourceAssignment {
  sourceId: string;   // references SourceDoc._id
  mixerInput: string; // references TemplateInputSlot.id (e.g. 'video_in_0')
  /**
   * Optional per-guest return feed (mix-minus) for guest-calling (epic #208,
   * issue #299, `docs/specs/guest-calling-intercom.md` §"Return feed design").
   * The return belongs to the assignment, not the guest session, so a rejoin on
   * the same `mixerInput` keeps it and crew-added contributors can have one.
   * Additive and defaulted-absent; POPULATED BY A LATER SUB-ISSUE (return /
   * mix-minus wiring) — declared here only so the data model is stable.
   * v1 accepts `lowLatency: false` only.
   */
  returnFeed?: { synced: 'program' | 'program-minus'; lowLatency?: boolean };
  /**
   * Opt-in commentator preview (`docs/specs/guest-calling-intercom.md`
   * §"Commentator preview"). When true, activation adds a WHEP output fed
   * straight from this source's input block — video plus the source's own
   * audio, BEFORE its time_offset blocks and outside the mixer — so a remote
   * commentator can watch the source undelayed while the operator offsets it
   * to sync commentary and picture. Costs one extra encode per marked source.
   * Honoured for SRT, EFP and clip sources only; absent = no preview.
   */
  commentatorPreview?: boolean;
  /**
   * Record this input to its own files (OL-32, `docs/specs/iso-input-recording.md`
   * §2.1). Absent = `off`; stored only when `transcode`. Read at activation, so
   * a change applies from the next activation.
   */
  record?: InputRecordMode;
}

/**
 * Maps a graphic from the graphics catalogue to a DSK pad on the vision mixer.
 */
export interface ProductionGraphicAssignment {
  graphicId: string;  // references GraphicDoc._id
  dskInput: string;   // DSK pad name (e.g. 'dsk_in_0', 'dsk_in_1')
}

export type PipelineStatus = 'stopped' | 'running';

export interface Pipeline {
  stromConfig: Record<string, unknown> | null;
  status: PipelineStatus;
}

export interface GraphicOverlay {
  id: string;
  name: string;
  template: string;
  params: Record<string, unknown>;
  active: boolean;
}

export interface Tally {
  pgm: string | null;
  pvw: string | null;
}

/**
 * Production lifecycle status (issue #255).
 *
 * - `inactive`   — not currently running (never started, or reset to a clean
 *   idle state). Also the status of a failed/aborted activation that never
 *   reached `active`.
 * - `activating` — activation in progress (flow created, not yet `playing`).
 * - `active`     — reached a live broadcast (flow `playing`).
 * - `ended`      — ran a broadcast and that broadcast has finished (an `active`
 *   production that then stopped via deactivate, idle auto-deactivate, or
 *   reconcile finding its Strom flow gone). Distinct from `inactive` so a
 *   single-source downstream consumer can tell "never started" from "finished".
 *   Not terminal: re-activating moves back through `activating` → `active`.
 */
export type ProductionStatus = 'active' | 'inactive' | 'activating' | 'ended';

/**
 * Machine-readable reason a production reached `ended` (issue #255, optional).
 * `flow-error`: the Strom flow stopped on its own (a pipeline error) while the
 * production was `active` (issue #697); `endedError` carries the reason.
 */
export type EndedReason = 'deactivated' | 'idle' | 'flow-lost' | 'flow-error';

/**
 * Why a source's selected audio stream (`SourceDoc.audioStreamIndex`) was not
 * applied at activation (spec docs/specs/audio-stream-selection.md §5.4,
 * ADR-010 Decision 4). The input is always built on the first stream instead.
 */
export type AudioStreamNotAppliedReason =
  | 'stream-type-unsupported'
  | 'strom-capability-missing'
  | 'stream-not-present';

/**
 * A problem found while going on air that did not stop activation. Persisted as
 * `ProductionDoc.activationWarnings`, returned on the production resource and
 * replayed as WS `ERROR` frames on controller connect (spec §2.5).
 */
export type ActivationWarning =
  | { type: 'recording-no-audio'; message: string }
  /** Inputs asked to record, but this Strom has no Live Recorder (or `RECORDING_BLOCK=recorder`). */
  | { type: 'input-recording-unavailable'; mixerInputs: string[]; message: string }
  /** Inputs asked to record, but the production has no `recording` output. */
  | { type: 'input-recording-no-output'; mixerInputs: string[]; message: string }
  /** More inputs asked to record than `RECORDING_MAX_INPUTS`; lists the ones skipped. */
  | { type: 'input-recording-capped'; mixerInputs: string[]; message: string }
  /** An input asked to record a source whose type cannot be recorded. */
  | { type: 'input-recording-unsupported-source'; mixerInput: string; sourceId: string; message: string }
  /**
   * An assignment points at a source doc that no longer exists (deleted while
   * assigned, issue #633). The slot is left out of the flow entirely: no input
   * block, no mixer pad, no multiview tile, no `mixerInputMap` entry.
   */
  | { type: 'source-missing'; mixerInput: string; sourceId: string; message: string }
  | {
      type: 'audio-stream-not-applied';
      /** SourceDoc._id */
      sourceId: string;
      /** Stored assignment key (e.g. 'video_in_3'), not the compacted Strom pad. */
      mixerInput: string;
      /**
       * The selected stream that was not applied (> 0), 0-based: the effective
       * SourceDoc.audioStreamIndex, or the `audioTracks` entry this warning is
       * about (one warning per track that cannot be applied, issue #681).
       */
      requestedIndex: number;
      /** v1 always clamps to the first stream. */
      appliedIndex: 0;
      reason: AudioStreamNotAppliedReason;
      /** Human text (1-based stream numbers), also used for the WS ERROR toast. */
      message: string;
    }
  /**
   * TAMS capture was asked for but is not built for this broadcast
   * (OL-81, `docs/specs/tams-capture.md` §4.4). The program is on air without it.
   */
  | { type: 'tams-capture-unavailable'; reason: TamsCaptureUnavailableReason; message: string }
  /**
   * Sources chosen in the `tams` assignment's `feeds` that were left out
   * (OL-82 spec §5.2). `mixerInputs` are the pads concerned.
   */
  | { type: 'tams-capture-skipped'; reason: 'capped' | 'not-in-flow'; sourceIds: string[]; mixerInputs: string[]; message: string }
  /**
   * `pgm_codec` requested a codec (e.g. `h265`) incompatible with an assigned
   * output (`rtmp` requires H.264 in FLV), so `Enc PGM` fell back to H.264 to
   * keep the broadcast on air.
   */
  | {
      type: 'pgm-codec-not-applied';
      requestedCodec: string;
      appliedCodec: 'h264';
      reason: 'rtmp-requires-h264';
      message: string;
    }
  /**
   * `multiview_layout` asked for `large`, but this Strom's vision mixer does not
   * offer the layout (OL-121, spec multiviewer-tile-layout.md §2.4). The
   * production is on air with the standard layout.
   */
  | {
      type: 'multiview-layout-not-applied';
      requestedLayout: 'large';
      appliedLayout: 'standard';
      reason: 'strom-capability-missing';
      message: string;
    };

/** Allowed `production.values.pgm_codec` values forwarded to `Enc PGM`. */
export const PGM_CODECS = ['h264', 'h265'] as const;
export type PgmCodec = (typeof PGM_CODECS)[number];

/**
 * Allowed `production.values.multiview_layout` values (OL-121, spec
 * multiviewer-tile-layout.md §2.2). `large` is sent to Strom's vision mixer as
 * its `multiview_layout: "fill"`; `standard` (and absent / `""`) sends nothing.
 */
export const MULTIVIEW_LAYOUTS = ['standard', 'large'] as const;
export type MultiviewLayout = (typeof MULTIVIEW_LAYOUTS)[number];

/** One multiview tile, in the STORED identity Studio uses (issue #463). */
export type MultiviewGridTile =
  /** `mixerInput: null` = an input tile with no assignment (Strom's minimum of 2 inputs, issue #676). */
  | { kind: 'input'; mixerInput: string | null }
  /** 0-based PiP index. */
  | { kind: 'pip'; pip: number };

/**
 * The multiview thumbnail grid of a running activation, as reported by Strom
 * (OL-121, spec multiviewer-tile-layout.md §2.3). Tile `r, c` (0-based) is
 * `tiles[r * cols + c]`; `rows * cols - tiles.length` trailing cells are empty.
 */
export interface MultiviewGrid {
  /** Layout this activation built. */
  layout: MultiviewLayout;
  rows: number;
  cols: number;
  /** Input tiles (= the mixer's num_inputs, incl. Strom's minimum-2 padding pad). */
  inputs: number;
  /** PiP tiles (= num_pips). */
  pips: number;
  /** Fixed: row-major; all input tiles first, then the PiP tiles. */
  order: 'inputs-then-pips';
  /** One entry per tile, row-major, length `inputs + pips`. */
  tiles: MultiviewGridTile[];
}

/** Allowed `production.values.pgm_quality_preset` values forwarded to `Enc PGM`. */
export const PGM_QUALITY_PRESETS = ['ultrafast', 'fast', 'medium', 'slow', 'veryslow'] as const;
export type PgmQualityPreset = (typeof PGM_QUALITY_PRESETS)[number];

/** Why TAMS capture is not built for a broadcast (`tams-capture-unavailable`, spec §4.4). */
export type TamsCaptureUnavailableReason =
  | 'strom-capability-missing'
  | 'connection-missing'
  | 'connection-invalid'
  | 'credential-unavailable'
  | 'strom-refused';

// --------------- TAMS capture (OL-81) ---------------

/**
 * `ProductionDoc.tamsCaptureRun` — what this activation built (spec §5.1). Set
 * on activate, cleared on deactivate. `flows[].blockId` is internal and
 * stripped from every production response (`toProductionView`).
 */
export interface TamsCaptureRun {
  /**
   * The `tams` output this run writes for (OL-82 spec §3.4, §5.1). Absent only
   * on a run built by an OL-81 image before the upgrade.
   */
  outputId?: string;
  /** The `kind: 'tams'` storage connection (`stconn-…`) the run writes to. */
  connectionId: string;
  segmentMs: number;
  credential: 'n/a' | 'pushed' | 'pending';
  flows: Array<{
    role: 'pgm' | 'iso';
    sourceId: string | null;
    mixerInput: string | null;
    tamsKey: string;
    label: string;
    /** Internal, stripped from responses. */
    blockId: string;
  }>;
}

/** `ProductionDoc.tamsCredentialKeys` entry — a Strom PAT key this production owns (internal, stripped). */
export interface TamsCredentialKey {
  stromFlowId: string;
  /** null while the flow runs. */
  retireAt: string | null;
}

export interface ProductionDoc {
  _id: string;
  _rev?: string;
  type: 'production';
  name: string;
  status: ProductionStatus;
  /** Source-to-mixer-input assignments for this production */
  sources: ProductionSourceAssignment[];
  /** Output assignments for this production */
  outputAssignments?: ProductionOutputAssignment[];
  /** WHEP output URLs — set when flow reaches 'playing', cleared on deactivate */
  whepOutputUrls?: Array<{ outputId: string; url: string }>;
  /** Graphic-to-DSK-pad assignments for this production */
  graphicAssignments?: ProductionGraphicAssignment[];
  /**
   * Persisted Picture-in-Picture layout (background + zones + per-source crops)
   * per PiP slot. Set via the WS SET_PIP handler; survives deactivate/reactivate
   * and server restarts so operators do not have to reconfigure PiP placement.
   * Indexed by PiP slot number.
   */
  pipConfigs?: PipConfig[];
  /** ID of the running Strom flow (set on activate, cleared on deactivate) */
  stromFlowId?: string;
  /**
   * ID of the program recorder block (builtin.liverecorder or builtin.recorder)
   * — set on activate when a 'recording' output is assigned and records
   * program (absent with `feeds.program: false`, OL-86), cleared on deactivate.
   */
  recorderBlockId?: string;
  /**
   * Which recorder the activation uses (OL-32a, ADR-011): `liverecorder` or
   * `recorder`. Set on activate when anything records (program and/or inputs,
   * OL-86), cleared on deactivate. Absent on a production activated before
   * OL-32a = `recorder`.
   */
  recorderType?: RecorderType;
  /**
   * Upload target of the running recording (program and/or inputs),
   * snapshotted at activation when anything records (issue #534, OL-86). Deactivate uploads to this target
   * instead of re-reading the production's current output assignments, so
   * removing or re-pointing the recording output on a live production cannot
   * change where the running recording goes or drop its upload. Cleared on
   * deactivate.
   */
  recording?: ActiveRecording;
  /**
   * The inputs the running activation records to their own files (OL-32, spec
   * §3.2). Set on activate, cleared on deactivate. They share {@link recording}
   * as their upload target.
   */
  inputRecordings?: ActiveInputRecording[];
  /**
   * Outcome of the most recent deactivate that had a recording to upload (issue
   * #534). Kept until the next such deactivate replaces it. Never holds secrets
   * or presigned URLs.
   */
  lastRecordingUpload?: RecordingUploadSummary;
  /** WHEP multiview endpoint URL — set when flow reaches 'playing' state, cleared on deactivate */
  whepEndpoint?: string;
  /** WHEP PGM output endpoint URL — set when flow reaches 'playing' state, cleared on deactivate */
  pgmWhepEndpoint?: string;
  /** WHIP ingest endpoint URLs for each __whip__ source assignment — set on activate, cleared on deactivate */
  whipEndpoints?: Array<{ mixerInput: string; url: string }>;
  /** SRT program output URI (listener) — set on activate, cleared on deactivate */
  srtOutputUri?: string;
  /** Template property values chosen at production creation, keyed by property id */
  values?: Record<string, string | number | boolean>;
  /**
   * Per-production stamp for the issue #487 audio-channel-order migration. Set in
   * the SAME write that renumbers this doc's `ch{N}_aux{M}_pre` keys, so a
   * partial-failure retry of the one-time migration skips already-migrated docs
   * and never double-applies the (bijective) channel remap — which would corrupt
   * operator pre/post routing. Absent on docs the migration has not touched (and
   * on productions created after the migration, which are already numbered
   * correctly and are never scanned, being created after the instance marker).
   * See `services/migrate-audio-channel-order.ts`.
   */
  audioChannelOrderV2?: boolean;
  /**
   * The audio mixer channel layout of the last flow build (issue #681): one
   * `<mixerInput>:<track>` key per channel, in channel order (entry N-1 is
   * `chN`). Persisted per-channel settings (`ch{N}_aux{M}_pre` in `values`,
   * `chN` in `audioProcessing`) are remapped by these keys in the same write
   * when the layout changes (a track added to an earlier source, an input
   * added or removed), so they follow their source and track rather than the
   * channel number. Absent until the first activation after upgrade; with no
   * stored layout nothing is remapped. See `lib/audio-channels.ts`.
   */
  audioChannelLayout?: string[];
  /** Scheduled on-air start time — ISO 8601 UTC string (e.g. "2026-05-01T18:30:00.000Z") */
  airTime?: string;
  pipeline: Pipeline;
  graphics: GraphicOverlay[];
  macros: Macro[];
  tally: Tally;
  mixerBlockId?: string;
  audioMixerBlockId?: string;
  /**
   * Persisted audio processing state (issue #527, OL-25) — per-channel gain,
   * HPF, gate, compressor, EQ and the main-bus compressor, EQ and limiter.
   * Keyed by elementId ('ch1' | 'main'), then by stage; only stages an operator
   * has actually set are present. Set via the WS `AUDIO_PROC_SET` handler and
   * the REST processing route; survives deactivate/reactivate and is re-applied
   * through the flow generator at build time (including the construction-time
   * `chN_hpf_enabled`). DELIBERATELY NOT cleared on deactivate and NOT touched
   * by the connect-time mixer reset. See {@link AudioProcessingStore}.
   */
  audioProcessing?: import('../lib/audio-processing.js').AudioProcessingStore;
  /** ID of the builtin.loudness block on the main audio bus — set on activate, cleared on deactivate */
  loudnessMainBlockId?: string;
  /** Maps mixerInput (e.g. 'video_in_1') → time_offset block ID — set on activate, cleared on deactivate */
  sourceOffsetBlockIds?: Record<string, string>;
  /** Maps mixerInput → audio time_offset block ID — set on activate, cleared on deactivate */
  sourceAudioOffsetBlockIds?: Record<string, string>;
  /**
   * Maps mixerInput → the audio time_offset block IDs of the source's second
   * and later selected tracks (issue #681), in track order. The first track's
   * block is in `sourceAudioOffsetBlockIds`. All tracks of a source share its
   * lipsync offset. Set on activate, cleared on deactivate.
   */
  sourceAudioTrackOffsetBlockIds?: Record<string, string[]>;
  /**
   * Maps mixerInput → the TAMS audio time_offset block IDs of an input that
   * records its sound to TAMS from the SRT input's encoded outputs (OL-105 D2,
   * ADR-015 A20), in track order. They get the source's audio offset with the
   * blocks above. INTERNAL: stripped from every production response
   * (`toProductionView`). Set on activate, cleared on deactivate.
   */
  sourceAudioTamsOffsetBlockIds?: Record<string, string[]>;
  /** Maps mixerInput → media-player (builtin.media_player) block ID for clip sources — set on activate, cleared on deactivate */
  clipPlayerBlockIds?: Record<string, string>;
  /**
   * Maps a stored `mixerInput` (e.g. 'video_in_15') to the COMPACT vision-mixer
   * pad index actually wired in the live Strom flow (issue #463) — set on
   * activate, cleared on deactivate. Studio allocates guest slots from the top of
   * the mixer-input range down, so the mixer is sized to what the production uses
   * and the sparse stored pads are compacted to 0..N-1. The stored `mixerInput`
   * stays the external identity; the WS layer applies this map only at the Strom
   * boundary (switch/PiP/effect) and inverts it for Strom state read-backs.
   * Absent / identity for contiguous-from-0 productions.
   */
  mixerInputMap?: Record<string, number>;
  /**
   * The multiview tile grid of the running activation, as reported by Strom
   * (OL-121, spec multiviewer-tile-layout.md §2.3). `undefined` = not active,
   * or not read yet; `null` = Strom answered without a grid (older Strom) or
   * reported one that does not match the built flow. Set after activation,
   * cleared on every stop path. Never exported to a config file.
   */
  multiviewGrid?: MultiviewGrid | null;
  /**
   * Persisted clip cue points (epic #206, issue #307 / OQ3). Maps a clip source's
   * mixerInput to the currently-cued clip and its cue position. A cued clip
   * survives deactivate/reactivate AND server restart — on restore it is put back
   * into the `cued` state at the cue point and NEVER auto-plays, matching the
   * persistence rule for `pipConfigs` (PiP layout). Written on CLIP_CUE, cleared
   * on CLIP_STOP / completion. Additive and defaulted-absent; unlike the
   * activate-set block-id maps, it is deliberately NOT cleared on deactivate.
   */
  clipCues?: Record<string, PersistedClipCue>;
  /**
   * The mixer inputs whose sound follows the picture, as last set on the flow
   * `flowId`. Read back after a restart of this server while that flow runs.
   */
  audioFollow?: { flowId: string; inputs: string[] };
  /**
   * Per-guest return feed topology (epic #208, issue #300) — set on activate,
   * cleared on deactivate. Each entry maps a guest's mixerInput to its return aux
   * bus, its own audio channel (excluded in `program-minus`) and the live mode,
   * so the WS layer can drive send-level changes and mirror `to_main` into returns.
   */
  returnBuses?: Array<{ mixerInput: string; auxBus: number; ownChannel: number; mode: 'program' | 'program-minus' }>;
  /** Per-guest return WHEP output URLs — set when flow reaches 'playing', cleared on deactivate */
  returnWhepUrls?: Array<{ mixerInput: string; url: string; endpointId: string }>;
  /**
   * Commentator preview WHEP output URLs (internal Strom URLs), one per source
   * assignment with `commentatorPreview: true` — set when flow reaches
   * 'playing', cleared on deactivate. The preview REST routes derive the
   * server-scoped Strom target from these (never `/whep-proxy?target=`).
   * `sourceId` is the source the output was built for: an input re-assigned
   * to another source while active is not served the old source's tap.
   */
  previewWhepUrls?: Array<{ mixerInput: string; sourceId?: string; url: string; endpointId: string }>;
  /**
   * Open Intercom production/line grouping id — set when guest calling is
   * enabled for this production (epic #208, issue #299,
   * `docs/specs/guest-calling-intercom.md` §"Data Model"). Lets talkback lines
   * be provisioned / torn down with the production lifecycle. Additive and
   * defaulted-absent; POPULATED BY A LATER SUB-ISSUE (intercom provisioning) —
   * declared here only so the data model is stable.
   */
  intercomProductionId?: string;
  /**
   * Origin (`scheme://host[:port]`) of the intercom manager that
   * `intercomProductionId` was created on (issue #617, OL-47,
   * `docs/specs/intercom-connection.md` §5). The intercom connection is a
   * runtime setting, so it can be repointed at another manager while a
   * production holds an id from the old one: provisioning only reuses the id,
   * and deactivate only tears it down, when this matches the connection in
   * effect. Absent on docs written before #617 — those ids were created on the
   * env-configured manager (`INTERCOM_MANAGER_URL`). Set and cleared together
   * with `intercomProductionId`.
   */
  intercomManagerOrigin?: string;
  /** Warnings accumulated when a referenced source/graphic/output was deleted while production was not on air (`inactive` or `ended`) */
  deletionWarnings?: Array<{ type: 'source' | 'graphic' | 'output'; name: string }>;
  /**
   * Problems found while going on air that did not stop activation, such as a
   * recording that will have no sound. Cleared on next activation.
   */
  activationWarnings?: ActivationWarning[];
  /** Set when the idle watchdog auto-deactivated this production; cleared on next activation */
  autoDeactivated?: boolean;
  /**
   * Why this production reached `status: 'ended'` (issue #255). Optional,
   * defaulted-absent; disambiguates the `ended` transition (explicit deactivate
   * vs. idle auto-deactivate vs. reconcile losing the flow) without a separate
   * status value. Cleared on next activation.
   */
  endedReason?: EndedReason;
  /**
   * Set with `endedReason: 'flow-error'` (issue #697): the last Strom
   * `PipelineError` text for the flow (secrets scrubbed, at most 500
   * characters), or a generic "Media pipeline stopped unexpectedly". Cleared
   * on next activation.
   */
  endedError?: string;
  /**
   * Shared-GPU usage accrual (issue #500, `docs/specs/shared-gpu-usage-metering.md`,
   * ADR-005). Both fields are additive, optional and defaulted-absent — existing
   * docs read as "never accrued", so there is no migration.
   *
   * `activatedAt` is the **recorded start** of the current GPU allocation: the
   * ISO 8601 UTC time the production's Strom flow reached `playing`. It is set in
   * the SAME write that sets `status: 'active'` (`routes/productions.ts`) and
   * cleared on every stop path (deactivate, idle auto-deactivate, activation
   * failure, reconcile losing the flow). A production found still live after a
   * restart keeps its `activatedAt`, so accrual resumes from the recorded start,
   * not from zero.
   *
   * These are INTERNAL accrual state: they are projected only via
   * `/api/v1/usage/gpu` and `/metrics`, and are stripped from the production
   * GET/list/PATCH responses (`toProductionView`) so they never bloat or confuse
   * existing clients (repo-patterns.md §"toApi() spreads the whole doc").
   *
   * INVARIANT (OL-115, spec ol-115-control-room.md §2.1): `activatedAt` is the
   * wall-clock time the flow reached `playing`; no metering code may rewrite it
   * during a run (the settle sweep writes `gpuHours` only; the accrual floor is
   * computed, never stored). The public read-only `startedAt` on production
   * responses is projected from it in `toProductionView`, so anyone changing
   * this field's meaning or write sites must change that projection in the same
   * PR. Pinned by `src/__tests__/production-started-at.test.ts`.
   */
  activatedAt?: string;
  /**
   * Closed, settled GPU-second buckets for this production, keyed by UTC hour
   * `"YYYY-MM-DDTHH:00:00Z"`. Append-only and immutable once written: the settle
   * sweep writes a key exactly once, when its hour has fully elapsed (and every
   * stop path settles the final partial hour). The current partial hour of a
   * live production is NEVER stored here — it is derived on read from
   * `activatedAt` — so there are no read-modify-write races on a live counter.
   * Pruned to `GPU_USAGE_RETENTION_HOURS` on settle. See {@link activatedAt}.
   */
  gpuHours?: Record<string, number>;
  /** What this activation built for TAMS capture (spec §5.1). INTERNAL parts stripped from responses. */
  tamsCaptureRun?: TamsCaptureRun;
  /**
   * A block/element id of the running flow → the output parts it belongs to or
   * feeds (issue #701, spec output-failure-reporting.md §4.1). Written by the
   * activation in the same write as the other block-id maps, cleared by every
   * stop path. INTERNAL: stripped from every production response
   * (`toProductionView`). Holds no secret (names and ids only).
   */
  outputBlocks?: Record<string, OutputBlockRef[]>;
  /**
   * Output parts that reported a PipelineError in this activation (issue #701,
   * spec §4.2). Persisted by flow-health only when an entry is first created;
   * the in-memory state of flow-health is authoritative and is what responses
   * return. Cleared by every stop path and by the next activation.
   */
  outputErrors?: OutputError[];
  /** Strom PAT keys this production owns (spec §5.1, §6). INTERNAL: never returned. */
  tamsCredentialKeys?: TamsCredentialKey[];
  createdAt: string;
  updatedAt: string;
}
