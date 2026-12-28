# ADR-015: Open Live writes program and chosen inputs to TAMS with Strom's TAMS Output, with segment length as a per-production latency setting

**Date**: 2026-11-30
**Status**: Proposed (configuration model amended by [A16], 2026-12-02)

> **[A16] (OL-82, Eyevinn/open-live#657; Studio Eyevinn/open-live-studio#275).** Before release, TAMS
> is configured like other storage and outputs: the gateway is a storage connection of `kind: 'tams'`,
> the writing settings are a new output type `tams`, and the production's `tams` output assignment
> carries `feeds` (program and source ids). This changes Decisions 2 (container choice), 6, 7 and 9
> (status route) as marked below; the title's "per-production latency setting" now reads "per `tams`
> output". The flow design does not change. Contract: `docs/specs/tams-storage-output.md`.

> Phase 1 for Eyevinn/open-live#643 (OL-81). Full contract in `docs/specs/tams-capture.md`.
> This ADR adopts the PM team's draft ADR in the issue body (proposal-reviewer APPROVE
> 2026-11-30) and amends it where the code says otherwise. Every amendment is marked
> **[A<n>]** and listed under "Amendments to the draft". The OSC auth approach (D7a) is the
> architect's proposal that the PM (`svensson00`) asked for on 2026-11-30T19:42Z; the PM
> confirms or adjusts it at spec review.
>
> Sources read for this ADR (2026-11-30): Eyevinn/strom `1654bec` (main, after #1315:
> `backend/src/blocks/builtin/tams_output.rs`, `backend/src/tams/{auth,drain,segmenter,uploader,tai_mapping}.rs`,
> `backend/src/osc/mod.rs`, `backend/src/api/osc.rs`, `types/src/events.rs`,
> `backend/src/blocks/builtin/mediaplayer/replay/timeline.rs`, `docs/CHANGELOG.md`),
> Eyevinn/tams-gateway README (`9699341`), the OSC catalog schema of `eyevinn-tams-gateway`,
> Eyevinn/open-live `395629b` (`src/lib/flow-generator.ts`, `src/lib/default-flow.ts`,
> `src/lib/input-recording.ts`, `src/lib/strom-token.ts`, `src/lib/intercom-connection.ts`,
> `src/services/strom-capabilities.ts`, `src/services/strom-recorder-events.ts`, `src/config.ts`,
> `src/db/types.ts`, ADR-009, ADR-011, ADR-013), and the state of Eyevinn/strom#937, #938, #965, #966.

## Context

