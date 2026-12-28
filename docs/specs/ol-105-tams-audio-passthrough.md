# Spec: Record camera sound to TAMS as it arrives, instead of encoding it again (OL-105)

**Issue**: Eyevinn/open-live#732 (OL-105; classification: epic / needs-spec — amends ADR-015 D5)
**Decision record**: [ADR-015](../decisions/ADR-015-tams-capture.md) amendment **[A20]**
**Extends**: [`tams-capture.md`](tams-capture.md) §4.5 (blocks), [`tams-storage-output.md`](tams-storage-output.md)
**Related**: Eyevinn/strom#1877 (encoded sound from MPEG-TS/SRT Input), Eyevinn/strom#1956 (merged as
`e96fdbc4`), Eyevinn/strom#1900 (step 1: AAC as it arrived stays in time with the picture),
Eyevinn/strom#1701 (AAC encoder delay compensation), Eyevinn/strom#1350, #681, #682 (multi-track
capture)
**Status**: Approved (PR #740). T2 (open-live side) implemented; T1 (Strom) and T3 (beta measurement) pending.

Sources read for this spec (2026-12-28): Eyevinn/open-live `7d98b70` (`src/lib/tams-flow.ts`,
`src/lib/flow-generator.ts`, `src/lib/tams-capture.ts`, `src/ws/controller.ts`,
`src/routes/productions.ts`, `src/db/types.ts`, `src/config.ts`, `docs/specs/tams-capture.md`,
`docs/decisions/ADR-015-tams-capture.md`, `docs/repo-patterns.md`); Eyevinn/strom `e96fdbc4` (main,
after #1956: `backend/src/blocks/builtin/mpegtssrt_input.rs`,
`backend/src/blocks/builtin/mpegtssrt_input/encoded_audio.rs`,
`backend/src/blocks/builtin/time_offset.rs`, `backend/src/blocks/builtin/tams_output.rs`,
`backend/src/blocks/builtin/refusal.rs`, `backend/src/blocks/builtin/branch_guard.rs`,
`backend/src/blocks/builtin/audioenc.rs`, `types/src/events.rs`). Latest Strom release: v0.9.0
(2026-12-18), which does **not** contain #1956. `docs/ops-patterns.md` does not exist in this repo.

---

## 1. Problem statement

When a production records cameras to TAMS, `buildTamsBlocks` (`src/lib/tams-flow.ts:372-459`) gives
every audio track of every captured input a leaky queue and its own `builtin.audioenc`
(`codec: aac`), fed **after** that track's `time_offset` block (ADR-015 D4, D5). The source already
sends AAC in most cases, so the flow decodes it in `builtin.mpegtssrt_input` and encodes it again
only to store it. On beta (2026-12-27, Strom `4afefb6e`), two cameras with four tracks each spent
11.0 % of a core on the eight `e-tams-aq-*` threads, of 132.7 % for the whole Strom process. It grows
with cameras × tracks.

Strom `main` (`e96fdbc4`, #1956) adds `encoded_audio_outputs` on `builtin.mpegtssrt_input`: with it
on, `audio_enc_out_k` carries, undecoded, the stream that `audio_out_k` carries (also with
`map_audio_by_pid`), from the same retimed `tsdemux`. `builtin.tams_output` stores encoded sound
(MP3, AAC, Opus, AC-3; `tams_output.rs:1112-1127`).

### Goals

1. A captured **SRT** input on a Strom that can do it records its sound from the input's encoded
   outputs, with no `builtin.audioenc` in its TAMS branch.
2. The lipsync offset stays in the recording, also when it changes during the production.
3. Every recorded camera track is still **AAC-LC, 48 kHz**, whatever the source sends, so Open Replay
   plays it, mixes it in transitions and exports it as today.
4. Where any of that cannot be guaranteed, the flow is byte-identical to today.

### Non-goals / invariants

- Program capture (`b-tams-pgm-*`) is unchanged: it records the mixer's `main_out`, which is decoded
  sound by nature.
- EFP (`builtin.efpsrt_input`), WHIP, clip, HTML and every other input type keep encoding.
- ISO input recording (Live Recorder, OL-32) is unchanged. It taps **before** the offset and could
  use the same outputs; that is a separate issue if wanted.
- The on-air audio (mixer, monitor, returns, previews) keeps coming from `audio_out_k`.
- No REST, WebSocket or Studio contract changes.

---

## 2. Terms

| Term | Meaning |
| --- | --- |
| *passthrough input* | A captured SRT input whose TAMS branch takes `audio_enc_out_k` (this spec). |
| *encoded path* | Today's branch: `audio_out_k → time_offset → queue → builtin.audioenc → tams_output`. |
| *k* | The applied audio stream index of a track (`appliedStreams[p]` in `flow-generator.ts:1366`). |
| *p* | The track position in the recording (`audio_in_<p>` of the TAMS Output). |
| *AAC frame* | 1024 samples; 21.33 ms at 48 kHz. The tolerance unit used in §11. |

---

## 3. Decisions

### D1. Non-AAC sources: Strom guarantees AAC-LC 48 kHz on `audio_enc_out_k` (option a)

open-live does not know a source's codec before it connects, and a caller can reconnect with
another codec during a production. The guarantee therefore belongs where the caps are seen: in
the input block, per track, per connection.

**Decision.** A new property on `builtin.mpegtssrt_input` (Strom sub-issue, ticket T1 in §13),
proposed name **`encoded_audio_codec`**, enum:

| Value | `audio_enc_out_k` carries |
| --- | --- |
| `as_arrived` (default) | The stream as it arrived (the behaviour merged in `e96fdbc4`). |
| `aac` | The stream as it arrived **if** it is AAC-LC at 48 kHz; **otherwise** the track's decoded sound encoded to AAC-LC 48 kHz, 128 kbit/s (the `builtin.audioenc` defaults, `audioenc.rs:24-28`), with the encoder-delay compensation of strom#1701. Decided per track on each caps event, so a reconnect with another codec switches between the two without changing the output's codec. |

open-live sets `encoded_audio_outputs: true` **and** `encoded_audio_codec: "aac"`, and only on a
Strom whose block definition exposes **both** properties (§4.1). Without `encoded_audio_codec`,
open-live keeps encoding, even though `encoded_audio_outputs` alone exists on Strom `main` today.

Why the format is pinned to AAC-LC 48 kHz, not "anything `tams_output` accepts": today's recordings
are AAC-LC 48 kHz (`builtin.audioenc` default rate, `audioenc.rs:27-28`). Keeping that removes the
issue's unchecked case (cameras with different codecs or sample rates in one replay, transition or
export). What can now differ between cameras is the bitrate and, as today, the channel count.
AC-3, MP2, Opus, E-AC-3, LPCM, LATM/LOAS AAC, HE-AAC and AAC at another rate are all encoded.

Rejected:

- **(b) Read the codec after connect and rebuild the flow.** Rebuilding a running production's
  flow interrupts the program on air; Strom reports no codec today (`MpegTsSrtAudioMap` carries only
  `pid` and `fallback`, `types/src/events.rs:584-632`), so it also needs a Strom change; and a
  reconnect with another codec would need another rebuild.
- **(c) Per-source opt-in ("this source sends AAC").** Moves a technical fact to the operator; a
  wrong flag gives a refused track (E-AC-3, LPCM: `refuse_input` posts an error and silences the
  track, `refusal.rs:12-28`) or a recording in a codec Open Replay may not handle (AC-3, MP2). Also
  wrong after any encoder change at the venue.
- **(d) Use `encoded_audio_outputs` alone and accept what arrives.** Fails acceptance criterion 4 for
  the same reasons as (c), with no operator to blame.
- **(e) Learn the codec on one activation, pass through on the next.** Needs the same missing Strom
  event as (b), still breaks on a codec change between activations.

### D2. Lipsync: each passthrough track gets its own `time_offset` block, driven with the source's audio offset

The encoded sound leaves the input before today's audio `time_offset` blocks, so the recording
needs offsets of its own.

**Why it is expected to work.** `builtin.time_offset` is one `identity` whose src pad has a
GStreamer pad offset; caps pass untouched and it is documented as media-agnostic
(`time_offset.rs:1-26`). A pad offset shifts the buffers' **running time**. TAMS Output places
segments and their TAI timerange from running time (`tams_output.rs:1362-1415`,
`m.tai_ns(base, running_time_ns)`), and today's encoded path reaches it through the same mechanism
(the offset is applied before `builtin.audioenc`, which keeps the shifted running time). So the
shift reaches the recording identically on compressed buffers. What is **not** proven: a
**decrease** of the offset while running makes compressed audio go back in running time by the
difference; an encoder used to absorb that, a muxer now sees it directly. §11 measures it.

**Decision.**

- Per passthrough track `p` a `builtin.time_offset` block, ids and names in §5.2, linked
  `<input>:audio_enc_out_<k> → offset:in`, `offset:out → <leaky queue>:sink`,
  `queue:src → <tams_output>:audio_in_<p>` (offset before the queue, as today).
- Initial `offset_ms: 0.0`, as every offset block (`flow-generator.ts:1447`); offsets are not
  persisted across activations today, so the recording and the mixer start equal.
- A new internal map `sourceAudioTamsOffsetBlockIds: Record<mixerInput, string[]>` (track order)
  is returned by the flow generator, persisted on the production, re-resolved from the running
  flow by block name, cleared on deactivate (§6).
- `SOURCE_AUDIO_OFFSET_SET` (`controller.ts:3316-3354`) applies the value to
  `[sourceAudioOffsetBlockIds[m], ...sourceAudioTrackOffsetBlockIds[m], ...sourceAudioTamsOffsetBlockIds[m]]`,
  in that order, in the same debounced call. The video offset path is unchanged (the TAMS video tap
  is already after `Offset V<n>`).

**Settled by measurement, with a fixed fallback.** The beta measurement in §11.2 (ticket T3)
decides. If it fails, T3 changes the default of `TAMS_AUDIO_PASSTHROUGH` to `off` (§7) in a PR and
files a Strom issue for `time_offset` on compressed audio (for example: drop frames that would go
back in running time after a decrease). Nothing else in this design changes in that case.

### D3. Where it applies

A captured input is a passthrough input only when **all** hold, evaluated at activation:

1. `TAMS_AUDIO_PASSTHROUGH` is `auto` (default) (§7);
2. the source's `streamType` is `srt` (so the block is `builtin.mpegtssrt_input`; open-live never
   sets `decode`, whose default is `true`, `encoded_audio.rs:37-43`);
