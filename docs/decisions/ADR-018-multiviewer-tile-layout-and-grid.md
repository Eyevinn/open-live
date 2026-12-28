# ADR-018: The multiview tile layout is a production value sent to Strom, and the tile grid is read from Strom and persisted on the production

**Date**: 2026-12-28
**Status**: Proposed

> For Eyevinn/open-live#735 (OL-121). Full contract in `docs/specs/multiviewer-tile-layout.md`.
> Upstream: Eyevinn/strom#1967 (open; this ADR proposes its interface). Consumers:
> Eyevinn/open-live-studio#319 (OL-116) and #312 (OL-109).
> Numbered 018 rather than 017 because another spec PR in flight may take 017.

## Context

Strom's vision mixer decides where the multiview tiles go (`layout.rs` `compute_layout`,
`pick_grid`). With few sources the tiles are small (row height capped at 23.5 % of the canvas) and
the grid is not visible outside the block. The product owner wants a per-production choice of a
larger-tile layout, and Studio's new controller (OL-109) wants to place its source buttons in the
same rows and columns as the multiview.

Constraints:

- Two contracts change: open-live → Strom (a new vision-mixer property, a readable grid) and
  open-live → Studio (a new production value, a new production-state field over REST and the
  controller WS).
- strom#1967 is open with no PR and explicitly leaves the property name and the grid exposure to
  Open Live.
- Older Strom builds must keep working: standard layout, no grid, activation never fails.
- Studio indexes inputs by the stored `mixerInput`; Strom uses compacted pads (#463).
- Every layout input (`num_inputs`, `num_pips`, `multiview_resolution`) is non-live, so the grid
  is constant for the life of a pipeline.

## Decision

1. **Setting**: `production.values.multiview_layout` = `standard` | `large` (absent/`""` =
   standard), validated like `pgm_codec`, applied from the next activation. It is a production
   value, not a user preference.
2. **Strom interface (proposed to strom#1967)**: a non-live `builtin.vision_mixer` enum property
   `multiview_layout` (`standard` default, `large`), and an optional
   `multiview_grid { layout, rows, cols, inputs, pips, order: "inputs_then_pips" }` on the existing
   `GET /api/flows/{flow}/blocks/{block}/state` response, reported for both layouts. Open Live's
   implementation waits until Strom lands a compatible interface; a different one amends this ADR.
3. **Send only what is needed, feature-detected**: Standard sends no property (flows unchanged).
   Large sends `multiview_layout: "large"` when `GET /api/blocks` shows the vision mixer offering
   it; when the list proves it is missing, nothing is sent and a `multiview-layout-not-applied`
   activation warning is stored; when the list is unreadable, it is sent anyway (Strom ignores
   unknown properties).
4. **Grid is read, not computed**: Open Live reads `multiview_grid` once after the flow is
   playing (bounded, never blocking activation) and again on a controller connect only if the
   first read failed. It never re-implements `pick_grid`.
5. **Grid is persisted and translated**: stored as `ProductionDoc.multiviewGrid`
   (`MultiviewGrid | null`; `null` = Strom has no grid), with open-live-derived `tiles` in stored
   `mixerInput` space. Exposed read-only on the production REST resource and in a new
   `MULTIVIEW_GRID { grid }` controller-WS frame (activation, connect snapshot, `null` on every
   stop). Cleared on every stop path. A grid that disagrees with the flow open-live built is
   withheld (`null`).

### Amendment (implementation, Eyevinn/open-live#735)

Strom's interface (Eyevinn/strom#1970) names the larger layout `fill` and the grid field
`columns`, and reports no `layout` or `order`. Open Live keeps its own contract (`large`, `cols`,
`layout`, `order`) and maps at the Strom boundary only: `large` is sent as `fill`, `columns` is
read as `cols`, `layout` is the layout open-live sent, and a missing `order` is the fixed
inputs-then-PiPs order. Details: spec §"Amendment".

## Consequences

**Positive**: Studio's buttons match the multiview by construction, from the component that draws
it. Reload, a second browser, watchers and an open-live restart all see the same grid with no
extra Strom traffic (the connect path already calls `getState`). Older Strom keeps today's
behaviour. Standard productions are byte-identical to today. Saved settings and config files carry
the setting for free (whole-`values` copy).

**Negative**: A second persisted runtime field to clear on stop. One extra `getState` per
activation and, for Large, one `GET /api/blocks`. Two names to keep aligned with Strom (property,
grid field). The open-live work is blocked on an upstream issue with no PR.

**Risks**: Strom picks different names or puts the grid elsewhere → contained in one constant, one
value map and the parser; detected by contract tests against a stubbed Strom. Pad-compaction drift
→ the inversion uses the same `mixerInputMap` as switching. The "unreadable list → send anyway"
rule relies on Strom ignoring unknown properties; a contract test covers that path.

## Alternatives Considered

- **Studio computes the grid itself (port `pick_grid`).** Rejected: two implementations of one
  layout drift silently (the issue's own disconfirming condition), and Large changes the grid
  choice inside Strom.
- **open-live computes the grid and sends explicit tile positions to Strom.** Rejected: moves
  layout ownership out of Strom, needs a much larger Strom contract, and duplicates
  `compute_layout`.
- **Read the grid on every REST GET / poll it.** Rejected: the grid cannot change while the
  pipeline runs; a one-time read plus persistence is enough and costs nothing on reload.
- **Put the grid on the block resource or a new Strom endpoint.** Acceptable to Open Live (the
  parser accepts the block's runtime properties too), but the state endpoint is already read at
  the moments the grid is needed, so it is the proposal.
- **Extend `PIP_STATE` instead of a new frame.** Rejected: the grid covers input tiles too, and
  `PIP_STATE` is re-broadcast on every PiP edit.
- **Always send `multiview_layout` (including `standard`).** Rejected: changes every existing flow
  and fixture for no gain, and risks a rejection on a Strom that validates properties.
