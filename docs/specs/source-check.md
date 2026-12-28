# Spec: On-demand source check (picture, audio tracks) for a source that is not live

**Issue**: Eyevinn/open-live#737 (OL-120 step 2 spec; classification: cross-service, needs-spec)
**Part of**: Eyevinn/open-live#734 (OL-120). Step 1 (remember the tracks) is Eyevinn/open-live#736, merged as #741.
**Decision record**: ADR-019 (`docs/decisions/ADR-019-source-check-short-lived-strom-flow.md`)
**Implementation**: Eyevinn/open-live#738 (backend). **UI consumer**: Eyevinn/open-live-studio#323.
**Strom changes**: none. The check uses Strom APIs that exist today (checked against
Eyevinn/strom `main` @ `47cd814b`, v0.9.0; see §2.4). No Strom issue is filed.
**Status**: Proposed.

---

## 1. Problem Statement

An operator wants to know, before starting a production, whether a camera is sending a picture
and which audio tracks it carries. Today:

- `GET /api/v1/sources/:id/audio-streams` reads the tracks only from a running production flow
  (ADR-006 Decision 3, `src/services/audio-stream-discovery.ts`). Since #736 the last live answer
  is saved and returned as `saved` when the source is not live, but a source that has never been
  live has nothing saved.
- Nothing tells the operator that a camera is off, unreachable or not yet connected until a
  production is started.

This spec adds **one synchronous check endpoint** that opens the source for a few seconds in a
short-lived Strom flow, reads what arrives, deletes the flow and answers with one of five
results: `sending`, `waiting-for-connection`, `unreachable`, `unsupported-type`, `busy`.

Acceptance criteria carried from #734/#737 and where this spec meets them:

| Criterion | Where |
|---|---|
| A sending camera gives picture size, frame rate and all audio tracks within 15 s | §2.2, §2.5 timing |
| A camera that is off says so within 15 s, nothing left running | §2.5, §2.7 cleanup |
| A live source says busy, the production is not affected | §2.6 busy |
| Starting a production right after a check works | §2.6 rule 4, §2.7 |
| Strom CPU/GPU load and GPU memory back to baseline 30 s after a check | §2.7, §7 verification |
| Only saved sources, same address limits as activation | §2.3 |
| Which types first: SRT MPEG-TS caller and listener | §2.8 |
| Whether a successful check writes the step-1 saved list | §3 (yes) |

---

## 2. API Design

### 2.1 Endpoint

```
POST /api/v1/sources/:id/check
```

- No request body (an empty body or `{}` is accepted; any other field is ignored). The check
  always uses the **stored** source document; a caller cannot pass an address.
- **Synchronous.** The response is sent after the check has finished and its Strom flow has been
  deleted (or the delete has been handed to the retry sweep, §2.7). The whole request takes at
  most **15 s** (§2.5). An async start + poll API was rejected (ADR-019, Alternatives): the
  check is bounded and short, a poll API needs a result store and an expiry, and Studio shows a
  spinner for the duration either way.
- **Auth**: the same shared API key guard as every `/api/v1` route (`src/server.ts` `onRequest`
  hook). Not added to `AUTH_EXEMPT_PATHS`, not guest-token authed.
- **Rate limit**: per-route `{ config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }` on
  top of the global 200/min (same mechanism as `src/routes/whep-proxy.ts:40`). The concurrency
  cap (§2.6) is the real resource guard; the rate limit stops a loop from hammering Strom.
- **Not gated by the production-hours balance** (`src/services/production-gate.ts`): a check
  starts no production, lasts ≤ 15 s and is capped per instance (§2.6). It is not metered as
  GPU usage (`gpu-usage.ts` accrues per active production only).

### 2.2 Response: `200 SourceCheckResult`

Every check outcome is a `200` with a `result` discriminator. HTTP errors are kept for "the
request could not be served" (§2.2.6).

Common fields on every result:

| Field | Type | Meaning |
|---|---|---|
| `sourceId` | string | The checked source |
| `result` | `sending` \| `waiting-for-connection` \| `unreachable` \| `unsupported-type` \| `busy` | Outcome |
| `checkedAt` | string (ISO 8601) | When the check finished |
| `durationMs` | integer | Wall time of the check, request receipt to response |

#### 2.2.1 `sending`

The source delivered at least one decodable elementary stream.

```json
{
  "sourceId": "src-cam1",
  "result": "sending",
  "checkedAt": "2027-01-10T09:12:03.512Z",
  "durationMs": 4180,
  "mode": "caller",
  "video": { "width": 1920, "height": 1080, "framerate": "50/1", "interlaced": false },
  "audioStreams": [
    { "index": 0, "channels": 2 },
    { "index": 1, "channels": 2 },
    { "index": 2, "channels": 1 }
  ],
  "cleanup": "done"
}
```

| Field | Type | Meaning |
|---|---|---|
| `mode` | `caller` \| `listener` \| `rendezvous` \| `relay` | How Strom reached the source: `caller` = Strom dialled the camera, `listener` = the camera dialled Strom, `relay` = both dialled the SRT relay (`srt+relay://`) |
| `video` | object \| null | First decoded video stream; `null` = the feed has no video stream (audio only) |
| `video.width`, `video.height` | integer | From the decoded caps |
| `video.framerate` | string \| null | GStreamer fraction as written in the caps (`"50/1"`, `"30000/1001"`); `null` when the caps say `0/1` (variable) or do not state it |
| `video.interlaced` | boolean | `true` when the caps' `interlace-mode` is `interleaved` or `mixed`; `false` otherwise (absent = progressive) |
| `audioStreams` | `DiscoveredAudioStream[]` | Same type and numbering as `GET .../audio-streams` (`index` = the `audioStreamIndex` that selects it, `channels` when known). Empty array = no audio stream |
| `cleanup` | `done` \| `pending` | `pending` = the Strom delete did not confirm within its budget and the retry sweep owns the flow (§2.7). Studio ignores it; it is for tests and logs |