3. the Strom capability of §4.1 is present;
4. the input has an audio branch (`sourceAudioOffsetBlockIds[mixerInput]` exists).

Otherwise the input is built as today. Program is never a passthrough flow.

Only passthrough inputs get `encoded_audio_outputs: true`; other SRT inputs keep the property
unset. Turning it on changes the input's **decoded** path too (a tee and a per-track `decodebin`,
`encoded_audio.rs:5-19`), so the blast radius is limited to the inputs that save CPU from it.

### D4. The input properties belong to the TAMS parts

The two input properties are carried in `TamsFlowParts` (new field, §5.1) and merged into the
input blocks only by `createFlow(true)`. The §4.6 fallback of `tams-capture.md`
(`createFlow(false)`, `flow-generator.ts:2175-2290`) then still builds "the very same flow without
the TAMS blocks", with no encoded outputs and no change to the decoded path.

---

## 4. API / contract

### 4.1 Strom capability (read, not written)

From `GET /api/blocks` (already read once per activation by `getStromBlocks()`, which TAMS capture
uses for `stromHasTamsCapture`, so no extra call):

```ts
/** OL-105: builtin.mpegtssrt_input can give out AAC-LC 48 kHz on audio_enc_out_k. */
export function stromPassesTamsAudio(blocks: readonly BlockDefinition[] | null): boolean {
  const def = blocks?.find((b) => b.id === 'builtin.mpegtssrt_input');
  const names = new Set(def?.exposed_properties?.map((p) => p.name) ?? []);
  return names.has('encoded_audio_outputs') && names.has('encoded_audio_codec');
}
```

