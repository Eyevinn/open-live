# Controller WebSocket Reference

The controller WebSocket carries the entire live production control surface for a
single production: mixer cuts and transitions, PiP, DSK, graphics, macros, audio
faders/routing, and the state broadcasts and meter data that keep every connected
client in sync.

```
WS /ws/productions/:id/controller
```

- `:id` is the production ID (the same ID used on the REST `/api/v1/productions/:id` routes).
- Route registration: `src/ws/controller.ts` (`controllerWs`, `fastify.get('/ws/productions/:id/controller', { websocket: true }, ...)`).
- Message framing: each frame is a single JSON object with a `type` discriminator.

## Status and stability

This endpoint is an **authenticated, externally reachable interface**, not a hidden
internal detail. The auth hook in `src/server.ts` explicitly guards the `/ws/`
prefix — its own comment notes that without that guard the endpoint "bypasses auth
entirely and accepts live production commands unauthenticated", and issue #101 was a
security fix for exactly that gap. Subscriber counts are also observable by operators
through `GET /api/v1/productions/{id}/controllers`. In short, the code already treats
this as a first-class surface that carries live production commands.

**Read-only observers should connect watch-only** (see [Watch-only connections](#watch-only-connections)).
A plain connection that never sends anything is still an operator connection: if it is
the first one after (re)activation it can write to Strom (persisted audio
processing and PiP layout), and it keeps the production alive against the idle
watchdog.

## Watch-only connections

```
WS /ws/productions/:id/controller?mode=watch
```

For passive consumers such as tally loggers. Authentication is unchanged. A watch-only
connection:

- receives the same connect-time snapshot (ending in `SNAPSHOT_END`) and every broadcast;
- may not send commands. Every inbound frame is answered with a `NACK` (when it carries a
  `cmdId`) or an `ERROR`, and has no effect. This includes `KEEP_ALIVE`;
- never reads the mixer into the server's state, and never re-applies persisted
  audio processing. The first operator connection does, however many watchers
  connected before it;
- makes no other Strom writes and seeds no server-side state that would change what a later
  operator connection does. A persisted PiP layout or clip cue is reported but left for the
  next operator connect to restore;
- does not count in `GET /api/v1/productions/{id}/controllers` `count` (it is reported
  in `watchers`) or in the list endpoint's `subscriberCount`, and does not reset the idle
  timer, so watchers alone do not keep a production alive;
- starts the meter relay, so `METER_DATA` and `LOUDNESS_DATA` arrive with only watchers
  connected; subscribing to Strom's meters writes nothing. It does not start the clip relay,
  so relayed `CLIP_STATE` updates arrive only while an operator connection is open.

Before any operator has connected, the snapshot's `AUDIO_STATE` mute values come from
Strom's routing rather than the server's mute registry: a channel is reported muted when
neither `chN_to_main` nor any `chN_to_grpG` send is open (a grouped channel has `chN_to_main`
closed while live).

## Audio state after a restart or activation

Strom keeps running through a restart of Open Live, so the first operator connection
writes no fader or routing. It reads them from Strom (`chN_fader`, `main_fader`,
`chN_to_main`, `chN_to_grpG`, `main_mute`) and broadcasts them as `AUDIO_STATE`. A newly
activated flow is built at full level, unmuted and routed to main. When the read fails, no
`AUDIO_STATE` value is made up: the server tries again, at intervals growing from 1 s to
10 s, while an operator stays connected, and broadcasts the values once it has them.

Group assignments are also held only in memory. Every open `chN_to_grpG` send is read back as
an assignment and reported as `GRP_SEND_STATE`. A send closed because its channel was muted or
off air cannot be read back: that assignment is forgotten, so opening the channel routes it
straight to main.

Audio follow (`AFV_STATE`) is saved on the production with the flow it belongs to, and is read
back after a restart while that flow runs. A newly activated flow starts with none. Fade times
are not saved. A follow change made while the show has no running flow is not saved. A `TAKE`
with no input or PiP on either bus leaves the sound as it is.

Any other `mode` value is rejected: the server sends an `ERROR` and closes with code 1008,
rather than treating the connection as an operator.

> **Stability note (TBD by maintainers).** What is documented below reflects the message
> contract as implemented in `src/ws/controller.ts` at the time of writing. Whether that
> contract is guaranteed to remain stable across releases — as opposed to evolving
> alongside the Studio frontend — has **not** been decided by the maintainers and is not
> asserted here. Treat the shapes below as accurate for the current version, but confirm
> the intended stability guarantee with the maintainers before building a long-lived
> integration on top of it.

## Authentication

Authentication applies **only when the `API_KEY` environment variable is set** on the
server. When it is unset, all routes (including this WebSocket) are unauthenticated.

When `API_KEY` is set, the upgrade request must carry the key one of two ways
(verified against the auth hook in `src/server.ts`):

- **`Authorization: Bearer <API_KEY>`** header — for non-browser clients that can set
  request headers, or
- the **`Sec-WebSocket-Protocol`** header, populated via the subprotocol list argument
  of the browser `WebSocket` API — for browser clients that cannot set custom headers.

The browser form exists because the JS `WebSocket` API cannot set arbitrary request
headers, but it can offer subprotocols through `new WebSocket(url, protocols)`. The
client offers **two** sentinel subprotocols:

- `openlive.bearer` — a plain marker, and
- `openlive.bearer.<API_KEY>` — carries the actual key.

The server extracts the key from the second subprotocol (`extractSubprotocolKey()` in
`src/server.ts`) and echoes back only the plain `openlive.bearer` marker, so the secret
is never reflected into the handshake response header. This keeps the key out of the
request URL — and therefore out of proxy, CDN, and browser DevTools access logs.

The key is compared with a constant-time comparison; a mismatch returns
`401 Unauthorized` and the upgrade is rejected.

> The key is **never** accepted via a `?key=<API_KEY>` query parameter. That form was
> deliberately removed (#49): reverse proxies, CDNs, and browser DevTools log the full
> request URL, so a static, non-expiring key placed there leaks into access logs as a
> permanent credential.

```js
// Browser client
const ws = new WebSocket(
  'wss://<host>/ws/productions/<id>/controller',
  ['openlive.bearer', `openlive.bearer.${apiKey}`],
);
```

### OSC-hosted deployments

On OSC-hosted deployments `API_KEY` is typically unset (an external layer — the OSC
platform's own ingress gate — handles authentication instead), so the scheme above
does not apply. Authentication there is enforced entirely upstream, by the gate's
`/authenticate` check, before the upgrade request ever reaches this server.

Historically that gate only recognized a session cookie, an `Authorization` header, or
an `x-jwt` header — none of which a cross-origin browser WS upgrade can reliably carry
(the SAT cookie is scoped to the Studio's own host, not the backend's, and a `?token=`
query param was never accepted). `@osaas/orchestrator@4.11.0`
(osaas-lib-orchestrator#263) added a fourth: the **`osc.bearer`** / **`osc.bearer.<sat>`**
`Sec-WebSocket-Protocol` sentinel pair, generalizing this server's own `openlive.bearer`
scheme so any OSC service can use it (open-live-studio#144).

This server never extracts or checks the `osc.bearer.<sat>` token itself — the gate
already validated it upstream — but it must still echo the plain `osc.bearer` marker
back in the handshake response (`selectWsSubprotocol()` in `src/server.ts`), for the
same reason as the `openlive.bearer` case: the browser fails the connection if none of
its offered subprotocols come back.

## Inbound messages (client → server)

Inbound frames are validated against a discriminated union (`InboundMessageSchema` in
`src/ws/controller.ts`). Unknown or invalid frames receive an `ERROR` broadcast and are
otherwise ignored. The inbound type union (`src/ws/controller.ts`):

| `type` | Fields | Purpose |
|---|---|---|
| `CUT` | `mixerInput: string`, `afvRampUpMs?: number`, `afvRampDownMs?: number` | Hard cut the given input to PGM |
| `TRANSITION` | `mixerInput: string`, `transitionType: string`, `durationMs?: number`, `afvRampUpMs?: number`, `afvRampDownMs?: number` | Auto transition to the given input |
| `TAKE` | `pip?: number`, `transitionType?: string`, `durationMs?: number`, `afvRampUpMs?: number`, `afvRampDownMs?: number` | Swap PGM/PVW (take) |
| `SET_PVW` | `mixerInput: string` | Set the preview bus input |
| `FTB` | `active?: boolean`, `durationMs?: number` | Fade to black. With `active`, sets that state: when the program already is in it (Strom's `ftb_active`), nothing changes and `FTB_STATE` reports the current state; when Strom's state cannot be read, the sender gets `ERROR` and nothing changes. Without `active`, toggles between black and picture. FTB commands for one production run one at a time |
| `SET_OVL` | `alpha: number` | Set overlay alpha (0.0–1.0) |
| `GO_LIVE` | — | Mark the production on-air |
| `CUT_STREAM` | — | Take the production off-air |
| `GRAPHIC_ON` | `overlayId: string` | Show a graphics overlay |
| `GRAPHIC_OFF` | `overlayId: string` | Hide a graphics overlay |
| `DSK_TOGGLE` | `layer: number`, `visible?: boolean` | Toggle a downstream keyer layer |
| `MACRO_EXEC` | `macroId: string` | Execute a stored macro |
| `AUDIO_SET` | `elementId: string`, `property: 'volume' \| 'mute'`, `value: unknown`, `ramp_ms?: number` | Set a channel/main fader or mute |
| `AUDIO_PROC_SET` | `elementId: 'chN' \| 'main'`, `stage: 'gain' \| 'hpf' \| 'gate' \| 'comp' \| 'eq' \| 'limiter'`, `params: {...}` | Set one audio processing stage (issue #527, OL-25). `params` is partial (move one knob) and range-validated against the Strom ranges — an out-of-range value is rejected (`NACK`/`ERROR`) and nothing reaches Strom (no silent clamp). Stage/element rules: `limiter` and the main `comp`/`eq` are main-only; `gain`/`hpf`/`gate` are channel-only. Params by stage: `gain` → `{gain:-20..20 dB}`; `hpf` → `{enabled?, freq?:20..500 Hz}`; `gate` → `{enabled?, threshold?:-60..0 dB, attack?:0.1..200 ms, release?:10..1000 ms}`; `comp` → `{enabled?, threshold?:-60..0 dB, ratio?:1..20, attack?:0.1..200 ms, release?:10..1000 ms, makeup?:0..24 dB, knee?:-24..0 dB}`; `eq` → `{enabled?, bands?: [{band:1..4, freq?:20..20000 Hz, gain?:-15..15 dB, q?:0.1..10}]}`; `limiter` → `{enabled?, threshold?:-20..0 dB}`. One Strom block-properties PATCH per message, debounced per `elementId:stage` and coalesced under the rate limit (`AUDIO_PROC_SET` is in `coalesceKey`). Persisted on the production and re-applied on activation; not part of the connect-time mixer read. The HPF on/off flag (`hpf.enabled`) is a **construction-time** Strom property — persisted and applied at flow build, so it **takes effect on next activation** (the HPF cutoff `hpf.freq` is live). The main limiter is on unless an operator turns it off. It sits **after** the master fader (before it on a Strom older than `f948efbd`). With a `cmdId`: `ACK accepted` then `ACK executed` after the Strom write (or persist, when a change is construction-time-only or the production is inactive), `NACK {cmdId, error}` on a rejected value or Strom error. Without a `cmdId`, failures send `ERROR`. |
| `AFV_SET` | `mixerInput: string`, `enabled: boolean` | Enable/disable audio-follows-video for an input. Switches every audio channel of the input: a source with several `audioTracks` (issue #681) has one channel per track, all following its cut together. The channel list (`GET /api/v1/productions/{id}/audio`) gives each channel's `mixerInput`, `track` and `trackLabel`. |
| `AFV_RAMP_SET` | `rampUpMs: number`, `rampDownMs: number` | Set the AFV ramp times |
| `PFL_SET` | `elementId: string`, `enabled: boolean`, `volume?: number` | Pre-fade listen on a strip |
| `AFL_SET` | `elementId: string`, `enabled: boolean` | After-fade listen on a strip |
| `AUX_SEND_SET` | `elementId: string`, `auxBus: number`, `level: number`, `enabled: boolean`, `pre?: boolean` | Set a per-channel aux send |
| `AUX_MASTER_SET` | `auxBus: number`, `volume: number`, `muted: boolean` | Set an aux bus master fader |
| `GRP_SEND_SET` | `elementId: string`, `grpBus: number`, `level: number`, `enabled: boolean` | Set a per-channel group send (assignment). Strom gets `enabled && routed`: a muted or AFV-off-air channel keeps its send closed until it is unmuted or goes on air; the assignment itself is kept and broadcast as sent. A channel in one or more groups reaches the program only through them (`ch{N}_to_main` closed), so the same Strom update also moves the channel between the direct path and its groups. A `grpBus` the show's mixer does not have changes no routing: `GRP_SEND_STATE` with `enabled: false` is sent, and an `enabled: true` request gets `NACK` (or `ERROR` without a `cmdId`) |
| `GRP_MASTER_SET` | `grpBus: number`, `volume: number`, `muted: boolean` | Set a group bus master fader |
| `MONITOR_SET` | `volume: number`, `muted: boolean` | Set the operator monitor bus fader |
| `SOURCE_OFFSET_SET` | `mixerInput: string`, `offsetMs: number` | Set a per-source video time offset |
| `SOURCE_AUDIO_OFFSET_SET` | `mixerInput: string`, `offsetMs: number` | Set a per-source audio time offset (applied to every audio track of a multi-track source, issue #681) |
| `LOUDNESS_RESET` | — | Reset the EBU R128 loudness integrator |
| `SELECT_PVW_PIP` | `pip: number` | Select a PiP slot into preview |
| `SET_PIP` | `pip: number`, `bg: number \| null`, `zones: PipZone[]`, `transforms?: PipTransforms` | Configure a PiP slot |
| `SET_EFFECT` | `target: EffectTarget`, `effect: VideoEffect` | Set a video effect on an input or master |
| `HTML_SOURCE_EVENT` | `sourceId: string`, `params: Record<string,string>`, `mode?: 'merge' \| 'replace'` | Forward operator params into an HTML source's URL query and reload the running `cefsrc`. `merge` (default) updates/adds keys on the current effective query; `replace` sets it to exactly `params`. The resulting URL is re-validated with `graphicUrl()` (SSRF/scheme gate). |
| `CLIP_CUE` | `mixerInput: string`, `clipId?: string` | Load a clip source into `mixerInput`'s media-player block and hold it ready. `clipId` (optional) is a clip SOURCE id (`streamType: clip`, see `GET /api/v1/sources?streamType=clip`) chosen at Cue time (OL-19); omitted, the source assigned to `mixerInput` is loaded. An unknown or non-clip `clipId` fails as `ERROR`/`NACK` (404 equivalent). On-air guard: a Cue with `clipId` is refused (`NACK`/`ERROR`, no `CLIP_STATE` change) while the slot's player is `playing` — send `CLIP_STOP` first. `CLIP_STATE.clipId` and the persisted cue follow the loaded source; on reactivate/reconnect the persisted source is re-cued (falling back to the assigned default if it was deleted). The load is `setPlaylist` + `goto index 0`, leaving the player paused at the start. Broadcasts `CLIP_STATE` `cued` — but only once the clip's URL has passed a reachability preflight and Strom has confirmed a loaded duration; otherwise `CLIP_STATE` `error` (issue #351, see below). The cue point is persisted on `ProductionDoc.clipCues`, surviving deactivate/reactivate and server restart (restored to `cued`, never auto-playing). With a `cmdId` the command is acknowledged `ACK accepted` then `ACK executed` (sent after the `CLIP_STATE` broadcast), or `NACK {cmdId, error}` on failure (instead of `ERROR`; the `CLIP_STATE` `error` broadcast is unchanged). Without a `cmdId`: no ACK/NACK, failures send `ERROR`. |
| `CLIP_PLAY` | `mixerInput: string` | Start playback of the cued clip (`control play`). Rejected (`ERROR` + `CLIP_STATE` `error`) if nothing is cued on that input. Broadcasts `CLIP_STATE` `playing`; subsequent transitions/position arrive reactively (with the poll as a reconciliation fallback). With a `cmdId` the command is acknowledged `ACK accepted` then `ACK executed` (sent after the `CLIP_STATE` broadcast), or `NACK {cmdId, error}` on failure (instead of `ERROR`; the `CLIP_STATE` `error` broadcast is unchanged). Without a `cmdId`: no ACK/NACK, failures send `ERROR`. |
| `CLIP_PAUSE` | `mixerInput: string` | Pause playback (`control pause`). Broadcasts `CLIP_STATE` `paused` and stops the reconciliation poll. With a `cmdId` the command is acknowledged `ACK accepted` then `ACK executed` (sent after the `CLIP_STATE` broadcast), or `NACK {cmdId, error}` on failure (instead of `ERROR`; the `CLIP_STATE` `error` broadcast is unchanged). Without a `cmdId`: no ACK/NACK, failures send `ERROR`. |
| `CLIP_STOP` | `mixerInput: string` | Stop playback (`control stop`). Broadcasts `CLIP_STATE` `stopped`, stops the reconciliation poll, and clears the persisted cue. With a `cmdId` the command is acknowledged `ACK accepted` then `ACK executed` (sent after the `CLIP_STATE` broadcast), or `NACK {cmdId, error}` on failure (instead of `ERROR`; the `CLIP_STATE` `error` broadcast is unchanged). Without a `cmdId`: no ACK/NACK, failures send `ERROR`. |
| `CLIP_SEEK` | `mixerInput: string`, `positionMs: number` | Seek within the clip (`seek position_ms`); `positionMs` is a non-negative integer (0 … 24 h). Broadcasts the resulting `CLIP_STATE`. With a `cmdId` the command is acknowledged `ACK accepted` then `ACK executed` (sent after the `CLIP_STATE` broadcast), or `NACK {cmdId, error}` on failure (instead of `ERROR`; the `CLIP_STATE` `error` broadcast is unchanged). Without a `cmdId`: no ACK/NACK, failures send `ERROR`. |
| `RETURN_SET` | `mixerInput: string`, `mode: 'program' \| 'program-minus'` | Crew switch a guest's synced return mode (epic #208, issue #301). Shares `applyReturnMode` with the crew REST route and the guest token route: persist + apply the send matrix live + broadcast `RETURN_STATE`. `NACK`/`ERROR` when the input has no return feed, the mode is invalid, or the production is not active. |
| `KEEP_ALIVE` | — | Client activity / liveness signal (issue #290). Resets the production's idle timer and cancels any pending idle warning; when a warning was outstanding this broadcasts `IDLE_WARNING_CLEARED`. Needs no production doc, so it is handled before the doc fetch the other commands require. |

`VideoEffect` (the `effect` field of `SET_EFFECT`) is itself a discriminated union on
its own `type`: `none`, `chroma_key`, `pixelate`, `blur`, `duotone`, `vignette`, `vhs`,
`old_film`, `edge_glow`, `crt`, `halftone`, `thermal`, `night_vision`, `posterize`,
`underwater`, `color_correct`. See `SET_EFFECT` in `src/ws/controller.ts` for the
per-effect parameters.

## Outbound messages (server → client)

Outbound frames are JSON objects, each with a `type` discriminator. Most are sent via
`broadcast(productionId, ...)` to every client subscribed to the production; a few
(`ERROR`, `MACRO_ERROR`) are sent only to the originating socket, except for activation
warnings (see `ERROR` below). The following types
are emitted from `src/ws/controller.ts` and `src/services/meter-relay.ts`:

| `type` | Fields | Emitted when |
|---|---|---|
| `TALLY` | `pgm: string \| null`, `pvw: string \| null`, `pgmBg: string \| null`, `pgmPip: number \| null`, `pvwPip: number \| null`, `program: string[]`, `preview: string[]`, `contributions: Array<{ source: string; role: 'main' \| 'pip-bg' \| 'pip-inset' \| 'dsk' \| 'graphic' }>`, `transitionType?: string`, `durationMs?: number` | Tally (PGM/PVW) changes; also sent on connect, and to sockets that stayed open when the production is activated again |
| `PIP_STATE` | `pgmPip: number \| null`, `pvwPip: number \| null`, `pips: PipConfig[]` | PiP program/preview/config changes; also sent on connect, and to sockets that stayed open when the production is activated again |
| `FTB_STATE` | `active: boolean`, `durationMs?: number` | Fade-to-black state after every `FTB` command (`durationMs` is the fade sent); also sent on connect, watchers included, from Strom's `ftb_active` when the production has a vision mixer |
| `ON_AIR` | `value: boolean` | Production goes on/off air (`GO_LIVE` / `CUT_STREAM`) |
| `OVL_STATE` | `alpha: number` | Overlay alpha changes; also sent on connect |
| `GRAPHIC` | `overlayId: string`, `active: boolean` | A graphics overlay is shown/hidden |
| `DSK_STATE` | `layer: number`, `visible: boolean` | A DSK layer toggles; also replayed on connect |
| `MACRO_EXECUTED` | `macroId: string` | A macro completed successfully |
| `MACRO_ERROR` | `macroId: string`, `failedActionIndex: number`, `error: string` | A macro action failed (sent to originating socket) |
| `AUDIO_STATE` | `elementId: string`, `property: 'volume' \| 'mute'`, `value: unknown` | A channel/main fader or mute changes; also replayed on connect; also broadcast for each audio-follow-video channel whose routing is switched at a cut (`property: 'mute'`, `value` = !routed, where routed means `chN_to_main` or any `chN_to_grpG` is open, as reported by Strom) |
| `AUDIO_PROC_STATE` | `elementId: 'chN' \| 'main'`, `stage: 'gain' \| 'hpf' \| 'gate' \| 'comp' \| 'eq' \| 'limiter'`, `params: {...}`, `applied?: true` | An audio processing stage changes (issue #527, OL-25). Broadcast optimistically on `AUDIO_PROC_SET`, then re-broadcast with `applied: true` once the debounced write reaches Strom. Replayed on connect for every stage that differs from default (params completed with the Strom defaults); the main limiter is on by default and is always replayed, so a production that never set any processing replays only that. |
| `AFV_STATE` | `mixerInput: string`, `enabled: boolean` | AFV toggled for an input; also replayed on connect |
| `AFV_RAMP_STATE` | `rampUpMs: number`, `rampDownMs: number` | AFV ramp times change; also sent on connect |
| `PFL_STATE` | `elementId: string`, `enabled: boolean` | PFL state changes; also replayed on connect |
| `AFL_STATE` | `elementId: string`, `enabled: boolean` | AFL state changes; also replayed on connect |
| `AUX_SEND_STATE` | `elementId: string`, `auxBus: number`, `level: number`, `enabled: boolean`, `pre?: boolean` | A per-channel aux send changes; also replayed on connect |
| `AUX_MASTER_STATE` | `auxBus: number`, `volume: number`, `muted: boolean` | An aux master changes; also replayed on connect |
| `GRP_SEND_STATE` | `elementId: string`, `grpBus: number`, `level: number`, `enabled: boolean` | A per-channel group send changes; also replayed on connect |
| `GRP_MASTER_STATE` | `grpBus: number`, `volume: number`, `muted: boolean` | A group master changes; also replayed on connect |
| `GRP_STATE_RESET` | — | Sent on connect when no group-send assignments exist, so clients clear stale state |
| `MONITOR_STATE` | `volume: number`, `muted: boolean` | Monitor bus changes; also replayed on connect |
| `SOURCE_OFFSET_STATE` | `mixerInput: string`, `offsetMs: number` | A per-source video offset changes; also replayed on connect |
| `SOURCE_AUDIO_OFFSET_STATE` | `mixerInput: string`, `offsetMs: number` | A per-source audio offset changes; also replayed on connect |
| `FX_STATE` | `fxAvailable: boolean`, `inputEffects: VideoEffect[]`, `masterEffect: VideoEffect` | Video-effect state changes; also sent on connect |
| `HTML_SOURCE_STATE` | `sourceId: string`, `params: Record<string,string>`, `effectiveUrl: string`, `updatedAt: string` | An HTML source's forwarded params changed (after a successful `HTML_SOURCE_EVENT`); also replayed on connect. In-memory only — resets on server restart. |
| `SOURCE_INGEST_STATE` | `sourceId: string`, `state: 'connected' \| 'stalled' \| 'disconnected'`, `changedAt: string` | A WHIP source's observed live-ingest state changed (issues #439, #440). Driven by Strom's WHIP session events (`src/services/whip-ingest-relay.ts`): `connected` on `WhipSessionStarted` or when a stalled slot resumes, `stalled` while Strom's block health reports a `whip_medium` cause for the session's slot, `disconnected` on `WhipSessionEnded` for any reason (client DELETE, ICE failure, idle reaper, displacement, flow stop) or a `FlowStopped`. The WHIP proxy's offer (`connected`) and DELETE (`disconnected`) are kept as a fast-path. With several sessions on one source, any non-stalled session reads `connected`. Broadcast only on a real change; `changedAt` is the last transition. The current state for each assigned source is also replayed on connect. Also exposed read-only as the `liveIngest` field on source REST responses (separate from the client-writable `status`). In-memory only — resets on server restart; events sent while the Strom socket is down are lost. |
| `CLIP_STATE` | `mixerInput: string`, `state: 'idle' \| 'cued' \| 'playing' \| 'paused' \| 'stopped' \| 'completed' \| 'error'`, `clipId?: string`, `positionMs?: number`, `durationMs?: number`, `error?: string` | A clip transitions on `mixerInput` (cue/play/pause/stop/seek), reaches end-of-media (`completed`), or a clip operation fails (`error`); also sent on connect for each clip source |
| `METER_DATA` | `elementId: string`, `peak`, `rms`, `decay?: number[]` | Audio meter tick (relayed from Strom); `elementId` is `main`, `monitor`, `ch{N}`, `aux{N}`, or `grp{N}`. `decay` (optional) is Strom's peak hold in dB, one value per channel in the same order as `peak`/`rms`; it is left out when Strom does not send it |
| `LOUDNESS_DATA` | `elementId: 'main'`, `momentary`, `shortterm`, `integrated`, `loudness_range`, `true_peak` | EBU R128 loudness tick (relayed from Strom) |
| `IDLE_WARNING` | `productionId: string`, `remainingSec: number`, `deadlineMs: number` | The idle watchdog (`src/services/idle-watchdog.ts`) crossed the warning threshold (T-minus `IDLE_WARNING_LEAD_SEC`, default 60s) before an idle auto-deactivation (issue #290). `remainingSec` is the integer countdown to the deadline; `deadlineMs` is the absolute epoch-ms deadline. Emitted once per idle cycle. |
| `IDLE_WARNING_CLEARED` | `productionId: string` | A pending idle warning was cancelled because activity reset the idle timer (a subscriber joined or a `KEEP_ALIVE` was received). |
| `PRODUCTION_DEACTIVATED` | `endedReason: 'deactivated' \| 'idle' \| 'flow-error'`, `error?: string` | The production is being stopped, before its doc is written (a `PRODUCTION_STATUS` with the new status follows). `endedReason` says why: an explicit `POST /productions/{id}/deactivate` (`deactivated`), the idle watchdog (`idle`), or its Strom flow stopping on its own while it was `active` (`flow-error`, issue #697: a pipeline error, detected from Strom's `FlowStopped`/`FlowStateChanged` events or a flow-list poll every 5 s). `error` is sent only with `flow-error`: the last Strom `PipelineError` text for the flow (secrets scrubbed, at most 500 characters) or "Media pipeline stopped unexpectedly"; it is also stored as `endedError` on the production. A production that was still `activating` ends `inactive`, but the frame still carries the trigger. Clients must ignore unknown `endedReason` values. |
| `PRODUCTION_STATUS` | `productionId: string`, `status: 'inactive' \| 'activating' \| 'active' \| 'ended'`, `outputs: Array<{ id: string; status: 'healthy' \| 'degraded' \| 'down' \| 'unknown' }>`, `outputErrors: OutputError[]`, `ts: string` | The production lifecycle and per-output health ([`docs/specs/production-lifecycle-health.md`](specs/production-lifecycle-health.md) §3, [`docs/specs/output-failure-reporting.md`](specs/output-failure-reporting.md) §3.4). Broadcast on every status transition (activating, active, ended/inactive after a stop) and when an output part reports its **first** Strom pipeline error in this activation (issue #701) or Strom marks it **stopped** by a contained failure (issue #704) — a repeated error from the same part is **not** broadcast (it updates `lastAt`/`count`/`error`, visible on REST and in the next frame). Also sent once to each connecting socket in the connect-time snapshot. `outputs` has one entry per assigned output: `degraded` when the running production has an `outputErrors` entry for it (program feed or any input feed), else the flow-level `healthy`/`down`/`unknown`. `outputErrors` is always present, `[]` when none (and after every stop): one entry per output part (`outputId`, `mixerInput`) — an output, the program recording, one input recording or one TAMS flow — with the fields of the `OutputError` schema in `docs/openapi.yaml` (`outputId`, `outputType`, `outputName`, `mixerInput` (stored, `null` = program), `sourceId`, `sourceName`, `state: 'error' \| 'stopped'` (`stopped` = Strom contained the failure: a `PipelineWarning` with `contained`, Eyevinn/strom#1527; the part stays off until restart and the entry stays `stopped` for the activation; treat unknown values as `error`), `firstAt`, `lastAt`, `count`, `error` (secrets removed, at most 500 characters)). The production keeps running; entries are cleared only by a stop or the next activation. An ordinary `PipelineWarning` (no `contained`) never creates an entry. |
| `RETURN_STATE` | `mixerInput: string`, `mode: 'program' \| 'program-minus'` | A per-guest return feed's mix-minus mode changed on `mixerInput` (crew via `PUT .../returns/{mixerInput}/mode`, the `RETURN_SET` WS command, or the guest via `PUT /api/v1/guests/{inviteId}/session/return`). `program-minus` closes that guest's own send; `program` opens it (epic #208, issue #300). Also emitted once per configured return during the connect-time snapshot. |
| `GUEST_STATE` | `guestId: string`, `mixerInput: string`, `state: 'invited' \| 'joined' \| 'previewing' \| 'on-air' \| 'left' \| 'error'`, `label?`, `intercomLine?` | A guest's lifecycle state changed (epic #208, issue #301). Broadcast on the persisted join/leave/kick transitions, as `left` (no `label`) when an invite is revoked (issue #561; one per live session of the invite, or one keyed by the invite id carrying the pinned `mixerInput` when nobody had joined), and emitted once per live guest in the connect-time snapshot. `previewing`/`on-air` are **derived** from the live vision-mixer contribution set (#209); a guest composited only as a PiP *inset* reads `joined` until the PiP-inset tally gap #209 raises is closed. |
| `GUEST_HEALTH` | `mixerInput: string`, `blockId: string`, `status: 'ok' \| 'failed'`, `detail?: string`, `causes?: object[]` | Strom's block health scan (Eyevinn/strom#786) reported a guest seat's input block (`b-input-<pad>-<suffix>`) stopped passing data (`failed`) or resumed (`ok`), while the pipeline stays PLAYING. `mixerInput` is the guest seat. `detail` is Strom's human-readable text, sent only while failed. `causes` is Strom's list of structured causes (e.g. `{ kind: 'whip_medium', slot, medium, fault }`), passed through unchanged while failed when Strom sends them. Strom re-sends a failed event when `causes` changes, so a seat can get consecutive `failed` messages. Relayed through the meter relay, so live changes reach clients only while a controller socket (operator or watcher) is connected; the relay re-reads `block_health` each time its Strom socket opens, so a change during a reconnect is not lost. Also emitted once per guest seat in the connect-time snapshot and after reactivation, from the flow's `block_health` (a seat Strom does not list reads `ok`). |
| `RECORDING_STATE` | `program: boolean`, `inputs: Array<{ mixerInput: string; sourceId: string; sourceName: string }>` | What the running activation records (OL-32, [`docs/specs/iso-input-recording.md`](specs/iso-input-recording.md) §2.8). `program` is true when program is recorded; `inputs` lists the inputs recorded to their own files (`ProductionDoc.inputRecordings`), keyed by the **stored** `mixerInput`, never the compacted Strom pad. Broadcast when the production goes active (after the activation-warning `ERROR` frames), sent to each client that connects while it is active, and broadcast once with `program: false, inputs: []` on deactivate (explicit or idle), before `PRODUCTION_DEACTIVATED`. A `record` change applies from the next activation, so this does not change while live. |
| `MULTIVIEW_GRID` | `grid: MultiviewGrid \| null` | The multiview tile grid of the running activation (OL-121, [`docs/specs/multiviewer-tile-layout.md`](specs/multiviewer-tile-layout.md) §2.3): `{ layout: 'standard' \| 'large', rows, cols, inputs, pips, order: 'inputs-then-pips', tiles }`, where `tiles[r * cols + c]` is `{ kind: 'input', mixerInput: string \| null }` (the **stored** `mixerInput`; `null` = a tile with no assignment) or `{ kind: 'pip', pip: number }`. Same value as `multiviewGrid` on `GET /api/v1/productions/:id` (schema `MultiviewGrid` in `docs/openapi.yaml`). Broadcast once when the production goes active (after `RECORDING_STATE`, once Strom answered the grid read); broadcast when a later connect-time re-read first finds it; sent to each client that connects while the production is active (after `RECORDING_STATE`, `null` when unknown); broadcast with `grid: null` on every stop path (explicit deactivate, idle, flow error), before `PRODUCTION_DEACTIVATED`. Watch-only sockets receive it too. `null` means no grid (older Strom, or a grid that does not match the built flow): place buttons without it. Clients must tolerate it never arriving (older open-live). |
| `RECORDING_UPLOAD` | `productionId: string`, `state: 'uploading' \| 'finished'`, `activationId: string`, `startedAt: string`, `total: number`, `uploaded: number`, `failed: number`, `lastRecordingUpload?` | The background upload of an ended activation's recordings (OL-96, issue #690, [`docs/specs/vod-recording-minio.md`](specs/vod-recording-minio.md) "Background upload"). Broadcast once when the upload starts (`uploading`) and once when it ends (`finished`, with the stored `lastRecordingUpload`). Counts are files. Not part of the connect-time snapshot: read `recordingUpload` on `GET /api/v1/productions/:id` instead. |
| `ERROR` | `error: string` | An inbound frame was invalid or an operation failed (sent to originating socket). Also carries each activation warning (`ProductionDoc.activationWarnings`, e.g. a recording with no sound): broadcast when the production goes active, and sent to each client that connects while it is active. Not a response to any command. |

`pgmBg` is the mixer input a PiP on program is composited over. It is `null` unless
`pgmPip` is set — the same PiP-slot index that `TALLY` now carries directly (and that
`PIP_STATE.pgmPip` also reports) — so the two fields together distinguish an empty program
(`pgmPip` null) from a PiP over a known input (both set) from a PiP over nothing
(`pgmPip` set, `pgmBg` null). It is not tracked across the `MACRO_EXEC` cut,
transition, and take paths, which leave it holding the value from before the macro.

`pgmPip` / `pvwPip` are the PiP-slot indices currently on program / preview, with the
same meaning as the identically-named `PIP_STATE` fields (`null` when no PiP is on that
bus). `program` and `preview` are the sets of mixer-input pads contributing to each bus,
and `contributions` is the richer per-source breakdown — one `{ source, role }` entry per
contributing source, where `role` is `main` (the primary PGM/PVW input), `pip-bg` (the real
input behind a PiP), `pip-inset` (a source inside a PiP zone), `dsk` (a visible keyer layer,
surfaced as `dsk:<layer>`), or `graphic` (an active overlay, surfaced as `gfx:<overlayId>`).
These contribution fields have been part of the `TALLY` payload since the automation-control
contract landed (#209); `pgmPip` / `pvwPip` were added in #482.

### Connect-time snapshot

On connect (and when a production is active), the server pushes a snapshot of current
state to the new socket before any further broadcasts: `TALLY`, `OVL_STATE` (if set),
`PIP_STATE`, any `DSK_STATE` layers, per-channel and master `AUDIO_STATE` /
`AUX_MASTER_STATE` / `GRP_MASTER_STATE` / `MONITOR_STATE`, `AUX_SEND_STATE`,
`GRP_SEND_STATE` (or `GRP_STATE_RESET`), `AUDIO_PROC_STATE` (one per processing
stage that differs from default — issue #527), `AFV_STATE`, `PFL_STATE` / `AFL_STATE`,
`SOURCE_OFFSET_STATE` / `SOURCE_AUDIO_OFFSET_STATE`, `AFV_RAMP_STATE`, `FX_STATE`,
`HTML_SOURCE_STATE` (per HTML source with forwarded params), `CLIP_STATE` (one per
clip source — a `mixerInput` present in `clipPlayerBlockIds`), `GUEST_STATE` (one per
live guest session, `left` excluded), `RETURN_STATE` (one per configured return
feed — epic #208, issue #301) and `GUEST_HEALTH` (one per guest seat, when Strom
answered the flow fetch). One `PRODUCTION_STATUS` (right after `TALLY`) carries the
current status, per-output health and `outputErrors` — so a client that connects after
an output, recording or TAMS capture reported an error sees the same entries and
`degraded` statuses as REST (issue #701). While the production is active, the activation-warning
`ERROR` frames, `RECORDING_STATE` (OL-32) and `MULTIVIEW_GRID` (OL-121) follow.
This lets a freshly-connected client rebuild the full control state without sending
any inbound messages. See the connect handler in `src/ws/controller.ts` for the exact
ordering.

The `CLIP_STATE` snapshot prefers the in-memory clip-state registry
(`src/services/clip-state.service.ts`), which is authoritative for the states Strom
cannot itself report (`cued`, `completed`, `error`). If the registry has no entry for
an input (cold start after a server restart), the server restores it in this order:
first a **persisted cue** (`ProductionDoc.clipCues`, issue #307 / OQ3) — re-cueing Strom
to the cue point and surfacing `cued`, never `playing`; otherwise Strom's live
`player.getState` (mapping `playing`/`paused`/`stopped`).

## Clip / story playback

Clip playback drives a Strom `builtin.media_player` block that is injected per clip
source at activation and recorded on the production document as
`clipPlayerBlockIds[mixerInput] → blockId`. The WebSocket `CLIP_*` commands above and
the equivalent REST endpoints (`/api/v1/productions/:id/clips/:mixerInput/{cue,play,stop}`,
`GET .../state`) share the same control logic in `src/lib/clip-control.ts`, so both
surfaces observe and mutate the same player and registry. See
`docs/specs/clip-story-playback.md` for the authoritative contract.

### Completion detection and timing envelope

Strom's media player **pushes** player-state transitions (`MediaPlayerStateChanged`) and
playhead position (`MediaPlayerPosition`) over its flow WebSocket. `open-live` subscribes
to those events in a reactive clip-relay (`src/services/clip-relay.ts`, one WS per
production, modelled on the meter relay) and emits `CLIP_STATE` — including position while
playing — **reactively** (issue #307 / OQ2). End-of-media (`completed`) and live position
therefore reach clients as soon as Strom pushes them, with no polling latency, and a clip
paused/stopped directly through Strom (or by an automation system) is reflected too.

The `player.getState` poll (`CLIP_STATE_POLL_MS`, config `clipStatePollMs`, default
`250` ms) is retained **only as a reconciliation fallback** for the brief window when the
push channel is unavailable (relay reconnecting). It is resilient to a transient tick
error — a single failure is logged and the poll keeps running, so a clip is never stranded
as `playing`. It self-stops once it has reconciled a `playing` clip to `completed`, or once
the clip is no longer locally `playing`. The poll timer is production-scoped and torn down
on stop/pause, on deactivate, and when a new cue supersedes it.

Consequently the **completion latency** in the normal (push) path is bounded by the WS
push round-trip; in the degraded fallback path it is bounded by one poll interval
(**≤ `CLIP_STATE_POLL_MS`, default 250 ms**) plus a single `player.getState` round-trip.
Empirical measurement of the tail latency requires a live Strom instance and is not
asserted here.

### Media reachability, cue readiness, and the stall watchdog (issue #351)

Strom's `setPlaylist`/`goto` accept a clip load optimistically — the actual fetch happens
asynchronously inside its pipeline — and `player.getState` reports a ready/`playing` state
regardless of whether the file ever actually loaded. Left unchecked, this meant an
unfetchable clip URL (e.g. an HTTP 403) surfaced no error at all: `CLIP_CUE` reported
`cued`, and a subsequent `CLIP_PLAY` reported `playing` at `0:00 / 0:00` forever. Three
checks close this gap, all implemented in the shared `src/lib/clip-control.ts` /
`src/ws/controller.ts` control path so both the WS and REST surfaces get them:

1. **Preflight (cue time).** Before `setPlaylist`, `cueClip` issues a `HEAD` request (falling
   back to a ranged `GET` for origins that reject `HEAD`) against the clip's resolved URL —
   the `url` reference as-is, or the `s3` reference's presigned GET URL — reusing the
   `httpUrlOnly` SSRF validation already applied when the reference was parsed. A non-2xx
   response or network failure fails the cue with `CLIP_STATE { state: 'error', error: 'Clip
   URL returned HTTP <status>' }` (or `'Clip URL could not be reached: <reason>'`) and
   `setPlaylist`/`goto` are never called. Timeout: `CLIP_PREFLIGHT_TIMEOUT_MS` (config
   `clipPreflightTimeoutMs`, default `5000` ms).
2. **Cue readiness (post-cue).** After `setPlaylist`/`goto`, `cueClip` polls
   `player.getState` until Strom reports a non-zero `duration_ms` — the only reliable
   "media actually loaded" signal — before reporting `cued`. If no duration arrives within
   `CLIP_CUE_READY_TIMEOUT_MS` (config `clipCueReadyTimeoutMs`, default `5000` ms), the cue
   fails with `CLIP_STATE { state: 'error', error: 'Clip media could not be loaded' }`.
3. **Stall watchdog (while playing).** The existing completion-poll timer (see above) also
   tracks the last-seen `position_ms` for a `playing` clip. If the position hasn't advanced
   for `CLIP_STALL_TIMEOUT_MS` (config `clipStallTimeoutMs`, default `5000` ms), the clip is
   moved to `CLIP_STATE { state: 'error', error: 'Clip playback stalled — position has not
   advanced' }` instead of being left `playing` indefinitely. Both the WS `CLIP_PLAY` handler
   and the REST `POST .../play` endpoint start this poll on a successful play.

The preflight can last as long as its timeout, and the slot may be put on air meanwhile, so an
operator cue checks again after it. One that finds the slot playing ends without touching the
player: the sender gets the refusal (`NACK`, or `ERROR` without a `cmdId`; 409 over REST) and the
slot's `CLIP_STATE` is left as it was.

4. **Pipeline-error mapping (while playing, issue #360).** The clip relay
   (`src/services/clip-relay.ts`) subscribes to Strom's `PipelineError` event on the flow
   WebSocket it already holds. When the failing element's `source` resolves to a clip player
   block id — the block id itself or a pad-qualified form such as
   `b-clip-<n>-<suffix>:appsrc_video` / `:queue_video` — the owning clip is moved to
   `CLIP_STATE { state: 'error', error: <GStreamer message> }`. This covers a decode branch
   that dies after the media loaded (e.g. an appsink/appsrc negotiation failure), which the
   `media_player` block does not reflect: it can keep reporting `playing` while no picture
   reaches the mixer. Because `error` is a controller-owned state the relay never downgrades,
   a subsequent raw `playing` push can no longer resurrect a dead branch — recovery requires
   an explicit re-cue.

   Note: the field names (`source`, `error`) follow issue #360; the Strom companion change
   that emits `StromEvent::PipelineError` was not yet merged when this consumer landed, so an
   unrecognised `source` is simply ignored. The three checks above still fully cover the
   reachability/never-loaded class of failure reported in issue #351.
