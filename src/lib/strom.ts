/**
 * Strom API client — generated from openapi.json v0.4.5
 * https://github.com/Eyevinn/strom
 */
import { WebSocket as WsWebSocket } from 'ws'
import { scrubSecrets } from './secret-scrub.js'
import { isPrivateHost } from './url-validation.js'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface StromError {
  error: string
}

export interface SystemInfo {
  version: string
  git_commit?: string
  git_tag?: string
  git_branch?: string
  dirty?: boolean
  build_timestamp?: string
}

export interface AuthStatusResponse {
  authenticated: boolean
  username?: string
}

export interface LoginRequest {
  username: string
  password: string
}

export interface LoginResponse {
  authenticated: boolean
  message?: string
}

// --- Elements ---

export interface ElementProperty {
  name: string
  type: string
  default?: unknown
  description?: string
  mutable_in_playing?: boolean
  mutable_in_paused?: boolean
  mutable_in_ready?: boolean
}

export interface ElementInfo {
  name: string
  long_name?: string
  description?: string
  properties?: ElementProperty[]
  pad_templates?: PadTemplate[]
}

export interface PadTemplate {
  name: string
  direction: 'src' | 'sink'
  presence: string
  caps?: string
}

export interface ElementListResponse {
  elements: string[]
}

export interface ElementInfoResponse {
  element: ElementInfo
}

// --- Blocks ---

export interface FlowElement {
  id: string
  element_type: string
  properties?: Record<string, unknown>
  block_id?: string
  x?: number
  y?: number
}

export interface FlowLink {
  /** Format: "element_id" or "element_id:pad_name" */
  from: string
  /** Format: "element_id" or "element_id:pad_name" */
  to: string
}

export interface BlockDefinition {
  id: string
  name: string
  category?: string
  description?: string
  elements: FlowElement[]
  links: FlowLink[]
  inputs?: string[]
  outputs?: string[]
  /**
   * Properties a block exposes (Strom `types/src/block.rs` `ExposedProperty`).
   * Only `name` is read here — capability checks key off a property's presence.
   */
  exposed_properties?: BlockExposedProperty[]
}

/** One entry of a block definition's `exposed_properties` (subset Open Live reads). */
export interface BlockExposedProperty {
  name: string
  label?: string
  description?: string
  property_type?: unknown
  default_value?: unknown
  live?: boolean
}

export interface BlockResponse {
  block: BlockDefinition
}

export interface BlockListResponse {
  blocks: BlockDefinition[]
}

export interface BlockCategoriesResponse {
  categories: string[]
}

export interface CreateBlockRequest {
  id: string
  name: string
  category?: string
  description?: string
  elements: FlowElement[]
  links: FlowLink[]
}

// --- Flows ---

export type FlowState = 'idle' | 'playing' | 'paused'

/**
 * A block instance in a flow — references a block definition by ID and
 * provides property values for it. This is the runtime shape stored in
 * Flow.blocks, distinct from BlockDefinition (the catalog entry).
 */
export interface BlockInstance {
  id: string
  block_definition_id: string
  name?: string | null
  properties: Record<string, unknown>
  position: { x: number; y: number }
}

export interface FlowProperties {
  ephemeral?: boolean
  description?: string
  clock_type?: string
  auto_restart?: boolean
}

export interface Flow {
  id: string
  name: string
  running?: boolean
  properties?: FlowProperties
  elements?: FlowElement[]
  blocks?: BlockInstance[]
  links?: FlowLink[]
  /** Per-block runtime health (Eyevinn/strom#786). Present only while the pipeline runs. */
  block_health?: BlockHealthReport[]
}

/**
 * One block's health from Strom's block health scan (Eyevinn/strom#786): the
 * `BlockHealthChanged` event payload, and an entry of `Flow.block_health`.
 * `failed` means the block's element chain stopped passing data while the
 * pipeline stayed PLAYING. `causes` is Strom's optional list of structured
 * causes (e.g. which WHIP seat lost which medium); absent when ok or when Strom
 * has none. Its items are Strom's, so they are typed loosely and passed through.
 */
export interface BlockHealthReport {
  block_id: string
  status: 'ok' | 'failed'
  detail?: string | null
  causes?: unknown
}

/**
 * Why a WHIP Input session ended (Strom `WhipSessionEndReason`, `snake_case` on
 * the wire, `types/src/events.rs` @ 3110f1ae). `error` has no producer upstream
 * yet. Open Live maps every reason to the `disconnected` ingest state.
 */
export type WhipSessionEndReason = 'client_delete' | 'ice_failed' | 'idle_reaped' | 'displaced' | 'flow_stopped' | 'error'

/**
 * The `whip_medium` entry of `BlockHealthReport.causes` (Strom
 * `BlockHealthCause::WhipMedium`, `types/src/flow.rs` @ 3110f1ae, strom#1586;
 * internally tagged by `kind`): one medium of a WHIP Input slot stopped
 * producing usable media. It goes away when the medium produces again or the
 * session ends. Other `kind`s may appear and must be ignored.
 */
export interface WhipMediumCause {
  kind: 'whip_medium'
  /** Slot index within the WHIP Input block, from 0 (matches `WhipSessionStarted.slot`). */
  slot: number
  medium: 'audio' | 'video'
  fault: 'publisher_stopped' | 'flow_stalled'
}

export interface FlowResponse {
  flow: Flow
}

export interface FlowListResponse {
  flows: Flow[]
}

/**
 * `GET /api/flows/{id}/srt-stats` (Strom `types/src/api.rs` `SrtStatsResponse`).
 * Keyed by `<blockId>:<element>`. `connected` is a data-activity flag: true
 * once SRT packets or bytes moved, not when the handshake completed (Strom
 * `srt.rs` `caller_is_active`). The rest is typed loosely.
 */
export interface SrtStatsResponse {
  flow_id?: string
  stats?: {
    connections?: Record<string, { role?: string; mode?: string; connected?: boolean; callers?: unknown[] }>
  }
}

/**
 * POST /api/flows requires a client-supplied id (UUID).
 * The deployed Strom version deserialises this as the full Flow struct,
 * so blocks/elements/links can be included on creation.
 */
// POST /api/flows takes the full Flow struct (id required, overwritten server-side)
export type CreateFlowRequest = Flow

export interface UpdateFlowPropertiesRequest {
  ephemeral?: boolean
  description?: string
  clock_type?: string
  properties?: Record<string, unknown>
}

// --- Flow operations ---

export type TransitionType = string

export interface TriggerTransitionRequest {
  from_input: number
  to_input: number
  transition_type: TransitionType
  duration_ms?: number
}

export interface TransitionResponse {
  success: boolean
}

/**
 * Strom Source union — externally-tagged JSON: { "input": N } or { "pip": N }.
 * Confirmed from origin/main:types/src/vision_mixer.rs — #[serde(rename_all = "lowercase")].
 */
export type StromSource = { input: number } | { pip: number }

