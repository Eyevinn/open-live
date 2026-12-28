# Spec: Multiviewer tile layout (Standard | Large) and the reported tile grid

**Issue**: Eyevinn/open-live#735 (OL-121; classification: cross-service, needs-spec)
**Part of**: Eyevinn/open-live-studio#309 (OL-106)
**Decision record**: ADR-018 (`docs/decisions/ADR-018-multiviewer-tile-layout-and-grid.md`)
**Upstream**: Eyevinn/strom#1967 (open, no PR at the time of writing). This spec proposes the
Strom interface (§2.1) because strom#1967 leaves the property name and the grid exposure to us.
**Downstream consumers**: Eyevinn/open-live-studio#319 (OL-116, sets the value) and
Eyevinn/open-live-studio#312 (OL-109, places its source buttons on the grid)
**Status**: Proposed. **open-live implementation waits until strom#1967 lands an interface**
(merged on Strom `main` and running on the dev Strom). If Strom ships names or a shape other than
§2.1, this spec and ADR-018 are amended first; the difference stays inside the parser (§2.5).

> **Amendment (implementation, 2026-12-28, Eyevinn/open-live#735).** Strom's interface is
> Eyevinn/strom#1970 (open; its review raised no change to these names). It differs from §2.1
> only in names, and the difference stays inside `src/lib/multiview-grid.ts`:
>
> | §2.1 proposal | strom#1970 | Open Live |
> |---|---|---|
> | property value `large` | `fill` (`MULTIVIEW_LAYOUT_FILL`) | the production value stays `large`; `large` is sent as `multiview_layout: "fill"` |
> | grid `cols` | `columns` | parser reads `columns` (and `cols`); the Open Live `MultiviewGrid` keeps `cols` |
> | grid `layout` | not reported | `layout` = the layout open-live sent (`standard` when it sent nothing); a Strom-reported `layout` still wins |
> | grid `order` | not reported (fixed row-major, inputs then PiPs) | absent is accepted as `inputs_then_pips` |
>
> Feature detection (§2.1c) looks for `multiview_layout` whose Enum (`{"enum":{"values":[…]}}`)
> includes `fill`. The connect-time re-read (§4 item 2) checks the grid against the mixer derived
> from the doc (`mixerInputMap` size, `values.num_pips`, `values.multiview_layout` unless the
> `multiview-layout-not-applied` warning is stored); a value edited while active can then withhold
> the grid (`null`), which only falls back. On that path an empty map means every input tile is
> unassigned (`mixerInput: null`). The open-live PR lands ahead of the Strom merge: on a Strom
> without strom#1970 it behaves as "older Strom" (§2.5), so nothing breaks while it waits.

---

## 1. Problem Statement

Strom's vision mixer places the multiview tiles itself (`backend/src/blocks/builtin/vision_mixer/layout.rs`,
`compute_layout`). A tile row is capped at 23.5 % of the canvas height
(`DEFAULT_THUMB_ROW_HEIGHT_FRACTION = 0.235`) even when only one row is used, so with 2-4 sources
most of the area below PVW/PGM is black. The grid (`pick_grid` → `(cols, rows)`) is not visible
outside the block.

Two things are missing in Open Live:

1. **A production setting, "Multiviewer tiles": Standard (default, as today) or Large.** It is a
   production setting (everyone sees the same multiviewer), sent to Strom at activation, and
   applies from the next activation.
2. **The tile grid** (rows, columns, and which tile is which: sources first, then PiPs), as
   reported by Strom, in the production's state: present after a reload and for every client, and
   null/absent with an older Strom so Studio falls back to its own button placement.

An older Strom must give the standard layout and no grid, and activation must never fail because
of this feature.

Out of scope: a per-user layout; a Classic control (Classic only *shows* the large tiles because
Strom renders them); changing PVW/PGM size; a live (no-restart) layout switch.

## 2. API Design

### 2.1 open-live → Strom: proposed interface for strom#1967

Verified against Strom `main` (`definition.rs`, `layout.rs`, `types/src/api.rs` `VisionMixerState`)
on 2026-12-28. The names below are **proposed**; nothing here exists in Strom yet.

**(a) New exposed property on `builtin.vision_mixer`**