Codec and language are **not** reported (decoded caps carry neither; ADR-006 addendum). A
follow-up may read the encoded caps of the single `tsdemux` in the check flow; not in this scope.

#### 2.2.2 `waiting-for-connection`

The source is one that connects **to us** (`listener`, or `relay`), Strom was ready to receive,
and nothing connected within the observation window.

```json
{ "sourceId": "src-cam2", "result": "waiting-for-connection", "checkedAt": "…", "durationMs": 10230,
  "mode": "listener", "cleanup": "done" }
```

The dial-in address the camera must use is already on the source (`srtConnect` on
`GET /api/v1/sources/:id`, `src/lib/srt-connect.ts`); it is not repeated here.

#### 2.2.3 `unreachable`

```json
{ "sourceId": "src-cam3", "result": "unreachable", "checkedAt": "…", "durationMs": 10410,
  "mode": "caller", "reason": "no-connection", "cleanup": "done" }
```

| `reason` | When |
|---|---|
| `no-connection` | `caller`/`rendezvous`: no SRT data was received within the window (`srt-stats` `connected` is `false`). Covers camera off, wrong host/port, firewall, wrong passphrase, and also a peer that completed the SRT handshake but sent no packets — the receiver cannot tell these apart (see "What `connected` means" below) |
| `no-media` | SRT data was received (any mode, `srt-stats` `connected` is `true`) but no elementary stream was decoded within the window: TS bytes arrived and nothing decoded (empty/unsupported TS, codec Strom cannot decode) |
| `flow-failed` | Strom refused to start the check flow, or the flow stopped by itself during the window. `detail` carries Strom's error text (passphrases scrubbed by value, as in `production-secrets.ts`) |
| `strom-cannot-receive` | Strom reports it cannot receive this address: listener mode unsupported (`srt-listener-unsupported`), rendezvous unsupported, relay not configured / unknown (`srt-relay-not-configured`, `srt-relay-unknown`). `detail` is that code from `resolveSrtConnect()`. Decided **before** creating a flow |
| `address-not-allowed` | The stored address fails `srtUrl()` today (e.g. the private-host rules got stricter since it was saved, §2.3). No flow is created |
| `passphrase-unreadable` | `decryptAddressPassphrase` throws on the stored passphrase (repo-patterns, "`decryptAddressPassphrase` throws…"). No flow is created |

`detail` (string, optional) is present only for `flow-failed` and `strom-cannot-receive`.

For `listener`/`relay`, "no SRT data received" is `waiting-for-connection`, never `unreachable`.

**What `connected` means.** Strom's `srt-stats` `connected` is a data-activity flag, not a
handshake flag: `backend/src/gst/pipeline/srt.rs` `caller_is_active()` returns
`packets_sent > 0 || packets_received > 0 || bytes > 0`, and its test
`caller_is_active_counts_only_real_activity` checks that link metrics alone (rtt, bandwidth) do
**not** count. So `connected: true` means "SRT data has been received", nothing less. A
"handshake done, no data yet" state is **not available from Strom today**, and the check does not
try to report it. Consequences, all intended:

- A caller/rendezvous peer that completes the handshake but sends nothing reads `connected: false`
  and is `unreachable` / `no-connection`, not `no-media`.
- A listener (or relay) source whose camera connected but sends nothing is
  `waiting-for-connection`, the same as a camera that never connected.
- `no-media` only ever means "TS bytes arrived and nothing decoded".
- **Relay**: Strom dials the relay as a caller, so an unreachable or misconfigured relay also
  ends as `waiting-for-connection` (no data from the relay looks the same as no camera behind
  it). Relay configuration problems that Strom reports up front are `strom-cannot-receive`.

#### 2.2.4 `unsupported-type`

```json
{ "sourceId": "src-guest", "result": "unsupported-type", "checkedAt": "…", "durationMs": 3,
  "streamType": "whip" }
```

Every `streamType` other than `srt` (§2.8). Answered without touching Strom.

#### 2.2.5 `busy`

```json
{ "sourceId": "src-cam1", "result": "busy", "checkedAt": "…", "durationMs": 12,
  "reason": "live", "productionId": "prod-abc" }
```

| `reason` | When | Extra fields |
|---|---|---|
| `live` | The source is assigned to a production whose status is `active` or `activating` | `productionId` (first match) |
| `address-in-use` | Another source with the same SRT target is in an `active`/`activating` production (§2.6 rule 2) | `productionId`, `otherSourceId` |
| `checking` | A check of this source is already running | — |
| `check-limit` | `SOURCE_CHECK_MAX_CONCURRENT` checks are already running on this instance | — |
| `production-starting` | A production using this source started while the check ran; the check was cut short and its flow deleted (§2.6 rule 4) | `productionId` |

For a live source the operator reads the live tracks with the existing
`GET /api/v1/sources/:id/audio-streams` (answers `available` while live). The check does **not**
read the production's flow: the live answer has its own endpoint and the check must not touch a
running production in any way.

#### 2.2.6 HTTP errors

| Status | Body | When |
|---|---|---|
| `404` | `{ error: 'Source not found', statusCode: 404 }` | No such source (only saved sources can be checked) |
| `429` | rate-limit body | Per-route limit (§2.1) |
| `503` | `{ error: 'Strom unavailable', statusCode: 503 }` | Strom did not answer the flow create/start (network error, timeout, 401/5xx without a flow-start error body). No flow is left behind: a create that timed out is handed to the sweep (§2.7) |
| `503` | `{ error: 'Source check could not start', statusCode: 503 }` | The pre-flow step (doc load, production read, capabilities) did not finish by `t0 + 2 s` (§2.5). No flow was created |

A `503` is not a fact about the source, so it is not saved as `lastCheck` (§3).

### 2.3 Which addresses can be checked