/**
 * Strom SelectPreviewRequest (Strom 0.5+): { source: StromSource }
 * Changed from { input: N, multi?: bool } in Strom 0.4.x.
 * Route also changed from POST to PUT — confirmed origin/main:backend/src/lib.rs.
 */
export interface SelectPreviewRequest {
  source: StromSource
}

/**
 * A rectangular zone in normalised [0,1] coordinates within the PiP area.
 * Our own concept — not a Strom API type.
 */
export interface PipZone {
  rect: { x: number; y: number; w: number; h: number } | null
  capacity: number | null
  sources: number[]
  border?: { color: string; width: number } | null   // PR #625: ZoneBorder
}

/**
 * Normalized per-source crop: fraction of the source hidden from each edge.
 * All components 0.0–1.0; all zero = no crop.
 * Strom 0.6.2+: PUT /pip/{idx} accepts transforms keyed by input index.
 */
export interface SourceCrop {
  left: number
  top: number
  right: number
  bottom: number
}

/** Per-source crop map for a PiP slot: input index → SourceCrop. */
export type PipTransforms = Record<number, SourceCrop>

/** Negotiated resolution of a video input (from VisionMixerState.input_resolutions). */
export interface InputResolution {
  width: number
  height: number
}

/**
 * Layout config for one PiP slot (background + overlay zones + per-source crops).
 * Our own concept — mirrors Strom's PipState.
 */
export interface PipConfig {
  bg: number | null
  zones: PipZone[]
  transforms: PipTransforms
}

/**
 * Body for PUT /api/flows/{id}/blocks/{bid}/pip/{pip_idx}.
 * Strom 0.6.2+: transforms field added (serde(default) — safe to omit on older Strom).
 */
export interface UpdatePipConfigRequest {
  bg?: number | null
  zones: PipZone[]
  transforms?: PipTransforms
}

export interface UpdatePipConfigResponse {
  bg: number | null
  zones: PipZone[]
  transforms: PipTransforms
}

/** Runtime PiP state returned by GET state and included in VisionMixerStateResponse. */
export interface StromPipState {
  bg: number | null
  zones: PipZone[]
  transforms: PipTransforms
}

export interface SelectPreviewResponse {
  preview_input: number
  program_input: number
  preview_inputs: number[]
  program_inputs: number[]
}

// ---------------------------------------------------------------------------
// Video Effects (PR #626 + #639)
// ---------------------------------------------------------------------------

// #[serde(tag = "type", rename_all = "snake_case")]
export type VideoEffect =
  | { type: 'none' }
  | { type: 'chroma_key'; key_color?: string; similarity?: number; smoothness?: number; spill?: number }
  | { type: 'pixelate'; block_size?: number }
  | { type: 'blur'; radius?: number }
  | { type: 'duotone'; low?: string; high?: string; mix?: number }
  | { type: 'vignette'; amount?: number; softness?: number }
  | { type: 'vhs'; intensity?: number }
  | { type: 'old_film'; intensity?: number }
  | { type: 'edge_glow'; color?: string; intensity?: number }
  | { type: 'crt'; intensity?: number }
  | { type: 'halftone'; dot_size?: number }
  | { type: 'thermal'; intensity?: number }
  | { type: 'night_vision'; intensity?: number }
  | { type: 'posterize'; levels?: number }
  | { type: 'underwater'; intensity?: number }
  | { type: 'color_correct'; brightness?: number; contrast?: number; saturation?: number; hue?: number; gamma?: number; temperature?: number; tint?: number }

// EffectTarget — exact serde from tests:
// EffectTarget::Input(2) → {"input": 2}
// EffectTarget::Master  → "master"
export type EffectTarget = { input: number } | 'master'

export interface SetVideoEffectRequest {
  target: EffectTarget
  effect: VideoEffect
}

export interface SetVideoEffectResponse {
  message: string
  effect: VideoEffect
}

export interface VisionMixerStateResponse {
  /** First input in PGM group (0-based, backward compat) */
  program_input: number
  /** First input in PVW group (0-based, backward compat) */
  preview_input: number
  program_inputs: number[]
  preview_inputs: number[]
  num_inputs: number
  input_labels: string[]
  ftb_active: boolean
  dsk_enabled: boolean[]
  overlay_alpha: number
  /** Per-PiP runtime state (Strom 0.6.2+, serde(default) → [] on older Strom). */
  pips: StromPipState[]
  /** Negotiated resolution per input (Strom 0.6.2+, serde(default) → [] on older Strom). */
  input_resolutions: Array<InputResolution | null>
  /** Whether the FX engine is available (false on CPU backend or enable_fx=false). PR #626. */
  fx_available?: boolean
  /** Per-input video effect (length = num_inputs, serde(default) → [] on older Strom). PR #626. */
  input_effects?: VideoEffect[]
  /** Master output video effect (serde(default) → none on older Strom). PR #626. */
  master_effect?: VideoEffect
  /**
   * Thumbnail grid of the multiview, fixed when the pipeline is built
   * (Eyevinn/strom#1967). Absent on older Strom. Read through
   * `parseMultiviewGrid` (src/lib/multiview-grid.ts), never directly.
   */
  multiview_grid?: StromMultiviewGrid | null
}

/** Strom `MultiviewGrid` (strom `types/src/api.rs`, strom#1967). */
export interface StromMultiviewGrid {
  rows: number
  columns: number
  inputs: number
  pips: number
}

export interface AnimateInputRequest {
  /** 0-based input index */
  input: number
  xpos?: number
  ypos?: number
  width?: number
  height?: number
  duration_ms?: number
}

export interface SetBackgroundRequest {
  input?: string | null
}

export interface SetBackgroundResponse {
  input?: string | null
}

export interface DskToggleRequest {
  dsk: number
  enabled: boolean
}

export interface DskToggleResponse {
  dsk: number
  enabled: boolean
  message: string
}

/** Strom's FTB endpoint toggles; its request carries only the fade duration. */
export interface FadeToBlackRequest {
  duration_ms: number
}

export interface FadeToBlackResponse {
  active: boolean
}

export interface OverlayAlphaRequest {
  alpha: number
}

export interface OverlayAlphaResponse {
  alpha: number
}

// --- Block properties ---

export interface UpdateBlockPropertiesRequest {
  properties: Record<string, unknown>
  ramp_ms?: number
  ramp_ms_overrides?: Record<string, number>
}

export interface BlockPropertiesResponse {
  block_id: string
  properties: Record<string, unknown>
  rejected: Record<string, string>
}

// --- Element/pad properties ---

export interface ElementPropertiesResponse {
  element_id: string
  properties: Record<string, unknown>
}

export interface PadPropertiesResponse {
  element_id: string
  pad_name: string
  properties: Record<string, unknown>
}

export interface UpdatePropertyRequest {
  property_name: string
  value: unknown
  /** Optional ramp duration in ms. Honoured for volume and mute transitions.
   *  Values > 50 ms use a 12-point dB-linear curve for even-sounding fades. */
  ramp_ms?: number
}

export interface UpdatePadPropertyRequest {
  property_name: string
  value: unknown
}

// --- Media player ---

