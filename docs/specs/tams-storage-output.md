# Spec: TAMS as a storage type and an output type, with the production choosing the feeds (OL-82, OL-83)

**Issues**: Eyevinn/open-live#657 (OL-82, backend), Eyevinn/open-live-studio#275 (OL-83, Studio)
**Epic**: Eyevinn/open-live#643 (OL-81)
**ADR**: `docs/decisions/ADR-015-tams-capture.md`, amendment **[A16]**
**Amends**: `docs/specs/tams-capture.md` (the configuration parts: §3.1 to §3.4, §4.2, §4.3,
§5.1, §5.3, §8, §9.1 `TAMS_CONNECTION_KEY`, §12). The flow design in that spec (§4.1, §4.4 to
§4.6, §6, §11) is unchanged and still applies.
**Services**: `open-live` (backend), `open-live-studio` (UI). No change to Strom, the TAMS
gateway or Open Replay.
**Status**: Proposed, 2026-12-02

> **Amended by OL-93 (Eyevinn/open-live#683, 2026-12-15).** `container` and `videoBitrateKbps` are
> no longer `tams` output settings, and `TAMS_VIDEO_BITRATE_KBPS` is no longer read. Capture always
> writes MPEG-TS, and every capture encode (program and inputs) runs at the storage encode rule's
> bitrate, derived from the production's `pgm_resolution` and `pgm_framerate`
> (`src/lib/storage-encode-bitrate.ts`; see `iso-input-recording.md` §10.1). For one release an API
> request may still send either field: it is accepted with any value (including `null`), never
> stored, and the POST/PATCH response carries `warnings`; a later release returns 400. A stored
> output or a config file that still has them loads; the fields are ignored and dropped on the next
> save. The examples below show the shapes after OL-93.

Checked against open-live `469256a` (main). File references are to that commit.

## 1. Problem Statement

OL-81 configures TAMS in three places of its own: a TAMS connection resource
(`TamsConnectionDoc`, `/api/v1/tams-connections`), a per-production settings block
(`ProductionDoc.tamsCapture`, `/productions/:id/tams-capture`) and a per-source flag
(`ProductionSourceAssignment.capture`, `/productions/:id/sources/:mixerInput/capture`). Every
other kind of media writing in Open Live follows one pattern: where media goes is a **storage
connection**, how it is written is an **output**, and a production **assigns outputs**. The product
owner asked (2026-12-02) for TAMS to follow that pattern before OL-81 is released.

### Goals

- A TAMS gateway is a storage connection of `kind: 'tams'`, next to `kind: 's3'`.
- A new output type `tams` holds the writing settings and points at a `tams` storage connection.
- The production assigns the `tams` output like any output, and the assignment's `feeds` says what
  goes to it: program and/or any of the production's sources.
- The Strom flow for a given choice is byte-for-byte what OL-81 builds for the same choice.
- OL-81's resources, routes and documents are removed, not migrated.

### Out of scope

- Recording outputs adopting `feeds` (recording is released and would need a migration). `feeds`
  is designed so recording can adopt it later (§3.4, OQ8). *OL-86 (#671) later gave recording a
  program-only `feeds: { program }` flag instead; see OQ8.*
- Any change to the flow itself: taps, encoders, `tams_key`, tags, capability check, PAT push and
  sweep, start fallback, status from Strom events (ADR-015 D1 to D5, D8 to D10, A1 to A15).
- Per-slot capture of WHIP guest slots or of a test pattern used on several pads (OQ7).

### Release check (why "drop, don't migrate" holds)

`git grep -il tams v0.9.0 -- src` (v0.9.0, 2026-11-22, the latest tag) finds only the clip
reference type `tams` (`clip-reference.ts`), which this spec does not touch. Every OL-81 PR (#644,
#650, #652 to #654, #656) and the config-file format itself (OL-78, #640 to #642) merged after
v0.9.0. No released instance holds a `tams-connection` document, a `tamsCapture` field, a
`capture` flag, or a config file with a `tams` section.

## 2. Dependencies

No new library in either repo (standing rule, CTO 2026-10-22).

1. Needed: zod schemas (existing), the existing `encv1:` helper with the storage-connection key
   source, the existing `tamsGatewayHost` SSRF check and `/test` probe from
   `src/lib/tams-connection.ts`, `mutateProductionDoc` for pruning.
2. Fraction of a new library used: n/a.
3. Transitive dependencies added: 0.
4. Sensitive areas: the static TAMS token (crypto, reused code only) and the SSRF host check
   (reused). The token moves from `TamsConnectionDoc` to `StorageConnectionDoc`; the
   `security-engineer` checks the token never reaches a response, a log line or a config file in
   ticket 1's PR.

Studio: no new dependency.

## 3. API Design (open-live)

House rules as before: all routes behind the `API_KEY` gate; error body
`{ "error": string, "statusCode": number }`; zod failure `400`; CouchDB unavailable
`503 { error: "Database unavailable" }`. `docs/openapi.yaml` is updated in the same PRs.

### 3.1 Storage connections gain `kind`

`StorageConnectionDoc` becomes a union on `kind` (§4.1). A stored document without `kind` is
`s3`, so no existing document changes.

#### Views

`s3` (existing view plus `kind`, always present in responses, also on the synthetic `default`
entry):

```json
{ "id": "stconn-…", "kind": "s3", "name": "Archive", "endpoint": "s3.example.com", "region": "eu-north-1",
  "useSsl": true, "defaultBucket": "vod", "role": "both", "accessKey": "AKIA…", "secretKeySet": true,
  "createdAt": "…", "updatedAt": "…" }
```

`tams` (built field by field; the token is never returned, repo-patterns "`toApi()` spreads the
whole doc"):

```json
{ "id": "stconn-…", "kind": "tams", "name": "OSC replay store",
  "gatewayUrl": "https://acme-replay.eyevinn-tams-gateway.auto.prod.osaas.io",
  "authMode": "osc", "oscServiceId": "eyevinn-tams-gateway",
  "tokenSet": false, "createdAt": "…", "updatedAt": "…" }
```

A `tams` view has no `role`, `endpoint`, `region`, `useSsl`, `accessKey`, `defaultBucket` or
`secretKeySet`. Studio's recording picker filters on `role === 'recording' | 'both'`, so a `tams`
connection is already left out of it; Studio still filters on `kind` explicitly (§8).

#### `POST /api/v1/storage-connections` — create

The body is a union on `kind`; absent `kind` = `s3` (existing clients unchanged).

`kind: 's3'` (or absent): exactly today's `CreateInput`. A TAMS field (`gatewayUrl`, `authMode`,
`oscServiceId`, `token`) in an `s3` body is a `400`.

`kind: 'tams'`:

```json
{ "kind": "tams", "name": "OSC replay store",
  "gatewayUrl": "https://acme-replay.eyevinn-tams-gateway.auto.prod.osaas.io",
  "authMode": "osc", "oscServiceId": "eyevinn-tams-gateway" }
```

| Field | Rule |
| --- | --- |
| `name` | 1 to 256 chars, required (the storage-connection rule; names are not unique, as for `s3`). |
| `gatewayUrl` | As `tams-capture.md` §3.1: absolute `https://` (or `http://` only for a `TRUSTED_TAMS_HOSTS` host), no user info, query or fragment, trailing `/` removed, host checked by `tamsGatewayHost(url, config.trustedTamsHosts)`. |
| `authMode` | `osc` \| `static`. **Always follows the gateway host** (OL-84, #670): `osc` for an OSC host (`isOscHost()`), else `static`; on create and on every `PATCH` it is inferred again from the (new) host. Optional in the body, accepted for compatibility only when it equals the inferred mode; any other value is `400` with the existing texts (`osc auth needs an https OSC host of service …` / `the OSC gateway only accepts OSC service tokens; use authMode osc`). An OSC host saves as `osc` only when it is an instance of `oscServiceId` (`isOscServiceHost()`); any other `*.osaas.io` host is refused. `modeOverridden` is no longer written or returned; a stored document that still carries it loads as before and the field is ignored. |
| `oscServiceId` | `osc` only, `^[a-z0-9-]{1,64}$`, default `eyevinn-tams-gateway`. |
| `token` | `static` only, optional, 1 to 4096 chars, stored `encv1:` with the **storage-connection key source** (`STORAGE_CONNECTION_KEY`, else the shared stored credential key; §9.1). Refused in `osc` mode. |

An S3 field (`endpoint`, `region`, `useSsl`, `accessKey`, `secretKey`, `defaultBucket`, `role`) in a
`tams` body is a `400` (`<field> does not apply to a tams connection`). The two cross-field
refusals of `tams-capture.md` §3.1 stay word for word (`osc` toward a non-OSC host; `static` toward
an OSC host).

Responses: `201` view; `400`; `503`.

#### `GET /api/v1/storage-connections` — list

Unchanged shape (bare array, synthetic `default` first when env storage is configured), now with
both kinds. New optional query `?kind=s3|tams` filters (the `default` entry counts as `s3`); any
other value is `400 { error: "kind must be s3 or tams" }`.

#### `GET /api/v1/storage-connections/:id` — read

Unchanged; returns the view of the document's kind. `404 { error: "Storage connection not found" }`.

#### `PATCH /api/v1/storage-connections/:id` — update

`kind` cannot change: a `kind` in the body that differs from the stored one is
`400 { error: "kind cannot be changed; create a new connection" }` (the same value is accepted and
ignored). Fields are validated against the stored kind:

- `s3`: today's `PatchInput`; a TAMS field is `400`.
- `tams`: any subset of the create fields. `token: null` clears the token. `authMode` is re-inferred
  from the (possibly new) host (§3.1, OL-84), so a host change to the other kind switches the mode;
  switching to `osc` clears `tokenEnc`. A stored token is kept only while the gateway **origin** is unchanged
  (repo-patterns "a stored token never follows a new origin"). An S3 field is `400`.

Applies from the next activation. `200` view; `400`; `403` for `default` (unchanged); `404`;
`503`.

#### `DELETE /api/v1/storage-connections/:id`

Unchanged for `s3`. The reference count (`countReferences`) also counts **outputs of type `tams`**
with this `connectionId` (explicit `limit`, as today): `409 { error: "Storage connection is
referenced by 0 source(s), 1 output(s), 0 recording(s) and cannot be deleted" }`. `204`; `404`;
`503`.

#### `POST /api/v1/storage-connections/:id/test`

Dispatches on kind; always HTTP `200` with a structured result, as today.

- `s3`: unchanged (`{ bucket?, from? }`).
- `tams`: the probe of `tams-capture.md` §3.1 (credential, then `GET <gatewayUrl>/service`),
  result `{ ok, stage: "credential" | "connect" | "auth" | "response" | "done", latencyMs?,
  gateway?, error? }`. The request body must be empty or `{}`: `bucket` or `from` is
  `400 { error: "bucket and from do not apply to a tams connection" }`.

`404`; `503`. The token and SAT are never in the body or logs.

#### `GET …/:id/capacity` and `GET …/:id/objects`

On a `tams` connection: `400 { error: "Not available for a tams connection", statusCode: 400 }`.

#### Pickers refuse the wrong kind (`400`)

| Where | Check | Error |
| --- | --- | --- |
| Clip source with an `s3` reference and a `connectionId` (`POST/PATCH /api/v1/sources`). Today the id is shape-checked only and an unknown id is a Cue-time error (`clip-reference.ts:55-58`); that stays. New: when the id **does** resolve and the document is `kind: 'tams'`, the write is refused. At Cue time `resolveStorageTarget` refuses it too (below). | connection kind is `s3` | `Storage connection <id> is a tams connection; a clip needs an s3 connection` |
| `recording` output `connectionId` (`recordingTargetError`, create and patch) | kind is `s3` | `Storage connection <id> is a tams connection; a recording needs an s3 connection` |
| `tams` output `connectionId` (§3.2) | kind is `tams` | `A tams output needs a tams storage connection` |

`resolveStorageTarget` / `resolveStorageCredentials` throw a new `StorageConnectionKindError` for a
`tams` document, so every S3 path (`/test` dispatch aside, presign, upload, list, capacity) fails
closed instead of reading `undefined` S3 fields.

### 3.2 Output type `tams`

`OutputType` gains `'tams'`. A `tams` output is a reusable catalogue item: it may be assigned to
several productions, and each production writes its own flows (`tams_key` starts with the
production id), so sharing an output shares settings only.

#### View

```json
{ "id": "output-…", "name": "Replay 1 s", "outputType": "tams",
  "connectionId": "stconn-…",
  "tams": { "segmentMs": 1000, "retentionS": 14400 },
  "tamsEffective": { "segmentMs": 1000, "retentionS": 14400 },
  "expectedDelayMs": { "low": 2500, "high": 3700 },
  "createdAt": "…", "updatedAt": "…" }
```

`tams` is what is stored (absent field = instance default); `tamsEffective` fills in the
defaults; `expectedDelayMs` uses the ADR-015 budget formula on the effective segment length
(`low = S + 100 + M`, `high = 2·S + 300 + M`, `M = clamp(S + 400, 800, 3000)`). A `tams` output has
no `url`, `rtmp` or `status`.

#### `POST /api/v1/outputs` — create

```json
{ "name": "Replay 1 s", "outputType": "tams", "connectionId": "stconn-…",
  "tams": { "segmentMs": 1000, "retentionS": 14400 } }
```

| Field | Rule |
| --- | --- |
| `connectionId` | **Required** on `tams`. Must be a stored storage connection of `kind: 'tams'` (`default` is `s3`, so it is refused). |
| `tams` | Optional object; every field optional (absent = instance default). |
| `tams.segmentMs` | integer 200 to 10 000 (default `TAMS_SEGMENT_MS`). |
| `tams.retentionS` | integer, 0 or 30 to 2 592 000 (default `TAMS_RETENTION_S`). |
| `tams.container`, `tams.videoBitrateKbps` | Removed by OL-93. Accepted with any value for one release, never stored; the response carries `warnings: ["tams.<field> is no longer a setting and was ignored"]`. |
| `url`, `rtmp` | Refused on `tams` (`400`). |

Refusals (`400`): `connectionId is required on a tams output`; `Storage connection not found`;
`A tams output needs a tams storage connection`; `tams is only valid on a tams output` (a `tams`
object on any other type); out-of-range values (zod message). The existing refinement
`connectionId is only valid on a recording output` becomes `… on a recording or tams output`.

Responses: `201` view; `400`; `503`.

#### `PATCH /api/v1/outputs/:id`

`OutputPatch` gains `tams` (fields as above; a field set to `null` goes back to the instance default;
omitted keeps). `connectionId` may be re-pointed to another `tams` connection (same checks).
`outputType` is still not patchable. Unlike RTMP, a `tams` output may be edited while a production
using it is active: settings are read at activation, so the response carries
`appliesFrom: "next-activation"` when any active production has it assigned, else `"now"`.
`200` view; `400`; `404`; `503`.

#### `DELETE /api/v1/outputs/:id`

Unchanged: `409` while an active production uses it; otherwise the assignment (with its `feeds`) is
removed from every idle production (`IDLE_PRODUCTION_STATUSES`) by the existing clean-up.

#### `GET /api/v1/outputs/tams-defaults` (new)

What Studio needs for the Outputs form before an output exists:

```json
{ "defaults": { "segmentMs": 1000, "retentionS": 0, "maxInputs": 4 },
  "ranges": { "segmentMs": [200, 10000], "retentionS": [30, 2592000] },
  "capability": { "state": "ok" | "missing" | "unknown", "reason": "…" } }
```

`capability` comes from the cached Strom block list (`stromHasTamsCapture` on the
`strom-capabilities` cache, `tams-capture.md` §4.1). Registered before `/api/v1/outputs/:id` (a
static route wins in Fastify; output ids are `output-<uuid>`, so no clash). `200`; never `404`.

### 3.3 Output assignments gain `feeds`

```ts
/** Output types that take more than one feed. `recording` takes a program-only flag instead (OQ8, OL-86). */
export const MULTI_FEED_OUTPUT_TYPES: ReadonlySet<OutputType> = new Set(['tams']);

export interface OutputFeeds {
  program: boolean;
  /** Source ids (SourceDoc._id or a built-in id: 'Whip', '__test1__', '__test2__'). */
  sources: string[];
}
```

**Why source ids, not mixer inputs** (#649 observation): a flow is tied to its source by
`tamsKey(productionId, sourceId)`. Keying the choice by source means swapping the source on a pad
never sends a different source into a ticked slot, and the TAMS flow a tick produces always
continues the same `tams_key`.

#### `POST /api/v1/productions/:id/outputs` — assign (changed)

Request: `{ "outputId": "output-…", "feeds"?: { "program"?: boolean, "sources"?: string[] } }`.

The route now loads the `OutputDoc` (it did not before):

| Case | Response |
| --- | --- |
| Output does not exist | `400 { error: "Output not found" }` (new; Studio only assigns existing outputs) |
| Already assigned | `409 { error: "Output already assigned" }` (unchanged) |
| `feeds` on a type in neither `MULTI_FEED_OUTPUT_TYPES` nor `PROGRAM_FLAG_OUTPUT_TYPES` (OL-86) | `400 { error: "feeds is only valid on a tams or recording output" }` |
| A second `tams` output on the production | `409 { error: "Only one TAMS output can be assigned to a production" }` |
| `feeds.sources` names a source id not assigned to the production | `400 { error: "feeds.sources: <id> is not assigned to this production" }` |
| `tams` without `feeds` (or with a partial `feeds`) | stored with the defaults filled in: `program: true`, `sources: []` |

`feeds.sources`: at most 64 entries, each 1 to 256 chars; stored de-duplicated in the given order.
Since OL-89 it **is** capped at `TAMS_MAX_INPUTS` at write time: a POST with more sources than the
limit, or a PATCH that sets `feeds.sources` to more sources than the limit **and** adds a source not
already stored, returns 409 `reason: 'tams-cap-reached'` and leaves the stored doc unchanged. On an
assignment already stored above the limit, a PATCH without `feeds.sources`, one that re-sends the
stored list, or one that removes sources still saves (so it can be shrunk one untick at a time);
swapping a stored source for a new one while still over the limit is refused. The activation cap and its `capped` warning stay (§5.2) for such stored
assignments, and Studio disables extra ticks (§8.4).

`201 { outputId, feeds?, _rev }`; `400`; `404` production; `409`; `503`. The write uses
`mutateProductionDoc` (the read-modify-write of an array field, repo-patterns).

#### `PATCH /api/v1/productions/:id/outputs/:outputId` (new)

Request: `{ "feeds": { "program"?: boolean, "sources"?: string[] } }`; an omitted field keeps the
stored value. Same `feeds` rules as above.

`200 { "outputId": "…", "feeds": { "program": true, "sources": ["src-a", "src-b"] }, "appliesFrom":
"next-activation" | "now" }` (`now` when the production is not active). `400` (bad body, `feeds`
on a non-multi-feed output, unknown source id); `404 { error: "Output assignment not found" }` /
production not found; `409` CouchDB conflict after the retry budget; `503`.

#### Pruning

A source id leaves every `feeds.sources` of the production **in the same write** that makes it no
longer assigned to any pad of that production:

- `POST /api/v1/productions/:id/sources` replacing a pad's source (the old id, if it is on no other
  pad). The new source is **not** added: it starts unticked.
- `DELETE /api/v1/productions/:id/sources/:mixerInput` (if the id is on no other pad).
- `DELETE /api/v1/sources/:id` cleaning idle productions (`sources.ts`, `mutateProductionDoc`).
- Config import apply writing a production (the file's `feeds` are resolved against the file's own
  assignments, §6).

At activation, any id in `feeds.sources` that is not assigned (a write path missed above, or a
source document gone) is ignored and not warned about (`source-missing` already warns for a
missing source document).

#### Activation guard for shared outputs

The guard "reject if any non-WHEP output is already active in another production"
(`productions.ts:1585-1612`) also skips `tams`: two productions may run at once with the same
`tams` output, each with its own flows. Without this change AC "a `tams` output may be assigned
to several productions" would fail at the second activation with `409`.

### 3.4 Production view and status

- `outputAssignments[]` items carry `feeds` as stored (only on `tams` assignments).
- `tamsCaptureState` (`off` | `unavailable` | `capturing` | `degraded`) stays on the production
  view, derived on read as today.
- `tamsCaptureRun` (public form) gains `outputId`.

#### `GET /api/v1/productions/:id/tams-status` (new; replaces the GET of `…/tams-capture`)

```json
{
  "outputId": "output-…" ,
  "feeds": { "program": true, "sources": ["src-a", "src-b"] },
  "settings": { "segmentMs": 1000, "retentionS": 14400, "connectionId": "stconn-…" },
  "defaults": { "segmentMs": 1000, "retentionS": 0, "maxInputs": 4 },
  "expectedDelayMs": { "low": 2500, "high": 3700 },
  "capability": { "state": "ok", "reason": null },
  "status": { "state": "capturing", "reason": null, "segmentMs": 1000, "connectionId": "stconn-…", "outputId": "output-…", "flows": [ … ] }
}
```

`outputId`, `feeds`, `settings` are `null` when no `tams` output is assigned. `status` and
`flows[]` keep the exact shape and state rules of `tams-capture.md` §3.2 (`starting` / `writing` /
`stalled` / `error`, thresholds unchanged), plus `status.outputId`. Studio polls it every 5 s while
a production with a `tams` assignment is open, as before. `404` production; `503`.

### 3.5 Removed (answer `404`)

| Route | Replaced by |
| --- | --- |
| `GET/POST /api/v1/tams-connections`, `GET/PATCH/DELETE /api/v1/tams-connections/:id`, `POST /api/v1/tams-connections/:id/test` | `/api/v1/storage-connections` with `kind: 'tams'` |
| `GET/PUT/DELETE /api/v1/productions/:id/tams-capture` | `tams` output (settings), assignment `feeds` (program), `GET …/tams-status` (status) |
| `PUT /api/v1/productions/:id/sources/:mixerInput/capture` | assignment `feeds.sources` |

`POST /api/v1/productions/:id/sources` no longer accepts `capture`: a body with `capture` is
`400 { error: "capture was removed; choose sources in the tams output assignment's feeds" }`
rather than silently stripped, so a stale Studio fails visibly.

The route files `src/routes/tams-connections.ts` and `src/routes/tams-capture.ts` are deleted and
unregistered in `server.ts`.

## 4. Data Model and Migration

### 4.1 Types (`src/db/types.ts`)

```ts
export type StorageConnectionKind = 's3' | 'tams';

interface StorageConnectionBase {
  _id: string;              // "stconn-<uuid>" (unchanged id scheme for both kinds)
  _rev?: string;
  type: 'storage-connection';
  name: string;
  createdAt: string;
  updatedAt: string;
}

/** Existing S3 connection. `kind` absent on every document written before OL-82 = 's3'. */
export interface S3StorageConnectionDoc extends StorageConnectionBase {
  kind?: 's3';
  endpoint: string;
  useSsl: boolean;
  region: string;
  accessKey: string;
  secretKeyEnc: string;
  defaultBucket?: string;
  role: StorageConnectionRole;
}

/** TAMS gateway (fields moved from the removed TamsConnectionDoc). */
export interface TamsStorageConnectionDoc extends StorageConnectionBase {
  kind: 'tams';
  gatewayUrl: string;        // normalised, no trailing slash
  authMode: 'osc' | 'static'; // always follows the host (OL-84)
  modeOverridden?: boolean;  // legacy (before OL-84): no longer written, ignored when read
  oscServiceId?: string;     // osc only; default 'eyevinn-tams-gateway'
  tokenEnc?: string;         // static only; "encv1:…", NEVER plaintext, NEVER returned
}

export type StorageConnectionDoc = S3StorageConnectionDoc | TamsStorageConnectionDoc;

/** Narrowing helper: the only way code decides the kind (absent = s3). */
export function storageKind(doc: Pick<StorageConnectionDoc, 'kind'>): StorageConnectionKind {
  return doc.kind === 'tams' ? 'tams' : 's3';
}

export type OutputType = 'mpegtssrt' | 'efpsrt' | 'whep' | 'recording' | 'rtmp' | 'tams';

/** OutputDoc.tams — stored writing settings; absent field = instance default. */
export interface TamsOutputSettings {
  segmentMs?: number;        // 200 to 10 000
  retentionS?: number;       // 0 or 30 to 2 592 000
  // container / videoBitrateKbps: removed by OL-93 (ignored if still stored)
}

// OutputDoc additions:
//   connectionId?: string   — now also required on 'tams' (a TamsStorageConnectionDoc id)
//   tams?: TamsOutputSettings — present only on 'tams'

export interface ProductionOutputAssignment {
  outputId: string;
  /** Only on outputs in MULTI_FEED_OUTPUT_TYPES; always present (defaults filled) on a 'tams' assignment. */
  feeds?: OutputFeeds;
}

// TamsCaptureRun gains:  outputId?: string  (absent only on a run built by an OL-81 image before
// the upgrade; cleared at the next deactivate like any run). connectionId now holds a stconn- id.
```

Removed: `TamsConnectionDoc`, `TamsCaptureSettings`, `ProductionDoc.tamsCapture`,
`ProductionSourceAssignment.capture`, `getTamsConnectionsDb()`, the `tams-connection` type guard,
and the `duplicate-source` member of `tams-capture-skipped` (§5.2).

Kept unchanged: `TamsCaptureRun` (plus `outputId`), `TamsCredentialKey`,
`ProductionDoc.tamsCaptureRun`, `ProductionDoc.tamsCredentialKeys`, `TamsContainer`, the
`tams-capture-unavailable` warning and its reasons, the in-memory runtime state.

Log redaction: `tokenEnc` is already a redacted key; `api_token` stays in the redaction list.

### 4.2 Migration strategy: drop, don't migrate

No conversion (§1 "Release check"). One clean-up step, `cleanupOl81TamsDocs(log)` in
`src/lib/post-connect-init.ts` `runOnceSteps()`, after `reconcileProductionStatuses` and before
`resumeTamsCaptureTracking` (repo-patterns "Anything that needs CouchDB at boot belongs in
`connectDbAndInit()`"):

1. `findTrusted({ selector: { type: 'tams-connection' }, fields: ['_id', '_rev', 'name'], limit: 1000 })`
   on the main database; `destroy` each. Log one line each:
   `[cleanup:ol81] deleted tams-connection <id> ("<name>")`. The token is never read or logged.
2. `findTrusted({ selector: { type: 'production', $or: [ { tamsCapture: { $exists: true } },
   { sources: { $elemMatch: { capture: { $exists: true } } } } ] }, fields: ['_id'], limit: 1000 })`;
   for each, `mutateProductionDoc(id, …)` removes `tamsCapture` and every assignment's `capture`
   (returns `null` = no write when neither is present on the fresh doc). Log one line each:
   `[cleanup:ol81] stripped tamsCapture, capture(<n>) from production <id>`.
3. Nothing else is touched: `tamsCaptureRun` and `tamsCredentialKeys` stay valid in the new model,
   so a production that is live during the upgrade keeps capturing until it is deactivated and the
   PAT sweep keeps its keys. Its next activation captures only if a `tams` output is assigned.

Idempotent and marker-free: it runs on every start (two indexed-by-type `find`s; zero writes when
clean), so a dev instance rolled back to an OL-81 image and forward again is cleaned again. A
failure logs `[cleanup:ol81] errored — will retry next start (reason: …)` and does not block
startup, like the existing one-time migrations. The step reads the old shapes through local
types inside the clean-up module; no other code reads `tamsCapture`, `capture` or
`tams-connection` documents (AC6, checked by a grep test in ticket 4).

The step may be deleted once the first release containing OL-82 has shipped and openlivedev has
started it once; ticket 4's closing comment states that.

Rollback to an OL-81 image: it finds no TAMS connection and no `tamsCapture`, so capture is off;
the new `kind: 'tams'` storage documents and `tams` outputs are unknown to it. An OL-81 image reads a
`kind: 'tams'` storage connection as an S3 one with missing fields: its S3 paths would fail on
it, which is acceptable on a dev rollback and impossible on a released instance.

## 5. Activation (what changes, what does not)

### 5.1 Where the settings come from

`activateStromFlow` replaces `effectiveTamsCaptureSettings(production.tamsCapture)` with:

1. The first assignment in `outputAssignments` order whose `OutputDoc.outputType === 'tams'`
   (the `409` makes it the only one; a second one, possible only through direct database edits,
   is ignored with a log line). None: no TAMS blocks, no warning, status `off`.
2. Effective settings = `OutputDoc.tams` with instance defaults filled in (the existing
   `effectiveTamsCaptureSettings` logic, fed from the output).
3. Connection = `OutputDoc.connectionId` resolved by `resolveTamsConnection`, which now reads a
   `StorageConnectionDoc` and requires `kind: 'tams'`. Missing, or not `tams`:
   `tams-capture-unavailable` `reason: connection-missing` (unchanged reason).
4. Program = `feeds.program`. Sources = `feeds.sources`.
5. `feeds.program` false and no source selected after §5.2: no TAMS blocks, no warning, status
   `off` (nothing was asked for).

The capability check (`tams-capture.md` §4.1), the credential checks (§4.2 steps 2 and 3),
blocks (§4.5), PAT push and fallback (§4.6), status (§3.2 rules) and the PAT sweep (§6) are
unchanged. `tamsCaptureRun` is written as today plus `outputId`.

### 5.2 Which sources are captured (replaces `tams-capture.md` §4.3)

From `liveAssignments`, for each source id in `feeds.sources` that is assigned:

1. Its pads in ascending stored pad index; the first pad with a post-offset video tap captures it.
   No pad has a tap: skipped, `reason: not-in-flow`.
2. The captured sources are ordered by that pad index and capped at `TAMS_MAX_INPUTS`; the rest are
   skipped, `reason: capped`.

A source on two pads is captured once, on the lowest pad with a tap, exactly as OL-81's
`duplicate-source` rule did; since the operator now chooses sources, not pads, that is no longer a
warning, so the `duplicate-source` reason is removed. The warning becomes:

```ts
| { type: 'tams-capture-skipped'; reason: 'capped' | 'not-in-flow';
    sourceIds: string[]; mixerInputs: string[]; message: string }
```

(`mixerInputs` = the pads concerned, kept for Studio's existing toast text.)

**Parity with OL-81** (AC3): for a production where OL-81 had `tamsCapture { enabled, program }`
and `capture: true` on pads P, OL-82 with `feeds { program, sources: sourceIds(P) }` selects the
same pads, so `buildTamsBlocks` gets the same input and produces the same blocks, keys, tags,
labels and links. Ticket 3 adds a snapshot test that builds both from fixtures and compares the
flow JSON.

## 6. Configuration file (OL-78 format)

`CONFIG_SCHEMA_VERSION` stays `1`: the format has not been released (§1), so the `tams` section is
removed rather than versioned.

- `IO_SECTIONS` = `['sources', 'gateways', 'storage', 'intercom', 'graphics', 'outputs',
  'recordings']` (`tams` removed). `GET /api/v1/config/export?sections=tams` is `400` (unknown
  section, existing check).
- `StorageItemSchema` becomes a union on `kind`, written always (`'s3'` | `'tams'`), read with
  absent = `s3`:
  - `s3`: today's fields.
  - `tams`: `ref`, `name`, `gatewayUrl`, `authMode`, `oscServiceId?`, `secretSet`
    (whether a static token is stored; the token is never written). `modeOverridden?` (files
    saved before OL-84, e.g. v0.10.0) is optional and ignored on import, and no longer written.
- `OutputItemSchema`: `outputType` gains `tams`; a `tams` item has `storageRef` (**required**, a
  `tams` storage item of the file or matched on the instance) and `tams` (`segmentMs?`,
  `retentionS?`, same ranges; OL-93: `container` and `videoBitrateKbps` in an older file are
  stripped on import). `tams` outputs go in `outputs`,
  never in `recordings`.
- `ProductionItemSchema.outputAssignments[]` = `{ outputRef, feeds?: { program: boolean,
  sources: Array<{ sourceRef?: string; builtinSource?: string }> } }` (the existing `sourceTarget`
  shape, so a source is referenced like everywhere else in the file). `tamsCapture` is removed from
  the production item; `capture` is removed from `ProductionSourceAssignmentItemSchema`.
- A production file's `dependencies.storage` / `dependencies.outputs` include the `tams` storage
  connection and `tams` output it uses (existing dependency walk, extended to `storageRef` on
  `tams` outputs).
- Import plan: a `tams` storage item's identity key is the normalised `gatewayUrl` (today's
  `tamsKey` in `config-import-plan.ts`), name as fallback; `secretSet` goes to `needsSecret`
  (`token`). A `tams` output's `storageRef` must resolve to a `tams` connection, else the item is
  `invalid` (`storageRef: <ref> is not a tams storage connection`); a recording output or clip whose
  `storageRef` resolves to a `tams` connection is `invalid` the same way. `feeds.sources` entries
  that reference no source assigned in the file's production are `invalid`
  (`feeds.sources: <ref> is not assigned in this production`). Apply validates with the same
  checks as the routes (§3) in the build step, and writes the `feeds` with the instance's source
  ids.
- **Old files are refused, with a clear error.** `/api/v1/config/import/plan` and `/apply` return
  `400` before planning when the raw body has any of: a top-level `tams` key, `"tams"` in
  `sections`, `production.tamsCapture`, or a `capture` key on a source assignment item:
  `{ error: "This file uses the TAMS layout of an OL-81 development build (tams section,
  tamsCapture or capture), which this version no longer reads. Export it again from this
  version." }`. The check reads the raw body because zod strips unknown keys (repo-patterns
  "Config import plan").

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

    Note over OL,DB: startup: cleanupOl81TamsDocs (delete tams-connection docs, strip tamsCapture/capture, one log line each)

    ST->>OL: POST /api/v1/storage-connections {kind: tams, gatewayUrl, authMode: osc}
    OL->>DB: insert StorageConnectionDoc (kind tams)
    ST->>OL: POST /api/v1/storage-connections/:id/test
    OL->>OSC: PAT → SAT (oscServiceId)
    OL->>GW: GET /service (Bearer SAT)
    GW-->>OL: 200
    OL-->>ST: {ok: true, stage: done}

    ST->>OL: GET /api/v1/outputs/tams-defaults
    ST->>OL: POST /api/v1/outputs {outputType: tams, connectionId, tams: {segmentMs: 500}}
    OL->>DB: get connection (kind must be tams) / insert OutputDoc
    ST->>OL: POST /api/v1/productions/:id/outputs {outputId}
    OL->>DB: one tams per production? store feeds {program: true, sources: []}
    ST->>OL: PATCH /api/v1/productions/:id/outputs/:outputId {feeds: {sources: [src-a, src-b]}}
    OL->>DB: mutateProductionDoc (sources must be assigned)

    ST->>OL: POST /api/v1/productions/:id/activate
    OL->>DB: tams assignment → OutputDoc → StorageConnectionDoc (kind tams)
    OL->>SM: GET /api/blocks (capability, unchanged)
    OL->>OSC: PAT → SAT (credential check, unchanged)
    OL->>OL: select pads for feeds.sources, build TAMS blocks (same JSON as OL-81)
    OL->>SM: POST /api/flows → flowId
    OL->>SM: PUT /api/osc/pat/{flowId}
    OL->>SM: POST /api/flows/{flowId}/start (fallback without TAMS on refusal, unchanged)
    OL->>DB: tamsCaptureRun {outputId, connectionId, flows}, tamsCredentialKeys
    SM->>GW: segments (unchanged)
    SM-->>OL: TamsSegmentRegistered / TamsError
    ST->>OL: GET /api/v1/productions/:id/tams-status (poll 5 s)
    OL-->>ST: status per flow

    ST->>OL: POST /api/v1/productions/:id/sources {mixerInput: video_in_2, sourceId: src-c}
    OL->>DB: same write: src-a no longer on any pad → removed from feeds.sources
```

## 8. Studio UX contract (OL-83, open-live-studio)

Every item maps to an OL-83 acceptance criterion; component names are from studio main `5f01f4d`.

### 8.1 Storage tab (AC1)

- **New storage** first shows a type choice: **S3** or **TAMS gateway**. Edit opens the form of the
  stored kind; the kind is shown and cannot be changed.
- The list has a **Type** column (`S3` / `TAMS gateway`, from `kind`; the `default` entry is S3).
- The TAMS form has today's `TamsPanel` fields: name, gateway URL, auth mode (with "detected from
  URL" when not overridden), OSC service id under "Advanced" (`osc` only), token (`static` only,
  write-only: empty field with "Token set" when `tokenSet`, a "Clear token" action sends
  `token: null`), and **Test**, which calls `POST /storage-connections/:id/test` and shows stage,
  latency or error.
- Capacity and Browse actions are hidden on TAMS rows. Delete shows the `409` message as for S3.

### 8.2 TAMS tab removed (AC2)

`TamsPanel.tsx` and the `tams` tab are removed. `/setup?tab=tams` (with or without `&edit=<id>`)
opens Storage (`tab` rewritten to `storage` with `replace`, `edit` kept).

### 8.3 Outputs tab (AC3)

- New output type **TAMS (Replay capture)**.
- Storage picker lists only `kind: 'tams'` connections (`GET /storage-connections?kind=tams`). None:
  "No TAMS storage" with a link to `?tab=storage`, Save disabled (same pattern as
  `recordingStorageOptions`' `available: false`).
- Fields: segment length (ms), rolling buffer (Keep all / seconds). (OL-93 removed container and
  video bitrate.) An empty field means "instance default" and shows the default from
  `GET /outputs/tams-defaults` as placeholder; it is omitted on create and sent as `null` on patch.
- Next to segment length, the help text from `TamsCapturePanel` and **Expected replay delay ≈
  low to high s**, computed in Studio with the formula in §3.2 (a pure, unit-tested helper) as the
  value is typed, so it changes immediately at 500 ms.
- Banner when `capability.state` is `missing`: "This Strom cannot capture to TAMS yet (needs a
  release after v0.8.4)."
- The **Recording** output's storage picker (`recordingPickerConnections`) and the clip source's
  storage picker filter on `kind === 's3'` in addition to their role rule.

### 8.4 Production output slot and feed choice (AC4, AC5)

- A TAMS output is assigned in an output slot like any other output.
- A second TAMS output is refused before the call with
  `ONE_TAMS_PER_PRODUCTION = 'Only one TAMS output is used per production.'`, shown the same way as
  `ONE_RECORDING_PER_PRODUCTION`; a `409` from the server shows the server's message the same way.
- When a TAMS output is assigned, the slot shows **Feeds**: a **Program** checkbox and one checkbox
  per **distinct** assigned source id (label: source name and its pad(s), e.g. "Camera 2 (input
  3)"; a built-in source used on several pads shows once with "lowest input is captured"). Defaults
  come from the server (program on, sources off). Each change calls
  `PATCH /productions/:id/outputs/:outputId { feeds }`; when the production is active it shows
  "Applies from the next activation".
- Once `maxInputs` sources are ticked, the remaining source checkboxes are disabled with "At most
  N sources are captured per production".
- `TamsCapturePanel.tsx` and `CaptureToggle.tsx` (and every per-source capture toggle) are removed.

### 8.5 Status (studio#274 indicators)

The capture indicators move next to the feed checkboxes: one per ticked feed while the production
is active, from `GET /productions/:id/tams-status` polled every 5 s (green `writing`, amber
`starting`/`stalled`, red `error` with `lastError` as tooltip). Matching is by `role` (`pgm`) and
`sourceId` (`iso`). The production row's existing `tamsCaptureState` pill is unchanged.

### 8.6 Save / restore (AC6)

- The I/O save dialog has no TAMS section; storage and outputs carry TAMS items.
- The restore summary lists a TAMS storage item with a stored token under "needs a secret" and
  links it to `?tab=storage&edit=<id>`.
- Restoring an old file shows the server's `400` text (§6) as the error.

### 8.7 Studio API types

`ApiStorageConnection` becomes a union on `kind`; `ApiOutput` gains `tams`, `tamsEffective`,
`expectedDelayMs`; `ApiProductionOutputAssignment` gains `feeds`. `ApiTamsConnection`, the
`tams-capture` client calls and the per-source `capture` call are removed.

## 9. Configuration

### 9.1 open-live env vars

Unchanged: `TAMS_SEGMENT_MS`, `TAMS_RETENTION_S`, `TAMS_MAX_INPUTS`,
`TRUSTED_TAMS_HOSTS`, `TAMS_PAT_RETAIN_S`, `TAMS_PAT_SWEEP_S` (meaning, ranges and defaults as
`tams-capture.md` §9.1; the first two are now the defaults of a `tams` output's settings).
`TAMS_VIDEO_BITRATE_KBPS` was removed by OL-93: if set, startup logs one warning that it is no
longer used.

Removed: **`TAMS_CONNECTION_KEY`**. A `tams` storage connection's token is encrypted with the
storage-connection key source (`STORAGE_CONNECTION_KEY`, else the shared stored credential key),
like every other secret on a storage connection; no OL-81 ciphertext survives the clean-up, so
nothing has to be decrypted with the old key. If `TAMS_CONNECTION_KEY` is set, open-live logs one
warning at startup: `TAMS_CONNECTION_KEY is no longer read; TAMS tokens use STORAGE_CONNECTION_KEY`.
The repo-patterns note "`SRT_PASSPHRASE_KEY`-only deployments need `STORAGE_CONNECTION_KEY`" now
covers TAMS tokens too.

### 9.2 Strom

No change. The flow JSON shape is `tams-capture.md` §4.5, unchanged (`gateway_url`, `auth_mode`,
`osc_service_id` / `api_token` now come from the `tams` storage connection; `segment_duration_ms`,
`retention_s` from the `tams` output; `container` is always `mpegts` and the encoder `bitrate` is
the storage encode rule, OL-93).

### 9.3 OSC

Nothing new. A customer creates an `eyevinn-tams-gateway` instance in the open-live instance's
tenant, a `tams` storage connection with `authMode: osc`, and a `tams` output.

## 10. Open Questions and resolutions

All resolved; none waits on a human.

| # | Question | Decision |
| --- | --- | --- |
| OQ1 | `feeds.sources`: mixer inputs or source ids? | **Source ids.** `tamsKey` already ties a flow to its source, so a pad swap never sends a different source into a ticked slot (#649). Unassigned ids are pruned in the same write (§3.3) and ignored at activation. |
| OQ2 | How does `StorageConnectionDoc` carry TAMS? | **Union on `kind`**, absent = `s3`, `kind` immutable. `role` does not apply to `tams` (not stored, not returned). Clip and recording pickers refuse `tams` with `400`; a `tams` output refuses `s3` with `400`. `capacity`/`objects` refuse `tams`. |
| OQ3 | Shape and scope of `feeds`? | **Generic `{ program, sources }`**, allowed only on `MULTI_FEED_OUTPUT_TYPES` (`tams` now). `400` on any other type. Default when a `tams` output is assigned: program on, no sources, stored explicitly. Edited with the new `PATCH /productions/:id/outputs/:outputId`. |
| OQ4 | How many `tams` outputs per production? | **One**, enforced by the backend at assignment (`409`) and by Studio before the call. Note: the backend has no one-recording check today (Studio-only, the flow generator uses the first); `tams` gets a server-side check because AC4 requires a refusal. |
| OQ5 | What happens to OL-81 data? | **Dropped.** Idempotent clean-up on every start, one log line per document; `tamsCaptureRun`/`tamsCredentialKeys` kept so a live production finishes cleanly (§4.2). |
| OQ6 | Config file? | `storage` and `outputs` carry TAMS; `tams` section, `tamsCapture` and `capture` removed; `schemaVersion` stays 1 (format unreleased); an old-format file is refused with `400` and a clear message (§6). |
| OQ7 | Built-in sources used on several pads (`Whip` guest slots, test patterns) share one source id. Capture per pad? | **No, parity with OL-81:** captured once on the lowest pad with a tap (`tamsKey` is per source id; per-pad capture would need a new key scheme). Studio shows such a source once with a note. A later additive change can add per-pad entries for built-in sources if asked for. |
| OQ8 | Should recording adopt `feeds` now? | **No** (released; needs a migration; issue "Out of scope"). `MULTI_FEED_OUTPUT_TYPES` and the generic shape are the extension point. *Updated by OL-86 ([#671](https://github.com/Eyevinn/open-live/issues/671), 2026-12-11):* recording takes a **program-only flag**, not `feeds`: `PROGRAM_FLAG_OUTPUT_TYPES = {recording}`, `ProgramFeeds = { program }`, stored only when `false` (absent = program on, so no migration). `recording` does not join `MULTI_FEED_OUTPUT_TYPES`; `feeds.sources` on it is refused (`400`, use the source's `record`). The one-TAMS check, `feedsAssignment` and `feeds.sources` pruning tell a `tams` assignment from a recording's flag by output type (or, where no output doc is at hand, by the stored shape: only `OutputFeeds` has `sources`), not by whether `feeds` is present. |
| OQ9 | Where does capture status go when `/productions/:id/tams-capture` is removed? | **`GET /productions/:id/tams-status`**, same status body plus `outputId`, `feeds` and the output's effective settings (§3.4). Read-only. |
| OQ10 | Where does Studio get instance defaults and the capability hint for the Outputs form? | **`GET /api/v1/outputs/tams-defaults`** (§3.2); expected delay computed in Studio with the documented formula and also returned on the output view. |
| OQ11 | May a shared `tams` output run in two active productions at once? | **Yes.** The "output already active in another production" guard skips `tams` like `whep` (§3.3); flows are per production. |
| OQ12 | Which key encrypts the static token now? | The **storage-connection key source**; `TAMS_CONNECTION_KEY` removed with a startup warning (§9.1). |
| OQ13 | The issue's fallback ("if `feeds` cannot be added without breaking the output assignment API or config files by 2026-12-16, only the gateway moves to Storage") | **Not taken.** `ProductionOutputAssignment` is `{ outputId }` and `feeds` is optional and additive; the only API tightening is `400 Output not found` on assignment of a non-existent output. The config format is unreleased, so changing it breaks no saved customer file. |
| OQ14 | Name uniqueness for `tams` connections (OL-81 had unique names, `409`)? | **Dropped**, to follow storage connections (names are not unique). Config import identifies a `tams` storage item by normalised `gatewayUrl`, name as fallback. |
| OQ15 | `feeds` with program off and no sources? | Accepted; activation builds no TAMS blocks and gives no warning; status `off`. |
| OQ16 | `capture` sent to `POST /productions/:id/sources` by a stale client? | `400` with a pointer to `feeds`, not silently stripped (§3.5). |

## 11. Acceptance (from #657 and studio#275)

Backend (#657): AC1 §3.1; AC2 §3.2; AC3 §5.2 parity snapshot; AC4 §3.3 `409`; AC5 §3.1 picker
table and §3.2; AC6 §3.5 and §4.2 (route `404` tests, clean-up test with one log line per document,
grep test that only the clean-up module names `tamsCapture`, `capture` on an assignment, or
`tams-connection`); AC7 §6 round-trip test (export → import plan `identical` → apply on an empty
instance → export equal); AC8 ticket 6.

Studio (studio#275): AC1 §8.1, AC2 §8.2, AC3 §8.3, AC4 §8.4/§8.5, AC5 §8.4, AC6 §8.6.

## 12. Decomposition (machine-completable tickets)

| # | Repo | Ticket | Blocked by |
| --- | --- | --- | --- |
| 1 | open-live | Storage `kind` union, `tams` fields, per-kind validation, `/test` dispatch, `capacity`/`objects` refusal, `StorageConnectionKindError`, clip/recording picker refusals, `?kind=` filter, token on the storage key source, `TAMS_CONNECTION_KEY` warning, OpenAPI, tests. `security-engineer` review of token handling in the PR. | — |
| 2 | open-live | Output type `tams`: create/patch/delete rules, view (`tamsEffective`, `expectedDelayMs`), `GET /outputs/tams-defaults`, storage delete reference count for `tams` outputs, OpenAPI, tests. | 1 |
| 3 | open-live | `feeds` on assignments: POST changes, new PATCH, one-`tams` check, pruning on every write path, shared-output activation guard; activation reads settings from the `tams` output and `feeds` (§5), `tamsCaptureRun.outputId`, warning shape; `GET …/tams-status`; OL-81 parity snapshot test (AC3), tests. | 2 |
| 4 | open-live | Remove OL-81: routes, types, `capture` on source assignment (400), `getTamsConnectionsDb`; `cleanupOl81TamsDocs`; grep test (AC6); repo-patterns entries updated. | 3 |
| 5 | open-live | Config file §6: storage/outputs/assignment `feeds`, `tams` section removed, old-file `400`, import plan/apply, round-trip test (AC7). | 3 |
| 6 | open-live | Agent-run check on openlivedev after 4 and 5 are deployed: clean-up log lines seen once, then the #649 checks 1, 3, 4, 8 and rescoped 5 with a `tams` storage connection, a `tams` output and `feeds`; results in the closing comment. | 4, 5 |
| 7 | open-live-studio | OL-83 (§8), one PR. | 3, 4, 5 merged |

What a human does next (closing comment of #657): Nothing.

## 13. Risks

- **A `tams` connection read as S3** by an S3 path that forgets the kind: every S3 resolver throws
  `StorageConnectionKindError` (§3.1); tests cover presign, upload target, list, capacity.
- **Token leak** (repo-patterns "`toApi()` spreads"): the view is built per kind field by field; a
  test asserts `tokenEnc` never appears in any storage response, output response, config file or
  log line.
- **Lost pruning on a concurrent write** (repo-patterns "`updateProductionDoc` spreads its patch"):
  all `feeds` edits and pruning run inside `mutateProductionDoc`.
- **CouchDB `find` 25-doc default**: explicit `limit` in the clean-up and the reference count.
- **Activation guard** blocking a shared `tams` output (§3.3): covered by a test with two active
  productions.
- **Stale Studio** against the new backend: removed routes are `404`, `capture` is `400`; OL-83 is
  deployed with the backend (ticket 7 waits for 3 to 5).