| Field | Value |
|---|---|
| `name` | `multiview_layout` |
| `property_type` | `Enum` with values `standard` ("Standard") and `large` ("Large tiles") |
| `default_value` | `"standard"` (today's layout, byte-identical output) |
| `mapping` | `element_id: "_block"`, `property_name: "multiview_layout"` |
| `live` | `false` (applied at pipeline build, like `swap_pvw_pgm`, `num_pips`) |

Naming follows the block's existing `multiview_resolution` / `multiview_framerate` and the
enum style of `compositor_preference` (lower-case values). `large` grows the tiles into the free
area below PVW/PGM (PVW/PGM unchanged, tiles keep the source aspect, labels/borders/meters follow)
and may pick a different `(cols, rows)` for the space really available (strom#1967 item 3).

**(b) The grid, reported on the existing vision-mixer state endpoint**

`GET /api/flows/{flow_id}/blocks/{block_id}/state` (`VisionMixerState`, already read by Open Live
on controller connect and on `GET /api/v1/productions/:id`) gains one optional field:

```jsonc
// VisionMixerState, new field, #[serde(default)] → absent/None on older Strom
"multiview_grid": {
  "layout": "large",          // the layout actually built: "standard" | "large"
  "rows": 1,                  // OverlayLayout grid rows
  "cols": 3,                  // OverlayLayout grid columns
  "inputs": 3,                // input tiles = the block's num_inputs
  "pips": 0,                  // PiP tiles = the block's num_pips
  "order": "inputs_then_pips" // fixed: row-major, slot i < inputs is input pad i, then PiP (i - inputs)
}
```

- `None`/absent until the pipeline (and therefore the layout) has been built.
- The order is the one `compute_layout` already uses (PiP tiles at slot `num_inputs + pip_idx`,
  `slot_xy(i)`: `row = i / cols`, `col = i % cols`). `order` is a constant today; it exists so a
  future ordering is a new value, not a silent change.
- Reported for **both** layouts. Open Live needs the grid for Standard productions too (OL-109
  places buttons for every production).
- No WS event is needed: every input to the layout (`num_inputs`, `num_pips`,
  `multiview_resolution`, `multiview_layout`) is non-live, so the grid is constant for the life of
  the pipeline.

Why the state endpoint and not the block resource: Open Live already reads it at exactly the
moments it needs the grid (§4), the grid is derived at build time (it is not a configured value),
and putting it there costs no extra request. The parser (§2.5) also accepts the same object on the
block's runtime properties should Strom prefer that, so either choice is compatible.

**(c) Feature detection.** Open Live treats the property as supported when
`GET /api/blocks` → `builtin.vision_mixer.exposed_properties` contains `multiview_layout` whose
enum includes `large` (same pattern as `stromMapsAudioByPid`, `src/lib/flow-generator.ts:350`).
Grid support is detected separately, by the presence of `multiview_grid` in the state response.

### 2.2 Production value: `values.multiview_layout`

| Key | Type | Allowed | Default |
|---|---|---|---|
| `multiview_layout` | string | `"standard"`, `"large"`; `""` resets to the default | absent ≡ `"standard"` |

- Stored in `ProductionDoc.values` like `multiview_resolution` / `pgm_codec` (no new top-level
  doc field for the setting). The key equals the Strom property name, as for the other
  `multiview_*` keys.
- New constant in `src/db/types.ts`: `export const MULTIVIEW_LAYOUTS = ['standard', 'large'] as const;`
- **Validation** (`ProductionValues` superRefine, `src/routes/productions.ts:1430`): any other
  value, or a non-string, is a **400** via the global ZodError handler, message
  `multiview_layout must be one of: standard, large` (mirrors `pgm_codec`).
  Applies to `PATCH /api/v1/productions/:id` and `POST` (create with values).
- Accepted at any time, including while `active`; it applies from the next activation (same rule
  as every other non-live mixer value). No 409.
- **Saved settings** (`/api/v1/production-configs`) and **save to file / import**
  (`src/lib/config-file.ts:783`, `src/lib/config-import-apply.ts:850,866`) copy `values` whole, so
  the key is saved and restored with no code change. They do not run `ProductionValues`
  validation today, so an imported unknown value is stored and treated as `standard` at activation
  (`parseAllowedEnum`), consistent with `pgm_codec`. Tests cover the round trip (§7 ticket list).
- The runtime grid (§2.3) is **never** exported to a file or a saved config (it is live state,
  like `mixerInputMap`).

### 2.3 Production state: `multiviewGrid`

```ts
// src/db/types.ts (new)
export interface MultiviewGrid {
  /** Layout Strom actually built. */
  layout: 'standard' | 'large';
  rows: number;       // >= 1
  cols: number;       // >= 1
  /** Input tiles (= the mixer's num_inputs, compacted; may include Strom's minimum-2 padding pad). */
  inputs: number;     // >= 0
  /** PiP tiles (= num_pips). */
  pips: number;       // >= 0
  /** Fixed: row-major; all input tiles first, then the PiP tiles. */
  order: 'inputs-then-pips';
  /**
   * One entry per tile, row-major, length inputs + pips. Translated by open-live into the
   * STORED identity Studio uses (issue #463): `mixerInput` is the stored assignment key
   * (e.g. "video_in_5"), never the compacted Strom pad. `mixerInput: null` = an input tile
   * with no assignment (Strom's minimum of 2 inputs with a single source, issue #676).
   */
  tiles: Array<{ kind: 'input'; mixerInput: string | null } | { kind: 'pip'; pip: number }>;
}

// ProductionDoc (new optional field, additive)
/**
 * The multiview tile grid of the running activation, as reported by Strom (OL-121).
 * undefined = not active, or not read yet; null = Strom answered without a grid (older Strom)
 * or reported one that does not match the built flow. Set after activation, cleared on every
 * stop path.
 */
multiviewGrid?: MultiviewGrid | null;
```

Tile `r, c` (0-based) is `tiles[r * cols + c]`; `rows * cols - tiles.length` trailing cells are
empty. `rows`/`cols`/`inputs`/`pips` are passed through from Strom; `order` and `tiles` are
derived by open-live (Strom's `inputs_then_pips` → `inputs-then-pips`, compact pad *i* →
stored `mixerInput` by inverting `ProductionDoc.mixerInputMap`; identity `video_in_<i>` when the
map is absent, matching `expandToStoredPadIndex`).

**REST** — `GET /api/v1/productions` and `GET /api/v1/productions/:id` return `multiviewGrid`
through `toProductionView` (no stripping):

| Situation | `multiviewGrid` |
|---|---|
| Inactive / activating / ended | absent |
| Active, grid read | `MultiviewGrid` |
| Active, Strom has no `multiview_grid` (older Strom) or grid rejected (§2.5) | `null` |
| Active, Strom could not be read yet (timeout) | absent (filled on next controller connect, §4) |

Studio treats absent and `null` the same: no grid, use its own placement (OL-109 item 3).

**Controller WS** — new outbound frame, documented in `docs/controller-websocket.md`:

| `type` | Fields | Emitted when |
|---|---|---|
| `MULTIVIEW_GRID` | `grid: MultiviewGrid \| null` | Broadcast once when the production goes active (after `RECORDING_STATE`); broadcast when a later connect-time re-read (§4) first finds the grid; sent to each client that connects while the production is active (connect-time snapshot, after `RECORDING_STATE`); broadcast with `grid: null` on every stop path (explicit deactivate, idle, flow error), before `PRODUCTION_DEACTIVATED`. Watch-only sockets receive it too. Clients must tolerate it never arriving (older open-live). |

No inbound message: the setting is written over REST (`PATCH .../productions/:id` `values`).

### 2.4 Activation warning: `multiview-layout-not-applied`

Added to `ActivationWarning` (`src/db/types.ts:1271`) and the OpenAPI `ActivationWarning` oneOf:

```ts
| {
    type: 'multiview-layout-not-applied';
    requestedLayout: 'large';
    appliedLayout: 'standard';
    reason: 'strom-capability-missing';
    message: string; // "This Strom cannot show large multiviewer tiles yet; the standard layout is used."
  }
```

Raised only when `multiview_layout` is `large` **and** Strom's block list was read **and** the
vision mixer does not offer `multiview_layout`/`large`. Like every activation warning it is stored
on the doc, returned on REST and sent as a WS `ERROR` toast (issue AC: "starts and has the
standard layout" — the production still activates). Not raised when the block list could not be
read (§2.5 rule 2).

### 2.5 open-live behaviour rules (tolerance)

1. **Standard (or absent/`""`/unknown) sends nothing.** `flow-generator.ts` sets no
   `multiview_layout` property, so a Standard production's flow is byte-identical to today
   (AC: "a production without the setting looks as today"; existing flow fixtures unchanged).
2. **Large sends `multiview_layout: "large"` only when Strom offers it.** Large triggers the
   lazy, once-per-activation block-list read (`getStromBlocks`, `flow-generator.ts:539`).
   - offered → set the property;
   - block list read, not offered → do not set it, add the §2.4 warning;
   - block list unreadable → set it anyway, no warning. Strom ignores an unknown block property
     (repo-patterns, `builtin.rtmp_output`, issue #612), and the grid read reports the layout
     actually built.
3. **Grid read never fails or delays activation.** After the flow reaches `playing` and the
   activation doc write, `mixer.getState` is called with a 3 s budget. `getState` has no timeout
   today (`src/lib/strom.ts:1286`); it gains an optional timeout argument using the same
   request-timeout path as the block-properties read (`src/lib/strom.ts:1236`). Error/timeout →
   leave `multiviewGrid` undefined and continue.
4. **Parser** (`parseMultiviewGrid(state, doc)`, new, in `src/lib/strom.ts` or a small
   `src/lib/multiview-grid.ts`): reads `multiview_grid` from the state response (or, as a
   fallback, from the block's runtime properties). Returns `null` (and logs `warn`) unless all
   of: `rows`, `cols` integers ≥ 1; `inputs`, `pips` integers ≥ 0; `rows * cols >= inputs + pips`;
   `order` absent or `inputs_then_pips`; `inputs` equals the `num_inputs` open-live built and
   `pips` equals the `num_pips` it built. A grid that disagrees with the built flow is withheld
   rather than shown wrong — a wrong grid misplaces buttons, a missing one only falls back.
   `layout` absent → `standard`. Unknown extra fields are ignored.
5. **Strom answered without `multiview_grid`** → persist `multiviewGrid: null` (definite: this
   Strom has no grid), so connect does not keep re-asking.

## 3. Data Model

- `ProductionDoc.values.multiview_layout` — new key in the existing free-form `values` record.
  **No migration**: absent means Standard.
- `ProductionDoc.multiviewGrid?: MultiviewGrid | null` — new optional runtime field. **Additive,
  no migration**. Written in its own `updateProductionDoc` after the grid read (not in the big
  activation write, which happens before the flow is playing); added to `deactivatedDoc()`'s
  cleared fields (`src/routes/productions.ts:296`, the list with `mixerInputMap: undefined`) so
  every stop path clears it and a stale grid never leaks into the next run.
- Survives an open-live restart (persisted on the doc); an active production keeps its grid.
- In-memory state: none new (the doc is the source; the connect snapshot reads it).
- Not added to config files, production configs or the `ProductionItem` file schema.

## 4. Service Interactions

```mermaid
sequenceDiagram
    autonumber
    participant ST as Studio (new look / Classic)
    participant OL as open-live
    participant DB as CouchDB (ProductionDoc)
    participant SR as Strom

    ST->>OL: PATCH /api/v1/productions/:id { values: { multiview_layout: "large" } }
    OL->>OL: ProductionValues validation (400 on unknown value)
    OL->>DB: values.multiview_layout = "large"
    OL-->>ST: 200 Production

    ST->>OL: POST /api/v1/productions/:id/activate
    OL->>SR: GET /api/blocks (lazy, once; only because layout = large)
    alt vision_mixer offers multiview_layout/large (or list unreadable)
        OL->>OL: mixer props += multiview_layout: "large"
    else list read, not offered (older Strom)
        OL->>OL: no property; activationWarnings += multiview-layout-not-applied
    end
    OL->>SR: POST /api/flows (+ start), poll until playing
    OL->>DB: activation write (block ids, mixerInputMap, warnings…)
    OL->>SR: GET /api/flows/{flow}/blocks/{mixer}/state (≤3 s)
    alt state has multiview_grid
        OL->>OL: parse + validate + map compact pads → stored mixerInput
        OL->>DB: multiviewGrid = { rows, cols, inputs, pips, order, tiles }
    else no multiview_grid (older Strom) or rejected
        OL->>DB: multiviewGrid = null
    else timeout / error
        OL->>OL: leave undefined (re-read on next connect)
    end
    OL-->>ST: WS ERROR (warnings), RECORDING_STATE, MULTIVIEW_GRID { grid }

    Note over ST,OL: Reload / second browser / Companion watcher
    ST->>OL: WS connect /ws/productions/:id
    OL->>SR: GET .../state (existing FX read on connect)
    opt doc.multiviewGrid === undefined
        OL->>DB: multiviewGrid = parsed grid or null
        OL-->>ST: broadcast MULTIVIEW_GRID { grid }
    end
    OL-->>ST: snapshot … RECORDING_STATE, MULTIVIEW_GRID { doc.multiviewGrid ?? null }
    ST->>OL: GET /api/v1/productions/:id
    OL-->>ST: { …, multiviewGrid }

    ST->>OL: POST /api/v1/productions/:id/deactivate (or idle / flow error)
    OL-->>ST: WS MULTIVIEW_GRID { grid: null }, PRODUCTION_DEACTIVATED
    OL->>DB: multiviewGrid cleared
```

**When the grid is read**

1. Once after activation (flow `playing`, after the activation doc write, before the
   warning/`RECORDING_STATE` broadcasts so `MULTIVIEW_GRID` goes out with them).
2. On each controller WS connect while active, **only if** `doc.multiviewGrid === undefined`
   (the earlier read failed). It reuses the `mixer.getState` call the connect handler already
   makes for `FX_STATE` (`src/ws/controller.ts:4127`) — no extra Strom request.
3. Never on a timer: the grid cannot change while the pipeline runs (all inputs are non-live).

## 5. Configuration

- **Env vars**: none.
- **Strom flow JSON** (vision mixer block, Large on a capable Strom only):

```jsonc
{
  "block_definition_id": "builtin.vision_mixer",
  "properties": {
    "pgm_resolution": "1280x720",
    "multiview_framerate": "25/1",
    "num_inputs": "3",
    "num_pips": "0",
    "multiview_layout": "large"   // new; omitted entirely for Standard
  }
}
```

- `docs/strom-block-config.md` gains the `multiview_layout` row (with the Strom version that
  ships it) in the open-live PR.

## 6. Open Questions

Resolved here (team decisions; the team-lead confirms at the spec gate):

| # | Question | Resolution |
|---|---|---|
| 1 | Strom property name and values | `multiview_layout`: `standard` (default) \| `large`, non-live (§2.1a). Proposed to strom#1967; if Strom picks other names, only the feature-detect constant and the value mapping change. |
| 2 | How Strom exposes the grid | Optional `multiview_grid { layout, rows, cols, inputs, pips, order }` on `VisionMixerState` (§2.1b); parser also accepts it on the block's runtime properties. |
| 3 | Production values key | `values.multiview_layout`, same name as the Strom property, validated enum (§2.2). |
| 4 | State field name and shape | `multiviewGrid: MultiviewGrid \| null` on REST and in the `MULTIVIEW_GRID` WS frame, with open-live-derived `tiles` in stored `mixerInput` space (§2.3) so Studio never has to invert pad compaction. |
| 5 | Grid for Standard productions too? | Yes, whenever Strom reports it. OL-109 needs it for every production. |
| 6 | Older Strom | Standard layout, `multiviewGrid: null`, activation succeeds; Large adds a `multiview-layout-not-applied` warning when the block list proves the capability is missing (§2.4, §2.5). |
| 7 | When is the grid read | After activation, and on WS connect only when the first read failed; persisted on the doc so reloads, second browsers and open-live restarts see it (§4). |
| 8 | New WS frame vs. extend `PIP_STATE` | New `MULTIVIEW_GRID` frame: the grid is about all tiles, and `PIP_STATE` is re-broadcast on every PiP edit. |
| 9 | Grid that disagrees with what open-live built | Withheld (`null`, logged). Wrong button positions are worse than Studio's own placement (§2.5 rule 4). |
| 10 | Change while active | Accepted, applies from the next activation, no 409 (same as every non-live mixer value). Studio OL-116 shows the "from the next activation" note. |
| 11 | Saved settings / save to file | Carried by the existing whole-`values` copy; grid never exported (§2.2). |

Left open (genuine product trade-offs, not blocking the implementation):

- **Should Large become the default for new productions?** Not decided by this team: the issue
  evidence is Tier 1 and the gain is mostly for 2-3 sources. This spec keeps Standard as the
  default; changing it later is a one-line default in Studio's new-production form, no contract
  change.
- **Should Studio hide or grey "Large" when the Strom cannot do it** (before activation, rather
  than a warning after)? That needs a capability hint (e.g. on `server-info`, like
  `strom-tams-capability.ts`). Not in OL-121's scope; the activation warning covers the case.
  If the product owner wants it, it is a follow-up issue.

## 7. PR split and tickets

Both are machine-completable; neither has a human verify step.

1. **open-live PR** (backend-developer). Starts only once strom#1967 is merged with an interface
   (§2.1 or an amended one) and the dev Strom runs it.
   - `MULTIVIEW_LAYOUTS` + `values.multiview_layout` validation (`src/db/types.ts`,
     `src/routes/productions.ts`).
   - `flow-generator.ts`: send only for Large and only when offered; feature-detect helper
     `stromHasMultiviewLayout(blocks)` beside `stromMapsAudioByPid`; §2.4 warning.
   - `src/lib/strom.ts`: `VisionMixerStateResponse.multiview_grid?`, grid parser (§2.5 rule 4).
   - `src/db/types.ts`: `MultiviewGrid`, `ProductionDoc.multiviewGrid`, warning variant.
   - `src/routes/productions.ts`: post-activation read + doc write + `MULTIVIEW_GRID` broadcast;
     `deactivatedDoc` clears the field; `grid: null` broadcast next to
     `recordingStateMessage(undefined)` (`productions.ts:427`, `idle-watchdog.ts:309`, and the
     flow-error stop path).
   - `src/ws/controller.ts`: connect snapshot frame + conditional re-read in the existing FX
     `getState` block.
   - Docs: `docs/openapi.yaml` (`MultiviewGrid` schema, `Production.multiviewGrid` readOnly
     nullable, `MultiviewLayoutNotAppliedWarning` in the `ActivationWarning` oneOf, a description of
     `multiview_layout` on `ConfigValues`), `docs/controller-websocket.md` (frame table + snapshot
     order), `docs/strom-block-config.md`.
   - Tests against a stubbed Strom: Standard flow unchanged; Large on capable/incapable/unreadable
     Strom; grid parse for 3, 6, 12 inputs and 12 + 1 PiP; compaction mapping incl. the
     single-source padding tile; mismatch → null; timeout → undefined then filled on connect;
     stop clears; config file and production-config round trip keeps the value; grid not exported.
   - Agent-run verification on the dev instance (beta `openlivedev`): activate with 3 sources
     Standard and Large, confirm `multiviewGrid` on REST and WS.
2. **open-live-studio PR** (frontend-developer, after the open-live PR is deployed to the dev
   instance): API types for `multiview_layout`, `MultiviewGrid`, `MULTIVIEW_GRID`; store the grid
   from the WS frame and REST; a `useMultiviewGrid()` hook for OL-109 (#312); the
   "Multiviewer tiles: Standard | Large" control under Picture quality in the new-look production
   page (OL-116 #319 — if #319 has not merged, the control is added there). Classic gets no
   control. Saved settings keep the value.

`What a human does next` (for both PR bodies): nothing to configure. To test, run a production
with three sources on the dev instance with Multiviewer tiles = Large and compare the multiview to
Standard; the controller buttons should match the multiview's rows and columns.

## 8. Risks

- **Strom ships a different interface.** Contained in one constant, one value map and the parser;
  this spec and ADR-018 are amended before implementation. Contract tests use a stubbed Strom
  state response.
- **Pad compaction drift (#463).** Strom reports compact pads; Studio uses stored `mixerInput`.
  open-live does the inversion once, from the same `mixerInputMap` the WS layer uses for switches,
  so `tiles` agree with tally and switching. Tested with sparse guest slots.
- **Minimum-2 padding tile (#676).** One source still yields two input tiles; the second is
  `mixerInput: null`, which Studio must render as empty, not as a source.
- **Stale grid after reactivation with different sources.** Cleared by `deactivatedDoc` and a
  `grid: null` broadcast on every stop path; re-broadcast on the next activation.
- **Activation latency.** One extra `getState` after `playing` (≤3 s budget), off the critical
  path of the flow start; a Large production also does one `GET /api/blocks` when nothing else
  needed it.
- **GPU load of the large layout.** Strom-side (strom#1967 asks for a measurement with 3 inputs).
  No Open Live mitigation; Standard stays the default.
- **Unknown-property tolerance.** Rule 2's "unreadable list → send anyway" relies on Strom
  ignoring unknown block properties (repo-patterns, issue #612). If that ever changes to a
  rejection, the flow would fail to start on an old Strom whose block list was unreadable; the
  contract test for that path catches it.

## 9. Dependencies

No new dependency, runtime or dev. The work uses the existing Strom client (`src/lib/strom.ts`),
zod (already used for `ProductionValues`) and the existing test stack. A grid parser is ~40 lines
of own code; no schema/validation library is added. Existing dependencies touched by this feature
(zod, the Strom client) are fully used for their purpose here; nothing to remove.
