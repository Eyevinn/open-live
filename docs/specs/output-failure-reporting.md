# Spec: Report a failed output, recording or TAMS capture while the production keeps running

**Issue**: Eyevinn/open-live#701 (OL-99; classification: cross-service — open-live API/WS + open-live-studio UI)
**Decision record**: [ADR-016](../decisions/ADR-016-output-error-attribution.md)
**Extends**: [`production-lifecycle-health.md`](production-lifecycle-health.md) — resolves its OQ-2 (`degraded`)
**Related**: #697, #699 (fatal PipelineError rules — unchanged), #360 (clip errors), #255, Eyevinn/strom#1423 (contained failures), Eyevinn/strom#786 (block health)
**Status**: Steps 1–3 implemented (#703/#705, Studio). Step 4 implemented by #704 against Strom `main` @ `e47e18de` (Eyevinn/strom#1527 adds `PipelineWarning.contained`; Eyevinn/strom#1519 guards each outside consumer of the mixer's `pgm_out`/`multiview_out`). No Strom release contains it yet (latest v0.9.0); the end-to-end check on `openlivedev` waits for a Strom build with `e47e18de` there.

Sources read for this spec (2026-12-17): Eyevinn/open-live `d7fdcc0` (`src/services/flow-health.ts`,
`src/services/strom-recorder-events.ts`, `src/services/guest-health.ts`, `src/services/meter-relay.ts`,
`src/services/tams-capture-state.ts`, `src/lib/production-health.ts`, `src/lib/flow-generator.ts`,
`src/lib/tams-flow.ts`, `src/lib/tams-capture.ts`, `src/lib/secret-scrub.ts`, `src/lib/strom.ts`,
`src/routes/outputs.ts`, `src/routes/productions.ts`, `src/routes/tams-status.ts`, `src/ws/controller.ts`,
`src/db/types.ts`, `src/config.ts`, `docs/openapi.yaml`, `docs/controller-websocket.md`,
`docs/repo-patterns.md`); Eyevinn/open-live-studio `efa814d` (`src/hooks/useControllerWs.ts`,
`src/lib/production-ended.ts`, `src/lib/guest-health.ts`, `src/store/toast.store.ts`,
`src/pages/SetupPage/OutputsPanel.tsx`, `src/pages/ControllerPage/index.tsx`); Eyevinn/strom `0a814a7`
(`types/src/events.rs`, `backend/src/gst/pipeline/bus.rs`). `docs/ops-patterns.md` does not exist in
this repo.

---

## 1. Problem statement

When one output or recording fails and the rest of the production keeps running, the operator is
not told. Strom already reports the failure: a `PipelineError` whose `source` names the failing
element, with the block id first (`<blockId>:<element>`, the same convention `clip-relay.ts` relies
on). Open Live receives it on the shared Strom event socket and passes it to
`src/services/flow-health.ts`, which:

- ends the production when the error comes from the vision mixer or from every live input within
  2 s (#697, #699);
- otherwise only stores the text as `Tracked.lastError` (used as `endedError` if the flow later
  stops). The module header says it directly: an error from "a recorder/TAMS block or an output
  ends nothing".

Meanwhile output health is flow-level only. `deriveOutputStatus()` (`src/lib/production-health.ts:58`)
returns `healthy` for every output of a running production and never `degraded`;
`src/routes/outputs.ts` (`liveOutputIds`/`outputStatusFor`) and the `PRODUCTION_STATUS` snapshot
(`src/ws/controller.ts:3651`, `src/routes/productions.ts` `outputSnapshotForProduction`) do the same.
`production-lifecycle-health.md` OQ-2 left `degraded` open because there was no per-output signal.
The per-block `PipelineError` is that signal.

Eyevinn/strom#1423 will make this case more common: it contains failures around the vision mixer
so one failing output stops alone. That only helps if someone sees the output is gone.

### Goals

1. Attribute a `PipelineError` from a block that belongs to an output, a recording (program or one
   input) or a TAMS capture flow to that part, including errors from helper blocks that feed it.
2. Expose it in the REST API and in `PRODUCTION_STATUS`: the output's `status` becomes `degraded`,
   and a new `outputErrors` list says what failed, when, and the error text with secrets removed.
   A controller that connects later gets the same state.
3. Studio shows one notice per failed part and a `DEGRADED` badge on the output.
4. (Step 4, issue #704.) A contained failure reads "has stopped": Strom's `PipelineWarning` with
   `contained` (Eyevinn/strom#1527) gives `state: 'stopped'` (§3.1, D6).

### Non-goals / invariants

- **This never ends a production.** The fatal rules of #697/#699 (mixer block; every live input
  within `INPUT_ERROR_WINDOW_MS`) are unchanged and evaluated first, exactly as today.
- An ordinary `PipelineWarning` is not handled (see §8, D6). `strom-recorder-events.ts` dispatches
  a `PipelineWarning` only when it carries Strom's `contained` marker (step 4, issue #704); every
  other warning is dropped there.
- `TamsError` (TAMS upload/registration failure) keeps its own surface: `GET …/tams-status`
  `flows[].state: 'error'`. It does not create an `outputErrors` entry (§3.5, D5).
- Guest return outputs (`b-return-*`), commentator previews (`b-preview-*`), the template's
  `PGM Output` WHEP block, the audio mixer and the loudness tap are not outputs in the Output API.
  An error from them is logged only, as today.
- No auto-clear on recovery: Strom sends no "recovered" event for a `PipelineError` (D4).

---

## 2. Terms

| Term | Meaning |
|---|---|
| **output part** | One thing the operator assigned that can fail on its own: an output of type `whep`, `mpegtssrt`, `efpsrt`, `rtmp`; the program recording of a `recording` output; one input recording of a `recording` output (OL-32); one TAMS flow (program `pgm` or one input `iso`) of a `tams` output. Identified by `(outputId, mixerInput)` with `mixerInput: null` for the program feed. Deliberately not called "part": that word already means a recording file part (`RECORDING_SEGMENT_SECS`, #553). |
| **owning block** | The block that *is* the output part: `b-out-<idSlug>-<suffix>` (outputs, program recorder), `b-inrec-<n>-<suffix>` (input recorder), `b-tams-pgm-<sfx>` / `b-tams-<n>-<sfx>` (TAMS). |
| **helper** | A block or plain element the flow generator builds only to feed output parts: `b-rec-aenc-<idSlug>-<suffix>`, `b-inrec-venc-<n>-<suffix>`, `e-inrec-vq-*`, `e-inrec-aq-*` (incl. the `-t<p>-` track queues), the TAMS `e-tams-*-vq/aq`, `b-tams-*-venc/aenc` (incl. track encoders), and the template's shared encoders `Enc PGM` / `Enc View` (`builtin.videoenc`, found by name as `findPgmFeedPad`/`findViewerFeedPad` do). |

---

## 3. API design

All changes are additive. No new endpoints, no new error codes.

### 3.1 New shape: `OutputError`

```ts
/** One output part that reported a Strom PipelineError while the production runs (issue #701). */
interface OutputError {
  /** OutputDoc._id; '__whep__' for the virtual WHEP output. */
  outputId: string;
  outputType: OutputType;          // 'whep' | 'mpegtssrt' | 'efpsrt' | 'rtmp' | 'recording' | 'tams'
  /** OutputDoc.name at activation. */
  outputName: string;
  /** null = the program feed; else the STORED mixer input (e.g. 'video_in_3'), never the compacted Strom pad. */
  mixerInput: string | null;
  /** The input's source; null for the program feed. */
  sourceId: string | null;
  /** Multiview label at activation (ActiveInputRecording.sourceName / the TAMS input name); null for program. */
  sourceName: string | null;
  /**
   * 'error'   — Strom reported a PipelineError from this part (steps 1-3). It may have recovered.
   * 'stopped' — Strom marked the failure contained (step 4, issue #704: a `PipelineWarning` with
   *             `contained`, Eyevinn/strom#1527); the part stays off until restart. Sticky: once
   *             'stopped', the entry stays 'stopped' for the rest of the activation.
   * Clients treat an unknown value as 'error'.
   */
  state: 'error' | 'stopped';
  /** First error for this part in this activation (ISO 8601 UTC). Stable: used as the notice identity. */
  firstAt: string;
  /** Newest error for this part (ISO 8601 UTC). */
  lastAt: string;
  /** Strom failures (PipelineErrors and contained-failure warnings) attributed to this part in this activation (≥ 1). May restart from 1 after an open-live restart. */
  count: number;
  /** Newest error text: secrets scrubbed (§5), at most 500 characters. */
  error: string;
}
```

At most one entry per `(outputId, mixerInput)` (acceptance: "repeated errors from the same part do
not add more notices"). The list is ordered by `firstAt`, then `outputId`, then `mixerInput`.

### 3.2 `Output.status` — `degraded` is emitted

`GET /api/v1/outputs` and `GET /api/v1/outputs/{id}`: `status` now reads

| Value | When |
|---|---|
| `healthy` | Assigned to an `active` production with a running flow, and **no** `outputErrors` entry for this `outputId` (any `mixerInput`). |
| `degraded` | Same, but at least one `outputErrors` entry exists for this `outputId` — the program feed or any input feed (a `recording` output whose input recording errored is `degraded`). |
| `down` / `unknown` | Unchanged (#255). |

`status` stays absent on a `tams` output (`docs/openapi.yaml` Output.status: "Never present on a
`tams` output") — TAMS errors are reported only through `outputErrors` (§3.5).

Implementation note (not contract): `liveOutputIds()` already reads every active production's
`_id`; it additionally asks flow-health for `outputErrorsFor(productionId)` (in memory, no Strom call)
and the result becomes a map `outputId → 'healthy' | 'degraded'`. `deriveOutputStatus()` gains an
`errored: boolean` input; the "`degraded` is never emitted" comments in `production-health.ts`,
`db/types.ts` (`OutputStatus`) and `docs/openapi.yaml` (`OutputStatus`) are updated.

### 3.3 Production resource — new read-only `outputErrors`

`GET /api/v1/productions`, `GET /api/v1/productions/{id}` (and every response built by
`toProductionView`): new field

```yaml
outputErrors:
  type: array
  description: >-
    Output parts of the running activation that reported a Strom pipeline error (issue #701).
    Present only while the production is `active` and at least one part errored; cleared by
    every stop path and by the next activation. Read-only, derived (in-memory state of the
    flow-health service, seeded from the doc after an open-live restart).
  items:
    $ref: '#/components/schemas/OutputError'
```

The internal `outputBlocks` map (§4) is stripped by `toProductionView`, like
`tamsCaptureRun.flows[].blockId` and `inputRecordings[].recorderBlockId`.

### 3.4 WS: `PRODUCTION_STATUS`

Shape after this change (additive; `ts` from `broadcast()` / the snapshot as today, `seq` still per
#209 rollout):

```jsonc
{
  "type": "PRODUCTION_STATUS",
  "productionId": "prod-abc",
  "status": "active",
  "outputs": [
    { "id": "output-1f…", "status": "degraded" },
    { "id": "output-9a…", "status": "healthy" }
  ],
  "outputErrors": [            // NEW: always present, [] when none
    {
      "outputId": "output-1f…", "outputType": "rtmp", "outputName": "YouTube",
      "mixerInput": null, "sourceId": null, "sourceName": null,
      "state": "error",
      "firstAt": "2026-12-17T14:32:05.120Z", "lastAt": "2026-12-17T14:32:09.870Z", "count": 3,
      "error": "Could not write to resource. (rtmp://a.rtmp.youtube.com/[REDACTED])"
    }
  ],
  "ts": "2026-12-17T14:32:05.130Z"
}
```

Emission rules:

| Trigger | Frame |
|---|---|
| A **new** `(outputId, mixerInput)` entry is created (first error of that part) | `broadcast(productionId, PRODUCTION_STATUS)` with the full current list. |
| A contained failure (step 4, issue #704) creates an entry with `state: 'stopped'` or upgrades an `'error'` entry to `'stopped'` | `broadcast(productionId, PRODUCTION_STATUS)` with the full current list. `firstAt` is kept on an upgrade, so Studio's notice tag stays the same and the notice is upserted to the "has stopped" wording. |
| A repeated error of an existing entry | **No** broadcast (updates `lastAt`, `count`, `error` in memory; visible on REST and in the next snapshot/broadcast). Prevents an error storm from flooding controllers. |
| Every existing emission site (status transitions; `emitProductionStatus`) | Unchanged, now carrying `outputErrors` (`[]` after a stop). |
| Controller connect snapshot (`src/ws/controller.ts:3651`) | Carries the current `outputErrors` and `degraded` statuses, so a late-joining browser sees them (acceptance criterion). |

`docs/controller-websocket.md` has no `PRODUCTION_STATUS` row today; the backend ticket adds one
(server → client table and the connect-snapshot list) describing the full shape above.

Error codes: none. No new client → server message.

### 3.5 Recordings and TAMS (design point 5)

- **Recording**: the program recording is `{ outputId: <recording output>, mixerInput: null }`; an
  input recording is `{ outputId: <recording output>, mixerInput, sourceId, sourceName }` from
  `ActiveInputRecording`. Nothing is added to `inputRecordings[]` or `RECORDING_STATE` — one list,
  one place (`outputErrors`).
- **TAMS**: one entry per TAMS flow of `tamsCaptureRun.flows` that errored, `mixerInput: null` for
  `role: 'pgm'`, the flow's `mixerInput`/`sourceId` for `role: 'iso'`. `GET …/tams-status` is
  **unchanged**: `TamsCaptureFlowStatus.state` (`starting | writing | stalled | error`) keeps meaning
  the *upload* state from `TamsSegmentRegistered`/`TamsError`. A pipeline error on a TAMS block
  normally stops segments, so that flow also reads `stalled` → `TamsCaptureState: degraded` within
  `max(3 × segmentMs, 5000)` ms through the existing rule; no new value is needed there. A
  `TamsError` does not create an `outputErrors` entry (Studio already polls `tams-status` every 5 s
  for it, and a second notice for the same upload failure would be noise).
- The names `outputErrors` / `OutputError.state` do not collide with `TamsError` (a Strom event
  name), `TamsFlowState` or `TamsCaptureState` (separate schemas).

---

## 4. Data model

CouchDB, `ProductionDoc` (`src/db/types.ts`). Both fields optional; no migration.

### 4.1 `outputBlocks` (internal) — design point 1

```ts
/** A block/element id of the running flow → the output parts it belongs to or feeds (issue #701). */
outputBlocks?: Record<string, OutputBlockRef[]>;

interface OutputBlockRef {
  outputId: string;
  outputType: OutputType;
  outputName: string;
  mixerInput: string | null;
  sourceId: string | null;
  sourceName: string | null;
}
```

- **Written by the flow generator.** `activateStromFlow()` returns `ActivationResult.outputBlocks`,
  built at the exact place each block/element is pushed (`src/lib/flow-generator.ts` ~L1390-1590
  for outputs and the program recorder, ~L1610-1680 for input recorders, `buildTamsBlocks` in
  `src/lib/tams-flow.ts`, which returns every id it creates per `flows[]` entry). The activation
  persists it in the **same write** as the other block-id maps (`src/routes/productions.ts`, the
  `updateProductionDoc` that writes `recorderBlockId`, `inputRecordings`, `tamsCaptureRun`) —
  always written, as `undefined` when empty, so a stale map never leaks into the next activation.
- **Exact full-id match, never the 8-character slug.** The block id holds only the last 8
  alphanumerics of the output `_id` (`idSlug`, `flow-generator.ts:1405`); matching back from the
  slug could mix two outputs. The map is keyed by the **full** block/element id the generator
  created, and the lookup is `outputBlocks[source.split(':')[0]]` — the same prefix rule
  flow-health already uses.
- **Slug collision guard.** Two assigned outputs whose `_id`s end in the same 8 alphanumerics
  would today produce two identical `b-out-…` ids in one flow. The generator keeps a set of used
  `idSlug`s per activation and, on a repeat, appends `-<outputBlockIndex>` to the slug (block id,
  `b-rec-aenc-` id and WHEP `endpoint_id` alike). Output ids are `output-<uuid>`, so this is
  vanishingly rare; the guard makes the map provably unambiguous. A unit test covers it.
- **Helpers map to every part they feed.** Per-part helpers (recorder audio encoder, input-recorder
  queues/encoder, TAMS queues/encoders) are recorded where they are created. The shared encoders
  are resolved after all outputs are wired (next to `dropUnusedEncPgm`): `Enc PGM` → every output
  part whose owning block has a link `from` `Enc PGM:encoded_out` (program recorder, RTMP, SRT);
  `Enc View` → every `whep` output part linked from it. Guest returns and the template `PGM Output`
  also consume `Enc View` but are not output parts and are not listed. A helper id therefore maps
  to 1..N refs; an owning block maps to exactly one.
- **Not mapped (by design):** mixer, audio mixer, loudness, inputs, offsets, clips, DSK, returns,
  previews. An error from them keeps today's handling.
- **Internal.** Stripped by `toProductionView` (it holds block ids, like `recorderBlockId` on
  input recordings). It holds no secret (names and ids only). Cleared by `deactivatedDoc()` (both
  stop paths), the activation-failure/abort reset and reconcile's flow-lost reset.

Size: one entry per owning block and helper — tens of entries for a large production.

### 4.2 `outputErrors` (persisted on the edge) — design point 2

```ts
/** Output parts that reported a PipelineError in this activation (issue #701). Returned as `outputErrors`. */
outputErrors?: OutputError[];
```

**Where state lives.** The flow-health service is authoritative. Its `Tracked` entry per production
gains `outputErrors: Map<string /* `${outputId}\n${mixerInput ?? ''}` */, OutputError>`. REST
(`toProductionView`, `routes/outputs.ts`), `emitProductionStatus` and the WS connect snapshot all read
it through one exported accessor, `outputErrorsFor(productionId): OutputError[]` — so REST,
`PRODUCTION_STATUS` and the late-connect snapshot agree by construction.

**Persistence.** On the *creation* of an entry (the edge, not every repeat), flow-health persists the
current list with `mutateProductionDoc` — serialised per production, and skipped unless the fresh doc
is still `active` on the same `stromFlowId` (the `audioMapChangeHandler` pattern in
`src/routes/productions.ts`, so a late write never resurrects errors after a stop). Repeats update
memory only. After an open-live restart, `seedActiveProductions()` (which already reads active
productions) also reads `outputErrors` and `outputBlocks` and seeds the `Tracked` entry, so the
notice survives a backend restart; `count`/`lastAt` may restart from the persisted edge values.

**Lifetime.** One entry per part per activation. Cleared:
- by every stop path: `untrackProductionFlow()` drops the in-memory map (all stop paths already call
  it first — repo-patterns "A new stop path must untrack the flow from flow-health"), and
  `deactivatedDoc()` / the reconcile reset set `outputErrors: undefined`;
- by the next activation: `trackProductionFlow()` with a new flow id replaces the `Tracked` entry,
  and the activation write sets `outputErrors: undefined` explicitly.
- Never by time and never by a later success (D4).

**Migration.** None. Absent `outputErrors` = none; absent `outputBlocks` = no attribution. A
production that is already `active` when the new image starts has no `outputBlocks` and gets no
attribution until its next activation (logged once at `info`). No doc is rewritten.

### 4.3 Flow-health changes (implementation outline, not contract)

`handleFlowEvent` (kind `error`): after the existing fatal classification is started, call
`attributeOutputError(productionId, t, block, rawError, at)`:

1. Load `outputBlocks` and the scrub secrets (§5) once per tracked flow, in the same lazy load as
   `loadFlowBlocks` (which already reads the production doc); a failed read is not cached.
2. Look up `outputBlocks[block]`; no refs → return (logged at `debug`).
3. If `t.fatalError` is set (the production is ending), skip — the stop will clear everything.
4. Scrub (§5) and truncate to `MAX_ERROR_LENGTH` (500). For each ref upsert the entry; if any entry
   is new, persist (§4.2) and `broadcast` `PRODUCTION_STATUS` via `emitProductionStatus`.
5. Log at `warn` once per new entry (`productionId`, `outputId`, `mixerInput`, block) — never the
   unscrubbed text.

Step 4 (issue #704): kind `contained` (a `PipelineWarning` with `contained`, dispatched by
`strom-recorder-events.ts` only when the marker is present) goes through the same lookup with
`contained.block_id` as the block, after the same secret/block load and scrub. It **creates** the
entry with `state: 'stopped'` or upgrades an `'error'` entry to `'stopped'`, and persists and
broadcasts on both (a create and an upgrade are both edges). A repeat on a `'stopped'` entry updates
memory only, and a later `PipelineError` never reverts it to `'error'`. On a Strom with #1527 an
error inside a contained branch arrives only as this warning, never as a `PipelineError`, so the
create path is required. A contained warning never runs the fatal rules (#697/#699) and never
becomes `lastError`, so the mixer's own contained failures (its input guards: `block_id` = the
mixer block, `part: "input"`) end nothing and, not being in `outputBlocks`, are not attributed. For
an outside consumer of the mixer's `pgm_out`/`multiview_out` (Eyevinn/strom#1519), `block_id` is
that consumer's own block id and `part` is absent.

---

## 5. Secret removal — design point 3

Today `PipelineError` text is passed through `scrubSecrets()` (`src/lib/secret-scrub.ts`), which
replaces only the **instance** secrets registered in `src/config.ts:653` (`config.oscPat`,
`config.stromToken`). Per-production secrets that are in the flow's block properties — decrypted
SRT passphrases (`srt_uri` of SRT outputs and inputs, `decryptAddressPassphrase`), RTMP stream keys
(`location` = `composeRtmpUrl(ingestUrl, decryptStreamKey(...))`) and a static TAMS token — are not
in that list. GStreamer error texts often quote the sink's `location`/URI, so this text must not
reach the API or WS as is.

Decision (D3): two layers, both applied to every `PipelineError` text before it is stored anywhere —
the new `OutputError.error` **and** the existing `lastError`/`endedError` (closing the same gap there):

1. **By value (per production).** When flow-health first loads a tracked flow's blocks (§4.3), it
   builds the production's secret list from its assigned `OutputDoc`s and `SourceDoc`s: every
   decrypted SRT passphrase, every decrypted RTMP stream key and composed RTMP URL, and the
   decrypted static TAMS token of the `tams` output's connection. The list lives only in the
   in-memory `Tracked` entry (never persisted, never logged) and is passed as `extra` to
   `scrubSecrets(msg, extra)`; dropped on untrack.
2. **By pattern (defence in depth, no secret needed).** A new `scrubUrlSecrets(msg)` in
   `secret-scrub.ts` replaces:
   - `passphrase=<value>` (and `streamid=<value>`) query values in any text with `passphrase=[REDACTED]`;
   - every `rtmp://` / `rtmps://` URL's path and query with `[REDACTED]`, keeping scheme and host
     (`rtmp://a.rtmp.youtube.com/[REDACTED]`) — the stream key is in the path;
   - userinfo in any `scheme://user:pass@host` with `[REDACTED]@`.

Then `truncateText(…, 500)`. Tests: a fixture error text containing a decrypted passphrase, a
composed RTMP URL and a userinfo URL yields no secret in `GET /productions/:id`, `GET /outputs`,
the broadcast frame or the log line. No new dependency (plain string/RegExp work).

---

## 6. Service interactions

```mermaid
sequenceDiagram
    autonumber
    participant St as Studio (controller)
    participant OL as open-live (flow-health, routes, WS)
    participant DB as CouchDB
    participant S as Strom

    Note over OL,S: Activation
    OL->>OL: activateStromFlow() builds flow + outputBlocks map (full block ids)
    OL->>S: POST /api/flows, start
    OL->>DB: write stromFlowId, recorderBlockId, inputRecordings, tamsCaptureRun, outputBlocks, outputErrors=undefined
    OL->>OL: trackProductionFlow(id, flowId)

    Note over S,OL: One output fails, program keeps running
    S-->>OL: PipelineError {flow_id, source:"b-out-1a2b3c4d-<sfx>:rtmpsink", error}
    OL->>OL: fatal classification (mixer / all inputs) — not fatal
    OL->>OL: outputBlocks[block] → [{outputId:"output-…", mixerInput:null}]
    OL->>OL: scrub by value + pattern, truncate 500, upsert entry (new)
    OL->>DB: mutateProductionDoc: outputErrors (only if still active on this flow)
    OL-->>St: PRODUCTION_STATUS {outputs:[{id, status:"degraded"}], outputErrors:[…]}
    St->>St: one persistent notice "Output 'YouTube' reported an error at 14:32. The production is still running."

    S-->>OL: PipelineError (same block, again)
    OL->>OL: update lastAt/count/error in memory — no broadcast

    Note over St,OL: Late-joining browser
    St->>OL: WS connect
    OL-->>St: HELLO … PRODUCTION_STATUS {outputErrors from flow-health} … SNAPSHOT_END
    St->>OL: GET /api/v1/outputs
    OL-->>St: status: "degraded" for that output

    Note over St,S: Restart clears
    St->>OL: POST /productions/:id/deactivate
    OL->>OL: untrackProductionFlow (drops in-memory errors)
    OL->>S: stop flow
    OL->>DB: deactivatedDoc: outputBlocks/outputErrors undefined
    OL-->>St: PRODUCTION_DEACTIVATED, PRODUCTION_STATUS {outputErrors: []}
    St->>St: remove output-error notices
```

---

## 7. Studio (Eyevinn/open-live-studio) — contract it consumes

Mirrors the existing `GUEST_HEALTH` notice (`src/hooks/useControllerWs.ts:529`, persistent toast
tagged per seat) and the flow-error banner.

- **Parse** `outputErrors` from `PRODUCTION_STATUS` (`src/lib/production-ended.ts`
  `parseProductionStatus` today returns the status only) and from the production REST model; keep
  them in the productions store per production. Malformed entries are skipped.
- **Notice**: one persistent toast per entry, tag `output-error:<outputId>:<mixerInput ?? 'program'>:<firstAt>`
  (upsert by tag, so the snapshot and repeated frames never add a second one). Added on the first
  frame that carries a tag not seen before. Removed when the operator closes it, when the entry
  disappears from a later frame, and on `PRODUCTION_DEACTIVATED` (as guest-health toasts are).
  A closed notice is remembered in `sessionStorage` by that tag, so a reload in the same tab does not
  bring it back; a new activation has a new `firstAt` and therefore a new tag. Another browser
  (late join) shows it until closed there.
- **Wording (design point 4)** — times in the operator's local `HH:MM`:

  | Entry | `state: 'error'` (steps 1-3) | `state: 'stopped'` (step 4, follow-up) |
  |---|---|---|
  | output (`whep`/`rtmp`/`mpegtssrt`/`efpsrt`) | Output '{outputName}' reported an error at {HH:MM}. The production is still running. | Output '{outputName}' has stopped. It stays off until the production is restarted. |
  | program recording | Recording '{outputName}' reported an error at {HH:MM}. The production is still running. | Recording '{outputName}' has stopped. It stays off until the production is restarted. |
  | input recording | Recording of '{sourceName}' ('{outputName}') reported an error at {HH:MM}. The production is still running. | Recording of '{sourceName}' has stopped. It stays off until the production is restarted. |
  | TAMS flow | TAMS capture '{outputName}' ({sourceName or "program"}) reported an error at {HH:MM}. The production is still running. | …has stopped. It stays off until the production is restarted. |

  The `error` text is shown on demand (tooltip / details), not in the headline. Studio never says
  "stopped", "failed" or "lost" for `state: 'error'`.
- **Badge**: `OutputsPanel.tsx` already renders `DEGRADED` (`StatusBadge`, L64) but only for `rtmp`
  outputs (L578). Show `StatusBadge` for every non-`tams` output with a `status`, so `degraded`
  appears on SRT, WHEP and recording outputs too, with the entry's `error` as the tooltip. The badge
  follows `status` (it stays while the production runs and clears on restart).
- Watch-only (`?mode=watch`) sockets receive the same frames; showing the notice there is the
  Studio ticket's call (recommended: yes, read-only).

---

## 8. Design decisions (the six points from the triage comment)

| # | Point | Decision |
|---|---|---|
| D1 | Block → part mapping | Flow generator records `outputBlocks` (full block/element id → refs) while building; persisted on the doc, internal, stripped from responses. Exact id match, never the slug. Helpers (incl. `Enc PGM`/`Enc View`) map to every part they feed. Slug-collision guard in the generator. §4.1 |
| D2 | State and lifetime | Authoritative in flow-health memory, one entry per `(outputId, mixerInput)`; persisted on the creation edge only; read by REST, `PRODUCTION_STATUS` and the connect snapshot through one accessor; cleared by every stop path and the next activation; never by time or success. §4.2 |
| D3 | Secret removal | Per-production by-value list (decrypted SRT passphrases, RTMP keys/URLs, static TAMS token) + pattern scrub (`passphrase=`, `streamid=`, RTMP path, URL userinfo), then 500-char truncate; applied to `endedError` too. §5 |
| D4 | Wording | `state: 'error'` → "reported an error at HH:MM. The production is still running." Only `state: 'stopped'` (step 4) says "has stopped". No auto-clear, because Strom sends no recovered event. §7 |
| D5 | Recording and TAMS shapes | One `outputErrors` list keyed by `(outputId, mixerInput)` covers outputs, program/input recordings and TAMS flows. `tams-status` and `TamsCaptureFlowStatus.state` unchanged; `TamsError` stays on its own surface. §3.5 |
| D6 | `PipelineWarning` | An ordinary warning stays unhandled (dropped by `strom-recorder-events.ts`). A warning with Strom's `contained` marker (`{ block_id, part? }`, Eyevinn/strom#1527, on Strom `main` @ `e47e18de`) is dispatched and gives `state: 'stopped'` on the output part(s) of `block_id`: created, or upgraded from `'error'`, sticky for the activation, never fatal (§4.3, issue #704). Built against Strom `main` per the PM decision of 2026-12-19, without a release or version pin. |

---

## 9. Configuration

None. No new env var. Existing constants reused: `MAX_ERROR_LENGTH = 500` (flow-health). No Strom
flow JSON shape change: block ids are unchanged except for the collision guard's suffix, which
only applies when two output ids share their last 8 alphanumerics.

## 10. Dependencies

Standing rule (CTO, 2026-10-22). **No new dependency** in either repo.

1. Needed: a block-id map, an in-memory map, string/RegExp scrubbing, a toast and a badge. All
   are small own code on existing modules (`flow-generator.ts`, `tams-flow.ts`, `flow-health.ts`,
   `secret-scrub.ts`; Studio `toast.store.ts`, `OutputsPanel.tsx`).
2. Fraction of a library that would be used: n/a.
3. Transitive dependencies added: 0.
4. Sensitive area: secret scrubbing of upstream-controlled text. Kept as own code on purpose,
   extending the existing by-value scrubber (no parsing library on untrusted input).

Existing dependencies touched: none imported newly; the change reuses `nano` (CouchDB) through
`mutateProductionDoc` and the existing `ws` broadcast layer.

## 11. Open questions — all resolved here (for `team-lead` to confirm at the gate)

| OQ | Question | Recommended decision |
|---|---|---|
| OQ-1 | Persist output errors, or memory only like TAMS runtime state? | **Persist on the creation edge** (§4.2). Memory-only loses the notice on an open-live restart mid-show; edge-only writes are rare (one per failing part per activation) and use the proven serialised `mutateProductionDoc` pattern. |
| OQ-2 | Should `degraded` clear when the output recovers? | **No** in this scope. Strom sends no recovery for a `PipelineError`; the wording ("reported an error") stays true. A later ticket may clear on Strom `BlockHealthChanged: ok` (Eyevinn/strom#786) once it is confirmed that the health scan covers output blocks — not verified today (open-live relays it for guest input blocks only, `guest-health.ts`). |
| OQ-3 | Broadcast every repeated error? | **No** — broadcast on a new entry only; repeats update `lastAt`/`count`/`error` for REST and the next frame. |
| OQ-4 | Does an `Enc PGM` / `Enc View` error mark all their outputs? | **Yes** (issue acceptance: an encoder feeding an output is shown on that output). It is not fatal under #697/#699 and stays so; if program is truly gone the operator sees every program output flagged at once. |
| OQ-5 | Should a `TamsError` also raise an `outputErrors` notice? | **No** — it has its own status surface already polled by Studio; double-reporting is noise. Revisit only with operator evidence. |
| OQ-6 | Is notice dismissal shared between operators? | **No** — per browser tab (`sessionStorage`), no server state. A second operator still sees it until they close it. |
| OQ-7 | Names: `outputErrors` vs a "part" term? | **`outputErrors` / `OutputError`**: recordings and TAMS are output types already; "part" means a recording file part in this codebase. |
| OQ-8 | Productions already active when the new image starts? | No attribution until the next activation (no `outputBlocks`); logged once. Rebuilding the map from Strom's live flow by slug is rejected (it is the ambiguous match D1 avoids). |

No question needs a human decision; none is product/commercial.

## 12. Risks

- **Errors from elements whose name is not prefixed with the block id.** Strom sends
  `err.src().name()` (`backend/src/gst/pipeline/bus.rs`), not the element path. Elements a block
  creates dynamically (e.g. inside a sink bin) may carry auto names (`rtmp2sink0`) and then cannot
  be attributed: such an error is logged and shown nowhere (honest miss, never a wrong part). The
  backend ticket adds a test with the real `b-out-…:<element>` shape; if misses are seen on the
  beta, ask Strom to send the element path (a Strom issue, not this scope).
- **Noise from recoverable errors.** The issue's own kill condition applies (more notices for
  outputs that kept working than for real failures on beta/Liivo by 2027-03-31). One notice per
  part per activation bounds it; Strom#1423's contained-failure marker is the long-term fix.
- **Error just before a fatal stop.** An output error can be followed seconds later by the flow
  stopping (`flow-error`). The notice may show briefly; `PRODUCTION_DEACTIVATED` removes it and
  the flow-error banner takes over. Entries are not created once `t.fatalError` is set.
- **Secret leakage.** Covered by two scrub layers and response-body tests (§5). repo-patterns
  "`toApi()` spreads the whole doc" applies: `outputBlocks` must be stripped in `toProductionView`
  and the strip is tested.
- **Stop-path discipline.** No new stop path is added. Clearing relies on the existing rule that
  every stop path untracks flow-health first, and on `deactivatedDoc()` clearing both new fields.
- **Single open-live replica.** Flow-health is in-memory per process, as today (#697). The
  persisted edge copy keeps restarts correct; running more than one replica would need a
  different design for all of flow-health, out of scope.

## 13. Decomposition (after this spec merges)

Machine-completable tickets (architect.md standing rule). No human ticket.

1. **open-live backend** (not blocked): §3, §4, §5, `docs/openapi.yaml` (`OutputStatus`,
   `Output.status`, new `OutputError`, `Production.outputErrors`), `docs/controller-websocket.md`
   (`PRODUCTION_STATUS` row + snapshot), `production-lifecycle-health.md` OQ-2 marked resolved by
   this spec, repo-patterns entry ("output errors are attributed by `outputBlocks`, never by slug").
   Acceptance = issue criteria 1-3, 5-7, as unit/route tests with synthetic `PipelineError` frames
   (two outputs; program recording; input recording; TAMS pgm; `Enc PGM` helper; repeat → one
   entry; late connect snapshot; deactivate clears; reactivation clears; no secret in any body),
   plus an agent-run check on the `openlivedev` beta.
2. **open-live-studio** (depends on 1 being deployed to the beta): §7. Acceptance = issue
   criteria 4, 5 (Studio side), 6 (no notice without a frame entry).
3. **Step 4** (issue #704, done): handle Strom's contained-failure marker (`PipelineWarning.contained`,
   Eyevinn/strom#1527), emit `state: 'stopped'`, Studio wording already in place. Acceptance = issue
   criterion 8, as fixture-event tests (`src/__tests__/output-errors.test.ts`); the end-to-end check
   on `openlivedev` is not run until a Strom with `e47e18de` runs there.

**What a human does next:** Nothing for steps 1-4. Moving Open Live's Strom to a release that
includes `e47e18de` waits for the next Strom release.
