# ADR-019: An on-demand source check is a synchronous request served by a short-lived, ephemeral Strom flow built from existing Strom APIs, and it always yields to production activation

**Date**: 2026-12-28
**Status**: Proposed

> For Eyevinn/open-live#737 (OL-120 step 2, part of #734). Full contract in
> `docs/specs/source-check.md`. Implementation: Eyevinn/open-live#738. UI consumer:
> Eyevinn/open-live-studio#323. Builds on ADR-006 (audio-stream discovery and its #736 addendum).
> Numbered 019 rather than 017 because 017 was skipped by ADR-018 for a spec PR in flight.

## Context

Operators want to know, before a production starts, whether a camera is sending a picture and
which audio tracks it has. Open Live can only read that from a running production flow
(`GET /api/v1/sources/:id/audio-streams`, ADR-006 Decision 3); #736 saves the last live answer,
but a source that was never live has none, and nothing tells an operator that a camera is off.

Constraints:

- Strom is the only component that can receive SRT and decode it. Open Live has no media stack.
- The check must never disturb a production: no shared flow, no port taken from under an
  activation, nothing left running (CPU/GPU load and GPU memory back to baseline within 30 s).
- An SRT **listener** source binds the one port its document holds on Strom; that port is unique
  within the instance (port reservation, `docs/port-reservation.md`), so a check and the source's
  own production are the only two things that can ever want it.
- Starting a production right after a check must work.
- Several Open Live instances may share one Strom; each must only touch its own flows.
- The answer is wanted within 15 s.

Strom (`main` @ `47cd814b`, v0.9.0) has no endpoint that probes an SRT address. It does have
flow create/start/delete, `GET /api/flows/{id}/pad-caps` (decoded caps per pad, already used by
live discovery), `GET /api/flows/{id}/srt-stats` (per-`srtsrc` `connected`, which is a data-activity flag:
`true` only once SRT packets or bytes have been counted, `srt.rs` `caller_is_active()`; a
handshake-only state is not exposed), and the `ephemeral` flow property (never persisted).

## Decision

1. **API**: `POST /api/v1/sources/:id/check`, synchronous, at most 15 s, no request body; it only
   checks the stored address of a saved source. Every outcome is a `200` with `result` =
   `sending` (video size/frame rate/interlace + audio streams in `audioStreamIndex` numbering) |
   `waiting-for-connection` | `unreachable` (+`reason`) | `unsupported-type` | `busy` (+`reason`).
   `404`, `429` and `503` (Strom did not answer) are request errors. Shared API-key auth, a
   per-route rate limit, not gated by the production-hours balance and not metered.
2. **Mechanism (Option A)**: the check creates an `ephemeral` Strom flow with one
   `builtin.mpegtssrt_input` (decode on, the source's address and latency) whose `video_out` and
   `audio_out_0` drain into `fakesink sync=false async=false`, tagged
   `description = source-check:<ownerId>:<startedAtMs>:<sourceId>` (`ownerId` = the port-reservation
   owner id) and a client-chosen flow id that is put in the registry before the create call. It
   polls `pad-caps` every 500 ms, ends early when the negotiated `decodebin` pads are stable across
   two polls, reads `srt-stats` once when nothing was decoded (`connected` = SRT data received, so
   no data at all reads as `no-connection` / `waiting-for-connection`, and data that did not decode
   as `no-media`), and deletes the flow in `finally` before responding. The 15 s ceiling is held by
   absolute marks: every awaited call's timeout is clamped to the time left before its mark, and the
   DB writes happen after the reply. **No Strom change and no Strom issue.**
3. **Busy and precedence**: a check is refused (`busy`) when the source, or another source with the
   same SRT target, is in an `active`/`activating` production, when the source is already being
   checked, or when `SOURCE_CHECK_MAX_CONCURRENT` (default 2) checks run. Checks are held in an
   in-memory registry; the route registers **before** reading production statuses, and activation
   writes `activating` **before** it cancels and awaits the registered checks of its sources. So a
   production start always wins: a running check is cut short, deleted, and answers
   `busy`/`production-starting`.
4. **Cleanup** is layered: `finally` delete (2.5 s), retries every 5 s for 60 s, an owner-scoped
   sweep of `source-check:<ownerId>:` flows every 60 s while checks are recent, a startup sweep,
   and a best-effort delete on shutdown. Strom's `DELETE` attempts to stop the pipeline (decoder,
   GPU memory, SRT socket) before it returns `204`; a failed stop is only logged by Strom and still
   answers `204`, so these layers guarantee the flow record is gone, not that the pipeline reached
   NULL. That case is detected only by the `SystemStats` baseline check (spec §7). `ephemeral`
   keeps a Strom restart from reviving a flow.
