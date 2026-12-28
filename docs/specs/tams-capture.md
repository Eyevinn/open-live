# Spec: Write program and chosen inputs to TAMS for Open Replay (TAMS capture)

**Epic**: Eyevinn/open-live#643 (OL-81)
**ADR**: `docs/decisions/ADR-015-tams-capture.md` (adopts the PM draft with amendments A1 to A10)
**Services**: `open-live` (backend), `open-live-studio` (UI). External: Strom (release after
v0.8.4), Eyevinn TAMS Gateway (`eyevinn-tams-gateway`), Open Replay (follow-up).
**Status**: Proposed, 2026-11-30. **Configuration model amended 2026-12-02 by OL-82** (Eyevinn/open-live#657,
Eyevinn/open-live-studio#275, ADR-015 A16): see `docs/specs/tams-storage-output.md`.

> **OL-93 (Eyevinn/open-live#683, 2026-12-15).** `container` and `videoBitrateKbps` are no longer
> settings and `TAMS_VIDEO_BITRATE_KBPS` is no longer read: every TAMS Output writes `container:
> mpegts`, and every capture encode (program and inputs) uses the storage encode rule
> (`src/lib/storage-encode-bitrate.ts`), sized from `pgm_resolution` and `pgm_framerate`. Where this
> spec says `videoBitrateKbps`, read "the storage encode rule's bitrate"; where it offers `mp4`,
> read `mpegts`.

> **Read this first (OL-82, ADR-015 A16).** OL-81's configuration model in this spec is replaced before
> release: the TAMS connection becomes a storage connection of `kind: 'tams'`, the per-production
> settings move to a new output type `tams`, and the per-source `capture` flag and `program` become
> the `feeds` of the production's `tams` output assignment. Sections marked "Superseded by OL-82"
> below (§3.1 to §3.4, §4.2 step 1, §4.3, §5.1 partly, §5.3, §8, §9.1 `TAMS_CONNECTION_KEY`, §12)
> are kept as the OL-81 record; `docs/specs/tams-storage-output.md` is the contract. The flow design
> (§4.1, §4.4 to §4.6, §6, §11) is unchanged and still applies.

Everything below was checked against Strom main `1654bec`, tams-gateway `9699341`, the OSC
catalog schema of `eyevinn-tams-gateway`, and open-live `395629b`. File references are to those
commits.

## 1. Problem Statement

Open Replay reads camera and program flows from a TAMS store and has no capture of its own. To
replay an Open Live production, Open Live must write its program output and the inputs the
operator chooses into TAMS while the production is live, with a latency the operator can tune.
Today the only capture is file recording (ADR-011), cut every 10 minutes and not time-indexed.

### Goals

- Program and each chosen input appear in the gateway as one TAMS flow each, within one segment
  length of activation, with tags that let Open Replay group them by production.
- Angles and program line up at the same TAI instant (taps after `time_offset`).
- Re-activation continues the same TAMS flows.
- Segment length (the latency lever) is a per-production setting with instance defaults
  (OL-82: a per-`tams`-output setting with instance defaults).
- A gateway outage or a Strom without the feature never takes the program off air.
- Works on OSC (shared Strom, OSC gateway) with no manual credential step.

### Out of scope

- Making TAMS the source of file recordings (export a timerange as MP4): separate ADR later.
- Clip protection against `retention_s` (Strom has an unused hook): Open Replay copies a clip to
  its own flow if it must outlive the buffer.
- Open Replay changes (one follow-up issue, ADR-015 D10).
- A TAMS read/browse UI in Studio.

## 2. Dependencies and release gating

| Dependency | State (2026-11-30) | Effect |
| --- | --- | --- |
| Strom with `segment_duration_ms` + `tams_key` on `builtin.tams_output` | On strom main (`1654bec`, #1315 merged 2026-11-30), under `[Unreleased]`. v0.8.4 has `segment_duration_secs`. | Phase 2 builds and tests against a Strom built from main. Users get capture once the OSC shared Strom runs the next release; until then the capability check (§4.1) yields `tams-capture-unavailable` and nothing else changes. |
| Strom per-flow PAT API `PUT/DELETE /api/osc/pat/{key}`, `GET /api/osc/pat` | Released (TAMS OSC auth since strom#647). | None. |
| Strom events `TamsSegmentRegistered`, `TamsError` | Released. | None. |
| strom#937, #938, #965, #966 | Open on GitHub; addressed or not reachable in code at `1654bec` (ADR-015 table). | None blocking; covered by acceptance tests §11. |
| Strom `feat/replay-strip-block` (strip switcher, `follow`, clip players that follow the size of the source shown; no PR yet) | Not on Strom `main` or in v0.8.4. | A17 captures each input at its own size: until this lands, a replay of cameras of different sizes works only on the dev Strom. Capture itself is unaffected. |
| Open Replay: leave `margin_ms` unset | To be filed after acceptance. | Affects measured delay at S < 1100 ms only. |

### Dependencies (libraries) — standing rule

No new library in either repo.
1. Needed: build Strom block JSON (own code, as today), AES-GCM for the static token (existing
   `encv1:` helper), SSRF matching (existing `url-validation.ts` matcher), one HTTPS GET to the
   gateway for `/test` (`fetch`), SAT minting (existing `getOscServiceToken`).
2. Fraction used of any new library: n/a.
3. Transitive dependencies added: 0.
4. Sensitive areas touched (auth, crypto) reuse reviewed code only; a `security-engineer` pass on
   the PAT push lifecycle (§6) is part of the backend tickets (§12).

Studio: no new dependency (forms and indicators with existing components).

## 3. API Design (open-live)

All routes are behind the existing `API_KEY` gate. Error body shape is the house one:
`{ "error": string, "statusCode": number }`. Validation is zod; a zod failure is `400`.
CouchDB unavailable is `503 { error: "Database unavailable" }`. The OpenAPI document
(`docs/openapi.yaml`) is updated in the same PRs.

### 3.1 TAMS connections

> **Superseded by OL-82 (ADR-015 A16).** `/api/v1/tams-connections` is removed (404); a TAMS gateway is a storage connection with `kind: 'tams'` under `/api/v1/storage-connections`, with the same fields, URL and auth rules, and `/test` probe (new spec §3.1). See `docs/specs/tams-storage-output.md`.

#### Resource view

```json
{
  "id": "tamsconn-6f1c…",
  "name": "OSC replay store",
  "gatewayUrl": "https://acme.eyevinn-tams-gateway.auto.prod.osaas.io",
  "authMode": "osc",
  "modeOverridden": false,
  "oscServiceId": "eyevinn-tams-gateway",
  "tokenSet": false,
  "createdAt": "2026-12-01T09:00:00.000Z",
  "updatedAt": "2026-12-01T09:00:00.000Z"
}
```

`tokenEnc` is never returned (repo-patterns: "`toApi()` spreads the whole doc — new
secret-bearing fields leak by default": the view is built field by field).

#### `POST /api/v1/tams-connections` — create

Request:

```json
{
  "name": "OSC replay store",
  "gatewayUrl": "https://acme.eyevinn-tams-gateway.auto.prod.osaas.io",
  "authMode": "osc",
  "oscServiceId": "eyevinn-tams-gateway",
  "token": "…"
}
```

| Field | Rule |
| --- | --- |
| `name` | 1 to 100 chars, required, unique per instance (case-insensitive). |
| `gatewayUrl` | Absolute `https://` URL (or `http://` only when the host matches `TRUSTED_TAMS_HOSTS`), no user info, no query, no fragment. Normalised: trailing `/` removed. Host checked by `tamsGatewayHost(url, config.trustedTamsHosts)` (§5.2). |
| `authMode` | `osc` \| `static`. Optional: inferred `osc` when the host is an OSC host (`osaas.io` or a subdomain, `isOscHost()` in `intercom-connection.ts`), else `static`. `modeOverridden` = given explicitly. |
| `oscServiceId` | `osc` only. `^[a-z0-9-]{1,64}$`, default `eyevinn-tams-gateway`. |
| `token` | `static` only, optional (absent = no `Authorization`), 1 to 4096 chars. Stored `encv1:`. Refused in `osc` mode. |

Cross-field refusals (`400`):

- `authMode: osc` with a host that is not an HTTPS OSC host of `oscServiceId`
  (`<tenant>-<name>.<oscServiceId>.<…>.osaas.io` form, any OSC region — e.g. `auto.prod` or
  `auto.prod-se` — with at least one label between `<oscServiceId>` and `osaas.io` and no empty
  labels; same rule as Strom's `service_id_of_host`, `backend/src/osc/mod.rs`): Strom would refuse the build
  (`tams/auth.rs:47-62`). Message: `osc auth needs an https OSC host of service <id>`.
- `authMode: static` with an OSC host: `the OSC gateway only accepts OSC service tokens; use authMode osc`.

Responses: `201` view; `400` validation; `409 { error: "A TAMS connection named … exists" }`;
`503`.

#### `GET /api/v1/tams-connections` — list

`200 { "connections": [view…] }`, sorted by name. `503`.

#### `GET /api/v1/tams-connections/:id` — read

`200` view; `404 { error: "TAMS connection not found" }`; `503`.

#### `PATCH /api/v1/tams-connections/:id` — update

Any subset of the create fields. `token: null` clears the token. Changing `authMode` to `osc`
clears `tokenEnc`. Same validation. Applies from the next activation (a running capture keeps the
connection it was built with). `200` view (with `appliesFrom: "next-activation"` when a production
using it is active); `400`; `404`; `409` name clash; `503`.

#### `DELETE /api/v1/tams-connections/:id`

`204`. `409 { error: "TAMS connection is used by N production(s) and cannot be deleted",
productionIds: [...] }` when any `ProductionDoc.tamsCapture.connectionId` references it
(CouchDB `find` with an explicit `limit`, repo-patterns "returns at most 25"). `404`; `503`.

#### `POST /api/v1/tams-connections/:id/test`

Checks that open-live can authenticate and reach the gateway. Request body: none.

1. `osc`: `config.oscPat` set, else `ok: false, stage: "credential"`; mint a SAT with
   `getOscServiceToken(config.oscPat, oscServiceId)` (10 s timeout).
   `static`: decrypt the token.
2. `GET <gatewayUrl>/service` with the bearer (5 s timeout, no redirects followed).

`200`:

```json
{ "ok": true, "stage": "done", "latencyMs": 84, "gateway": { "eventStreamMechanisms": ["webhooks"] } }
```

or `{ "ok": false, "stage": "credential" | "connect" | "auth" | "response", "error": "…" }`
(`auth` = 401/403). `404`; `503`. The token and SAT are never in the body or logs.

### 3.2 Per-production capture settings

> **Superseded by OL-82 (ADR-015 A16).** `PUT/DELETE /productions/:id/tams-capture` are removed; the settings live on a `tams` output (new spec §3.2) and `program` in the assignment's `feeds` (§3.3). The status body below survives at `GET /productions/:id/tams-status` (new spec §3.4) with the same `status`/`flows` rules. See `docs/specs/tams-storage-output.md`.

Stored as `ProductionDoc.tamsCapture` (§4.2), not in the free-form `values` map, so it is typed
and validated.

#### `GET /api/v1/productions/:id/tams-capture`

Settings with effective defaults filled in, plus runtime status:

```json
{
  "settings": {
    "enabled": true,
    "connectionId": "tamsconn-6f1c…",
    "program": true,
    "segmentMs": 1000,
    "retentionS": 0,
    "container": "mpegts",
    "videoBitrateKbps": 4000
  },
  "defaults": { "segmentMs": 500, "retentionS": 0, "videoBitrateKbps": 4000, "maxInputs": 4 },
  "expectedDelayMs": { "low": 2500, "high": 3700 },
  "capability": { "state": "ok" | "missing" | "unknown", "reason": "…" },
  "status": {
    "state": "off" | "unavailable" | "capturing" | "degraded",
    "reason": null,
    "segmentMs": 1000,
    "connectionId": "tamsconn-6f1c…",
    "flows": [
      {
        "role": "pgm",
        "sourceId": null,
        "mixerInput": null,
        "tamsKey": "prod-…/pgm",
        "label": "Match day – PGM",
        "tamsFlowId": "3d5c…",
        "lastSegmentEnd": "1795950000:500000000",
        "lastSegmentAt": "2026-12-01T09:12:03.120Z",
        "state": "writing" | "starting" | "stalled" | "error",
        "lastError": null
      }
    ]
  }
}
```

- `settings` fields absent in storage are returned with the instance default (and `defaults`
  shows them separately, so Studio can show "default").
- `expectedDelayMs`: `low = S + 100 + M`, `high = 2·S + 300 + M`, `M = clamp(S + 400, 800, 3000)`
  (ADR-015 latency budget).
- `capability`: from the cached Strom block list (§4.1), for the Studio hint before activation.
- `status.state`: `off` (not active, or capture disabled), `unavailable` (active, capture asked
  for, not built; `reason` = the warning reason), `capturing` (every flow `writing`), `degraded`
  (at least one flow not `writing`).
- Per flow `state`: `starting` until the first `TamsSegmentRegistered`; `writing` while the last
  one is younger than `max(3 × segmentMs, 5000)` ms; `stalled` after that; `error` when the newest
  event for the block is a `TamsError` (then `lastError` is its text, truncated to 500 chars).
- `404` production not found; `503`.

#### `PUT /api/v1/productions/:id/tams-capture`

Request (all optional except `enabled`; omitted = keep stored; `null` = back to instance default):

```json
{ "enabled": true, "connectionId": "tamsconn-6f1c…", "program": true,
  "segmentMs": 500, "retentionS": 14400, "container": "mpegts", "videoBitrateKbps": 4000 }
```

| Field | Rule |
| --- | --- |
| `enabled` | boolean. |
| `connectionId` | Existing TAMS connection id. Required when `enabled` is true and none is stored. |
| `program` | boolean, default true. |
| `segmentMs` | integer 200 to 10 000. |
| `retentionS` | integer, 0 or 30 to 2 592 000 (30 days). |
| `container` | `mpegts` \| `mp4`. |
| `videoBitrateKbps` | integer 500 to 50 000. |

Responses: `200 { ...GET body, "appliesFrom": "next-activation" | "now" }` (`now` when the
production is not active); `400` validation, or `{ error: "TAMS connection not found" }` for an
unknown `connectionId`; `404` production; `409` CouchDB conflict after the retry budget
(`MAX_DB_WRITE_RETRIES`, as the record route); `503`.

#### `DELETE /api/v1/productions/:id/tams-capture`

Removes the stored settings (capture off). `204`; `404`; `503`.

### 3.3 Per-source capture flag

> **Superseded by OL-82 (ADR-015 A16).** Removed; sources are chosen by source id in the `tams` assignment's `feeds.sources` (new spec §3.3). See `docs/specs/tams-storage-output.md`.

#### `PUT /api/v1/productions/:id/sources/:mixerInput/capture`

Same shape and retry loop as `PUT …/sources/:mixerInput/record` (`productions.ts:1791`).

Request: `{ "capture": true | false }`.

Response `200`:

```json
{
  "mixerInput": "video_in_2",
  "sourceId": "src-…",
  "capture": true,
  "appliesFrom": "next-activation",
  "currentlyCapturing": false,
  "captureEnabled": true,
  "capturedVia": "video_in_2"
}
```

`captureEnabled` = production `tamsCapture.enabled`. `capturedVia` = the mixer input that will
capture this source after de-duplication (§4.3), which differs from `mixerInput` when the same
source is on a lower stored pad that is also flagged. `400` bad `mixerInput` / body; `404`
production or assignment; `503`.

### 3.4 Changes to existing contracts

> **Superseded by OL-82 (ADR-015 A16).** The config-file bullet is replaced: no `tams` section, no `tamsCapture`, no `capture`; TAMS lives in `storage` and `outputs`, `feeds` on output assignments (new spec §6). The view bullet: `capture` and `tamsCapture` are gone; `tamsCaptureState` stays. See `docs/specs/tams-storage-output.md`.

- `GET /api/v1/productions/:id` and the list: each assignment view gains `capture?: true`; the
  production view gains `tamsCapture` (stored settings, no secrets) and `tamsCaptureState`
  (`off` | `unavailable` | `capturing` | `degraded`, the same as §3.2 `status.state`).
  The internal fields `tamsCaptureRun.flows[].blockId` and `tamsCredentialKeys` are stripped from
  responses (repo-patterns "Internal `ProductionDoc` … fields must be stripped").
- `POST /api/v1/productions/:id/activate`: new activation warnings (§4.4), persisted in
  `activationWarnings` and replayed as WS `ERROR` like the others.
- Config export/import (OL-78, `config-file.ts`): new section `tams` (connections, with
  `secretSet: boolean` instead of the token) added to `IO_SECTIONS`, and the production item gains
  `tamsCapture` (connection referenced by name, resolved to id on import) and per-assignment
  `capture`. Import plan/apply follow the existing "project, never spread" rules.
- No controller WebSocket message is added in v1; Studio polls §3.2 every 5 s while a production
  view with capture is open (state changes at most once per segment; polling one small GET is
  cheaper than a broadcast per segment).

## 4. Activation behaviour and Strom flow shape

### 4.1 Capability check

Uses the per-activation `getStromBlocks()` (`flow-generator.ts:303-305`), read only when
`tamsCapture.enabled`:

```ts
export function stromHasTamsCapture(blocks: readonly BlockDefinition[] | null): boolean {
  const def = blocks?.find((b) => b.id === 'builtin.tams_output');
  const names = new Set(def?.exposed_properties?.map((p) => p.name) ?? []);
  return names.has('segment_duration_ms') && names.has('tams_key');
}
```

Unreadable list = `false` (fail toward no capture, like `stromMapsAudioByPid`). The same check on
the `strom-capabilities` cache feeds `capability` in §3.2.

### 4.2 Resolve the connection

1. `tamsCapture.connectionId` exists, else `reason: connection-missing`. **OL-82:** the assigned `tams`
   output's `connectionId` names a storage connection of `kind: 'tams'`, else `connection-missing`.
2. `osc`: `config.oscPat` set, else `credential-unavailable`; a SAT for `oscServiceId` is minted
   with `getOscServiceToken` (cached; 10 s timeout), else `credential-unavailable`.
   `static`: token decrypts (or none is set), else `connection-invalid`.
3. Host still passes `tamsGatewayHost()` (the allowlist may have changed), else `connection-invalid`.

### 4.3 Which sources are captured

> **Superseded by OL-82 (ADR-015 A16).** Selection is by the source ids in `feeds.sources` (lowest pad with a tap per source, then the cap); the `duplicate-source` reason is removed and `tams-capture-skipped` gains `sourceIds` (new spec §5.2). The selected pads, and so the blocks, are the same as here. See `docs/specs/tams-storage-output.md`.

From `liveAssignments` (sources that exist), in ascending stored pad index:

1. Assignments with `capture: true` whose input has a post-offset video pad in this flow
   (`<offsetId>:out`). Any source type that reaches the mixer qualifies (SRT, EFP, WHIP, test,
   HTML, clip): capture is of what the mixer sees. An assignment with no tap is skipped with
   `reason: not-in-flow`.
2. De-duplicate by `sourceId`: the lowest stored pad wins; the others are skipped with
   `reason: duplicate-source` (one TAMS flow per source per production, so `tams_key` is unique).
3. Cap at `TAMS_MAX_INPUTS` (0 turns input capture off); the rest are skipped with
   `reason: capped`.

### 4.4 Activation warnings (additions to `ActivationWarning`)

```ts
| {
    type: 'tams-capture-unavailable';
    reason: 'strom-capability-missing' | 'connection-missing' | 'connection-invalid'
          | 'credential-unavailable' | 'strom-refused';
    message: string;
  }
| { type: 'tams-capture-skipped'; reason: 'capped' | 'duplicate-source' | 'not-in-flow';
    mixerInputs: string[]; message: string }
```

Messages (examples): "Replay capture is off for this broadcast: this Strom has no TAMS Output with
segment_duration_ms and tams_key (needs a Strom release after v0.8.4)." / "Replay capture is off for
this broadcast: the instance OSC access token is not set."

### 4.5 Blocks generated

`S` = segmentMs, `fps` = `pgm_framerate` parsed (`"30"` or `"30000/1001"`; default 30 when
absent), `G = max(1, round(S × fps / 1000))`, `sfx` = `endpointSuffix`.

Program (when `program: true`):

| id | type | properties | links |
| --- | --- | --- | --- |
| `e-tams-pgm-vq-<sfx>` | element `queue` | `leaky: downstream`, `max-size-buffers: 0`, `max-size-bytes: 0`, `max-size-time: 1000000000` | `<visionMixer>:pgm_out → sink` |
| `b-tams-pgm-venc-<sfx>` | `builtin.videoenc`, name `Enc TAMS PGM` | `codec: h264`, `bitrate: storageEncodeBitrateKbps(pgm_resolution, pgm_framerate)` (OL-93), `keyframe_interval: G` | `vq:src → video_in` |
| `e-tams-pgm-aq-<sfx>` | element `queue` | as above | `<audioMixer>:main_out → sink` |
| `b-tams-pgm-aenc-<sfx>` | `builtin.audioenc`, name `TAMS PGM Audio` | `codec: aac` | `aq:src → audio_in` |
| `b-tams-pgm-<sfx>` | `builtin.tams_output`, name `TAMS PGM` | see JSON below | `venc:encoded_out → video_in_0`, `aenc:encoded_out → audio_in_0` |

Input `n` (stored pad index), for each captured source:

| id | type | links |
| --- | --- | --- |
| `e-tams-vq-<n>-<sfx>` | `queue` (leaky, as above) | `<b-offset-n>:out → sink` |
| `b-tams-venc-<n>-<sfx>` | `builtin.videoenc` `TAMS <mixerInput> video` (`codec: h264`, `bitrate`, `keyframe_interval: G`) | `vq:src → video_in` |
| `e-tams-aq-<n>-<sfx>` | `queue` (leaky) — only when `<b-audio-offset-n>` exists | `<b-audio-offset-n>:out → sink` |
| `b-tams-aenc-<n>-<sfx>` | `builtin.audioenc` (`codec: aac`) — only with audio | `aq:src → audio_in` |
| `b-tams-<n>-<sfx>` | `builtin.tams_output` `TAMS <mixerInput>` | `venc:encoded_out → video_in_0` (+ `aenc:encoded_out → audio_in_0`) |

Multi-track input (OL-92, #682): an srt input whose source selects more than one audio track
(`audioTracks`, OL-91 / #681) gets one leaky queue and one AAC encoder per track, each fed AFTER that
track's own `time_offset` block (ADR-015 D4: what the mixer hears). Track 0 is the table's row
(`<b-audio-offset-n>` = `sourceAudioOffsetBlockIds[mixerInput]`); track `p ≥ 1` is fed from
`sourceAudioTrackOffsetBlockIds[mixerInput][p - 1]` (`b-audio-offset-<n>-t<p>-<sfx>`) and adds:

| id | type | links |
| --- | --- | --- |
| `e-tams-aq-<n>-t<p>-<sfx>` | `queue` (leaky) | `<b-audio-offset-n-tp>:out → sink` |
| `b-tams-aenc-<n>-t<p>-<sfx>` | `builtin.audioenc` `TAMS <mixerInput> audio <p + 1>` (`codec: aac`) | `aq:src → audio_in`, `encoded_out → b-tams-<n>-<sfx>:audio_in_<p>` |

Passthrough input (OL-105, #732, ADR-015 A20, spec `ol-105-tams-audio-passthrough.md` §5.2): a
captured **srt** input with an audio branch, with `TAMS_AUDIO_PASSTHROUGH=auto` (default), on a
Strom whose `builtin.mpegtssrt_input` exposes both `encoded_audio_outputs` and
`encoded_audio_codec` (`stromPassesTamsAudio`), records each track `p` (stream `k`) from the
input's `audio_enc_out_<k>` instead of encoding it. The audio rows above become, per track:

| id | type | links |
| --- | --- | --- |
| `b-tams-aoff-<n>-<sfx>` (p = 0), `b-tams-aoff-<n>-t<p>-<sfx>` (p ≥ 1) | `builtin.time_offset` `TAMS Offset A<n>` / `TAMS Offset A<n>.<p>` (`offset_ms: 0.0`) | `<b-input-n>:audio_enc_out_<k> → in` |
| `e-tams-aq-<n>-<sfx>` / `e-tams-aq-<n>-t<p>-<sfx>` | `queue` (leaky) | `aoff:out → sink`, `src → b-tams-<n>-<sfx>:audio_in_<p>` |

No `b-tams-aenc-*`. The input block gets `encoded_audio_outputs: true` and
`encoded_audio_codec: "aac"`, only in the flow with TAMS blocks (`TamsFlowParts.inputProperties`;
the §4.6 fallback flow has neither). The TAMS offset ids are returned as
`sourceAudioTamsOffsetBlockIds`, persisted on the production (internal, stripped from the view),
re-resolved by name, and driven by `SOURCE_AUDIO_OFFSET_SET` after the source's own audio offset
blocks. Program, EFP, WHIP, clip and HTML inputs keep the rows above.

and the TAMS Output has `num_audio_tracks` = number of tracks and `audio_labels` = the track labels
(rules below). An input with one track builds exactly as before.

Program is the mixer's output at `pgm_resolution`; each input is captured at its own size, with no
scaling block (ADR-015 A17, which replaces A11). Open Replay accepts cameras of different sizes.

No audio-mixer pad or encoder is shared with any other output. A captured input that is also ISO
recorded gets its own encoder (ADR-015 A2). On a Strom without `builtin.audioenc` (< 0.6.9) the
capability check already fails (TAMS properties are newer), so no extra check is needed.

TAMS Output properties, program, `osc` connection, S = 1000:

```json
{
  "id": "b-tams-pgm-1a2b3c4d",
  "block_definition_id": "builtin.tams_output",
  "name": "TAMS PGM",
  "properties": {
    "gateway_url": "https://acme.eyevinn-tams-gateway.auto.prod.osaas.io",
    "auth_mode": "osc",
    "osc_service_id": "eyevinn-tams-gateway",
    "container": "mpegts",
    "segment_duration_ms": 1000,
    "retention_s": 0,
    "tams_key": "prod-1a2b3c4d-…/pgm",
    "label": "Match day – PGM",
    "tags": "openlive-production=prod-1a2b3c4d-…, openlive-role=pgm, openlive-segment_ms=1000",
    "num_video_tracks": 1,
    "num_audio_tracks": 1,
    "audio_labels": "PGM"
  }
}
```

Input, `static` connection, source without audio:

```json
{
  "id": "b-tams-2-1a2b3c4d",
  "block_definition_id": "builtin.tams_output",
  "name": "TAMS video_in_2",
  "properties": {
    "gateway_url": "https://tams.example.com",
    "auth_mode": "static",
    "api_token": "<decrypted connection token>",
    "container": "mpegts",
    "segment_duration_ms": 1000,
    "retention_s": 0,
    "tams_key": "prod-1a2b3c4d-…/src/src-9f8e…",
    "label": "Match day – Camera 2",
    "tags": "openlive-production=prod-1a2b3c4d-…, openlive-role=iso, openlive-source=src-9f8e…, openlive-input=2, openlive-segment_ms=1000",
    "num_video_tracks": 1,
    "num_audio_tracks": 0
  }
}
```

Rules:

- `label`: production name and source name (multiview label, as ISO uses), with `,` kept (label is
  not split), trimmed to 200 chars.
- `tags` on an input carry `openlive-input=<n>`, the stored pad index (ADR-015 A12). A consumer selects
  the sources of a production on `openlive-production=<id>` and `openlive-role=iso` together: the
  program flow has the production tag too.
- `tags`: built only from ids and integers; a production or source id containing `,` or `=` is a
  bug and throws (never happens for `prod-<uuid>` / `src-<uuid>`).
- Tag names have no dot (ADR-015 A14): `openlive-production`, `openlive-role`, `openlive-source`,
  `openlive-input`, `openlive-segment_ms`. The gateway reads a dot in a `tag.<name>` filter as a
  field-path separator, so `tag.openlive.role=iso` would match nothing.
- `audio_labels` for an input with one audio track: the literal `SRC` (a fixed token; the source
  name is in `label` and may contain commas, which `audio_labels` also splits on). This includes a
  source that sets a one-entry `audioTracks` list: its flow is unchanged.
- `audio_labels` for a multi-track input (OL-92, #682): one entry per track, in track order, joined
  with `,`, built in one place (`tamsAudioLabels`, `tams-flow.ts`; `buildTamsBlocks` is its only
  caller) because Strom's `builtin.tams_output` refuses the whole block at build time, and the
  flow-start fallback (§4.6) then drops TAMS capture for program and every input, when a label
  holds a `,`, is used twice, or is reserved (`video`, `audio-<digits>`). Each entry is:
  1. the track label (`audioTrackLabels` entry) with every `,` and every C0/C1 control character
     (U+0000–U+001F, U+007F–U+009F) removed, then trimmed, else
     `A<stream + 1>` (as on the mixer strip) when it is unset or nothing is left (`tamsAudioLabel`);
  2. `A<stream + 1>` instead, when that is `video` or `audio-<digits>` (case-insensitive);
  3. with ` (2)`, ` (3)`, … appended while an earlier entry already holds it (compared
     case-insensitively), so the first track keeps the plain label.

  Examples: `["Commentary","Commentary"]` → `Commentary,Commentary (2)`; `["A,B","AB"]` →
  `AB,AB (2)`; streams 0 and 1 with labels `["A2",""]` → `A2,A2 (2)`; `["video","audio-3"]` on
  streams 0 and 1 → `A1,A2`. The control characters are removed before the trim because Strom trims
  each entry with Rust `str::trim` (Unicode `White_Space`), which also strips U+0085 (NEL) where JS
  `trim` does not; otherwise `"video\u0085"` would escape step 2 and `["Commentary","Commentary\u0085"]`
  step 3 here, and Strom would refuse both. Labels are only length-checked on save (≤ 64 chars), so none of these
  can be relied on to be absent from stored sources.
- `api_token` appears only for `static` with a token. `safeFlowProjection` already redacts block
  properties in logs; `api_token` is added to the redaction key list explicitly.

### 4.6 Start, PAT push, and fallback

After `flows.create` returns `flowId` and before `flows.start`:

1. If any TAMS block uses `osc`: `PUT /api/osc/pat/{flowId}` with `{ "pat": config.oscPat }`
   (new `StromClient.osc.setPat(key, pat)`). The key is written to `tamsCredentialKeys` first.
   A transient refusal (`403` with `not_entitled`, `429`, `5xx`, network error or timeout) is
   retried up to 5 attempts, 0.8 to 2.5 s apart with jitter, none started after 20 s, stopped by an
   abort; `401` and other `403` fail at once (ADR-015 A15). Each PAT call to Strom
   (`setPat`/`deletePat`/`listPats`) times out after 5 s, which counts as a network failure. On failure: keep the blocks
   (Strom only warns; segments park), add the key to `tamsCredentialKeys` so the sweep (§6) keeps
   trying, and set `tamsCaptureRun.credential = "pending"`. Never log the request body.
2. `flows.start(flowId)`. If it fails **and** the flow has TAMS blocks: delete the flow, clear the
   pushed key (`DELETE /api/osc/pat/{flowId}`), rebuild the flow without TAMS blocks, create and
   start it once more, and add `tams-capture-unavailable` with `reason: strom-refused` and Strom's
   error text (truncated, no properties). If the retry fails too, the existing failure path runs
   with the retry's error.
3. Persist `tamsCaptureRun` (§5.1) with the activation's other block-id maps.
4. Subscribe the production to the shared Strom event socket for `TamsSegmentRegistered` /
   `TamsError` of `flowId` (extend `strom-recorder-events.ts` to dispatch these two event types to
   subscribers; the buffered replay already covers events that arrive before `active`).

Deactivate (both stop paths, repo-patterns "two stop paths"): unsubscribe; move the flow's key
from active to retired (`retireAt = now + TAMS_PAT_RETAIN_S`); clear `tamsCaptureRun`. The PAT is
**not** deleted at deactivate, so parked segments drain.

## 5. Data Model and Migration

### 5.1 New and changed documents

> **Superseded by OL-82 (ADR-015 A16).** `TamsConnectionDoc`, `TamsCaptureSettings` and `ProductionSourceAssignment.capture` are removed; `TamsCaptureRun` gains `outputId`; `TamsCredentialKey` is unchanged (new spec §4.1). See `docs/specs/tams-storage-output.md`.

```ts
/** TAMS gateway connection (ADR-015 D7). */
export interface TamsConnectionDoc {
  _id: string;               // "tamsconn-<uuid>"
  _rev?: string;
  type: 'tams-connection';
  name: string;
  gatewayUrl: string;        // normalised, no trailing slash
  authMode: 'osc' | 'static';
  modeOverridden: boolean;
  oscServiceId?: string;     // osc only; default 'eyevinn-tams-gateway'
  tokenEnc?: string;         // static only; "encv1:…", NEVER plaintext, NEVER returned
  createdAt: string;
  updatedAt: string;
}

/** ProductionDoc.tamsCapture — stored settings; absent field = instance default. */
export interface TamsCaptureSettings {
  enabled: boolean;
  connectionId?: string;
  program?: boolean;
  segmentMs?: number;
  retentionS?: number;
  container?: 'mpegts' | 'mp4';
  videoBitrateKbps?: number;
}

/** ProductionDoc.tamsCaptureRun — what this activation built. Set on activate, cleared on deactivate. */
export interface TamsCaptureRun {
  connectionId: string;
  segmentMs: number;
  credential: 'n/a' | 'pushed' | 'pending';
  flows: Array<{
    role: 'pgm' | 'iso';
    sourceId: string | null;
    mixerInput: string | null;
    tamsKey: string;
    label: string;
    blockId: string;           // internal, stripped from responses
  }>;
}

/** ProductionDoc.tamsCredentialKeys — Strom PAT keys this production owns (internal, stripped). */
export interface TamsCredentialKey {
  stromFlowId: string;
  retireAt: string | null;     // null while the flow runs
}
```

Additions:

- `ProductionSourceAssignment.capture?: true` (stored only when true, like `record`).
- `ProductionDoc.tamsCapture?`, `tamsCaptureRun?`, `tamsCredentialKeys?`.
- `ActivationWarning` union: the two types in §4.4.
- Runtime per-block state (`tamsFlowId`, `lastSegmentEnd`, `lastSegmentAt`, `lastError`) lives
  **in memory** in a `tams-capture-state` service keyed by `(stromFlowId, blockId)`; it is not
  written to CouchDB per segment. After an open-live restart it is empty until the next event
  (state `starting`), which is accurate within one segment.
- Log redaction: `tokenEnc` and `api_token` added to `log-redact.ts` and the Fastify redact paths.

### 5.2 SSRF helper

`tamsGatewayHost(url, trusted)` in `url-validation.ts`: parse with `new URL` (special scheme, so
safe per repo-patterns), refuse user info, refuse a host `isPrivateHost()` flags unless it matches
`TRUSTED_TAMS_HOSTS` with the shared matcher (ADR-009 D2). `http:` only with a trusted host.
Applies to create, patch, `/test`, and activation (§4.2 step 3). Strom has its own allowlist for
SATs (`STROM_TAMS_ALLOWED_GATEWAYS`); open-live's check is about what `API_KEY` holders may point
open-live's `/test` request and Strom at.

### 5.3 Migration strategy

> **Superseded by OL-82 (ADR-015 A16).** OL-81 documents are dropped by an idempotent startup clean-up (new spec §4.2). See `docs/specs/tams-storage-output.md`.

Additive only. No backfill: absent `tamsCapture` = capture off; absent `capture` = not captured;
absent `tamsCaptureRun` / `tamsCredentialKeys` = nothing to do. Old documents read unchanged; no
migration marker. Rollback to an older open-live leaves the fields unread; keys already pushed to
Strom stay until Strom restarts (memory only), which is harmless.

## 6. PAT key lifecycle on Strom (OSC auth, ADR-015 D7a)

A sweep in a new `tams-credential-sweep` service, every `TAMS_PAT_SWEEP_S` (default 300 s), started
in `connectDbAndInit()` (repo-patterns: CouchDB at boot), only when `config.oscPat` is set:

1. `GET /api/osc/pat` → `keys` registered on Strom.
2. For each production with `tamsCredentialKeys` (CouchDB `find` with explicit `limit`):
   - key active (`retireAt: null`) or retired and `retireAt > now`: `PUT /api/osc/pat/{key}`
     every round, listed in `keys` or not (covers a Strom restart, a failed push at activation,
     and another tenant deleting or overwriting the key on the shared Strom, whose key store is
     not tenant-scoped; ADR-015 A15). `PUT` is idempotent. Only keys in the production's own
     `tamsCredentialKeys` are touched; a key Strom lists that no production owns is left alone;
   - retired and `retireAt <= now`: `DELETE /api/osc/pat/{key}`, then drop it from the doc.
3. Production delete: `DELETE /api/osc/pat/{key}` for all its keys before the doc is removed
   (segments still parked for that production are then left to Strom's park limits).

The sweep runs one Strom call per key at most per interval; failures are logged (key only, never
the PAT) and retried next round. `GET /api/osc/pat` returns only key names, never tokens.

## 7. Service Interactions

```mermaid
sequenceDiagram
    autonumber
    participant ST as Studio
    participant OL as open-live
    participant DB as CouchDB
    participant OSC as OSC token service
    participant SM as Strom (shared)
    participant GW as TAMS Gateway
    participant OR as Open Replay

    ST->>OL: POST /api/v1/tams-connections {gatewayUrl, authMode: osc}
    OL->>DB: insert TamsConnectionDoc
    ST->>OL: POST /api/v1/tams-connections/:id/test
    OL->>OSC: PAT → SAT (eyevinn-tams-gateway)
    OL->>GW: GET /service (Bearer SAT)
    GW-->>OL: 200
    ST->>OL: PUT /productions/:id/tams-capture {enabled, connectionId, segmentMs}
    ST->>OL: PUT /productions/:id/sources/video_in_2/capture {capture: true}

    ST->>OL: POST /productions/:id/activate
    OL->>SM: GET /api/blocks (capability: segment_duration_ms + tams_key)
    OL->>OSC: PAT → SAT (credential check, cached)
    alt capability or credential missing
        OL->>OL: build flow without TAMS, warning tams-capture-unavailable
    else ok
        OL->>OL: build flow with TAMS branches (after time_offset)
    end
    OL->>SM: POST /api/flows (create) → flowId
    OL->>SM: PUT /api/osc/pat/{flowId} {pat}
    OL->>SM: POST /api/flows/{flowId}/start
    alt start refused and flow has TAMS blocks
        OL->>SM: DELETE /api/osc/pat/{flowId}, delete flow, create + start without TAMS
        OL->>OL: warning tams-capture-unavailable (strom-refused)
    end
    OL->>DB: tamsCaptureRun, tamsCredentialKeys
    loop every segment, per TAMS Output
        SM->>OSC: PAT(flowId) → SAT (cached)
        SM->>GW: allocate object, PUT media, POST /flows/{id}/segments
        SM-->>OL: event TamsSegmentRegistered {block_id, tams_flow_id, timerange}
    end
    ST->>OL: GET /productions/:id/tams-capture (poll 5 s)
    OL-->>ST: status per flow (writing / stalled / error)
    OR->>GW: GET /flows (tags openlive-*), segments
    OR->>SM: timeline player tams+https://…/flows/{id}

    Note over SM,GW: gateway down → segments park on disk, drainer uploads later
    ST->>OL: POST /productions/:id/deactivate
    OL->>SM: stop + delete flow (PAT key kept, retireAt = now + TAMS_PAT_RETAIN_S)
    loop sweep every TAMS_PAT_SWEEP_S
        OL->>SM: GET /api/osc/pat; PUT every unexpired key; DELETE expired keys
    end
```

## 8. Studio (open-live-studio)

> **Superseded by OL-82 (ADR-015 A16).** The Studio contract is new spec §8 (OL-83): TAMS gateway on the Storage tab, TAMS output on the Outputs tab, feed choice on the production's output slot. The indicators of §8.3 stay, shown next to the feed choice. See `docs/specs/tams-storage-output.md`.

### 8.1 Connections

Settings → Connections gains "TAMS gateways", following the storage-connections page: list,
create/edit form (name, gateway URL, auth mode with "detected from URL" note, OSC service id
under "advanced", token field write-only with "token set" state), delete (shows the `409`
production list), "Test" (shows stage and error).

### 8.2 Production settings → "Replay capture (TAMS)"

Enable switch, connection picker (link to create one), "Capture program" switch, segment length
(number, ms, 200 to 10 000, with "default 500"), rolling buffer (off / seconds), container
(MPEG-TS / MP4), capture bitrate. Next to the segment length: "Expected replay delay ≈ 1.5 to 2.2 s"
from `expectedDelayMs`. A banner when `capability.state` is `missing`: "This Strom cannot capture
to TAMS yet (needs a release after v0.8.4)". "Applies from the next activation" when the
production is active.

### 8.3 Per-source

In the source assignment row, a "Replay" toggle next to the ISO "Record" toggle, calling §3.3.
When `capturedVia` differs, show "captured via video_in_N". During a live production, a small
indicator per captured source (and one for PGM) from `status.flows[].state`: green writing, amber
starting/stalled, red error (tooltip with `lastError`). Activation warnings already surface as
toasts.

## 9. Configuration

### 9.1 open-live env vars

| Var | Default | Range | Meaning |
| --- | --- | --- | --- |
| `TAMS_SEGMENT_MS` | 500 | 200 to 10 000 | Default segment length. |
| `TAMS_RETENTION_S` | 0 | 0, or 30 to 2 592 000 | Default rolling buffer (0 = keep all). A shared dev or staging store must set a bound: with 0, Open Replay's dev store filled up after about three hours with three 720p streams (ADR-015 A13). |
| ~~`TAMS_VIDEO_BITRATE_KBPS`~~ | — | — | **Removed by OL-93**: capture encodes use the storage encode rule; a set value only logs a warning. |
| `TAMS_MAX_INPUTS` | 8 (4 before OL-89) | 0 to 16 | Max captured inputs per production (0 = program only). |
| ~~`TAMS_CONNECTION_KEY`~~ | — | — | **Removed by OL-82**: static tokens use the storage-connection key source (`STORAGE_CONNECTION_KEY`, else the shared stored key); a set value only logs a warning (new spec §9.1). |
| `TRUSTED_TAMS_HOSTS` | empty | comma-separated IPs/CIDRs | Private gateway hosts allowed (ADR-009 D2 matcher). |
| `TAMS_PAT_RETAIN_S` | 86 400 | 0 to 604 800 | How long a deactivated flow's PAT stays on Strom for draining. |
| `TAMS_PAT_SWEEP_S` | 300 | 30 to 3600 | PAT key sweep interval. |
| `TAMS_AUDIO_PASSTHROUGH` | `auto` | `auto`, `off` | OL-105 (ADR-015 A20): `auto` records a captured SRT input's sound from the input's encoded outputs when the Strom advertises `encoded_audio_outputs` and `encoded_audio_codec`; `off` always encodes (flow identical to before OL-105). Any other value is a `FatalStartupError`. |

Parsed with the existing `parseIntRangeEnv` idiom; an out-of-range value is a `FatalStartupError`
(repo-patterns). Existing `OSC_ACCESS_TOKEN` / `OSC_PAT` is the PAT used for `osc` connections.

### 9.2 Strom-side configuration

None required from open-live. Relevant Strom env (operator's, documented only):
`STROM_TAMS_ALLOWED_GATEWAYS` (to send SATs to a non-OSC gateway; not needed on OSC),
`STROM_TAMS_PARK_MAX_TOTAL_MB` / `STROM_TAMS_PARK_MIN_FREE_MB` (park limits),
`STROM_TAMS_PARK_DIR`.

### 9.3 OSC

Nothing new on the platform. A customer who wants capture on OSC creates an `eyevinn-tams-gateway`
instance (with CouchDB and MinIO) in the same tenant as the open-live instance, and a TAMS
connection pointing at it with `authMode: osc`.

## 10. Open Questions and resolutions

| # | Question | Resolution | Who |
| --- | --- | --- | --- |
| OQ1 | OSC auth on the shared Strom: who registers the PAT, whose PAT; or a static token per connection? | open-live pushes its own `OscAccessToken` per Strom flow id (`PUT /api/osc/pat/{flowId}`) before start, keeps it `TAMS_PAT_RETAIN_S` after deactivate for draining, re-pushes after Strom restarts, deletes on expiry/production delete. Static token only for gateways outside OSC (the OSC gateway has no `API_TOKEN` option and its gate takes only SATs). ADR-015 D7a. | Architect proposal; **PM (`svensson00`) confirms at spec review**, as requested on the issue. Does not block Phase 2 start. |
| OQ2 | Same source on two mixer inputs: one TAMS flow or two? | One. Keyed by source; the lowest flagged stored pad captures; others get `tams-capture-skipped: duplicate-source`. Two would need a second key scheme and would show Open Replay two identical angles. | Decided (team). |
| OQ3 | Audio: should inputs write audio; which program tracks? | Inputs write their own audio as one AAC track (cheap, needed for future replay audio); inputs without audio write video only. Program writes the main mix only (`PGM`). More program tracks are a later additive change (`num_audio_tracks` + `audio_labels`). | Decided (team). |
| OQ4 | Retention default on OSC: rolling buffer or keep all? | Default 0 (keep all), matching file recordings, which are also kept; the store is the customer's own gateway and bucket, so cost lands where the choice is made. Per-production override and `TAMS_RETENTION_S` instance default. Studio shows the setting next to the segment length. | Decided (team). PM may change the default at review; it is one env default, no design change. |
| OQ5 | Clip protection against retention | Out of scope. Strom's hook is unused; with the keep-all default nothing is deleted. Open Replay copies a clip to its own flow if it must survive a rolling buffer. | Decided (team). |
| OQ6 | TAMS as source of file recordings | Out of scope; separate ADR when wanted. | Deferred, not blocking. |
| OQ7 | Should ISO recording and TAMS share an encoder? | No (different taps). ADR-015 A2. | Decided (team). |
| OQ8 | Flow ids for status: gateway read-back or Strom events? | Strom events. ADR-015 A5. | Decided (team). |
| OQ9 | Open Replay live margin | Leave `margin_ms` unset; Strom follows the segment length. Follow-up issue on Open Replay. | Decided (team); filed by orchestrator. |
| OQ10 | Which source types can be captured? | Any source that reaches the mixer (capture is of what the mixer sees). | Decided (team). |

Only OQ1 waits on a human, and only as a confirmation; the spec is buildable as written.

## 11. Acceptance (epic)

1. With capture on, program and each selected input appear in the gateway as one flow each, with
   the §4.5 tags, within one segment length of activation.
2. Open Replay lists them and plays them in a group, angles aligned to within one frame at the same
   TAI instant as PGM.
3. Replay delay behind live measured at S = 1000 ms and S = 500 ms on the dev OSC environment using
   a burnt-in reference timestamp (Strom Reference Timestamp block), reported against the ADR
   budget.
4. Deactivate and re-activate: the same TAMS flow ids continue, no overlapping segments (strom#965).
5. Gateway stopped 5 minutes during a live production: program and SRT outputs unaffected; capture
   catches up after the gateway returns, no missing segments.
6. On a Strom without `segment_duration_ms` / `tams_key`: production goes on air with
   `tams-capture-unavailable` (`strom-capability-missing`) and no TAMS blocks in the flow.
7. Strom restarted while a production is captured on OSC: within one `TAMS_PAT_SWEEP_S` the key
   is registered again and parked segments drain.
8. An input with no audio, and a WHIP guest slot nobody has joined, do not stall program or other
   captures (strom#937, #938).
9. Each input is captured at its own width and height; program is at `pgm_resolution`
   (ADR-015 A17, which replaces A11).
10. The sources of a production can be selected with `openlive-production` and `openlive-role=iso`
    together, without the program, and ordered by `openlive-input` (ADR-015 A12, A14).

## 12. Decomposition (machine-completable tickets)

> **Superseded by OL-82 (ADR-015 A16).** Tickets 1 to 6 are done (OL-81). The OL-82/OL-83 tickets are in new spec §12; ticket 7 (verification) is rescoped there as OL-82 ticket 6. See `docs/specs/tams-storage-output.md`.

Upstream first; tickets in one row can run in parallel.

| # | Repo | Ticket | Blocked by |
| --- | --- | --- | --- |
| 1 | open-live | `TamsConnectionDoc`, crypto key source (`TAMS_CONNECTION_KEY`), `tamsGatewayHost`, CRUD + `/test` routes, OpenAPI, log redaction, tests. | — |
| 2 | open-live | Production `tamsCapture` settings + per-source `capture` routes, env vars §9.1, view changes, config export/import section, tests. | 1 |
| 3 | open-live | Flow generator: capability check, connection resolution, §4.3 selection, §4.5 blocks, §4.4 warnings, §4.6 PAT push + start fallback, `StromClient.osc.*`, tests (flow JSON snapshots per case). `security-engineer` review of PAT handling in the PR. | 2 |
| 4 | open-live | Capture status: event dispatch in `strom-recorder-events.ts`, in-memory state, `GET …/tams-capture` status, `tamsCaptureState` on the production view, PAT key sweep §6, deactivate/delete paths, tests. | 3 |
| 5 | open-live-studio | TAMS connections page (§8.1). | 1 deployed to staging |
| 6 | open-live-studio | Production "Replay capture" panel, per-source toggle and indicators (§8.2, §8.3). | 2, 4 deployed to staging |
| 7 | open-live | Agent-run verification on the dev environment against a Strom built from main and a dev `eyevinn-tams-gateway`: acceptance §11 items 1, 3 to 8, with the measured delays in the closing comment. Item 2 needs Open Replay; run when its follow-up is merged. Runner capability needed: deploy a Strom build from main to the dev OSC environment. | 4, 6 |

What a human does next (epic closing comment): confirm OQ1 at spec review; once the next Strom
release is on the OSC shared Strom, nothing further is needed for users beyond creating a gateway
and a TAMS connection.

## 13. Risks (from repo-patterns and this design)

- **Secret leak through the view** (repo-patterns "`toApi()` spreads the whole doc"): connection
  view built field by field; a test asserts `tokenEnc` and `api_token` never appear in any
  response or log line.
- **Two stop paths** (repo-patterns): idle auto-deactivate must share the deactivate teardown for
  unsubscribe and key retirement.
- **Internal fields leaking** (repo-patterns): `tamsCaptureRun.flows[].blockId` and
  `tamsCredentialKeys` stripped from production responses.
- **CouchDB `find` 25-doc default** (repo-patterns): explicit `limit` in the delete-reference check
  and the sweep.
- **Writing a doc twice in one request** (repo-patterns): activation writes `tamsCaptureRun` in the
  same write as the other activation maps.
- **GPU load**: each capture adds an H.264 encode. Default `TAMS_MAX_INPUTS = 8` (4 before OL-89). Verification
  ticket records encoder load at program + 4 inputs.
- **`tams_key` claim conflict** refusing the whole flow: §4.6 fallback.
- **Unknown-property silence** on old Strom: capability check requires both properties.
- **PAT on the shared Strom**: memory only, per-flow key, deleted after `TAMS_PAT_RETAIN_S`;
  `security-engineer` review in ticket 3.
- **Gateway index load** at short segments: default 500 ms; documented in Studio hint.