- Only a **saved** source (`GET` of the doc by `:id`). The check never takes an address from the
  request.
- The stored address is decrypted (`decryptAddressPassphrase`) and validated again with
  `srtUrl(address)` (the stored-value rules, `newValue: false`, exactly the rules a stored
  address is held to). Activation itself does not re-validate (`activateStromFlow` only decrypts,
  `src/lib/flow-generator.ts:518`); the check is stricter on purpose because it is an extra,
  on-demand way to make Strom dial out. When #246 (`TRUSTED_SRT_HOSTS`) is implemented, it lands
  in `srtUrl()` and the check gets it for free (repo-patterns, "The SSRF `TRUSTED_SRT_HOSTS`
  matcher…").
- `srt+relay://` addresses are accepted (Strom resolves the relay; `srtUrl()` already validates
  them). Strom's capability report decides `strom-cannot-receive` (§2.2.3).
- Listener ports: the check binds the port **stored on the source**. That port was allocated and
  made unique within this instance by the port reservation at write time
  (`docs/port-reservation.md`, `src/services/listener-ports.ts`); the check never picks a port,
  never asks Strom for one and does not call `assign`. No port-allocator interaction is needed.

### 2.4 How the check runs in Strom (Option A: a short-lived flow from existing APIs)

**Decision: Option A.** Strom (`main` @ `47cd814b`) has every primitive the check needs; there is
no probe/discover endpoint for an SRT address (`/api/discovery/*` is SAP/mDNS/NDI/device
discovery, `/api/flows/{id}/probes` are buffer-age probes on a running flow), and none is needed.
No Strom issue is filed (ADR-019, Alternatives, for why Option B was rejected).

Strom endpoints used (all already in `src/lib/strom.ts` except `srt-stats`, which gets a client
method):

| Call | Strom route (`backend/src/lib.rs`) | Used for |
|---|---|---|
| `POST /api/flows` | `api::flows::create_flow` | Create the ephemeral check flow |
| `POST /api/flows/{id}/start` | `api::flows::start_flow` | Start it; `400`/`500` with `details` = `flow-failed` |
| `GET /api/flows/{id}/pad-caps` | `api::flows::get_flow_pad_caps` | Decoded caps of the input's `decodebin` `src_N` pads; `404 "Flow not running"` once started = `flow-failed` |
| `GET /api/flows/{id}/srt-stats` | `api::flows::get_srt_stats` | `stats.connections["b-check-input:srtsrc"].connected` (= SRT data received, §2.2.3) to tell `no-connection` from `no-media` |
| `DELETE /api/flows/{id}` | `api::flows::delete_flow` | **Attempts** to stop the pipeline (to NULL, closing the SRT socket) and then removes the flow, answering `204`. Caveat: a failed `stop_flow` is only logged ("pipeline resources may leak") and the flow is still removed with `204` (`state/mod.rs` `delete_flow`). So `204` means "stop attempted and flow record removed", not "pipeline reached NULL" (§2.7) |
| `GET /api/flows` | `api::flows::list_flows` | Orphan sweep (§2.7) |

New client method in `src/lib/strom.ts`:
`flows.srtStats(id, timeoutMs?) => GET /api/flows/{id}/srt-stats` returning
`{ flow_id, stats: { connections: Record<string, { role, mode, connected: boolean, callers: unknown[] }> } }`
(Strom `types/src/api.rs` `SrtStatsResponse`). Only `connected` is read; the rest is typed loosely.

#### Check flow shape

The flow mirrors one SRT input of a production (`flow-generator.ts:1406-1416`) with its outputs
drained, so the stream numbering is identical to live discovery:

```json
{
  "id": "<randomUUID()>",
  "name": "source-check-<sourceId>",
  "properties": {
    "ephemeral": true,
    "description": "source-check:<ownerId>:<startedAtMs>:<sourceId>"
  },
  "blocks": [
    {
      "id": "b-check-input",
      "block_definition_id": "builtin.mpegtssrt_input",
      "name": "Source check input",
      "properties": { "srt_uri": "<decrypted stored address>", "latency": 125 },
      "position": { "x": 0, "y": 0 }
    }
  ],
  "elements": [
    { "id": "e-check-video-drain", "element_type": "fakesink", "properties": { "sync": false, "async": false }, "position": [300, 0] },
    { "id": "e-check-audio-drain", "element_type": "fakesink", "properties": { "sync": false, "async": false }, "position": [300, 60] }
  ],
  "links": [
    { "from": "b-check-input:video_out",   "to": "e-check-video-drain:sink" },
    { "from": "b-check-input:audio_out_0", "to": "e-check-audio-drain:sink" }
  ]
}
```

`latency` is a JSON **number**: `source.latency ?? 125`, exactly as `flow-generator.ts:1412`
writes it (`125` above is the default). Strom's `mpegtssrt_input` reads `latency` only as
`UInt`/`Int` and silently falls back to its own default for any other JSON type, so a string here
would be ignored without an error.

Why this shape:

- **Decode mode stays on** (block default `decode: true`). Width/height/framerate only exist in
  decoded caps (passthrough `tsdemux` pads carry `video/x-h264` without dimensions), and the
  `decodebin` pad numbering is what `audioStreamsFromPadCaps()` already parses and what
  `audioStreamIndex` selects (repo-patterns, "Strom's `pad-caps` is keyed by GStreamer element
  name…"). The check reuses `audioStreamsFromPadCaps(padCaps, 'b-check-input')` unchanged.
- **Default `num_audio_tracks` (1), no `map_audio_by_pid`.** Further audio streams are parked by
  the block (`mpegtssrt_input.rs` `link_to_output`) but still decoded and still reported by
  `pad-caps` on `b-check-input:decodebin` — exactly how a live production with an 8-track source
  and one selected track is discovered today.
- **Both outputs linked into `fakesink sync=false async=false`.** An unlinked external pad sends
  `not-linked` upstream and fails the flow (Strom `refusal.rs` doc comment); `async=false` keeps a
  drain that never gets a buffer from holding up preroll (same as the production's unselected-audio
  drains, `flow-generator.ts:1431-1442`).
- **SRT defaults** (`wait_for_connection: false`, `auto_reconnect: true`, `keep_listening: true`)
  are left as Strom sets them: a caller check keeps re-dialling during the window, so a camera
  that comes up mid-check is caught; a listener accepts the first caller.
- **`ephemeral: true`**: Strom never persists the flow (`state/mod.rs`), so a Strom restart cannot
  bring a check flow back.
- **`description`** tags the flow for the orphan sweep. `ownerId` is the port-reservation owner id
  (`deriveOwnerId()`, `src/services/port-reservation.ts:77`): stable per instance and different
  between instances on a shared Strom, so an instance only ever sweeps its own check flows.
  `sourceId` is last because it is the only part that may contain `:`.
- Productions are tagged `prod:<id>`; `reconcileProductionStatuses()` only matches that prefix, and
  flow-health only watches tracked production flows, so a check flow is invisible to both.

#### Video caps parsing

From the first `b-check-input:decodebin` `src_N` pad whose caps start with `video/` (decodebin
exposes video before audio): `width=(int)W`, `height=(int)H`, `framerate=(fraction)N/D`,
`interlace-mode=(string)M`. Regexes accept the value with or without the `(type)` prefix and the
`video/x-raw(memory:CUDAMemory)` feature form (GPU decode). A `video/` pad without `width`/`height`
counts as not yet negotiated. Helper: `videoFromPadCaps(padCaps, blockId)` in
`src/services/source-check.ts`, unit-tested with CPU and CUDA caps strings.

### 2.5 Timing (hard 15 s ceiling)

All times are from request receipt `t0`.

The ceiling is enforced by **absolute marks**, not by summing per-step budgets. Every awaited call
gets `timeoutMs = min(stepCap, mark − now)`, where `mark` is the step's absolute end below, so no
call can run past its mark however late it starts. A helper `remaining(mark) = mark − now()` is
the only way the route computes a timeout.

| Step | Step cap | Absolute mark (ends by) | On overrun |
|---|---|---|---|
| Pre-flow: load doc, register, read productions, decrypt, `srtUrl`, capabilities | — | `t0 + 2 s` | `503 { error: 'Source check could not start', statusCode: 503 }`; no flow exists yet, registry entry removed |
| …of which: Strom capabilities for `resolveSrtConnect` | 1 s | inside the pre-flow mark | `getStromCapabilities()` raced against `min(1 s, remaining)`: a warm cache answers at once; a **cold** read (which can wait up to `FIRST_WAIT_MS` = 3 s, `src/services/strom-capabilities.ts:77`) that has not answered counts as `state: 'unknown'` (every mode allowed, no relays known). Strom's own start error then decides (`flow-failed`) |
| `flows.create` | 3 s | `t0 + 5 s` | `503`; the flow id (generated at registration, §2.6) stays registered and goes to the pending-delete list (the flow may exist) |
| `flows.start` | 3 s | `t0 + 8 s` | `flow-failed` if Strom answered with an error; `503` if it did not answer; delete follows either way |
| Observe: poll `pad-caps` every 500 ms | 1 s per poll, clamped to `min(1 s, W − now)` | `W = min(flowStarted + SOURCE_CHECK_TIMEOUT_MS, t0 + 11.5 s)` | ends the window. No poll is started when `W − now < 100 ms`; a poll cut by the clamp counts as "no new caps" |
| Decide non-`sending` result: one `srt-stats` read | 1 s | `t0 + 12.5 s` | unreadable or timed out = treated as `connected: false` |
| `flows.delete` | 2.5 s | `t0 + 15 s` | respond with `cleanup: 'pending'`; retry list owns the flow (§2.7) |
| Persist `lastCheck` / `lastAudioStreams` (§3) | — | **after** the response | not awaited by the response; never delays or fails it |

Worst case, every call running to its clamp: the response leaves at `t0 + 15 s`. A late poll can no
longer push it past (a poll started at 11.4 s is clamped to 0.1 s). The DB writes of §3 are
started after the reply is sent, so their latency is outside the 15 s.

The activation-cancel path (§2.6 rule 4) ends the window early; it then goes straight to the
delete step with the same `t0 + 15 s` mark (and `cancelSourceChecks` has its own 5 s wait).

`SOURCE_CHECK_TIMEOUT_MS` defaults to **8000** (range 3000–11000). With the default, a camera that
is off answers in ≈ 8.5–10 s (flow start is typically < 1 s after `t0`, so `W` is about
`t0 + 9 s`). The `t0 + 11.5 s` cap on `W` only bites when the pre-flow, create or start steps were
slow or the configured window is large.

**Early exit (`sending`)**: the window ends as soon as at least one decoded stream (video or audio)
is negotiated on the `decodebin` **and** the set of negotiated `src_N` pads (and their caps) is
the same in two consecutive polls (≥ 500 ms apart). decodebin exposes all its pads together at
no-more-pads, so this settles within ~1 s of the first picture; the second poll guards against a
pad whose caps arrive a moment later. A sending camera typically answers in 2–5 s.

**Outcome mapping at the end of the window** (no early exit):

| Negotiated streams | `srt-stats` `connected` (= SRT data received) | Mode | Result |
|---|---|---|---|
| ≥ 1 | any | any | `sending` (with whatever was negotiated) |
| 0 | `true` | any | `unreachable` / `no-media` |
| 0 | `false` / unreadable | `listener`, `relay` | `waiting-for-connection` |
| 0 | `false` / unreadable | `caller`, `rendezvous` | `unreachable` / `no-connection` |
| `pad-caps` returned 404 after start | — | any | `unreachable` / `flow-failed` (`detail`: "the check flow stopped") |

### 2.6 Busy and concurrency (the check must never disturb a production)

An in-memory registry `SourceCheckRegistry` (`src/services/source-check.ts`) holds the running
checks: `Map<sourceId, { flowId, abort: AbortController, done: Promise<void> }>`. Open Live runs as
one process per instance (as the tally, PFL and clip state already assume), so in-memory is
enough.

Order of operations in the route, which makes the race with activation safe:

1. **Register first.** If the source already has an entry → `busy`/`checking`. If the registry
   holds `SOURCE_CHECK_MAX_CONCURRENT` entries → `busy`/`check-limit`. Otherwise insert the entry
   (synchronously, before any `await`). **The check flow's id is chosen here**: the route generates
   `flowId = randomUUID()` and stores it in the entry at registration, before `flows.create` is
   called, and passes the same id as the flow's `id` in the create body. Strom honours a
   client-supplied id (`api/flows.rs` `create_flow`: nil UUID = server-assigned, a duplicate id =
   `409`). So from the first moment a check flow can exist on Strom, its id is already in the
   registry, and the sweep (§2.7 layer 3) can never mistake a flow being created for an orphan.
2. **Then read productions.** `findTrusted` with
   `{ type: 'production', status: { $in: ['active', 'activating'] } }`, fields
   `['_id', 'sources']`, with `limit` set (repo-patterns: CouchDB `find()` returns 25 by default).
   - The source is in one → `busy`/`live`.
   - Another source assigned in one of them has the same SRT target → `busy`/`address-in-use`.
     "Same target" = same decrypted address after removing the `passphrase`/`pbkeylen` query keys
     (for a listener: same port; for a relay: same id). Two source docs pointing at one camera
     would otherwise make Strom dial a camera that is on air.
   On `busy` the entry is removed again.
3. **Then create the flow.**
4. **The check yields to activation.** `runActivationFlow` (`src/routes/productions.ts`,
   before Step 1 `activateStromFlow`, ~line 1003) calls
   `await cancelSourceChecks(sourceIdsOf(doc), { timeoutMs: 5000 })`. That aborts every registered
   check of those sources and waits for their `done` (flow deleted, or delete confirmed by a
   bounded retry). The aborted check answers `busy`/`production-starting` with the `productionId`.
   Because activation writes `status: 'activating'` **before** it calls `cancelSourceChecks`, and
   the check registers **before** it reads production statuses, a check either is in the registry
   when activation cancels it, or sees `activating` in step 2. There is no window in which both run.
   If the 5 s wait expires (Strom not answering deletes), activation goes on and logs a warning; a
   listener port still held would then surface as the production's normal flow error.
5. **Source PATCH/DELETE during a check** are not blocked. The check works on its snapshot of the
   doc; its writes (§3) re-read the doc and skip when address or stream type changed (the guard
   `saveAudioStreams` already has). A deleted source makes the writes no-ops.

**Starting a production right after a check**: the check responds only after `DELETE` returned
`204`. Strom stops the pipeline (NULL, SRT socket closed) before it answers, so a listener port is
free when the response arrives **when that stop succeeded**, which is the normal case. Strom does
not report a failed stop: `delete_flow` logs "pipeline resources may leak" and still answers `204`
(§2.4). In that case the port may still be held and the production's listener input fails with
its normal flow error; Open Live cannot see this from the `DELETE` answer, and the only detection
is the `SystemStats` baseline check in §7 (plus Strom's own error log). If Open Live's 2.5 s
timeout drops the `DELETE` request, Strom's teardown keeps running (it is a spawned task) but the
flow record can remain; the retry `DELETE` (§2.7 layer 2) then removes it.

If the delete did not confirm (`cleanup: pending`), the flow id stays registered under the source
until the retry or the sweep deletes it, so step 4 waits for it too. A caller-mode camera that was connected to the check listener reconnects to the production's
listener on its own retry cycle (typically 1–5 s), the same as after any flow restart.

### 2.7 Guaranteed cleanup

Five layers, each enough for the case it covers:

1. **`finally` in the route.** Every path after a successful `flows.create` (or a create that timed
   out) ends in `deleteCheckFlow(flowId)`: `DELETE` with 2.5 s timeout; `404` counts as done.
2. **Retry of a failed delete.** A delete that failed or timed out goes on a pending list retried
   every 5 s for up to 60 s (`DELETE` again; `404` = done). This keeps a Strom hiccup from leaving a
   decoder running for longer than the 30 s baseline criterion in the common case.
3. **Periodic sweep** every 60 s (one `GET /api/flows`): deletes every flow whose
   `properties.description` starts with `source-check:<ownerId>:` and that is either older than
   30 s by its `startedAtMs` or whose id is not a `flowId` in the registry. Because the `flowId` is
   generated and stored at registration, before `flows.create` (§2.6 rule 1), a flow that is
   being created is always in the registry and is never swept. It runs only while the pending list is
   non-empty or a check ran in the last 10 minutes, so an idle instance does not poll Strom.
4. **Startup sweep.** On startup, after `connectDbAndInit()` and alongside
   `reconcileProductionStatuses()`, the same sweep deletes every `source-check:<ownerId>:` flow
   (none of **this process's** checks can be running after a restart). Strom unreachable =
   skipped, like reconcile. During a rolling deploy the old and new pods share `ownerId`, so the
   new pod's startup sweep can delete a check the old pod still has in flight. That check then
   sees `pad-caps` `404` and answers `unreachable`/`flow-failed`, and its own delete gets `404`
   (= done). This is harmless: the operator presses Check again.
5. **Shutdown.** The `SIGTERM`/`SIGINT` handler aborts all registered checks and awaits their
   deletes for up to 3 s (best effort; layer 4 covers the rest).

Strom-side: `ephemeral: true` means a Strom restart drops any check flow; `DELETE` stops the
pipeline before removing it, which normally releases the decoder (NVDEC on a GPU Strom), its CUDA
memory and the SRT socket.

**Limit of these layers.** All five act on the flow **record**. If Strom's `stop_flow` fails inside
`DELETE`, Strom still removes the record and answers `204` (§2.4), so every layer sees "done"
while the pipeline's resources may have leaked inside Strom. Open Live has no API to see or fix
that. The only detection is the `SystemStats` baseline comparison in §7 (CPU/GPU load and GPU
memory 30 s after a check) and Strom's "pipeline resources may leak" error log. A leak found that
way is a Strom bug and is filed against Strom, not handled by the check.

### 2.8 Types covered

| `streamType` | First release | Note |
|---|---|---|
| `srt` (MPEG-TS) caller, listener, rendezvous, relay | **Yes** | `builtin.mpegtssrt_input` |
| `efp` | Later (follow-up issue after #738) | `builtin.efpsrt_input` exists, but its decoder element naming and stream numbering are not the `decodebin` contract `audioStreamsFromPadCaps` relies on, and live discovery does not cover EFP either (`stream-type-unsupported`). A follow-up adds both together |
| `whip` | No | A WHIP publisher only connects to a session that exists while a flow serves its endpoint; WHIP ingest status already tells whether a participant is publishing (ADR-008). `unsupported-type` |
| `html`, `clip`, `test1`, `test2` | No | Not camera feeds; nothing to check. `unsupported-type` |

---

## 3. Data Model

`SourceDoc` (`src/db/types.ts`) gets one optional field. No migration: absent = never checked.

```ts
export interface SourceCheckSummary {
  result: 'sending' | 'waiting-for-connection' | 'unreachable';
  /** Only for `unreachable`. */
  reason?: 'no-connection' | 'no-media' | 'flow-failed' | 'strom-cannot-receive' | 'address-not-allowed' | 'passphrase-unreadable';
  /** Only for `sending`. */
  video?: { width: number; height: number; framerate: string | null; interlaced: boolean } | null;
  checkedAt: string;
}
// on SourceDoc:
lastCheck?: SourceCheckSummary;
```

Rules:

- **Written** after a check whose result is `sending`, `waiting-for-connection` or `unreachable`.
  Not written for `busy`, `unsupported-type` or an HTTP error (they say nothing about the feed).
  The write starts after the response is sent (§2.5) and is not awaited by it. It re-reads the doc
  and skips when `address` (plaintext comparison, `storedAddressIs`) or `streamType` changed since
  the check read it; it never fails the response (log a warning), same as `saveAudioStreams`.
- **Audio list**: a `sending` result with ≥ 1 audio stream also calls
  `saveAudioStreams(db, docSnapshot, streams, log)` (step 1, `src/services/saved-audio-streams.ts`)
  so `GET .../audio-streams` returns them as `saved` with `readAt`. **Yes, a successful check
  writes the step-1 saved list** — it is the same feed read the same way. A `sending` result with
  no audio stream does not write it (step 1 never saves an empty list either).
- **Cleared** wherever `lastAudioStreams` is cleared: a PATCH that changes the address (plaintext
  compare, passphrase rotation included), resolves `:0`/`auto` to something new, or changes
  `streamType` (`src/routes/sources.ts:667` and `:700`).
- **Cleared when the source has been live since the check** (so it cannot go stale). `lastCheck`
  describes the feed as of the last check only; once the source has been taken live, the live
  state supersedes it. The server removes `lastCheck` (same re-read and address/stream-type guard
  as the write; never fails the caller, warning on error) in two places:
  1. **Live discovery answered `available`**: in the `GET /api/v1/sources/:id/audio-streams` route,
     beside the `saveAudioStreams` call (`src/routes/sources.ts:796`). This runs on every
     `available` answer, **independently** of whether the saved stream list changed
     (`saveAudioStreams` returns early when the list is the same, so the clear must not live inside
     it).
  2. **A production with the source reaches `active`**: in `runActivationFlow`
     (`src/routes/productions.ts`), right after the `updateProductionDoc(..., { status: 'active' })`
     write (~line 1227), for every source id of that production that has a `lastCheck`. Best
     effort, after the status write, never blocks or fails activation.

  Example (the case this rule exists for): a camera is checked as `unreachable`, then a
  production with it starts. Rule 2 removes `lastCheck` at `active`, so after the production stops
  the camera is not left under "Things to check" with an old `unreachable`. Pressing Check again
  writes a fresh one. (Rule 2 clears even when the camera turns out not to send in the production;
  the production's own input state shows that while it runs, and a new check records it after.)
- **Exposed** read-only as `lastCheck` on `GET /api/v1/sources` and `GET /api/v1/sources/:id`
  (`toApi()` keeps it; it carries no secret). Ignored on input (`SourceInput` strips unknown keys).
- **Studio's rule for "Things to check" (#323)** is this one, with nothing else to compute: a
  source is listed when it **has** a `lastCheck` **and** `lastCheck.result !== 'sending'`. Studio
  does not compare `lastCheck.checkedAt` with `lastAudioStreams.readAt` or with production state;
  the server keeps `lastCheck` current by the clearing rules above. It holds across reloads and
  browsers because it is on the source doc.
- **Not exported** in config files (`src/lib/config-file.ts` projects fields; it must not be added)
  and not imported.
- No WebSocket frame: a check is requested by one client, which gets the answer in the response;
  other clients see `lastCheck` on their next source list read.

OpenAPI (`docs/openapi.yaml`): new path `/api/v1/sources/{id}/check` (`post`, responses 200/404/
429/503); schema `SourceCheckResult` as a `oneOf` on `result` (one schema per §2.2.x); schema
`SourceCheckSummary`; `Source.lastCheck` (readOnly, optional).

---

## 4. Service Interactions

```mermaid
sequenceDiagram
    autonumber
    participant S as Studio (open-live-studio#323)
    participant OL as open-live (POST /sources/:id/check)
    participant R as SourceCheckRegistry (in-memory)
    participant DB as CouchDB
    participant ST as Strom
    participant CAM as Camera (SRT)

    S->>OL: POST /api/v1/sources/:id/check
    OL->>DB: get source doc (404 if missing)
    alt streamType != srt
        OL-->>S: 200 unsupported-type
    end
    OL->>R: register(sourceId, flowId = randomUUID())
    alt already checking / limit reached
        OL-->>S: 200 busy (checking | check-limit)
    end
    OL->>DB: find productions active|activating
    alt source or same target live
        OL->>R: unregister
        OL-->>S: 200 busy (live | address-in-use)
    end
    OL->>OL: decrypt + srtUrl() + resolveSrtConnect() (capabilities, ≤ 1 s; pre-flow done by t0 + 2 s)
    OL->>ST: POST /api/flows (id = flowId, ephemeral, source-check:<owner>:…)
    OL->>ST: POST /api/flows/{id}/start
    ST-->>CAM: SRT call (caller) / listen (listener, relay)
    loop every 500 ms until settled or window end
        OL->>ST: GET /api/flows/{id}/pad-caps
    end
    opt no stream negotiated
        OL->>ST: GET /api/flows/{id}/srt-stats
    end
    OL->>ST: DELETE /api/flows/{id} (finally)
    ST-->>OL: 204 (stop attempted, flow removed)
    OL->>R: unregister
    OL-->>S: 200 sending | waiting-for-connection | unreachable
    OL->>DB: after the reply: write lastCheck (+ lastAudioStreams if sending with audio), guarded on address
```

Activation while a check runs:

```mermaid
sequenceDiagram
    autonumber
    participant U as Operator
    participant P as open-live (activate)
    participant R as SourceCheckRegistry
    participant C as running check (route)
    participant ST as Strom

    U->>P: POST /api/v1/productions/:id/activate
    P->>P: write status 'activating'
    P->>R: cancelSourceChecks(sourceIds, 5 s)
    R->>C: abort()
    C->>ST: DELETE /api/flows/{checkFlow}
    ST-->>C: 204
    C-->>R: done
    C-->>C: respond busy / production-starting
    R-->>P: all done
    P->>ST: create + start production flow (port free)
```

---

## 5. Configuration

| Variable | Default | Range | Meaning |
|---|---|---|---|
| `SOURCE_CHECK_TIMEOUT_MS` | `8000` | 3000–11000 | Observation window from flow start. Parsed with `parseIntRangeEnv` (out of range = `FatalStartupError`, repo-patterns) |
| `SOURCE_CHECK_MAX_CONCURRENT` | `2` | 1–8 | Checks running at once on this instance; more answer `busy`/`check-limit`. Each check decodes one feed on Strom (one NVDEC session on a GPU Strom) |

No other configuration. No new Strom setting. The Strom JSON shape is §2.4.

No new service, so no new `/health` or `/ready` endpoint.

---

## 6. Open Questions — resolved

| # | Question (from #737) | Decision |
|---|---|---|
| 1 | Sync (≤ 15 s) or async start + poll | **Synchronous** `POST /api/v1/sources/:id/check`, ≤ 15 s, response after the flow is deleted (§2.1, §2.5) |
| 2 | Result states | `sending`, `waiting-for-connection`, `unreachable` (+`reason`), `unsupported-type`, `busy` (+`reason`), all `200`; `404`/`429`/`503` for request errors (§2.2) |
| 3 | Option A (existing APIs) or B (Strom probe endpoint) | **Option A**; no Strom change, no Strom issue (§2.4, ADR-019) |
| 4 | How busy is decided | Source in an `active`/`activating` production, same SRT target live, check already running, concurrency cap; a starting production cancels a running check (§2.6) |
| 5 | Port-allocator / listener clash | None: the check binds the source's own reserved port, which no other doc in the instance holds; activation cancels and awaits the check before building its flow (§2.3, §2.6) |
| 6 | Address limits | Saved sources only; decrypt + `srtUrl()` re-validated at check time; Strom capability report for listener/rendezvous/relay (§2.3) |
| 7 | Cleanup | `finally` delete, 5 s retries for 60 s, 60 s owner-scoped sweep, startup sweep, shutdown delete; `ephemeral` flows (§2.7) |
| 8 | Types first | SRT MPEG-TS (caller, listener, rendezvous, relay). EFP later with live discovery; WHIP/html/clip/test never (§2.8) |
| 9 | Does a success write the step-1 saved list | **Yes**, through `saveAudioStreams` with its address guard (§3) |
| 10 | Is the result persisted | Yes, as `lastCheck` summary on the source, for Studio's "Things to check" (§3) |
| 11 | Live source: busy or the live answer | `busy`/`live`; the live answer stays on `GET .../audio-streams` (§2.2.5) |
| 12 | Balance gate / metering | Not gated, not metered; bounded by concurrency cap and rate limit (§2.1) |
| 13 | When does `lastCheck` stop applying (Studio "Things to check") | Server clears it when live discovery answers `available` or a production with the source reaches `active`; Studio lists a source when `lastCheck` exists and is not `sending` (§3) |
| 14 | How is the 15 s ceiling guaranteed | Absolute marks; every call's timeout is clamped to `min(stepCap, mark − now)`; DB writes after the reply (§2.5) |

Nothing is left for a human to decide.

---

## 7. PR split and tickets

Both machine-completable; no human verify step.

1. **open-live PR — Eyevinn/open-live#738** (backend-developer).
   - `src/services/source-check.ts`: registry, `runSourceCheck()`, `videoFromPadCaps()`, outcome
     mapping (§2.5), `cancelSourceChecks()`, delete retry + sweeps (§2.7). Pure helpers exported for
     unit tests; Strom client injected (same seam as `discoverAudioStreams`).
   - `src/lib/strom.ts`: `flows.srtStats()`; `flows.create/start/delete` called with the §2.5
     timeouts (add optional `timeoutMs` where missing, as `padCaps` has).
   - `src/routes/sources.ts`: the route (§2.1–2.3), `lastCheck` clearing beside `lastAudioStreams`
     on PATCH and on an `available` live read (§3), `toApi` keeps `lastCheck`.
   - `src/routes/productions.ts`: `cancelSourceChecks` before Step 1 of `runActivationFlow`;
     `lastCheck` cleared on the production's sources after the `status: 'active'` write (§3).
   - `src/main.ts` / `src/lib/post-connect-init.ts`: startup sweep; shutdown hook.
   - `src/config.ts`: the two env vars.
   - `src/db/types.ts`: `SourceCheckSummary`, `SourceDoc.lastCheck`.
   - Docs: `docs/openapi.yaml` (§3), `docs/repo-patterns.md` entry "Source-check flows are
     `source-check:<owner>:` tagged, ephemeral, and yield to activation".
   - Tests against a stubbed Strom: each result and reason; early exit; window end with
     connected/not connected; 404 after start → `flow-failed`; create timeout → `503` + sweep;
     delete timeout → `cleanup: pending` + retry; `busy` for each reason; activation cancels a
     running check and waits for its delete; register-before-read race; `lastCheck` and
     `lastAudioStreams` written, skipped on address change, cleared on PATCH; `lastCheck` cleared
     by an `available` live read even when the saved list is unchanged, and on activation reaching
     `active`; sweep deletes only own-owner flows and never a flow whose id is registered (including
     one whose create is still in flight); the 15 s ceiling with a fake clock and every stubbed
     Strom call hanging to its timeout (poll started just before `W` is clamped; cold capabilities
     cut at 1 s; pre-flow overrun → `503`); `connected: false` with a completed handshake and no
     data → `no-connection` (caller) / `waiting-for-connection` (listener); `latency` sent as a
     number; video caps parsing (CPU and CUDA caps, `0/1`, interlaced).
   - **Agent-run verification on the `openlivedev` beta** (the #738 acceptance criteria, recorded
     in the PR): check a sending SRT test feed (picture size, frame rate, all audio tracks within
     15 s); check a caller source pointed at a closed port (`unreachable`/`no-connection` within
     15 s) and a listener source with no sender (`waiting-for-connection`); after each, `GET
     /api/flows` on the Strom shows no `source-check:` flow; check a source in a running
     production (`busy`, production unaffected: no flow restart, no WS error); activate a
     production right after a listener check (succeeds); Strom's `SystemStats` event on `/api/ws`
     (`cpu_usage`, `gpu_stats`) 30 s after a check within noise of the value before it.
2. **open-live-studio PR — Eyevinn/open-live-studio#323** (frontend-developer, after #738 is on
   the dev instance): API types for `SourceCheckResult` and `Source.lastCheck`; the Check button
   (Inputs and outputs, production options) with a pending state of up to 15 s; plain-words text
   per result and reason; "Things to check" lists sources whose `lastCheck.result` is not
   `sending`; component tests for every result state.

`What a human does next` (both PR bodies): nothing to configure. To try it, press Check on an SRT
source that is not live on the dev instance: a sending camera shows its picture size, frame rate
and tracks within 15 s; a camera that is off shows "waiting for the camera" (listener) or "cannot
be reached" (caller).

---

## 8. Risks

- **A check dials a camera that is on air through a second source doc.** Covered by
  `busy`/`address-in-use` (§2.6 rule 2); a camera on air through *another* Open Live instance or a
  non-Open-Live receiver cannot be seen. Mitigation: SRT callers to a listener camera are additional
  connections (most encoders accept several, or refuse the second); the check never takes over the
  camera's existing connection.
- **Strom slow to delete** (GPU contention, Strom #1335-style CUDA faults). Bounded by the 2.5 s
  delete budget, the 5 s retries and the activation wait; logged with the flow id. A Strom whose
  CUDA is broken fails the check with `flow-failed`, which is also the right answer.
- **Decode cost.** Each check decodes one feed (NVDEC on a GPU Strom, CPU otherwise) for ≤ 11.5 s;
  `SOURCE_CHECK_MAX_CONCURRENT=2` bounds it. On a CPU-only Strom a 1080p50 H.264 decode for
  10 s is acceptable; on a shared GPU Strom it is less than one production input.
- **Caps arrive late on one pad** → an incomplete audio list. Mitigated by the two-equal-polls
  rule; decodebin exposes all pads at no-more-pads.
- **`srt-stats` missing on an older Strom** (route absent → 404). Treated as `connected: false`:
  a caller with media problems then reads `no-connection` instead of `no-media`. Harmless; the
  openlivedev Strom has the route.
- **Camera reconnect delay after a listener check.** The camera's retry interval adds a few
  seconds to the first picture of a production started immediately after; same as any flow
  restart.
- **Strom answers `DELETE` `204` after a failed stop** (`state/mod.rs` `delete_flow` logs
  "pipeline resources may leak"). Open Live sees "done" while decoder/GPU memory or the listener
  port may still be held. Not detectable from the API; the §7 `SystemStats` baseline check is the
  only detection, and a hit is filed as a Strom bug (§2.7, "Limit of these layers").
- **Multiple open-live replicas** would break the in-memory registry. Not a supported topology
  today (tally/PFL/clip state are in-memory too); if that changes, the registry moves to the DB.

## 9. Dependencies

No new dependency, runtime or dev. The work uses the existing Strom client, `@fastify/rate-limit`
(already registered globally; a per-route `config` only), zod via `src/lib/zod.ts`, and the test
stack. Caps parsing is a few regexes of own code, as `audioStreamsFromPadCaps` already is. Existing
dependencies touched (the Strom client, the rate limiter) are used for exactly their purpose here;
nothing to remove.