Placed in `src/lib/tams-capture.ts` beside `stromHasTamsCapture`. An unreadable block list
(`null`) answers `false`: keep encoding, the same default as `stromMapsAudioByPid`
(`flow-generator.ts:349`). If T1 merges under another property name or value, T2 uses the merged
names; the rule "both the outputs and the AAC guarantee must be advertised" stays.

### 4.2 Strom block properties written

On a passthrough input's `builtin.mpegtssrt_input`, in addition to today's properties:

```json
{
  "encoded_audio_outputs": true,
  "encoded_audio_codec": "aac"
}
```

`num_audio_tracks` and `map_audio_by_pid` are unchanged (`flow-generator.ts:1403`):
`audio_enc_out_k` exists for every `k < num_audio_tracks` and carries the stream `audio_out_k`
carries. Pads used: `audio_enc_out_<k>` with `k = appliedStreams[p]`. A clamped track (k = 0)
links `audio_enc_out_0`, exactly as its decoded twin links `audio_out_0`; Strom fans out a pad
linked twice. Unlinked `audio_enc_out_j` need no drain: every new output ends in a `queue` and an
unlinked queue is not a stall (`encoded_audio.rs:21-23`).

### 4.3 REST / WebSocket

No change. `SOURCE_AUDIO_OFFSET_SET` / `SOURCE_AUDIO_OFFSET_STATE` keep their shape
(`docs/controller-websocket.md`); only the set of Strom blocks the controller updates grows.
`docs/openapi.yaml` is unchanged (the new field is stripped from the view, §6).