export type PlayerAction = 'play' | 'pause' | 'stop' | 'next' | 'previous'

export interface PlayerControlRequest {
  action: PlayerAction
}

export interface PlayerStateResponse {
  state: 'playing' | 'paused' | 'stopped'
  current_file?: string
  /** Playhead position in NANOSECONDS (Strom `types/src/mediaplayer.rs`). */
  position_ns?: number
  /** Media duration in NANOSECONDS (Strom `types/src/mediaplayer.rs`). */
  duration_ns?: number
  playlist?: string[]
}

export interface SetPlaylistRequest {
  files: string[]
}

export interface SeekRequest {
  /** Seek target in NANOSECONDS (Strom expects `position_ns`, not `_ms`). */
  position_ns: number
}

export interface GotoRequest {
  index: number
}

// --- Stats / debug ---

export interface FlowDebugInfo {
  base_time?: number
  clock_time?: number
  running_time?: number
}

export interface FlowStatsResponse {
  stats: Record<string, unknown>
}

export interface WebRtcStatsResponse {
  stats: Record<string, unknown>
}

export interface LatencyResponse {
  min_latency_ns?: number
  max_latency_ns?: number
}

export interface DynamicPadsResponse {
  pads: Array<{ element: string; pad: string; caps?: string }>
}

export interface MultiviewEndpointResponse {
  endpoint: string
}

// --- Probes ---

export interface ActivateProbeRequest {
  element_id: string
  pad_name: string
}

export interface ProbeResponse {
  probe_id: string
}

export interface ActiveProbesResponse {
  probes: Array<{ probe_id: string; element_id: string; pad_name: string }>
}

// --- Discovery ---

export interface DeviceResponse {
  id: string
  name: string
  category?: string
  address?: string
}

export interface DeviceDiscoveryStatus {
  scanning: boolean
  last_scan?: string
}

export interface NdiDiscoveryStatus {
  scanning: boolean
  last_scan?: string
}

export interface DiscoveredStreamResponse {
  id: string
  name: string
  address?: string
  sdp?: string
}

export interface AnnouncedStreamResponse {
  id: string
  name: string
  address?: string
}

// --- gst-launch ---

export interface ParseGstLaunchRequest {
  pipeline: string
}

export interface ParseGstLaunchResponse {
  elements: FlowElement[]
  links: FlowLink[]
}

export interface ExportGstLaunchRequest {
  elements: FlowElement[]
  links: FlowLink[]
}

export interface ExportGstLaunchResponse {
  pipeline: string
}

// --- Media ---

/**
 * One entry of a Strom media listing — Strom's `MediaFileEntry`
 * (`types/src/api.rs`, v0.8.4): `is_directory`, with `size` (0 for
 * directories) and `modified` (UNIX epoch seconds) as numbers.
 */
export interface MediaEntry {
  name: string
  path: string
  is_directory: boolean
  /** Never sent by Strom; accepted only so older fixtures/forks still classify. */
  is_dir?: boolean
  size?: number
  modified?: number
  mime_type?: string
}

export interface ListMediaResponse {
  entries: MediaEntry[]
}

export interface MediaOperationResponse {
  success: boolean
  message?: string
}

export interface CreateDirectoryRequest {
  path: string
}

export interface RenameMediaRequest {
  path: string
  new_name: string
}

// --- Network ---

export interface NetworkInterface {
  name: string
  mac?: string
  addresses: string[]
}

export interface NetworkInterfacesResponse {
  interfaces: NetworkInterface[]
}

// --- Sources ---

export interface AvailableSource {
  flow_id: string
  flow_name: string
  output_id: string
  active: boolean
}

export interface AvailableSourcesResponse {
  sources: AvailableSource[]
}

// --- ICE / WebRTC ---

export interface IceServer {
  /** Strom sends one URL as a string (strom types/src/whep.rs); RTCIceServer takes either. */
  urls: string | string[]
  username?: string
  credential?: string
}

export interface IceServersResponse {
  ice_servers: IceServer[]
}

// --- Capabilities ---

/** An inclusive run of ports (`first == last` for a single port). */
export interface StromPortSpan {
  first: number
  last: number
}

/** A relay a flow can use instead of listening itself. Never the internal address. */
export interface StromRelayEndpoint {
  /** `default` or `[a-z0-9-]{1,32}`. */
  name: string
  /** The `host:port` remote parties dial. */
  public: string
}

/**
 * What a Strom can do on the network it runs on (GET /api/capabilities,
 * strom `types/src/capabilities.rs`). Older Strom answers 404.
 */
export interface StromCapabilitiesResponse {
  network: {
    /** Whether a port Strom binds can be reached from outside. */
    inbound_reachable: boolean
    /** The ports meant for remote parties (`STROM_PORTS`), or null for any port. */
    ports: StromPortSpan[] | null
  }
  protocols: {
    srt: {
      modes: { listener: boolean; caller: boolean; rendezvous: boolean }
      /** Configured relays, `default` first. Empty when none is configured. */
      relays: StromRelayEndpoint[]
    }
    webrtc?: { ice_servers: boolean; ice_transport_policy: string }
  }
}

// --- Port pool ---

/** Port numbers reserved for one owner on a shared Strom instance. */
export interface PortReservation {
  id: string
  owner_id: string
  /**
   * The ports held, ascending. Strom prefers a contiguous run and prefers
   * extending one on growth, but neither is guaranteed — a hole in the pool,
   * another owner's ports, or one Strom found blocked can put a gap anywhere.
   * Never assume contiguity.
   */
  ports: number[]
  /** RFC 3339 timestamp */
  created_at: string
  /** RFC 3339 timestamp */
  expires_at: string
  /** Ports this owner has declared in use by a flow. */
  in_use?: Array<{ port: number; flow_id: string }>
}

export interface CreateReservationRequest {
  owner_id: string
  /** Total ports to hold. Larger than held adds; equal or smaller is a no-op. */
  count: number
  ttl_secs?: number
}

export interface RenewReservationRequest {
  ttl_secs?: number
}

export interface AssignPortsRequest {
  flow_id: string
  ports: number[]
}

/** What Strom will and will not hand out, answered whether or not a pool is configured. */
export interface PortPoolStatus {
  enabled: boolean
  ports: Array<{ first: number; last: number }>
  total: number
  free: number
  entries: Array<{
    port: number
    state: 'reserved' | 'assigned' | 'blocked'
    owner_id?: string
    reservation_id?: string
    flow_id?: string
  }>
}

export interface WhepStreamsResponse {
  streams: Array<{ endpoint_id: string; mode: string; has_audio: boolean; has_video: boolean }>
}

// --- WebSocket events ---