5. **Persistence**: a `sending`/`waiting-for-connection`/`unreachable` result is saved as
   `SourceDoc.lastCheck` (summary, read-only on the source API, cleared with `lastAudioStreams` on an
   address or stream-type change, not exported). It is also cleared once the source has been live
   since the check (live discovery answered `available`, or a production with the source reached
   `active`), so Studio lists a source under "Things to check" simply when `lastCheck` exists and is
   not `sending`. A `sending` result with audio also writes the step-1 saved list through
   `saveAudioStreams`, with its address guard.
6. **Scope**: SRT MPEG-TS (caller, listener, rendezvous, relay) first. EFP later together with EFP
   live discovery. WHIP, HTML, clip and test sources answer `unsupported-type`.

## Consequences

**Positive**: No cross-repo dependency: #738 can start as soon as this is accepted. The check reads
the feed the same way a production does (same block, same decoder, same pad numbering), so its
track numbers are the ones `audioStreamIndex` selects and the saved list from a check is
interchangeable with the live one. The port question disappears: the check binds only the
source's own reserved port and gives it back before activation can need it. Every leak path has
an owner-scoped cleanup that cannot touch another instance's flows or any production flow.

**Negative**: A check decodes the whole feed (all audio tracks and the video, NVDEC on a GPU Strom)
for up to ~11.5 s, which is more work than reading a PMT would be; bounded by the concurrency cap.
The request holds an HTTP connection for up to 15 s. SRT cannot tell "camera off" from "wrong
passphrase" or "firewall" (or "handshake done, nothing sent") to the receiver, so `no-connection`
covers all of them, and an unreachable relay looks like `waiting-for-connection`. Codec and
language are not reported (decoded caps carry neither). The registry is in-memory, which assumes
one process per instance (as tally and PFL state already do).

**Risks**: Strom slow or failing to delete under GPU contention — bounded and logged, the activation
wait covers the port. A camera on air through another receiver can still be dialled by a caller
check — most encoders accept an extra caller or refuse it; the check never takes over an existing
connection. An older Strom without `srt-stats` downgrades `no-media` to `no-connection`. A failed
stop inside Strom's `DELETE` can leak decoder/GPU resources or hold the listener port while
answering `204`. A rolling deploy's startup sweep can end the old pod's in-flight check as
`flow-failed` (harmless). Detected by
the #738 agent-run verification on `openlivedev` (no `source-check:` flow left in `GET /api/flows`,
Strom `SystemStats` back to baseline 30 s after a check) and by a warning log on every pending
delete.

## Alternatives Considered

- **Option B — a Strom probe/discover endpoint** (e.g. `POST /api/probe/srt` returning streams and
  caps). Rejected: it would duplicate in Strom what a flow with one input block already does,
  would need the same port, relay, passphrase and decoder handling as `mpegtssrt_input` (two code
  paths to keep in step, and a probe that disagrees with the production's stream numbering would be
  worse than none), adds a cross-repo dependency and release wait to an issue whose own evidence
  (#734, "Disconfirming evidence") says step 1 may be enough, and buys only a slightly cheaper probe.
  Revisit if checks become frequent enough that decode cost matters.
- **Async start + poll** (`POST` returns a check id, `GET` reads the result). Rejected: the check
  is bounded at 15 s, so a poll API only adds a result store, an expiry and a second route; Studio
  shows a pending state either way.
- **Read the PMT without decoding** (passthrough mode, `tsdemux` pads). Rejected: passthrough caps
  have no picture size or frame rate, and the pad naming differs from the `decodebin` numbering
  that `audioStreamIndex` and ADR-006 discovery are defined by.
- **Run the check inside an idle production flow, or start the production in a "preview" state.**
  Rejected: it couples a source check to a production, would take production resources and
  metering, and could not check a source that is in no production.
- **Let the check win over activation** (refuse activation while a check runs). Rejected: a
  production start is the operator's real intent; a check is advisory and ≤ 15 s, and cancelling it
  costs one delete.
- **Return the live answer for a live source instead of `busy`.** Rejected: the live answer has its
  own endpoint (`GET .../audio-streams`, `discovery: available`), and keeping the check entirely
  away from production flows is the simplest guarantee that it cannot disturb one.