### 4.4 Errors

| Case | Behaviour |
| --- | --- |
| Strom without the capability, or block list unreadable | Today's flow, no warning (nothing is lost). |
| Strom refuses the flow with TAMS parts | §4.6 fallback of `tams-capture.md`, unchanged; the input properties go with the TAMS parts (D4). |
| An encoded output fails at run time | Reported by Strom as an error/warning on the input block or the TAMS blocks; attributed per ADR-016 (the new offset and queue ids are in that TAMS flow's `flowIds`, §5.1). |
| Offset update on a TAMS offset block fails | Logged like today's `SOURCE_AUDIO_OFFSET_SET error`; the other blocks are still updated (one try per block, existing loop). |

---

## 5. Flow shape

### 5.1 `src/lib/tams-flow.ts`

`TamsBuildInput.inputs[]` gains:

```ts
/**
 * OL-105: set when this input records its sound from the SRT input's encoded
 * outputs (spec ol-105 D3). `blockId` is the builtin.mpegtssrt_input id;
 * `streams[p]` is the applied stream k of track p (audio_enc_out_<k>).
 * Absent: today's encoded path.
 */
encodedAudio?: { blockId: string; streams: number[] };
```

`TamsFlowParts` gains:

```ts
/** OL-105 D4: properties merged into existing blocks, only in createFlow(true). */
inputProperties: Record<string, Record<string, unknown>>;
/** OL-105 D2: per mixerInput, the TAMS audio time_offset block ids, track order. */
audioOffsetBlockIds: Record<string, string[]>;
```

`flowIds[i]` of a passthrough input lists its video queue, video encoder, every TAMS offset block,
every audio queue and the TAMS Output (no `aenc`).

### 5.2 Blocks for passthrough input `n`, track `p`

Video rows are unchanged (`tams-capture.md` §4.5). The audio rows replace the encoder rows:

| id | type | properties | links |
| --- | --- | --- | --- |
| `b-tams-aoff-<n>-<sfx>` (p = 0), `b-tams-aoff-<n>-t<p>-<sfx>` (p ≥ 1) | `builtin.time_offset`, name `TAMS Offset A<n>` / `TAMS Offset A<n>.<p>` | `offset_ms: 0.0` | `<srt-input>:audio_enc_out_<k> → in` |
| `e-tams-aq-<n>-<sfx>` / `e-tams-aq-<n>-t<p>-<sfx>` (ids kept) | element `queue` (leaky, as today) | as today | `aoff:out → sink`, `src → b-tams-<n>-<sfx>:audio_in_<p>` |
| `b-tams-<n>-<sfx>` | `builtin.tams_output` | unchanged: `num_audio_tracks`, `audio_labels` (`tamsAudioLabels` / `SRC`), tags, key | — |

`n` is the stored pad index, as in the existing names (`Offset A<n>`, `flow-generator.ts:1446`).
The names start with `TAMS ` so the existing re-resolution regexes (`^Offset A(\d+)$`,
`^Offset A(\d+)\.(\d+)$`, `productions.ts:1133-1138`) do not match them.

Single-track and multi-track passthrough inputs use the same rows (p = 0 only, or p = 0..N-1).

### 5.3 `src/lib/flow-generator.ts`

- In the SRT branch (`flow-generator.ts:1349-1470`), remember per mixerInput the input block id and
  `appliedStreams` (new local map, no behaviour change).
- At TAMS selection (`flow-generator.ts:2098-2131`), set `encodedAudio` on each selected input that
  meets D3. `stromPassesTamsAudio(await getStromBlocks())` is evaluated once, only when at least one
  selected input is SRT with audio and the env allows it.
- `createFlow(withTams)`: when `withTams`, clone each block named in `tamsParts.inputProperties` and
  merge the properties. `flow.blocks` itself is never mutated.
- `ActivationResult` gains `sourceAudioTamsOffsetBlockIds?: Record<string, string[]>`, from
  `tamsParts.audioOffsetBlockIds`; empty when the fallback dropped the TAMS parts.

Example (input 2, two tracks, streams 0 and 2, `sfx = ab12`):

```json
{
  "blocks": [
    { "id": "b-input-2-ab12", "block_definition_id": "builtin.mpegtssrt_input",
      "properties": { "srt_uri": "…", "latency": 125, "num_audio_tracks": 3, "map_audio_by_pid": true,
                      "encoded_audio_outputs": true, "encoded_audio_codec": "aac" } },
    { "id": "b-tams-aoff-2-ab12", "block_definition_id": "builtin.time_offset",
      "name": "TAMS Offset A2", "properties": { "offset_ms": 0.0 } },
    { "id": "b-tams-aoff-2-t1-ab12", "block_definition_id": "builtin.time_offset",
      "name": "TAMS Offset A2.1", "properties": { "offset_ms": 0.0 } }
  ],
  "links": [
    { "from": "b-input-2-ab12:audio_enc_out_0", "to": "b-tams-aoff-2-ab12:in" },
    { "from": "b-tams-aoff-2-ab12:out", "to": "e-tams-aq-2-ab12:sink" },
    { "from": "e-tams-aq-2-ab12:src", "to": "b-tams-2-ab12:audio_in_0" },
    { "from": "b-input-2-ab12:audio_enc_out_2", "to": "b-tams-aoff-2-t1-ab12:in" },
    { "from": "b-tams-aoff-2-t1-ab12:out", "to": "e-tams-aq-2-t1-ab12:sink" },
    { "from": "e-tams-aq-2-t1-ab12:src", "to": "b-tams-2-ab12:audio_in_1" }
  ]
}
```

(The input block id shown is illustrative; T2 uses the id the SRT branch already generates.)

---

## 6. Data model

| Document | Field | Change |
| --- | --- | --- |
| `ProductionDoc` (`src/db/types.ts:1485-1499`) | `sourceAudioTamsOffsetBlockIds?: Record<string, string[]>` | **New**, internal. Set on activate (`productions.ts:1056-1058`, `1265-1266` pattern), re-resolved from the running flow by name `^TAMS Offset A(\d+)(?:\.(\d+))?$` (position 0 when no suffix) next to the existing re-resolution (`productions.ts:1120-1157`), cleared on deactivate (`productions.ts:332-333`). |
| production view | — | `toProductionView` strips the new field (repo-patterns: "a new internal TAMS field must be stripped there too"). |

**Migration:** none. Absent field = no TAMS offset blocks; a production activated before the
change keeps working and gets the field on its next activation.

---

## 7. Configuration

### 7.1 open-live env var

| Variable | Values | Default | Read |
| --- | --- | --- | --- |
| `TAMS_AUDIO_PASSTHROUGH` | `auto`, `off` | `auto` | At activation (`config.tamsAudioPassthrough`). Any other value fails startup with a clear message, like `parseIntRangeEnv`. |

`auto`: D3 decides per input. `off`: every TAMS branch encodes, flow identical to today. It is
the kill switch, the fallback of D2, and how T3 runs the CPU A/B on one Strom build. Documented in
`tams-capture.md` §9.1 by T2.

### 7.2 Strom

Needs a Strom with #1956 (`encoded_audio_outputs`, on `main` since `e96fdbc4`) **and** T1
(`encoded_audio_codec`). Neither is in a release (latest v0.9.0). Beta runs Strom from `main`, so
beta gets passthrough as soon as both are merged and deployed; OSC's shared Strom gets it with the
first release that contains both. No Strom configuration.

---

## 8. Service interactions

```mermaid
sequenceDiagram
    autonumber
    participant S as Studio (operator)
    participant OL as open-live
    participant ST as Strom
    participant CAM as SRT camera (caller)
    participant GW as TAMS gateway

    S->>OL: POST /api/v1/productions/:id/activate
    OL->>ST: GET /api/blocks (once per activation)
    ST-->>OL: definitions (mpegtssrt_input exposes encoded_audio_outputs + encoded_audio_codec?)
    Note over OL: D3 per captured input: auto + srt + capability + has audio
    OL->>OL: buildTamsBlocks: TAMS Offset A<n>[.p] + leaky queue per track, no audioenc;<br/>inputProperties {encoded_audio_outputs, encoded_audio_codec: aac}
    OL->>ST: POST /api/flows (flow + TAMS parts, input properties merged)
    OL->>ST: PUT /api/osc/pat/{flowId} (osc auth, unchanged)
    OL->>ST: POST /api/flows/{id}/start
    alt Strom refuses the flow with TAMS parts
        OL->>ST: create + start the same flow without TAMS parts (no input properties)
    end
    CAM->>ST: SRT MPEG-TS (video + audio tracks)
    alt track is AAC-LC 48 kHz
        ST->>ST: audio_enc_out_k = stream as arrived
    else any other codec / rate
        ST->>ST: audio_enc_out_k = decoded track encoded to AAC-LC 48 kHz
    end
    ST->>ST: audio_out_k (decoded) -> Offset A<n> -> mixer (on air, unchanged)
    ST->>ST: audio_enc_out_k -> TAMS Offset A<n> -> queue -> tams_output
    ST->>GW: segments (MPEG-TS, H.264 + AAC tracks)
    OL->>ST: GET /api/flows/{id} (running) -> re-resolve offset ids by name
    S->>OL: WS SOURCE_AUDIO_OFFSET_SET {mixerInput, offsetMs}
    Note over OL: debounce 150 ms
    loop Offset A<n>, Offset A<n>.p, TAMS Offset A<n>[.p]
        OL->>ST: update <block>:offset_identity offset_ms
    end
    OL-->>S: SOURCE_AUDIO_OFFSET_STATE
```

---

## 9. Dependencies

Standing rule (CTO, 2026-10-22). **No new library**, runtime or dev. The change is flow JSON
generation, one capability check and one env var in existing modules.

1. *What is needed:* block definitions from Strom (existing `StromClient`), JSON construction, an
   enum env parse. All own code, a few dozen lines.
2. *Fraction used:* n/a (nothing added).
3. *Transitive dependencies:* none added.
4. *Sensitive area:* none touched; no parsing of untrusted input (the block list comes from the
   configured Strom and is read with the existing typed client).

Existing imports of the touched files: `tams-flow.ts` imports only internal modules
(`../db/types.js`, `./input-recording.js`); `tams-capture.ts` and the touched parts of
`flow-generator.ts`, `controller.ts` and `productions.ts` use internal modules and the existing
Strom client only. Nothing to remove or replace.

On the Strom side, T1 uses GStreamer elements the block already uses (`decodebin`, `audioconvert`,
`audioresample`) plus the AAC encoder `builtin.audioenc` already relies on; no new crate expected.
T1 records its own dependency check in its PR.

---

## 10. Open questions

Resolved here (for `team-lead` to confirm at the gate):

| # | Question | Resolution |
| --- | --- | --- |
| 1 | Non-AAC sources; codec unknown before connect | D1: Strom guarantees AAC-LC 48 kHz per track per caps (`encoded_audio_codec: aac`, ticket T1). open-live passes through only where Strom advertises it. (b), (c), (d), (e) rejected. |
| 2 | `time_offset` on compressed AAC untested | D2: own offset block per track, driven with the source's audio offset; expected to work (running-time shift, same as today's path). Settled by §11.2 on beta; on failure the default becomes `off` and a Strom issue is filed. |
| 3 | Which inputs | D3: captured SRT inputs with audio, env `auto`, capability present. Not program, not other input types. |
| 4 | Fallback flow when Strom refuses TAMS parts | D4: the input properties travel with the TAMS parts. |
| 5 | Mixed bitrates/sample rates across cameras in replay and export (issue "disconfirming evidence") | Removed by D1's format pin: every track is AAC-LC 48 kHz; only bitrate and channel count (as today) differ. Checked anyway in §11.4. |
| 6 | Surface "passthrough vs encoded" in the API? | No. Visible in the Strom flow; an API field would be a contract change with no consumer. |