Open Replay reads camera and program flows from a TAMS store and plays them in Strom timeline
players (`tams+https://<gateway>/flows/<flow_id>`). It has no capture of its own by design ("Open
Replay is a TAMS reader, not a recorder"). For Open Replay to work on an Open Live production,
Open Live has to put its sources and its program output into TAMS while the production is live.

What exists today:

- **Open Live recordings** (ADR-011): program and up to `RECORDING_MAX_INPUTS` inputs are written
  by `builtin.liverecorder` to fMP4 parts on the Strom host, cut every `RECORDING_SEGMENT_SECS`
  (default 600 s), uploaded by open-live. Ten-minute parts are useless for near-live replay and
  are not time-indexed. ISO inputs are tapped **before** `time_offset`
  (`flow-generator.ts:1421-1426`).
- **Strom `builtin.tams_output`** (strom main `1654bec`) writes pre-encoded video and audio to an
  Eyevinn TAMS Gateway. It cuts segments itself on a TAI grid (own segmenter, appsinks with
  `sync=false async=false`, `tams_output.rs:900-925`), uploads each as a media object, registers it
  with its timerange and an `X-Idempotency-Key`, parks segments on disk when the gateway is down and
  drains them with one server-wide drainer that never holds back the live edge
  (`tams/drain.rs:1-56`). Exposed properties (`tams_output.rs:1878-2000`, `tams/auth.rs:107-150`):
  `gateway_url`, `container` (`mpegts` default | `mp4`), `auth_mode` (`static` default | `osc`),
  `api_token`, `osc_service_id`, `label`, `description`, `tags`, `num_video_tracks` (0/1),
  `num_audio_tracks`, `audio_labels`, `audio_languages`, `segment_duration_ms` (default 2000,
  min 200), `retention_s` (0 = keep all, else ≥ 30), `tams_key`, `tams_source_id`. Pads:
  `video_in_0`, `audio_in_<k>`. Raw media is refused.
- **TAMS ids are deterministic**: UUID v5 of `"<key>:<suffix>"` in a fixed namespace, where key is
  `tams_key` or `<strom flow id>/<block id>` (`tams_output.rs:340-370`). Two **running** TAMS
  Outputs whose ids collide on one gateway make the second flow **fail to build**
  (`claim_tams_flows`, `tams_output.rs:410-450`).
- **Strom emits** `TamsSegmentRegistered { flow_id, block_id, tams_flow_id, object_id, timerange }`
  and `TamsError { flow_id, block_id, error }` on its event socket (`types/src/events.rs:339-358`),
  which open-live already consumes for recorder events (`strom-recorder-events.ts`).
- **Strom's OSC auth** (`osc/mod.rs`, `api/osc.rs`): in `auth_mode: osc` the block mints SATs from
  the PAT registered under a **credential key equal to the Strom flow id**
  (`PUT /api/osc/pat/{key}`, body `{ "pat": "..." }`, held in memory only), falling back to the
  instance default PAT (`STROM_OSC_PAT` / `OSC_ACCESS_TOKEN`). A missing PAT does **not** fail the
  build: the block warns and its segments park until a PAT arrives; `PUT` wakes the drainer
  (`tams_output.rs:1168-1180`, `api/osc.rs:70`). A SAT is only sent to an HTTPS OSC host of the
  service, or to a gateway in `STROM_TAMS_ALLOWED_GATEWAYS`; otherwise `auth_mode: osc` **fails
  the build** (`tams/auth.rs:47-62`).
- **On OSC the Strom is the platform-hosted shared Strom** (open-live `config.ts:550-570`), used by
  many tenants. The per-flow credential key exists for exactly this tenant isolation.
- **The OSC TAMS gateway** (`eyevinn-tams-gateway`) has no API-token option in its catalog
  schema; it runs with `API_TOKEN` unset behind the OSC ingress gate, which accepts only a SAT
  (tams-gateway README, "Which layer authenticates"). A static token therefore cannot be used
  against an OSC-hosted gateway.
- **Strom's replay reader** computes its live margin as edge step + 400 ms, clamped 800 to 3000 ms
  (`timeline.rs:75-77`). Open Replay sends a fixed `REPLAY_LIVE_MARGIN_MS = 1500`.
- **open-live already holds an OSC PAT** on OSC instances (`config.oscPat`, the platform-mapped
  `OscAccessToken`, `config.ts:237-245`) and already exchanges it for other services' SATs
  (`getOscServiceToken`, `strom-token.ts:65`; intercom `osc` mode, ADR-013).

Release state: `segment_duration_ms`, sub-second segments, the TAI grid, `tams_key`, `retention_s`,
audio labels, the server-wide drainer and idempotent registration are all under **[Unreleased]**
in Strom's CHANGELOG. The latest release, v0.8.4 (2026-11-18), still has whole-second
`segment_duration_secs`. This feature depends on the next Strom release reaching the OSC shared
Strom.

Strom issues named by the draft, checked against `1654bec` [A7]:

| Issue | GitHub state | State in code at `1654bec` |
| --- | --- | --- |
| strom#937 (empty muxed track stalls the others) | open | Addressed by the new segmenter: a lagging track no longer holds a segment (`segmenter.rs:483`, "closing a segment without waiting for a lagging track"), and PIDs are fixed so a fragment that lacks a track does not move the others (`tams_output.rs:80-87`). Still open on GitHub; open-live also avoids it (D5: no audio track for an input without audio). |
| strom#938 (late first data flips the flow to PAUSED) | open | Not reachable for TAMS Output: it no longer uses `splitmuxsink`; its appsinks neither sync nor preroll (`tams_output.rs:900-925`). Still applies to the Recorder. |
| strom#965 (duplicate registration after a lost response) | open | Addressed: a retry reuses the allocated object and the same idempotency key (`uploader.rs:36, 483-520, 707-720`). |
| strom#966 (segments stamped by arrival time) | open | Addressed for alignment within one pipeline: one TAI mapping per pipeline shared by every TAMS Output (`tai_mapping.rs:1-40`, cited at `tams_output.rs:1238`). Absolute wall-clock accuracy on a monotonic clock still drifts (tens of ppm). |

None blocks this design; the acceptance tests (spec §11) exercise each.

Constraints:

- A TAMS problem must never take the program off air or back-pressure the mixer (ADR-011:
  "a recording may drop, the program must not").
- Strom refuses to start a flow that names a block it does not have; an unknown **property** is
  silently ignored, so a v0.8.4 Strom would accept `tams_key` and `segment_duration_ms` and ignore
  them. open-live's capability check is the only guard.
- open-live creates a new Strom flow with new block ids on every activation; replay must keep the
  earlier part of a production across re-activation.
- TAMS Output accepts only encoded media.
- Latency between Open Live and Open Replay must be tunable; segment length is the main lever.

## Decision

1. **The writer is Strom's `builtin.tams_output`, inside the production's own Strom flow.** No
   second ingest service, no upload of finished files, no TAMS media client in open-live.
   open-live generates the blocks and links, as it does for the Live Recorder. TAMS capture is a
   separate output from file recording; both can run in one production, neither depends on the
   other (capture does not need a `recording` output).

2. **What is written.** One TAMS Output for program (`role=pgm`, on by default when capture is
   enabled) and one per **source** the operator marks for capture (`role=iso`). Default container
   `mpegts`: one muxed `format:multi` flow per source, which Open Replay lists as one stream and
   Strom's replay reader plays. `mp4` is allowed per production ([A16]: per `tams` output).

3. **Stable identity across activations.** `tams_key` = `<productionId>/pgm` for program and
   `<productionId>/src/<sourceId>` for a source. A source assigned to two mixer inputs is captured
   **once** [A6] (spec §4.3), so open-live never generates two blocks with the same key. Tags (ids
   and numbers only, because Strom splits `tags` on `,` then on the first `=` with no escaping,
   `tams_output.rs:207-225`): `openlive-production=<id>`, `openlive-role=pgm|iso`,
   `openlive-source=<sourceId>` (iso only), `openlive-input=<n>` (iso only: the stored pad index, an
   integer) [A12], `openlive-segment_ms=<n>`. Tag names have no dot [A14]. A consumer selects the
   sources of a production with `openlive-production=<id>` **and** `openlive-role=iso`: the program
   flow carries the first tag too, so that tag alone also returns the program [A12]. Human-readable
   names go in
   `label` (`<production name> – <source name>`, `<production name> – PGM`).

4. **Where the taps are.** Inputs: **after** the input's `time_offset` blocks (`<offset>:out`,
   `<audio offset>:out`), i.e. what the mixer sees, so a TAI instant shows the same moment on every
   angle and on PGM. Program: the vision mixer's raw `pgm_out` and the audio mixer's `main_out`,
   not `Enc PGM`.

   **One picture size for every captured video flow [A11].** Program is the mixer's output, so it is
   already `pgm_resolution`. An input is tapped after its offset, so it keeps the source's own size;
   each captured input therefore goes through a `builtin.videoformat` (`resolution:
   <pgm_resolution>`) between its leaky queue and its encoder. Why: a replay reader needs every
   camera of a group to be the same size. Open Replay refuses to start a replay whose cameras differ
   in width or height, and Strom's replay reader never shows a camera whose decoded width, height,
   pixel format or interlace mode differs from the first (`replay/player.rs:1179-1199`, Strom
   `4a6690f1`; frame rate is not compared). Without this step a production with sources of different
   sizes records fine and does not replay. Evidence: a prototype of this capture (`Eyevinn/open-live`,
   branch `feat/tams-input-tap` @ `8cde8cd`) put `builtin.videoformat` before the TAMS encoder, and
   all recordings came out at one size.

   A11 sets `resolution` only, never `framerate`: Strom's `builtin.videoformat` has its `videorate`
   removed (`backend/src/blocks/builtin/videoformat.rs` lines 5, 19 and 135-139, Strom `1654bec2`),
   so a `framerate` there is only a caps constraint and can fail negotiation on a source with another
   rate; the reader does not need it. A11 makes the **size** uniform. Pixel format is uniform in
   practice because every input goes through the same `builtin.videoenc`; interlace mode is not
   handled, so an interlaced source among progressive ones is still refused by the reader (known gap;
   #649 can check it).

5. **Own encoders, GOP from the segment length, leaky queues.**
   - Program gets a dedicated `builtin.videoenc` ("Enc TAMS PGM"); using `Enc PGM` would push a
     keyframe per grid point into SRT, RTMP and file recording.
   - Every captured input gets its **own** `builtin.videoenc`. It is **not** shared with the ISO
     file recorder's encoder [A2]: ISO taps before the offset, TAMS after it, so they encode
     different signals.
   - `keyframe_interval` = `max(1, round(segmentMs × fps / 1000))` with fps from the production's
     `pgm_framerate`; Strom's per-grid-point keyframe requests (always honoured since the
     [Unreleased] videoenc change) are what guarantees the boundary.
   - Audio via `builtin.audioenc` (`codec: aac`). Program writes the main mix only (`audio_labels:
     PGM`); an input writes its own audio as one track. An input with no audio branch in the flow
     gets `num_audio_tracks: 0` [A8], so no track is ever permanently empty (strom#937).

     **[A20]** A captured **SRT** input on a Strom whose `builtin.mpegtssrt_input` advertises
     `encoded_audio_outputs` and the AAC guarantee (`encoded_audio_codec: aac`, proposed Strom
     sub-issue) records each track from `audio_enc_out_k` through its own `time_offset` block, with no
     `builtin.audioenc`. Every other input, program, and any Strom without both properties keep
     `builtin.audioenc`. See A20.
   - Every TAMS branch starts with a leaky queue (`leaky: downstream`, 1 s), as ISO recording.

6. **Latency configuration is per production, with instance defaults.**

   **[A16]** Now **per `tams` output**, with the same instance defaults. A `tams` output is a reusable
   catalogue item that may be assigned to several productions; a production that needs another
   latency uses another `tams` output. Still not one global setting per instance (that alternative
   stays rejected). The table below keeps its ranges and defaults; the settings are
   `OutputDoc.tams.{segmentMs, retentionS, container, videoBitrateKbps}`.

   **[A19]** `container` and `videoBitrateKbps` are no longer settings (OL-93): the last two rows of
   the table below are replaced by "always `mpegts`" and "the storage encode rule". See A19.

   | Setting | Strom property | Range | Default |
   | --- | --- | --- | --- |
   | Segment length | `segment_duration_ms` | 200 to 10 000 ms (integer) | `TAMS_SEGMENT_MS`, 500 |
   | Rolling buffer | `retention_s` | 0 (keep all) or 30 to 2 592 000 | `TAMS_RETENTION_S`, 0 [A9]; dev and staging set a bound [A13] |
   | Container | `container` | `mpegts`, `mp4` | `mpegts` |
   | Capture video bitrate | encoder `bitrate` (kbps) | 500 to 50 000 | `TAMS_VIDEO_BITRATE_KBPS`, 4000 |

   `TAMS_MAX_INPUTS` (0 to 16, default 4; 8 since OL-89) caps captured inputs like `RECORDING_MAX_INPUTS`.
   Settings are read at activation; a change applies from the next activation. Studio shows the
   expected replay delay next to the segment length (spec §8.3).

7. **Where it is written: a `TamsConnection` resource (ADR-009 pattern).** CRUD under
   `/api/v1/tams-connections` with a `/test` route. Fields: name, `gatewayUrl`, `authMode`
   (`osc` | `static`), `oscServiceId` (default `eyevinn-tams-gateway`), and for `static` an optional
   token stored `encv1:` in the **shared** credential-key family with its own override env var
   `TAMS_CONNECTION_KEY` (ADR-009 D1), write-only (`tokenSet`). A private/loopback gateway host is
   refused unless it matches `TRUSTED_TAMS_HOSTS` (the shared `TRUSTED_SRT_HOSTS` matcher,
   ADR-009 D2). A production references one connection. Open Replay is configured with the same
   gateway.

   **[A16]** The `TamsConnection` resource becomes a **storage connection of `kind: 'tams'`**
   (`StorageConnectionDoc` union on `kind`, absent = `s3`) under `/api/v1/storage-connections`, with
   the same fields, URL rules, private-host allowlist (`TRUSTED_TAMS_HOSTS`) and `/test` probe. The
   token moves to the storage-connection key source (`STORAGE_CONNECTION_KEY`, else the shared stored
   key; same ADR-009 D1 family), and `TAMS_CONNECTION_KEY` is removed. "A production references one
   connection" becomes "a production reaches its connection through its one assigned `tams`
   output" (`OutputDoc.connectionId`). `role` does not apply to a `tams` connection; clip sources and
   recording outputs refuse it, and a `tams` output refuses an `s3` one. 7a (OSC auth) is unchanged.

   **7a. OSC auth: `auth_mode: osc` with open-live's own OSC PAT pushed per Strom flow; a static
   token only for gateways outside OSC.** [A1] (architect proposal, PM confirms at spec review)
   - Who registers the PAT: **open-live**, on every activation that captures, after
     `flows.create` and before `flows.start`: `PUT /api/osc/pat/{stromFlowId}` with
     `{ "pat": config.oscPat }`.
   - Whose PAT: the **open-live instance's own** `OscAccessToken` (`config.oscPat`), i.e. the
     tenant that owns the open-live instance. The TAMS gateway must be an instance in that same
     tenant (the SAT is tenant-scoped). This is the same credential and the same rule that
     intercom `osc` mode already uses (ADR-013), so no new secret is introduced.
   - The block gets `auth_mode: osc`, `osc_service_id: <connection.oscServiceId>`, and no
     `api_token`. The PAT never enters the flow JSON.
   - Lifetime: the key stays registered while the flow runs and for `TAMS_PAT_RETAIN_S`
     (default 86 400 s) after deactivate, so the server-wide drainer can still upload what was
     parked (it looks the PAT up by the same flow id, `drain.rs:36-41`). A periodic sweep re-pushes
     every key that should be registered, whether or not `GET /api/osc/pat` lists it [A15] (Strom
     restarted: PATs are memory-only; and the key store is not tenant-scoped, so a listed key may
     hold another value) and deletes expired ones; production delete deletes its keys at once.
   - `static`: the decrypted token goes in the block's `api_token`. Only for self-hosted gateways
     that set `API_TOKEN`; refused for an OSC gateway host (its gate accepts only SATs).
   - What it needs on OSC: nothing new to provision on the platform. It needs (1) the
     `OscAccessToken` mapped into the open-live instance (already true for OSC-hosted open-live),
     (2) an `eyevinn-tams-gateway` instance (plus its CouchDB and MinIO) in the **same tenant** as
     the open-live instance, and (3) a shared Strom release after v0.8.4 (the per-key PAT API is
     already released; the TAMS properties are not). The shared Strom already reaches the OSC token
     service.

8. **Capability detection, failing toward "on air without capture".** At activation open-live
   reads Strom's block list (as ADR-011) and requires `builtin.tams_output` with **both**
   `segment_duration_ms` and `tams_key` in `exposed_properties` [A3]; an unreadable block list
   counts as missing. It resolves the connection (exists; `osc`: `config.oscPat` set and a SAT for
   the gateway's service can be minted; `static`: token decrypts). If any check fails the
   production activates **without** TAMS blocks and gets a `tams-capture-unavailable` activation
   warning with a machine-readable `reason`. In addition [A4], if `flows.start` fails on a flow that
   contains TAMS blocks, open-live deletes it and builds and starts it once more without them, with
   the same warning (`reason: strom-refused`): this covers the `tams_key` claim conflict and any
   TAMS-only build error. The program is never held back for TAMS.

9. **Status from Strom events, not from the gateway** [A5]. open-live records which TAMS Outputs
   the activation built (key, role, source, block id, segment length) and keeps per-block runtime
   state from Strom's `TamsSegmentRegistered` (gives the TAMS flow id, last timerange and time) and
   `TamsError` events on the shared Strom event socket. This is served at
   `GET /api/v1/productions/:id/tams-capture` ([A16]: `GET /api/v1/productions/:id/tams-status`) and summarised on the production resource; Studio
   shows a capture indicator per captured source. open-live does not query the gateway for status
   and does not reimplement Strom's id derivation.

10. **Open Replay follow-up** [A10]: Open Replay should stop sending a fixed
    `REPLAY_LIVE_MARGIN_MS` and send `live` without `margin_ms`, so Strom's margin (edge step +
    400 ms, clamped 800 to 3000 ms) follows the segment length. The `openlive-segment_ms` tag stays
    for consumers that need it. Filed by the orchestrator on Open Replay after this ADR is accepted.

## Latency budget (estimates, measured in the final verification ticket)

```
segment length S            the segment must be complete before it is uploaded
+ upload + register         one PUT of S of media + one segment POST (≈ 100 to 300 ms)
+ reader poll               the replay reader polls at segment cadence: 0 to S
+ live margin M             Strom default: clamp(S + 400 ms, 800, 3000)
```

Expected delay behind live: **low = S + 100 + M, high = 2·S + 300 + M** (ms).

| S | M | Rough replay delay |
| --- | --- | --- |
| 2000 ms (Strom default) | 2400 | 4.5 to 6.7 s |
| 1000 ms (the earlier default) | 1400 | 2.5 to 3.7 s |
| 500 ms (Open Live default) | 900 | 1.5 to 2.2 s |
| 200 ms (Strom minimum) | 800 | 1.1 to 1.5 s, margin floor dominates |

Each segment is one object PUT and one index write per flow. Program + 4 inputs at 500 ms is
10 segments/s, 36 000 objects and index rows per hour. That load on the gateway's CouchDB and S3 was
why the default was 1000 ms; A18 moves it to 500 ms because the gateway registers segments in one bulk
write now. Not the minimum: 200 ms stays an opt-in.

## Consequences

**Positive**

- Open Replay works on an Open Live production with no capture of its own and no extra service.
- Latency is a visible per-production operator choice with a known cost.
- Re-activations continue the same TAMS flows, so replay keeps the production's history.
- Gateway outages are absorbed by Strom (park on disk, drain without delaying live).
- No new secret on OSC: the PAT open-live already holds is reused, scoped per flow on the shared
  Strom; no token in the flow JSON in `osc` mode.

**Negative**

- One extra H.264 encode for program and one per captured input on the shared GPU, even when the
  input is also ISO-recorded (A2). Capped by `TAMS_MAX_INPUTS`; GPU metering already counts flow
  time, not encodes.
- Depends on an unreleased Strom; nothing ships to users before the next Strom release is on the
  OSC shared Strom.
- Two parallel capture paths (files and TAMS) until a later decision makes TAMS the source of
  recordings; out of scope.
- The tenant PAT is handed to the platform-operated shared Strom (memory only, never returned,
  per-flow key). That is a wider exposure than today, where open-live only exchanges it itself.
- open-live owns a small PAT-key lifecycle (push, retain, re-push, delete).

**Risks**

- **Strom without the per-flow PAT** (restart lost it, sweep not yet run): segments park and drain
  once the sweep re-pushes (≤ one sweep interval). If the shared Strom has a default PAT of another
  tenant, SATs minted from it are refused by the customer's gateway gate (401/403) and segments park;
  nothing is written to the wrong store. Detection: `TamsError` events → capture state `error`.
- **`tams_key` collision** with a still-running older flow of the same production: Strom refuses
  the whole flow. Mitigation: D8's retry without TAMS; detection: `reason: strom-refused` warning.
- **Grid keyframes on browser (WHIP) guests**: their input is re-encoded, so the grid holds; a
  frozen guest gives a gap in its flow. Detection: Open Replay shows a gap.
- **Monotonic-clock drift** (strom#966 residual): angles stay aligned with each other; absolute TAI
  drifts tens of ppm on a non-TAI/PTP pipeline clock. Mitigation: the production `clock` value.
- **Tag injection**: only generated ids and integers go into `tags`; ids are validated to contain
  no `,` or `=` before use.
- **Gateway load at short segments**: documented sizing; default 500 ms.

## Alternatives considered

- **Upload finished recording parts to TAMS from open-live.** Rejected: latency ≥ one part length
  plus upload, and open-live would reimplement timeranges, idempotency and parking Strom has.
- **Separate ingest workers (one Strom flow per input).** Rejected for the integrated case: double
  ingest and a TAMS timeline that does not match the program's alignment. Stays the model for Open
  Replay without Open Live.
- **Feed TAMS from `Enc PGM`.** Rejected: grid keyframes leak into distribution outputs.
- **Share the ISO recorder's encoder for a captured input** (the draft). Rejected [A2]: different
  taps (pre- vs post-offset).
- **Tap inputs before `time_offset`, like ISO files.** Rejected: Open Replay would have to re-learn
  the operator's alignment.
- **One global segment length per instance.** Rejected: latency needs differ per production.
- **MP4 as default container.** Not chosen: two flows per source to group; kept as an option.
- **OSC auth by a static token per TAMS connection.** Rejected for OSC: the OSC gateway has no
  `API_TOKEN` option and its gate accepts only SATs. Kept for self-hosted gateways.
- **open-live mints a SAT and passes it as `api_token`.** Rejected: SATs expire, `api_token` is
  read at build and not live-updatable, and the drainer of a stopped flow would hold an expired
  token.
- **Rely on the shared Strom's default PAT (`STROM_OSC_PAT`).** Rejected: on a shared Strom that is
  not the customer's tenant, and it gives no tenant isolation.
- **Ask the customer to register a PAT with Strom themselves.** Rejected: a manual, per-activation
  step (flow ids change every activation) that a machine can do.
- **Read flow ids back from the gateway by tag** (the draft's D9). Rejected [A5]: needs a TAMS
  read client and gateway auth in open-live for status only; Strom's events already carry the TAMS
  flow id per block.

- **[A16] Keep OL-81's own TAMS resources** (connection resource, `tamsCapture`, `capture`). Rejected:
  three TAMS-only places to configure where every other output uses storage → output → assignment,
  and a released version would make the change a migration.
- **[A16] `feeds` keyed by mixer input.** Rejected: a source swap on a pad would send a different
  source into a ticked slot under a key that names the old one (#649 observation); source ids match
  `tams_key`.
- **[A16] Only move the gateway to Storage** (the fallback in #657). Not taken: `feeds` is an optional,
  additive field on `{ outputId }`, and the config-file format is unreleased.
- **[A16] Writing settings on the assignment instead of on the output.** Rejected: outputs are where
  writing settings live for every other type; a second latency is a second `tams` output.

## Amendments to the draft

- **[A1]** OSC auth decided: open-live pushes its own `OscAccessToken` per Strom flow id; static
  token only outside OSC (D7a).
- **[A2]** Captured inputs never share the ISO recorder's encoder (draft D5 contradicted D4).
- **[A3]** Capability = `segment_duration_ms` **and** `tams_key` present.
- **[A4]** Correction: unresolved OSC auth does not fail the Strom build (it parks); what fails the
  build is `auth_mode: osc` toward a non-OSC host, and a `tams_key` claim conflict. open-live
  validates the host at connection create and retries start without TAMS blocks.
- **[A5]** Status from Strom events, no gateway read-back.
- **[A6]** "Same source on two mixer inputs" resolved: captured once (lowest stored pad).
- **[A7]** Strom issue states recorded above.
- **[A8]** No audio track for an input that has no audio branch.
- **[A9]** Retention default 0 (keep all); see spec OQ4.
- **[A10]** Open Replay: leave `margin_ms` unset rather than derive it from the tag.
- **[A11]** One picture size for every captured video flow: a `builtin.videoformat` with
  `resolution: <pgm_resolution>` in each input's branch (Decision 4, spec §4.5, §11 item 9). From Open
  Replay, which cannot replay cameras of different sizes. **Replaced by A17.**
- **[A12]** Tags: `openlive-input=<n>` on iso flows, and the rule that a consumer selects the
  sources of a production on `openlive-production` **and** `openlive-role=iso` (Decision 3, spec
  §4.5). From Open Replay, which selects cameras by tag and orders them by input.
- **[A13]** Retention: 0 stays the product default (A9), but a shared dev or staging store must
  not run with 0 (spec §9.1). Open Replay's dev store (MinIO behind the gateway) filled up after
  about three hours with three 720p streams and refused every write.
- **[A14]** Tag names without a dot: `openlive-production`, `openlive-role`, `openlive-source`,
  `openlive-input` (A12) and `openlive-segment_ms` replace the `openlive.<name>` forms (Decision 3,
  spec §4.5). Why: the TAMS gateway puts the name of a `GET /flows?tag.<name>=<value>` filter into a
  field path (`tags.<name>`, tams-gateway `src/api/endpoints/flows/listFlows.ts:57-66` @ `9699341`),
  so a dot is a path separator. Checked on an OSC gateway on 2026-11-30: `tag.openlive.production=p1`
  found 0 flows where `tag.plain=p1` found 1; only a backslash-escaped dot matched. A consumer that
  does not escape gets an empty list and no error. No flow carried the tags yet (the flow generator
  writes them first, #647), so the rename costs nothing. Decided by the team on #647 (2026-11-30).
- **[A15]** PAT push hardening from the `security-engineer` review on #647 (Decision 7a, spec §4.6,
  §6): the push at activation retries a transient refusal (`403` whose body says `not_entitled`,
  `429`, `5xx`, a network error or timeout; at most 5 attempts spaced 0.8 to 2.5 s with jitter,
  none started after 20 s, stopped by an abort; `401` and any other `403` fail at once) instead of
  one retry after 1 s, and so does the SAT probe of §4.2. Each PAT call to Strom times out after
  5 s. Because Strom's `/api/osc/pat` is not tenant-scoped (another tenant
  on the shared Strom can delete or overwrite a key), the sweep re-pushes every active or unexpired
  key each round instead of only the keys missing from `GET /api/osc/pat`, and only ever acts on keys
  the production owns (`tamsCredentialKeys`). Every path that deletes a flow before it goes live
  (start failure, the §4.6 fallback, an aborted or failed activation) also deletes its key (or
  retires it now when the delete fails).
- **[A16]** Configuration model (OL-82, Eyevinn/open-live#657, requested by the product owner on
  2026-12-02, before OL-81 is released; Studio Eyevinn/open-live-studio#275). Contract in
  `docs/specs/tams-storage-output.md`. Decided there:
  1. A TAMS gateway is a `StorageConnectionDoc` with `kind: 'tams'` (union on `kind`; absent = `s3`;
     `kind` immutable; `role` n/a). Clip and recording pickers refuse it (`400`); a `tams` output
     refuses an `s3` connection (`400`). Replaces Decision 7's resource.
  2. A new output type `tams` holds `segmentMs`, `retentionS`, `container`, `videoBitrateKbps` (ranges
     and instance defaults of Decision 6) and a required `connectionId`. Replaces Decision 6's
     per-production scope. At most one `tams` output per production (`409` at assignment).
  3. `ProductionOutputAssignment.feeds = { program, sources }`, generic, allowed only on output types
     that take more than one feed (`tams` now; recording may adopt it later), `400` elsewhere.
     Default program on, no sources. `sources` are **source ids**, pruned in the same write that
     unassigns a source. It replaces `tamsCapture.program` and every `capture` flag. Read at activation.
  4. Activation reads settings from the assigned `tams` output; the blocks for a given choice are the
     same as OL-81's (snapshot test). `duplicate-source` is no longer a warning (a source is chosen
     once by id); `tams-capture-skipped` gains `sourceIds`. `tamsCaptureRun` gains `outputId`.
     The "output already active elsewhere" guard skips `tams`, so a shared `tams` output runs in
     several productions at once, each with its own flows.
  5. Removed (`404`): `/api/v1/tams-connections`, `/productions/:id/tams-capture`,
     `/productions/:id/sources/:mixerInput/capture`. Status moves to
     `GET /productions/:id/tams-status`. OL-81 documents are **dropped, not converted** (nothing
     released: `git grep -il tams v0.9.0 -- src` finds only the clip reference type): an idempotent
     clean-up on every start deletes `tams-connection` documents and strips `tamsCapture` and
     `capture`, one log line per document.
  6. Config file (format unreleased, `schemaVersion` stays 1): TAMS connections under `storage`,
     `tams` outputs under `outputs`, `feeds` on output assignments; the `tams` section, `tamsCapture`
     and `capture` are gone, and a file that has them is refused with a clear `400`.
- **[A17]** An input is captured at its own size: the `builtin.videoformat` of A11 is gone, and each
  input goes from its leaky queue to its own encoder. Open Replay no longer needs one size: each camera
  is a player of its own, and Strom's clip player follows the size of the source it shows (Strom branch
  `feat/replay-strip-block`, no PR yet, not in v0.8.4 or on Strom `main`: the output caps follow the lane
  shown). Program is still the mixer's
  output at `pgm_resolution`. Removes one scaling step and its GPU to CPU copy per captured input. Pixel
  formats need no block of their own: `builtin.videoenc` has its own `videoconvert` and takes GPU memory
  as it is or downloads it (`strom:backend/src/blocks/builtin/videoenc.rs`, header; a format-only
  `videoformat` was tried on 2026-12-11 and removed: it duplicated that conversion and could force a GPU
  download). Not handled, as before: an interlaced source among progressive ones, and a source that
  changes size mid-stream. **Dependency:** until that Strom change is released, a Strom or an Open Replay
  without it replays cameras of one size only, so a production whose sources differ in size records iso
  flows that such a replay cannot play together. Open Live records them either way. Accepted by the owner
  (2026-12-11): this does not wait for the Strom change to reach `main`. The feature is specific to Open
  Replay and changes nothing for other users of the TAMS capture, whose sources are replayed by tools that
  do not depend on a common size; mixed-size productions replay only on a Strom that has the change (the
  dev Strom, from `feat/replay-strip-block`) until it is released.
- **[A18]** The default segment length is 500 ms (was 1000, A17's companion change). Why the gateway load
  argument in the latency section no longer holds the default at 1000: tams-gateway now registers a
  segment with one bulk write instead of one write per document, sends the segment webhooks after the
  reply, and serves a long-poll for new segments (tams-gateway PR 144), which together remove most of the
  per-segment work that made short segments expensive. UNVERIFIED at production scale: it was run locally
  with three inputs at 500 ms, not measured on the shared gateway. The 1000 ms and longer settings remain
  available per output (`tams.segmentMs`) and through `TAMS_SEGMENT_MS`; an operator whose gateway is
  not on that change should set 1000 or more.
- **[A19]** Container and capture bitrate are no longer settings (OL-93, Eyevinn/open-live#683,
  2026-12-15). Every TAMS Output writes `container: mpegts`, and every capture encode, program and
  inputs, runs at `storageEncodeBitrateKbps(pgm_resolution, pgm_framerate)`
  (`src/lib/storage-encode-bitrate.ts`), the rule ISO input recording also uses: by program height
  ≤ 720 → 4000, ≤ 1080 → 8000, ≤ 1440 → 12 000, above → 20 000 kbit/s, scaled by `fps / 30` above
  30 fps, clamped to 500-50 000. `TAMS_VIDEO_BITRATE_KBPS` and the `tams` output's `container` and
  `videoBitrateKbps` are removed. Why: the fixed 4000 kbit/s ignored picture size, and a bitrate or
  container per output is a choice nobody should have to make for a storage encode; Open Replay
  lists a muxed MPEG-TS flow as one stream, so MP4 bought nothing. TAMS program uses the rule, not
  the production's `bitrate` (default 10 000), which would have raised a default production's TAMS
  program storage about 2.5 times. Program streams and the S3 program recording are unchanged. An
  output stored with `container: mp4` writes MPEG-TS from its next activation. The API accepts and
  ignores the two fields for one release (with `warnings` in the response), then refuses them.
- **[A20]** Camera sound recorded as it arrives (OL-105, Eyevinn/open-live#732, 2026-12-28). Contract
  in `docs/specs/ol-105-tams-audio-passthrough.md`. **Implemented** in open-live (spec ticket T2,
  capability-gated: inactive until Strom exposes `encoded_audio_codec`, ticket T1); the beta
  measurement (T3) is pending. Amends Decision 5 ("audio via `builtin.audioenc`")
  for captured SRT inputs only; Decision 4 (taps after the offset) holds through an offset of its own:
  1. Where: a captured input whose source is `srt`, has an audio branch, on a Strom whose
     `builtin.mpegtssrt_input` exposes `encoded_audio_outputs` (Eyevinn/strom#1956, `e96fdbc4`) **and**
     `encoded_audio_codec` (new, Strom sub-issue). open-live sets both (`true`, `"aac"`) on that input
     only, and only in the flow with TAMS blocks (the start fallback flow has neither). Env
     `TAMS_AUDIO_PASSTHROUGH` (`auto` default, `off`) is the kill switch. Program and every other input
     type are unchanged.
  2. Format: with `encoded_audio_codec: aac` Strom passes a track through only if it is AAC-LC 48 kHz
     and otherwise encodes the decoded track to AAC-LC 48 kHz, per caps, so a reconnect with another
     codec keeps the format. Every recorded camera track therefore stays AAC-LC 48 kHz, as with
     `builtin.audioenc`. Rejected: reading the codec after connect and rebuilding the flow (on-air
     interruption, no codec event), a per-source opt-in (operator error gives a refused or
     unplayable track), accepting what arrives (fails Open Replay for E-AC-3, LPCM and others).
  3. Lipsync: each track `audio_enc_out_k -> time_offset ("TAMS Offset A<n>[.p]") -> leaky queue ->
     audio_in_<p>`. The block ids go in a new internal `ProductionDoc.sourceAudioTamsOffsetBlockIds`,
     and `SOURCE_AUDIO_OFFSET_SET` drives them with the source's audio offset. A pad offset shifts
     running time, which TAMS Output segments on, so it applies to compressed buffers as to the
     encoded path; an offset decrease on compressed sound is unproven and is measured on beta (spec
     §11.2). If that measurement fails, the default of `TAMS_AUDIO_PASSTHROUGH` becomes `off`.
  4. Why: 11.0 % of a core on beta for two cameras with four tracks (2026-12-27), growing with cameras
     × tracks. Cost: turning the option on reshapes the input's decoded path (tee + per-track
     `decodebin`), so only the inputs that save CPU get it, and on-air audio is part of the beta check.