export type FlowEvent =
  // Flow lifecycle events. Strom's `StromEvent` (`types/src/events.rs`) is
  // `#[serde(tag = "type", content = "data")]`, so every frame is
  // `{ "type": "<Variant>", "data": { ... } }` (issue #697). `FlowStopped` is
  // sent by `stop_flow` (also when open-live itself stops the flow);
  // `FlowStateChanged.state` is the `Debug` name of Strom's `PipelineState`:
  // "Null" | "Ready" | "Paused" | "Playing" (`backend/src/gst/pipeline/bus.rs`).
  | { type: 'FlowCreated'; data: { flow_id: string } }
  | { type: 'FlowUpdated'; data: { flow_id: string } }
  | { type: 'FlowDeleted'; data: { flow_id: string } }
  | { type: 'FlowStarted'; data: { flow_id: string } }
  | { type: 'FlowStopped'; data: { flow_id: string } }
  | { type: 'FlowStateChanged'; data: { flow_id: string; state: string } }
  | { type: 'MeterData'; data: { flow_id: string; element_id: string; rms: number[]; peak: number[]; decay: number[] } }
  | { type: 'LoudnessData'; data: { flow_id: string; element_id: string; momentary: number; shortterm: number | null; integrated: number | null; loudness_range: number | null; true_peak: number[] } }
  // Strom's media_player block pushes player-state transitions and playhead
  // position over the same WS channel. open-live consumes these to emit
  // CLIP_STATE reactively (epic #206, issue #307 / OQ2) instead of polling.
  //
  // Wire shapes matched against Strom source `Eyevinn/strom` @ commit 0d9d469:
  //   - `types/src/events.rs` — enum StromEvent is
  //     #[serde(tag = "type", content = "data")], so every frame is
  //     { "type": "<Variant>", "data": { ... } }. See variants
  //     StromEvent::MediaPlayerStateChanged (events.rs:242) and
  //     StromEvent::MediaPlayerPosition (events.rs:225-237).
  //   - `backend/src/blocks/builtin/mediaplayer/bridge.rs:557,579` — the block
  //     is identified by `block_id` (NOT `element_id`; there is no `element_id`
  //     on these events, unlike the MeterData/LoudnessData envelope).
  //   - `types/src/mediaplayer.rs` — PlayerState is
  //     #[serde(rename_all = "lowercase")]: "playing" | "paused" | "stopped".
  // Position/duration are in NANOSECONDS on the wire (`position_ns`/`duration_ns`);
  // the clip-relay converts ns -> ms for the CLIP_STATE contract.
  | { type: 'MediaPlayerStateChanged'; data: { flow_id: string; block_id: string; state: 'playing' | 'paused' | 'stopped'; current_file?: string | null } }
  | { type: 'MediaPlayerPosition'; data: { flow_id: string; block_id: string; position_ns: number; duration_ns?: number; current_file_index?: number; total_files?: number } }
  // Strom pushes a `PipelineError` when an element in the running pipeline fails
  // (e.g. an appsink/appsrc negotiation failure on a clip's decode branch). The
  // media_player block can keep reporting `playing` while its branch is dead and
  // no picture reaches the mixer, so open-live consumes this to flip the owning
  // clip to `CLIP_STATE` error (issue #360). Same `#[serde(tag="type",
  // content="data")]` envelope as the media-player events. `source` is the id of
  // the failing element, qualified by its pad (e.g.
  // `b-clip-0-<suffix>:appsrc_video`), which the clip-relay matches back to a
  // clip player block id; `error` is the human-readable GStreamer message.
  // Shape verified against Strom `types/src/events.rs` (issue #697): `flow_id`
  // is always sent, `source` is `Option<String>` (null when GStreamer named no
  // element). The flow-health service (`services/flow-health.ts`) keeps the
  // last one per production flow as the reason shown if the flow then stops.
  | { type: 'PipelineError'; data: { flow_id: string; source?: string | null; error: string } }
  // A GStreamer warning from the running pipeline. Same envelope. Shape verified
  // against Strom `types/src/events.rs` on `main` @ e47e18de (Eyevinn/strom#1527,
  // issue #704): `contained` (`ContainedFailure`) is present only when the
  // warning reports a contained failure — a part of the flow failed, was cut off
  // so the rest keeps running, and stays off until the flow restarts. Its
  // `block_id` is the block instance id (`source` up to its first colon); `part`
  // names the part inside that block (e.g. `multiviewer`, `input`) and is absent
  // when the whole block is the part. Strom leaves `contained` out of an
  // ordinary warning, and an older Strom never sends it. On a Strom with #1527,
  // an error inside a contained branch arrives as this warning, not as a
  // `PipelineError`. flow-health (`services/flow-health.ts`) marks the matching
  // `outputErrors` entry `state: 'stopped'`; ordinary warnings are ignored.
  | {
      type: 'PipelineWarning'
      data: { flow_id: string; warning: string; source?: string | null; contained?: { block_id: string; part?: string | null } | null }
    }
  // Emitted by Strom's block health scan only when a block's status changes
  // (Eyevinn/strom#786). Same `{ type, data }` envelope.
  | { type: 'BlockHealthChanged'; data: BlockHealthReport & { flow_id: string } }
  // A recorder opened a new file: its first, or the next one after a split
  // (`max_size_time_secs` or a split request). Opening file N means file N-1 of
  // the same recorder is closed (issue #556). `filename` is relative to Strom's
  // media root. `start_running_time_ns` / `start_utc_us` are only sent by newer
  // Strom builds (Eyevinn/strom#944); the shape matches draft PR #411.
  | {
      type: 'RecorderFileChanged'
      data: { flow_id: string; block_id: string; filename: string; start_running_time_ns?: number; start_utc_us?: number }
    }
  // TAMS Output events (OL-81 ticket 4, spec tams-capture.md §3.2, §4.6 step 4),
  // shapes from Strom `types/src/events.rs` @ 1654bec. `TamsSegmentRegistered`
  // follows every registered segment; `TamsError` an upload or registration
  // failure (sent once when the gateway starts failing, then segments park
  // quietly: `backend/src/tams/uploader.rs` `upload_segment`).
  | {
      type: 'TamsSegmentRegistered'
      data: { flow_id: string; block_id: string; tams_flow_id: string; object_id?: string; timerange: string }
    }
  | { type: 'TamsError'; data: { flow_id: string; block_id: string; error: string } }
  // An MPEG-TS/SRT input with `map_audio_by_pid` assigned its audio outputs to
  // the feed's audio streams (issue #591). Shape from Strom `types/src/events.rs`
  // @ fac36ae6 (strom#1397): `outputs` has one entry per audio output, in output
  // order, so `outputs[k]` is `audio_out_<k>`. `fallback: true` means the feed
  // has no stream for that output and it carries the first stream instead;
  // `pid` is null when the stream-id gave none. Sent again each time the
  // demuxer finishes a stream list, so every caller reconnect sends a new one.
  // Older Strom builds never send it.
  | {
      type: 'MpegTsSrtAudioMap'
      data: { flow_id: string; block_id: string; outputs: Array<{ pid: number | null; fallback: boolean }> }
    }
  // WHIP Input session lifecycle (issue #440, spec whip-ingest-status.md §2.3).
  // Shapes verified against Strom `types/src/events.rs` on `main` @ 3110f1ae
  // (Eyevinn/strom#1702): same `{ type, data }` envelope; `slot` is 0-based;
  // `session_id` is the WHIP resource id from the session's `Location` URL;
  // `endpoint_id` is the configured WHIP endpoint id (`whip-{pad}-{suffix}`,
  // see `stromWhipEndpointId`). Started is sent when a session claims its slot,
  // Ended once per session however it was torn down — but a server shutdown
  // sends no Ended, and a narrow upstream register-vs-ICE-cleanup race can
  // leave a Started with no Ended, so consumers must not rely on the pair.
  // Stalled/resumed are NOT session events: they arrive as `BlockHealthChanged`
  // with a `whip_medium` cause (see {@link WhipMediumCause}).
  | { type: 'WhipSessionStarted'; data: { flow_id: string; block_id: string; endpoint_id: string; session_id: string; slot: number } }
  | {
      type: 'WhipSessionEnded'
      data: { flow_id: string; block_id: string; endpoint_id: string; session_id: string; slot: number; reason: WhipSessionEndReason }
    }
  | { type: 'ping' }

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export class StromClientError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    // Scrubbed by value (OL-81 #647, security consult req. 3): Strom's error
    // text is upstream-controlled and may echo a request body (a PAT) or a
    // block property (a static TAMS token).
    super(scrubSecrets(`Strom API error ${status}: ${message}`))
    this.name = 'StromClientError'
  }

  /**
   * A copy of `err` with per-call secrets (`extra`) also scrubbed by value from
   * its message and stack, for an error from a call whose request held such a
   * secret (a static TAMS token in a block's `api_token`; OL-81 #647, consult
   * req. 3). Same class and status, so callers still classify it; no `cause`.
   */
  static withExtraScrubbed(err: StromClientError, extra: ReadonlyArray<string | undefined | null>): StromClientError {
    const copy = new StromClientError(err.status, '')
    copy.message = scrubSecrets(err.message, extra)
    copy.stack = scrubSecrets(err.stack ?? `${copy.name}: ${copy.message}`, extra)
    return copy
  }
}