**Left open (product trade-off, `PM_DECISION_AUTHORITY`):**

- **OQ-A. What to do if the beta saving is below the issue's 5 % of a core (by 2027-02-28) while
  lipsync and replay pass.** Keep passthrough on (it still lowers CPU and grows with cameras × tracks;
  the code stays small and has a kill switch), or set the default to `off`/remove it to cut
  complexity. **Recommendation: keep it on.** This does not block implementation; T3 posts the
  number and the PM decides on the issue.

---

## 11. Acceptance-test plan

### 11.1 Unit / snapshot (T2, CI)

1. Strom block list **without** `encoded_audio_codec` (only `encoded_audio_outputs`, i.e. Strom
   `e96fdbc4`), and with neither: the generated flow equals today's flow (snapshot of
   `blocks`/`elements`/`links`, byte-identical). Same with `TAMS_AUDIO_PASSTHROUGH=off` and a capable
   Strom. Same with a `null` block list.
2. Capable Strom, one captured SRT input with four AAC tracks (multi-track, labels set): no
   `builtin.audioenc` in that input's TAMS branch; four `builtin.time_offset` blocks named
   `TAMS Offset A<n>`, `TAMS Offset A<n>.1..3`; links as §5.2 with `audio_enc_out_<appliedStreams[p]>`;
   `num_audio_tracks: 4` and the same `audio_labels` as today; the input block has both properties.
