# ADR-016: Attribute Strom pipeline errors to outputs with a block map recorded at flow build, and keep them until restart

**Date**: 2026-12-17
**Status**: Proposed

> Phase 1 for Eyevinn/open-live#701 (OL-99). Full contract in
> [`docs/specs/output-failure-reporting.md`](../specs/output-failure-reporting.md).

## Context

Strom reports a failing element with `PipelineError { flow_id, error, source }`, where `source` is
the element name and starts with its block id (`<blockId>:<element>`). Open Live receives it in
`src/services/flow-health.ts`, uses it to end a production whose mixer or every input failed
(#697, #699), and otherwise only remembers the text. Output health is flow-level: every output of a
running production reads `healthy`, and `degraded` has never been emitted
(`production-lifecycle-health.md` OQ-2). Eyevinn/strom#1423 will make single-output failures that
leave the production running more common.

Constraints found in the code:

- An output's block id holds only the last 8 alphanumerics of its `_id`
  (`src/lib/flow-generator.ts:1405`); nothing stores which block belongs to which output. Matching
  back from the slug could mix two outputs.
- Helper blocks (recorder audio encoder, input-recorder encoder/queues, TAMS encoders/queues, and
  the shared `Enc PGM` / `Enc View` encoders) have their own ids and feed one or many outputs.
- Strom sends no "recovered" event for a `PipelineError`; `PipelineWarning` is used for routine
  messages and has no contained-failure marker yet (Eyevinn/strom#1423).
- Error texts are upstream-controlled and can quote sink URIs carrying SRT passphrases or RTMP
  stream keys; the current scrubber knows only instance secrets.
- The result is consumed by another service (open-live-studio) through REST and the controller WS,
  and must look the same to a browser that connects later.

## Decision

1. **Explicit map at build time.** The flow generator records `outputBlocks`: every full block or
   element id it creates for an output part (output, program recording, one input recording, one
   TAMS flow) or for a helper feeding it, mapped to the part(s) it belongs to. Shared encoders map
   to every part linked from them. The map is persisted, internal, on the production doc in the same
   write as the other block-id maps, and attribution is an exact id lookup. A generator guard
   disambiguates two outputs whose slugs collide.
2. **Sticky per-part error state.** One `OutputError` per `(outputId, mixerInput)` per activation,
   held by flow-health in memory, persisted on the creation edge only, read by REST
   (`Output.status: degraded`, `Production.outputErrors`), `PRODUCTION_STATUS` and the connect
   snapshot through one accessor, cleared by every stop path and the next activation, never by time
   or by a later success.
3. **Honest wording.** A `PipelineError` is reported as `state: 'error'` ("reported an error");
   `state: 'stopped'` ("has stopped") is reserved for a Strom contained-failure marker
   (Eyevinn/strom#1423) and not emitted before it exists. `PipelineWarning` stays ignored.
   *Update (issue #704, 2026-12-19):* the marker exists on Strom `main` (Eyevinn/strom#1527:
   `PipelineWarning.contained = { block_id, part? }`). A warning carrying it now creates or upgrades
   the entry to `state: 'stopped'` (sticky for the activation); ordinary warnings stay ignored. See
   `output-failure-reporting.md` D6.
4. **Two-layer secret scrub** (per-production values + URL patterns) on every stored
   `PipelineError` text, including the existing `endedError`.
5. **Never fatal.** The #697/#699 rules are untouched and evaluated first.

## Consequences

**Positive**: the operator learns which output, recording or TAMS flow failed while the show runs;
`degraded` finally has a verified source; attribution cannot mix two outputs; the late-join and
open-live-restart views agree; the `endedError` secret gap is closed in passing. No new dependency.

**Negative**: one more internal field on `ProductionDoc` that every stop path must clear
(`deactivatedDoc` does); a production already active at upgrade gets no attribution until its next
activation; `degraded` does not clear if the output recovers on its own, so an operator may see a
`DEGRADED` badge on an output that works again (the wording does not claim otherwise).

**Risks**: errors from elements Strom names without the block prefix (dynamically created children)
are not attributed — a silent miss, never a wrong part; detected by beta observation, fixed upstream
by asking Strom for the element path. Notice noise from recoverable errors — the issue's kill
condition (2027-03-31) measures it; one notice per part per activation bounds it.

## Alternatives Considered

- **Match by slug at error time** (parse `b-out-<slug>-…` and compare with the last 8 alphanumerics
  of each assigned output id). No new field, but ambiguous on a collision and blind to helpers and
  TAMS/input-recorder blocks, which do not carry the output id at all. Rejected.
- **Use Strom block health (`BlockHealthChanged`, Eyevinn/strom#786) instead of `PipelineError`.**
  Gives a recovery signal, but open-live only relays it for guest input blocks today and it is not
  verified that the health scan covers output sinks. Kept as a possible later addition for
  auto-clear, not the base signal.
- **Memory-only state** (like TAMS runtime state). Simpler, but an open-live restart mid-show would
  silently drop the notice and the `degraded` status. Rejected in favour of edge-only persistence.
- **Separate status per surface** (fields on `inputRecordings[]`, `tams-status` flows and outputs).
  Three shapes for one fact, and a clash with `TamsCaptureFlowStatus.state: 'error'`, which means an
  upload failure. Rejected in favour of one `outputErrors` list.