/**
 * A Strom OSC credential key (`/api/osc/pat/{key}`): open-live only ever uses a
 * Strom flow id, a UUID (OL-81 #647, security consult req. 2).
 */
export const STROM_PAT_KEY_RE = /^[0-9a-f-]{36}$/

/** Thrown by `StromClient.osc.*` before any request is made for an unusable argument. */
export class StromOscArgumentError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StromOscArgumentError'
  }
}

/**
 * True when a PAT may be sent to `baseUrl`: https, or plain http only to a
 * loopback / private / cluster-internal host (a single-label service name such
 * as `strom`, `*.svc.cluster.local`, `*.internal`, `*.local`). A public http
 * Strom would carry the tenant PAT in clear text.
 */
export function stromUrlMayCarryPat(baseUrl: string): boolean {
  let u: URL
  try {
    u = new URL(baseUrl)
  } catch {
    return false
  }
  if (u.protocol === 'https:') return true
  if (u.protocol !== 'http:') return false
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  if (isPrivateHost(host)) return true
  if (!host.includes('.') && !host.includes(':')) return true
  return host.endsWith('.svc.cluster.local') || host.endsWith('.internal') || host.endsWith('.local')
}

/**
 * Strom answers a block-properties PATCH with 200 even when it could not apply
 * some of the properties: it lists them under `rejected` with a reason each
 * (unknown name, not live, transform mismatch, failed pipeline write) and
 * applies the rest. `updateBlockProperties` turns a refused key into this error
 * so callers' error paths run. Keys not listed in `rejected` were applied;
 * `current` is Strom's view of the block's values after the writes.
 */
export class StromPropertiesRejectedError extends Error {
  constructor(
    public readonly blockId: string,
    public readonly rejected: Record<string, string>,
    public readonly current: Record<string, unknown>,
  ) {
    const detail = Object.entries(rejected).map(([k, reason]) => `${k} (${reason})`).join(', ')
    super(`Strom refused block ${blockId} properties: ${detail}`)
    this.name = 'StromPropertiesRejectedError'
  }
}

export interface StromClientOptions {
  baseUrl: string
  /** Optional Bearer token — API key or SAT for OSC-hosted instances */
  token?: string
  /** How long a block-properties read may wait for Strom's answer (default 5000 ms). Writes have no limit. */
  blockPropertiesReadTimeoutMs?: number
  /**
   * How long one `osc.setPat` / `deletePat` / `listPats` call may wait for
   * Strom's answer (default 5000 ms). A timeout throws `StromClientError(0, …)`,
   * which the PAT push retries as transient (OL-81 #647, consult req. 9).
   */
  oscPatTimeoutMs?: number
}

export class StromClient {
  private readonly baseUrl: string
  private token: string | undefined
  private readonly blockPropertiesReadTimeoutMs: number
  private readonly oscPatTimeoutMs: number