3. Same with `map_audio_by_pid` and a clamped track: the clamped track links `audio_enc_out_0`.
4. Single-track SRT input: one offset block, `audio_labels: SRC`.
5. EFP, WHIP, clip inputs and program on a capable Strom: unchanged rows (with `builtin.audioenc`).
6. An SRT input with no audio branch: `num_audio_tracks: 0`, no input properties (A8 unchanged).
7. A captured SRT input that is **not** passthrough-eligible and an uncaptured SRT input: no
   `encoded_audio_*` property.
8. §4.6 fallback: `createFlow(false)` topology has no `encoded_audio_*` property and no TAMS block;
   `sourceAudioTamsOffsetBlockIds` is empty.
9. `flowIds` of a passthrough flow contains the offset and queue ids and no `aenc` id
   (output attribution, ADR-016).
10. Controller: `SOURCE_AUDIO_OFFSET_SET` updates main, per-track and TAMS offset blocks in that order;
    one failing update does not stop the others; no TAMS map → as today.
11. Re-resolution: a running flow with server-generated ids and names `TAMS Offset A3`,
    `TAMS Offset A3.2`, `TAMS Offset A3.1` gives `{ video_in_3: [id0, id1, id2] }`; `Offset A3`
    still maps to `sourceAudioOffsetBlockIds`.
12. Config: `TAMS_AUDIO_PASSTHROUGH` unset → `auto`; `off` → `off`; `xyz` → startup error.
13. `toProductionView` does not expose `sourceAudioTamsOffsetBlockIds`.

### 11.2 Lipsync measurement — **beta only** (T3)

Settles D2. Setup on `openlivedev` beta, Strom from `main` with #1956 and T1, open-live with T2:
one production, two SRT cameras captured to TAMS, each an `ffmpeg` caller from the runner
(`testsrc2` with a full-white frame every 2.000 s, `aevalsrc` 1 kHz beep of 40 ms starting on the
same instant, four AAC-LC 48 kHz tracks via `-map`), segment length 500 ms.

Procedure, for `TAMS_AUDIO_PASSTHROUGH=auto` and then `off` on the **same** builds:

| Window (60 s each, first 2 segments after a change ignored) | Audio offset sent with `SOURCE_AUDIO_OFFSET_SET` on camera 1 |
| --- | --- |
| W0 | 0 ms |
| W1 | +200 ms (increase) |
| W2 | +80 ms (decrease) |
| W3 | 0 ms (decrease to zero) |

Read the camera flows' segments for each window from the TAMS gateway, and per flash compute
`A−V` = beep onset PTS − white-frame PTS on each of the four tracks (ffmpeg `signalstats` /
`silencedetect`, or equivalent own script).

Pass, all of:

- Per window, `median(A−V)` in `auto` minus W0's `median(A−V)` in `auto` equals the sent offset
  within **±21.33 ms** (one AAC frame), on all four tracks.