  constructor(options: StromClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, '')
    this.token = options.token
    this.blockPropertiesReadTimeoutMs = options.blockPropertiesReadTimeoutMs ?? 5000
    this.oscPatTimeoutMs = options.oscPatTimeoutMs ?? 5000
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' }
    if (this.token) h['Authorization'] = `Bearer ${this.token}`
    return h
  }

  private async request<T>(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<T> {
    const url = `${this.baseUrl}${path}`
    // Retry once on UND_ERR_SOCKET: undici doesn't auto-retry unsafe methods (PATCH/POST)
    // when a pooled connection was closed by the server. The stale connection is evicted on
    // the first failure, so the retry always opens a fresh TCP connection.
    let res: Response
    for (let attempt = 0; attempt <= 1; attempt++) {
      try {
        res = await fetch(url, {
          method,
          headers: this.headers(),
          body: body !== undefined
            // JSON.stringify serialises 10.0 as "10" (integer) — Python's json.loads
            // then parses it as int, which Strom rejects for float fields like volume.
            // Force a decimal point on any bare-integer "value" field so the backend
            // always receives a JSON number with a fractional part.
            ? JSON.stringify(body).replace(/"value":(-?\d+)([,}])/g, '"value":$1.0$2')
            : undefined,
          ...(timeoutMs !== undefined && { signal: AbortSignal.timeout(timeoutMs) }),
        })
        break
      } catch (err) {
        const e = err as Error & { cause?: Error & { code?: string } }
        if (attempt === 0 && e.cause?.code === 'UND_ERR_SOCKET') {
          // Strom closed the pooled connection. undici evicts the stale socket on the
          // first failure, so the immediate retry opens a fresh TCP connection — no
          // sleep needed (sleeping gave Strom time to close the fresh socket too).
          continue
        }
        if (e.name === 'TimeoutError') {
          throw new StromClientError(0, `Strom did not answer within ${timeoutMs} ms — ${method} ${url}`)
        }
        const cause = e.cause ? ` [cause: ${e.cause.message ?? String(e.cause)}${e.cause.code ? ` code=${e.cause.code}` : ''}]` : ''
        throw new StromClientError(0, `Strom unreachable: ${e.message}${cause} — ${method} ${url}`)
      }
    }
    res = res!

    if (res.status === 204) return undefined as T

    const contentType = res.headers.get('content-type') ?? ''
    if (!contentType.includes('application/json')) {
      const text = await res.text()
      // Strom's media-player control endpoints (player/control, playlist, goto,
      // seek) answer a successful command with 200 and an empty body — no
      // content-type. On OSC shared-Strom deployments these `post<void>` calls
      // must be treated as success, not rejected as "non-JSON" (which the clip
      // routes mapped to a spurious 502; open-live#333). Only a 2xx with a
      // genuinely empty body is a success; a 2xx with a non-JSON *payload*
      // (e.g. an HTML page) is still a bad gateway, and any non-2xx stays an
      // error so proxy error pages continue to surface.
      if (res.ok && text.length === 0) return undefined as T
      throw new StromClientError(
        res.status,
        `Strom returned non-JSON response (${res.status}): ${text.slice(0, 120)}`,
      )
    }

    const json = await res.json() as (StromError & { details?: string })
    if (!res.ok) {
      const msg = [json.error, json.details].filter(Boolean).join(' — ')
      throw new StromClientError(res.status, msg || res.statusText)
    }
    return json as T
  }

  private get = <T>(path: string) => this.request<T>('GET', path)
  private post = <T>(path: string, body?: unknown) => this.request<T>('POST', path, body)
  private put = <T>(path: string, body: unknown) => this.request<T>('PUT', path, body)
  private del = <T>(path: string) => this.request<T>('DELETE', path)
  private patch = <T>(path: string, body: unknown) => this.request<T>('PATCH', path, body)

  // -------------------------------------------------------------------------
  // Auth
  // -------------------------------------------------------------------------

  auth = {
    status: () => this.get<AuthStatusResponse>('/api/auth/status'),
    login: (body: LoginRequest) => this.post<LoginResponse>('/api/login', body),
    logout: () => this.post<LoginResponse>('/api/logout'),
  }

  // -------------------------------------------------------------------------
  // System
  // -------------------------------------------------------------------------

  system = {
    version: () => this.get<SystemInfo>('/api/version'),
    iceServers: (timeoutMs?: number) =>
      this.request<IceServersResponse>('GET', '/api/ice-servers', undefined, timeoutMs),
    networkInterfaces: () => this.get<NetworkInterfacesResponse>('/api/network/interfaces'),
    /** What this Strom can do on its network (SRT modes, relays, ports). 404 on an older Strom. */
    capabilities: (timeoutMs?: number) =>
      this.request<StromCapabilitiesResponse>('GET', '/api/capabilities', undefined, timeoutMs),
  }

  // -------------------------------------------------------------------------
  // Port pool
  // -------------------------------------------------------------------------

  ports = {
    /**
     * Answers whether this Strom hands out ports at all, and how much of its
     * pool is free — on an unconfigured server too, which is what lets a 503
     * from the reservation routes be told apart: no pool at all, or a proxy
     * whose Strom is briefly down.
     */
    pool: () => this.get<PortPoolStatus>('/api/ports'),
    reservations: {
      list: () => this.get<PortReservation[]>('/api/ports/reservations'),
      get: (id: string) => this.get<PortReservation>(`/api/ports/reservations/${id}`),
      /** Idempotent on owner_id: returns the existing (renewed) reservation if one is held. */
      create: (body: CreateReservationRequest) =>
        this.post<PortReservation>('/api/ports/reservations', body),
      renew: (id: string, body: RenewReservationRequest = {}) =>
        this.post<PortReservation>(`/api/ports/reservations/${id}/renew`, body),
      release: (id: string) => this.del<void>(`/api/ports/reservations/${id}`),
      /** Declare which of the reservation's ports a flow uses. Replaces that flow's set. */
      assign: (id: string, body: AssignPortsRequest) =>
        this.post<PortReservation>(`/api/ports/reservations/${id}/assign`, body),
      unassign: (id: string, flowId: string) =>
        this.del<void>(`/api/ports/reservations/${id}/assign/${flowId}`),
    },
  }

  // -------------------------------------------------------------------------
  // OSC credentials (per-flow PAT keys, OL-81 #647, ADR-015 D7a)
  // -------------------------------------------------------------------------

  /**
   * Strom's per-key OSC PAT store (`PUT/DELETE /api/osc/pat/{key}`,
   * `GET /api/osc/pat`), held in Strom's memory only. The key is always a
   * Strom flow id; the PAT goes ONLY into the PUT body, never a URL, a header
   * or a log line. `setPat` is idempotent (Strom overwrites the key), so a
   * re-push is cheap. The PAT is not cached here: callers read it at call time.
   */
  osc = {
    setPat: async (key: string, pat: string): Promise<void> => {
      this.assertPatKey(key)
      if (typeof pat !== 'string' || pat.length === 0) {
        throw new StromOscArgumentError('refusing to register an empty OSC PAT')
      }
      if (!stromUrlMayCarryPat(this.baseUrl)) {
        throw new StromOscArgumentError(
          'refusing to send the OSC PAT to Strom over plain http to a public host; use https',
        )
      }
      await this.request<void>('PUT', `/api/osc/pat/${encodeURIComponent(key)}`, { pat }, this.oscPatTimeoutMs)
    },
    deletePat: async (key: string): Promise<void> => {
      this.assertPatKey(key)
      await this.request<void>('DELETE', `/api/osc/pat/${encodeURIComponent(key)}`, undefined, this.oscPatTimeoutMs)
    },
    /** The key names Strom holds (never tokens). Anything but a string in `keys` is dropped. */
    listPats: async (): Promise<{ keys: string[] }> => {
      const res = await this.request<{ keys?: unknown } | undefined>('GET', '/api/osc/pat', undefined, this.oscPatTimeoutMs)
      const keys = Array.isArray(res?.keys) ? res.keys.filter((k): k is string => typeof k === 'string') : []
      return { keys }
    },
  }

  private assertPatKey(key: string): void {
    if (typeof key !== 'string' || !STROM_PAT_KEY_RE.test(key)) {
      throw new StromOscArgumentError('OSC credential key must be a Strom flow id (UUID)')
    }
  }

  // -------------------------------------------------------------------------
  // Blocks
  // -------------------------------------------------------------------------

  blocks = {
    list: () => this.get<BlockListResponse>('/api/blocks'),
    categories: () => this.get<BlockCategoriesResponse>('/api/blocks/categories'),
    get: (id: string) => this.get<BlockResponse>(`/api/blocks/${id}`),
    create: (body: CreateBlockRequest) => this.post<BlockResponse>('/api/blocks', body),
    update: (id: string, body: BlockDefinition) => this.put<BlockResponse>(`/api/blocks/${id}`, body),
    delete: (id: string) => this.del<void>(`/api/blocks/${id}`),
  }

  // -------------------------------------------------------------------------
  // Elements (GStreamer)
  // -------------------------------------------------------------------------

  elements = {
    list: () => this.get<ElementListResponse>('/api/elements'),
    get: (name: string) => this.get<ElementInfoResponse>(`/api/elements/${name}`),
    pads: (name: string) => this.get<ElementInfoResponse>(`/api/elements/${name}/pads`),
  }

  // -------------------------------------------------------------------------
  // Flows
  // -------------------------------------------------------------------------

  flows = {
    list: (timeoutMs?: number) => this.request<FlowListResponse>('GET', '/api/flows', undefined, timeoutMs),
    get: (id: string) => this.get<FlowResponse>(`/api/flows/${id}`),
    create: (body: CreateFlowRequest, timeoutMs?: number) =>
      this.request<FlowResponse>('POST', '/api/flows', body, timeoutMs),
    update: (id: string, body: Flow) => this.put<FlowResponse>(`/api/flows/${id}`, body),
    delete: (id: string, timeoutMs?: number) => this.request<void>('DELETE', `/api/flows/${id}`, undefined, timeoutMs),
    start: (id: string, timeoutMs?: number) =>
      this.request<FlowResponse>('POST', `/api/flows/${id}/start`, undefined, timeoutMs),
    stop: (id: string) => this.post<FlowResponse>(`/api/flows/${id}/stop`),
    updateProperties: (id: string, body: UpdateFlowPropertiesRequest) =>
      this.patch<FlowResponse>(`/api/flows/${id}/properties`, body),
    debug: (id: string) => this.get<FlowDebugInfo>(`/api/flows/${id}/debug`),
    debugGraph: (id: string) => this.get<string>(`/api/flows/${id}/debug-graph`),
    dynamicPads: (id: string) => this.get<DynamicPadsResponse>(`/api/flows/${id}/dynamic-pads`),
    latency: (id: string) => this.get<LatencyResponse>(`/api/flows/${id}/latency`),
    rtpStats: (id: string) => this.get<FlowStatsResponse>(`/api/flows/${id}/rtp-stats`),
    webrtcStats: (id: string) => this.get<WebRtcStatsResponse>(`/api/flows/${id}/webrtc-stats`),
    padCaps: (id: string, timeoutMs?: number) =>
      this.request<Record<string, unknown>>('GET', `/api/flows/${id}/pad-caps`, undefined, timeoutMs),
    /** Per-connection SRT state of a running flow (Strom `SrtStatsResponse`; only `connected` is relied on). */
    srtStats: (id: string, timeoutMs?: number) =>
      this.request<SrtStatsResponse>('GET', `/api/flows/${id}/srt-stats`, undefined, timeoutMs),
    thumbnail: (id: string, blockId: string, index?: number) => {
      const q = index !== undefined ? `?index=${index}` : ''
      return `${this.baseUrl}/api/flows/${id}/blocks/${blockId}/thumbnail${q}`
    },
    getBlockProperties: (flowId: string, blockId: string) =>
      this.request<BlockPropertiesResponse>(
        'GET', `/api/flows/${flowId}/blocks/${blockId}/properties`, undefined, this.blockPropertiesReadTimeoutMs),
    /** Throws {@link StromPropertiesRejectedError} when Strom refuses any written key. */
    updateBlockProperties: async (flowId: string, blockId: string, body: UpdateBlockPropertiesRequest) => {
      // No time limit: a write Strom has not answered may still land, and only
      // its reply says how it ended. A stalled write waits on fetch's own
      // timeouts (minutes), the same as every other Strom request.
      const res = await this.request<BlockPropertiesResponse>(
        'PATCH', `/api/flows/${flowId}/blocks/${blockId}/properties`, body)
      const refused = Object.entries(res?.rejected ?? {}).filter(([key]) => Object.hasOwn(body.properties, key))
      if (refused.length > 0) {
        throw new StromPropertiesRejectedError(blockId, Object.fromEntries(refused), res.properties ?? {})
      }
      return res
    },
  }

  // -------------------------------------------------------------------------
  // Flow — block operations
  // -------------------------------------------------------------------------

  mixer = {
    transition: (flowId: string, blockId: string, body: TriggerTransitionRequest) =>
      this.post<TransitionResponse>(`/api/flows/${flowId}/blocks/${blockId}/transition`, body),

    /**
     * Select a preview source on the vision mixer.
     * PUT (confirmed against origin/main lib.rs — changed from POST in 0.4.x).
     * Body: { input: 0-based index, multi?: boolean }
     */
    selectPreview: (flowId: string, blockId: string, body: SelectPreviewRequest) =>
      this.put<SelectPreviewResponse>(`/api/flows/${flowId}/blocks/${blockId}/preview`, body),

    toggleDsk: (flowId: string, blockId: string, body: DskToggleRequest) =>
      this.post<DskToggleResponse>(`/api/flows/${flowId}/blocks/${blockId}/dsk`, body),

    fadeToBlack: (flowId: string, blockId: string, body: FadeToBlackRequest) =>
      this.post<FadeToBlackResponse>(`/api/flows/${flowId}/blocks/${blockId}/ftb`, body),

    animateInput: (flowId: string, blockId: string, body: AnimateInputRequest) =>
      this.post<void>(`/api/flows/${flowId}/blocks/${blockId}/animate`, body),

    setOverlayAlpha: (flowId: string, blockId: string, body: OverlayAlphaRequest) =>
      this.put<OverlayAlphaResponse>(`/api/flows/${flowId}/blocks/${blockId}/overlay-alpha`, body),

    updatePipConfig: (flowId: string, blockId: string, pipIdx: number, body: UpdatePipConfigRequest) =>
      this.put<UpdatePipConfigResponse>(`/api/flows/${flowId}/blocks/${blockId}/pip/${pipIdx}`, body),

    multiviewEndpoint: (flowId: string, blockId: string) =>
      this.get<MultiviewEndpointResponse>(`/api/flows/${flowId}/blocks/${blockId}/multiview-endpoint`),

    /** `timeoutMs` bounds the request (OL-121: the post-activation grid read must never hang). */
    getState: (flowId: string, blockId: string, timeoutMs?: number) =>
      this.request<VisionMixerStateResponse>('GET', `/api/flows/${flowId}/blocks/${blockId}/state`, undefined, timeoutMs),

    setVideoEffect: (flowId: string, blockId: string, body: SetVideoEffectRequest) =>
      this.post<SetVideoEffectResponse>(`/api/flows/${flowId}/blocks/${blockId}/effect`, body),

    getPipState: (flowId: string, blockId: string, pipIdx: number) =>
      this.get<StromPipState>(`/api/flows/${flowId}/blocks/${blockId}/pip/${pipIdx}`),
  }

  // -------------------------------------------------------------------------
  // Flow — element/pad properties (live control)
  // -------------------------------------------------------------------------

  properties = {
    getElement: (flowId: string, elementId: string) =>
      this.get<ElementPropertiesResponse>(`/api/flows/${flowId}/elements/${elementId}/properties`),

    updateElement: (flowId: string, elementId: string, body: UpdatePropertyRequest) =>
      this.patch<ElementPropertiesResponse>(`/api/flows/${flowId}/elements/${elementId}/properties`, body),

    getPad: (flowId: string, elementId: string, padName: string) =>
      this.get<PadPropertiesResponse>(
        `/api/flows/${flowId}/elements/${elementId}/pads/${padName}/properties`,
      ),

    updatePad: (flowId: string, elementId: string, padName: string, body: UpdatePadPropertyRequest) =>
      this.patch<PadPropertiesResponse>(
        `/api/flows/${flowId}/elements/${elementId}/pads/${padName}/properties`,
        body,
      ),
  }

  // -------------------------------------------------------------------------
  // Flow — media player
  // -------------------------------------------------------------------------

  player = {
    getState: (flowId: string, blockId: string) =>
      this.get<PlayerStateResponse>(`/api/flows/${flowId}/blocks/${blockId}/player/state`),

    control: (flowId: string, blockId: string, body: PlayerControlRequest) =>
      this.post<void>(`/api/flows/${flowId}/blocks/${blockId}/player/control`, body),

    setPlaylist: (flowId: string, blockId: string, body: SetPlaylistRequest) =>
      this.post<void>(`/api/flows/${flowId}/blocks/${blockId}/player/playlist`, body),

    seek: (flowId: string, blockId: string, body: SeekRequest) =>
      this.post<void>(`/api/flows/${flowId}/blocks/${blockId}/player/seek`, body),

    goto: (flowId: string, blockId: string, body: GotoRequest) =>
      this.post<void>(`/api/flows/${flowId}/blocks/${blockId}/player/goto`, body),
  }

  // -------------------------------------------------------------------------
  // Flow — recorder
  // -------------------------------------------------------------------------

  recorder = {
    splitNow: (flowId: string, blockId: string) =>
      this.post<void>(`/api/flows/${flowId}/blocks/${blockId}/recorder/split`),
  }

  // -------------------------------------------------------------------------
  // Flow — loudness / SDP
  // -------------------------------------------------------------------------

  loudness = {
    reset: (flowId: string, blockId: string) =>
      this.post<void>(`/api/flows/${flowId}/blocks/${blockId}/loudness/reset`),
  }

  sdp = {
    getBlock: (flowId: string, blockId: string) =>
      this.get<string>(`/api/flows/${flowId}/blocks/${blockId}/sdp`),
  }

  // -------------------------------------------------------------------------
  // Probes
  // -------------------------------------------------------------------------

  probes = {
    list: (flowId: string) => this.get<ActiveProbesResponse>(`/api/flows/${flowId}/probes`),
    activate: (flowId: string, body: ActivateProbeRequest) =>
      this.post<ProbeResponse>(`/api/flows/${flowId}/probes`, body),
    deactivate: (flowId: string, probeId: string) =>
      this.del<void>(`/api/flows/${flowId}/probes/${probeId}`),
  }

  // -------------------------------------------------------------------------
  // Discovery
  // -------------------------------------------------------------------------

  discovery = {
    listDevices: (category?: string) => {
      const q = category ? `?category=${encodeURIComponent(category)}` : ''
      return this.get<DeviceResponse[]>(`/api/discovery/devices${q}`)
    },
    getDevice: (id: string) => this.get<DeviceResponse>(`/api/discovery/devices/${id}`),
    refreshDevices: () => this.post<void>('/api/discovery/devices/refresh'),
    deviceStatus: () => this.get<DeviceDiscoveryStatus>('/api/discovery/devices/status'),
    listNdiSources: () => this.get<DeviceResponse[]>('/api/discovery/ndi/sources'),
    refreshNdi: () => this.post<void>('/api/discovery/ndi/refresh'),
    ndiStatus: () => this.get<NdiDiscoveryStatus>('/api/discovery/ndi/status'),
    listStreams: () => this.get<DiscoveredStreamResponse[]>('/api/discovery/streams'),
    getStream: (id: string) => this.get<DiscoveredStreamResponse>(`/api/discovery/streams/${id}`),
    getStreamSdp: (id: string) => this.get<string>(`/api/discovery/streams/${id}/sdp`),
    listAnnounced: () => this.get<AnnouncedStreamResponse[]>('/api/discovery/announced'),
  }

  // -------------------------------------------------------------------------
  // gst-launch
  // -------------------------------------------------------------------------

  gstLaunch = {
    parse: (body: ParseGstLaunchRequest) =>
      this.post<ParseGstLaunchResponse>('/api/gst-launch/parse', body),
    export: (body: ExportGstLaunchRequest) =>
      this.post<ExportGstLaunchResponse>('/api/gst-launch/export', body),
  }

  // -------------------------------------------------------------------------
  // Media
  // -------------------------------------------------------------------------

  media = {
    list: (path?: string) => {
      const q = path ? `?path=${encodeURIComponent(path)}` : ''
      return this.get<ListMediaResponse>(`/api/media${q}`)
    },
    createDirectory: (body: CreateDirectoryRequest) =>
      this.post<MediaOperationResponse>('/api/media/directory', body),
    deleteDirectory: (path: string) =>
      this.del<MediaOperationResponse>(`/api/media/directory/${encodeURIComponent(path)}`),
    downloadFile: (path: string) =>
      this.get<unknown>(`/api/media/file/${encodeURIComponent(path)}`),
    deleteFile: (path: string) =>
      this.del<MediaOperationResponse>(`/api/media/file/${encodeURIComponent(path)}`),
    rename: (body: RenameMediaRequest) =>
      this.post<MediaOperationResponse>('/api/media/rename', body),
  }

  // -------------------------------------------------------------------------
  // Available sources
  // -------------------------------------------------------------------------

  sources = {
    list: () => this.get<AvailableSourcesResponse>('/api/sources'),
  }

  // -------------------------------------------------------------------------
  // WHEP / WHIP
  // -------------------------------------------------------------------------

  whep = {
    listStreams: () => this.get<WhepStreamsResponse>('/api/whep-streams'),
  }

  // -------------------------------------------------------------------------
  // WebSocket — real-time flow events
  // -------------------------------------------------------------------------

  /**
   * Opens a WebSocket connection to /api/ws and calls `onEvent` for each
   * flow event. `onOpen` runs once the socket is connected. Returns a cleanup
   * function that closes the socket.
   */
  connectWebSocket(onEvent: (event: FlowEvent) => void, onClose?: () => void, onOpen?: () => void): () => void {
    const wsUrl = this.baseUrl.replace(/^http/, 'ws') + '/api/ws'
    const headers: Record<string, string> = {}
    if (this.token) headers['Authorization'] = `Bearer ${this.token}`
    const ws = new WsWebSocket(wsUrl, { headers })

    ws.on('error', (err) => {
      console.error('[strom-ws] Connection error:', err.message)
    })

    ws.on('close', (_code, _reason) => {
      onClose?.()
    })

    if (onOpen) ws.on('open', onOpen)

    ws.on('message', (data) => {
      try {
        const event = JSON.parse(data.toString()) as FlowEvent
        onEvent(event)
      } catch {
        // ignore malformed frames
      }
    })

    return () => ws.close()
  }
}