- W0 `auto` vs W0 `off`: `|median(A−V)_auto − median(A−V)_off| ≤ 42.7 ms` (two AAC frames; covers
  source encoder priming vs strom#1701's compensation; inside EBU R37's +40/−60 ms window).
- Every segment in every window has all four audio tracks (PIDs 0x42-0x45, `tams_output.rs:80-87`);
  no `PipelineError` or contained `PipelineWarning` from the input or TAMS blocks during W1-W3.
- Camera 2 (offset untouched) stays at its W0 value within ±21.33 ms in every window.
- The on-air program (WHEP PGM or SRT output) keeps the beep within ±21.33 ms of its `off` timing:
  the decoded path changed shape (D3).

**On fail:** T3 opens a PR setting the `TAMS_AUDIO_PASSTHROUGH` default to `off` and files a Strom
issue with the windows that failed (D2). The code stays; an instance can opt in with `auto`.

### 11.3 CPU — **beta only** (T3)

The issue's production (two cameras, four AAC tracks each, plus the third SRT input), same Strom
build, `auto` vs `off`: `GET /api/system/threads`, 24 samples 1.5 s apart, each run after 60 s of
steady state. Pass: whole Strom process CPU lower with `auto`; GPU load and GPU memory not higher
(same sampling of the GPU metrics Strom exposes). Post: per-branch threads, input blocks' audio
threads, whole process, for both runs. The < 5 % case goes to OQ-A, it is not a fail.

### 11.4 Format and replay — **beta only** (T3)

1. Camera 1 sends AAC-LC 48 kHz, camera 2 sends **AC-3** 48 kHz on one run and **AAC 44.1 kHz** on
   another: every recorded track reads `codec_name=aac`, `profile=LC`, `sample_rate=48000` (ffprobe on
   a segment).
2. Reconnect camera 2 mid-production from AAC to MP2 and back: the recording keeps all tracks AAC
   48 kHz with at most one segment gap at each switch; on-air audio returns after each reconnect.
   (Strom #1956 lists "a second caller with another audio codec" as unverified; T1 must cover it in
   CI, this is the end-to-end check.)
3. Open Replay on beta: the two-camera recording plays with sound on each camera, and an export
   with an audio transition between the two cameras has sound from both (issue criterion 5).

If the runner lacks a capability needed here, T3 names it exactly (for example: "no outbound SRT
from the runner to the beta Strom's listener ports", "no Open Replay API credentials on the runner")
instead of handing the check to a person.

---

## 12. Risks

| Risk | Detection / mitigation |
| --- | --- |
| Turning `encoded_audio_outputs` on changes the input's **decoded** on-air path (tee + per-track `decodebin`, `encoded_audio.rs:5-19`); a regression would hit the program, not just the recording. | Only passthrough inputs get it (D3); §11.2 last bullet and §11.4.2 check on-air audio; the beta regression gate (`skills/beta-regression-check.md` in the agent repo) runs after the rebuild; `TAMS_AUDIO_PASSTHROUGH=off` reverts per instance without a deploy of code. |
| Decreasing an offset on compressed sound overlaps running time (D2). | §11.2 W2/W3; fallback fixed in D2. |
| A source's AAC priming differs from strom#1701's compensation: recording sound up to a frame or two away from today's. | §11.2 second bullet (≤ 42.7 ms). strom#1900 measured AAC as it arrived "no further from the picture" than re-encoded (0.289 ms vs 0.289 ms on Linux). |
| T1 lands under other names, or never. | Capability check by name (§4.1); without T1 the flow is today's. T2 follows the merged names. |
| Name-based re-resolution collides with existing offset names. | New names start with `TAMS `; existing regexes are anchored (`^Offset A…`); unit test §11.1.11. |
| Strom instance on OSC without #1956/T1 for a long time. | Nothing breaks; capability-gated. Release status is stated in §7.2. |
| Strom's own unverified items in #1956 (PID change with the option on, release on stop/delete, GStreamer 1.22, Windows). | T1 adds CI coverage for the codec switch it introduces; §11.4.2 covers reconnect end to end. Others are Strom's #1877 `[beta]` checks. |
| A failing encoded output errors on the **input** block, which ADR-016 attributes to the input, not the TAMS flow. | Acceptable: flow-health ends a production only on a mixer error or every live input failing (#697, #699); one input error does not end it. Noted for T2's tests (§11.1.9 covers the TAMS-side ids). |
| `docs/repo-patterns.md`: TAMS internal fields must be stripped from the view; `parseIntRangeEnv`-style env errors are fatal at startup. | §6 strips; §7.1 fails startup on a bad value, like the other TAMS env vars. |

---

## 13. Decomposition (machine-completable tickets, after this spec merges)

| Ticket | Repo | Work | Blocked by | Done when |
| --- | --- | --- | --- | --- |
| **T1** | Eyevinn/strom | `encoded_audio_codec` (`as_arrived` default \| `aac`) on `builtin.mpegtssrt_input` per D1: pass AAC-LC 48 kHz through, encode anything else from the decoded track to AAC-LC 48 kHz 128 kbit/s with the #1701 delay compensation; switch per caps on reconnect. CI tests: AAC-LC 48 k passes untouched; AC-3, MP2, AAC 44.1 k, HE-AAC come out AAC-LC 48 k; reconnect AAC→AC-3→AAC keeps both outputs flowing; option `as_arrived` and option absent build as `e96fdbc4`. | — | Merged on Strom `main`; property in `GET /api/blocks`. |
| **T2** | Eyevinn/open-live | §4.1-§7: capability check, `encodedAudio` in `buildTamsBlocks`, `inputProperties` merge in `createFlow(true)`, `sourceAudioTamsOffsetBlockIds` (generate, persist, re-resolve, clear, strip), controller offset fan-out, `TAMS_AUDIO_PASSTHROUGH`. Tests §11.1. Updates `tams-capture.md` §4.5 and §9.1 and marks ADR-015 [A20] implemented. | — (capability-gated: mergeable before T1) | Merged; CI green; snapshot §11.1.1 unchanged. |
| **T3** | Eyevinn/open-live (agent-run verification) | Deploy check (T1 and T2 SHAs in the beta images), then §11.2, §11.3, §11.4 on beta; posts the numbers on #732. On a §11.2 fail: PR setting the default to `off` + Strom issue (D2). | T1, T2 | Results posted; #732 closed with `What a human does next` (OQ-A decision if the saving is < 5 %, otherwise `Nothing.`). |

No human ticket. The production release of a Strom that contains T1 and #1956 is human-only and goes
in T3's `What a human does next`.
