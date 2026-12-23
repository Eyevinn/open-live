# Spec: Full WHIP ingest status via Strom session events

**Issue**: Eyevinn/open-live#440 (split from epic #437; classification: cross-service)
**Depends on**: ADR-008 (`docs/decisions/ADR-008-whip-ingest-status-strom-session-events.md`)
**Supersedes the interim**: issue #439 (shipped) — see §"Relationship to the interim #439 implementation"
**Status**: Implemented (issue #440). Unblocked 2026-12-23: the upstream contract is Strom `main` @ `3110f1ae` (Eyevinn/strom#1702 for `WhipSessionStarted`/`WhipSessionEnded`, Eyevinn/strom#1586 for the `whip_medium` cause on `BlockHealthChanged`). §2.3 and §6 reflect the merged contract.

---

## 1. Problem Statement

`open-live` needs to tell a live operator which WHIP publishers (remote guests, contribution
feeds) are actually *sending media right now*, distinct from the client-writable catalogue
`status` on a source.

The interim implementation (#439, already shipped) derives this entirely from `open-live`'s
own WHIP signaling proxy (`src/routes/whip.ts`):

- a source is marked `connected` when its WHIP **offer POST** succeeds
  (`proxyWhipOffer` → `reflectWhipIngestState(..., 'connected')`, `src/routes/whip.ts:175`), and
- `disconnected` when the WHIP **session DELETE** (teardown) is proxied
  (`proxyWhipDelete` → `reflectWhipIngestState(..., 'disconnected')`, `src/routes/whip.ts:216`).

The state lives in an in-memory registry (`src/services/whip-ingest-state.ts`), is exposed
read-only as `liveIngest` on source REST responses (`src/routes/sources.ts:286-289`), and is
broadcast as `SOURCE_INGEST_STATE` on the controller WebSocket (`src/routes/whip.ts:126-131`,
replayed on connect at `src/ws/controller.ts:3561-3573`).

**The gap this spec closes** is stated explicitly in the interim module's own header
(`src/services/whip-ingest-state.ts:10-15`): because it only observes the proxy's own
offer/teardown traffic, *a publisher that drops WITHOUT sending a DELETE — a closed browser
tab, a network loss, a crash, or a session Strom reaps itself on ICE failure / idle timeout —
stays `connected` forever*. Those sessions never round-trip the `open-live` proxy, so `open-live`
has no signal to flip them to `disconnected`, and the operator sees a frozen "connected" guest
that is actually gone.

The robust fix is to key the ingest state off **real Strom WHIP session lifecycle events** —
which Strom emits for every session it owns, including the ones it tears down itself — so
`open-live` sees start / stall / resume / end regardless of whether the publisher politely
closed through the proxy. This additionally gives us a genuine **`stalled`** signal (media
flowing then stopping without the session ending) that the proxy-only approach fundamentally
cannot observe.

The central constraint: **the Strom WHIP session event does not exist today.** Strom is an
external, NON-board repository (`Eyevinn/strom`), and emitting this event is upstream work that
must be defined/confirmed and merged there before this design can be implemented. This spec
defines the contract `open-live` is built *against* and is a requirement on Strom; see §6.

---

## 2. API Design

Three surfaces change. All are **additive** and widen existing #439 shapes — a client that
ignores the new `stalled` value keeps working.

### 2.1 Read-only ingest-state field on a source (REST)

Unchanged field name and location (`liveIngest` on `GET /api/v1/sources` and
`GET /api/v1/sources/:id`, projected in `toApi()` at `src/routes/sources.ts:286-289`), widened
`state` enum:

```jsonc
// GET /api/v1/sources/:id  (excerpt)
{
  "id": "src-...",
  "status": "active",            // client-writable catalogue status — NEVER overwritten
  "liveIngest": {                // read-only, server-observed; absent until first event
    "state": "connected",        // "connected" | "stalled" | "disconnected"   <- "stalled" is NEW
    "changedAt": "2026-10-16T12:00:00.000Z"
  }
}
```

- Read-only and write-ignored: `liveIngest` is not in `SourceInput` / `SourcePatch`
  (`src/routes/sources.ts:121-165`), so a client-supplied value is dropped and can never
  overwrite `status`. This invariant is already covered by
  `src/__tests__/whip-ingest-state.test.ts` and must be kept.
- Present only once at least one session event has been observed for the source; absent
  otherwise (unchanged from #439).
- `openapi.yaml` `liveIngest.state` enum (`docs/openapi.yaml:201-203`) widens from
  `[connected, disconnected]` to `[connected, stalled, disconnected]`.

### 2.2 Controller-WS state-change message (verified shape)

Unchanged message type and fields (`SOURCE_INGEST_STATE`, documented at
`docs/controller-websocket.md:216`, emitted via `broadcast()` from `src/routes/whip.ts:126-131`
and replayed on connect from `src/ws/controller.ts:3565-3570`), widened `state`:

```jsonc
{
  "type": "SOURCE_INGEST_STATE",
  "sourceId": "src-...",
  "state": "stalled",            // "connected" | "stalled" | "disconnected"   <- "stalled" is NEW
  "changedAt": "2026-10-16T12:00:00.000Z"
}
```

- Broadcast only on a *real* change (the `setWhipIngestState()` return flag,
  `src/services/whip-ingest-state.ts:44-49`); a same-state repeat refreshes `changedAt` but
  does not broadcast.
- The current state of each assigned source is replayed in the connect-time snapshot
  (`src/ws/controller.ts:3561-3573`), unchanged.
- `broadcast()` takes `message: unknown` (`src/services/tally.service.ts`), so there is no
  outgoing union to extend — the widened `state` value is accepted as-is (same pattern as the
  `applied: true` additive flag, repo-patterns.md §"Audio mix changes are broadcast twice").

No new inbound (client→server) message is introduced; ingest state is server-observed only.

### 2.3 Upstream Strom WHIP session-event contract (verified)

Verified against Strom `types/src/events.rs` and `types/src/flow.rs` on `main` @ `3110f1ae`
(Eyevinn/strom#1702, merged 2026-12-23; the stall cause is from Eyevinn/strom#1586). Every frame
on Strom's `/api/ws` uses the adjacently-tagged envelope `#[serde(tag = "type", content = "data")]`
→ `{ "type": "<Variant>", "data": { ... } }`. There is **no** `WhipSessionStalled` /
`WhipSessionResumed` variant and **no** `resource_id` field: a session is keyed by `session_id`
(the WHIP resource id from its `Location` URL) plus `endpoint_id`, and stall/resume is reported
through block health.

```ts
// FlowEvent additions (src/lib/strom.ts)
| { type: 'WhipSessionStarted'; data: { flow_id: string; block_id: string; endpoint_id: string;
                                        session_id: string; slot: number } }
| { type: 'WhipSessionEnded';   data: { flow_id: string; block_id: string; endpoint_id: string;
                                        session_id: string; slot: number;
                                        reason: 'client_delete' | 'ice_failed' | 'idle_reaped'
                                              | 'displaced' | 'flow_stopped' | 'error' } }
// Existing variant, new cause kind (internally tagged by `kind`, snake_case):
| { type: 'BlockHealthChanged'; data: { flow_id: string; block_id: string; status: 'ok' | 'failed';
                                        detail: string | null;
                                        causes?: Array<{ kind: 'whip_medium'; slot: number;
                                                         medium: 'audio' | 'video';
                                                         fault: 'publisher_stopped' | 'flow_stalled' }
                                                       | { kind: string }> } }
```

Upstream semantics `open-live` relies on:

1. **`endpoint_id`** is the configured WHIP endpoint id, i.e. the `whip-{padIndex}-{endpointSuffix}`
   id `open-live` gives the `builtin.whip_input` block (`stromWhipEndpointId()`,
   `src/services/whip-ingest-state.ts`, also used by `resolveStromWhipUrl()`). `flow_id` is always
   present (block ids are unique only within a flow), so OQ-3's collision is disambiguated by flow.
2. **`WhipSessionStarted`** is sent when a session claims its slot (a refused session sends
   nothing). **`WhipSessionEnded`** is sent once per session however it was torn down, including
   Strom's own cleanup: `ice_failed`, `idle_reaped` (inactivity watchdog), `displaced` (takeover),
   `flow_stopped`. `error` exists but nothing sends it yet.
3. **Ended does not always follow Started.** A Strom server shutdown releases no session and sends
   no Ended (the socket just closes), and a narrow register-vs-ICE-cleanup race in Strom
   (strom#1100, parked) can register a session whose watchdog never runs, so it gets a Started and
   no Ended until a DELETE or a flow stop.
4. **Stall/resume** is `BlockHealthChanged` for the WHIP Input block with a
   `{ kind: 'whip_medium', slot, medium, fault }` cause per stalled medium. It is sent on a change of
   `status` and on a change of `causes` while the block stays failed; the cause goes away when the
   medium produces again or the session ends. Unknown cause `kind`s must be ignored.

State-transition mapping `open-live` applies (`src/services/whip-ingest-relay.ts`):

| Strom event | Match | `open-live` ingest state |
|---|---|---|
| `WhipSessionStarted` | `flow_id` → active production; `endpoint_id` → mixerInput → `sourceId` | `connected` |
| `BlockHealthChanged` with a `whip_medium` cause for the session's slot | `(flow_id, block_id, slot)` of a tracked session | `stalled` |
| `BlockHealthChanged` for the same `(flow_id, block_id)` without that slot's cause (incl. `ok`) | same | `connected` (resumed) |
| `WhipSessionEnded`, **any** `reason` | `session_id` (+ `flow_id`); else `endpoint_id` | `disconnected` |
| `FlowStopped` | `flow_id` | `disconnected` for every session of the flow still tracked |
| flow-health stops tracking the flow (every stop path, before the flow is stopped) | `flow_id` → production | `disconnected` for every session of the flow and every WHIP source of the production still `connected`/`stalled` (also one only the proxy marked); later events for that flow are ignored |
| Strom socket reconnects after a drop | each flow holding a session | `disconnected` for the sessions of a flow that is untracked, or that `flows.get` reports not running / 404 |

`reason` is logged for diagnostics only (OQ-4). Because the registry is per source, a source's state
is derived from every live session mapped to it: any session not stalled → `connected`, only
stalled ones → `stalled`, none → `disconnected`. Missing-Ended handling: a Started on a
`(flow, block, slot)` that already holds another session drops that older session; an Ended for a
session never seen (or superseded) is routed by `endpoint_id` and still clears the source unless
another live session maps to it; `FlowStopped` drops every session of the flow.

Strom shutdown / restart (item 3): after the shared socket reconnects from a drop, the relay drops
every session whose flow flow-health no longer tracks, or that Strom's `flows.get` reports not
running (404 included), and publishes those sources. A flow Strom still runs keeps its sessions (a
network blip ends no WHIP session); a read error keeps them too, and flow-health's own reconnect
poll ends the production — and so clears its sources — if the flow really stopped.

Activation: Strom serves the WHIP endpoint from PLAYING, before flow-health tracks the flow (only
once the production is `active`), so a waiting publisher's `WhipSessionStarted` can arrive first.
WHIP events for a flow not yet tracked are buffered per flow (`RECENT_EVENT_TTL_MS`, at most
`RECENT_EVENT_MAX`, like the recorder events' replay buffer) and replayed in order when
flow-health starts tracking it (`onTrackedFlowChange`). The buffer is cleared on a socket
reconnect.

---

## 3. Data Model

### 3.1 Per-source live ingest state (in-memory, widened)

The existing in-memory registry `src/services/whip-ingest-state.ts` is reused and the state type
widened by one value:

```ts
// src/services/whip-ingest-state.ts
export type WhipIngestState = 'connected' | 'stalled' | 'disconnected';   // 'stalled' is NEW

export interface WhipIngestSnapshot {
  state: WhipIngestState;
  changedAt: string;   // ISO-8601 UTC of the last transition
}
// Map<sourceId, WhipIngestSnapshot>; setWhipIngestState() returns `true` only on a real change.
```

- **Where it lives / persistence**: process memory only, keyed by `sourceId`. **No persistence,
  no migration** — it resets to empty on restart, the same trade-off the interim already
  documents (`src/services/whip-ingest-state.ts:17-21`) and shared with the HTML-source param
  registry. A restart loses in-flight publishers' state until the next event re-establishes it;
  because the robust version is event-driven, Strom re-announcing or the next stall/end rebuilds
  it (unlike #439, which could only recover on the next offer/teardown).
- **No CouchDB / `SourceDoc` change**: ingest state is live and ephemeral; it must never be
  conflated with the persisted, client-writable `SourceDoc.status` (`src/db/types.ts:161-204`).
  No new `ProductionDoc` field either.
- `clearWhipIngestState()` stays test-only.

### 3.2 Endpoint → production → mixerInput → source resolution (no new persisted state)

To route an event carrying only `endpoint_id` back to a `sourceId`, `open-live` reuses data it
already derives — it does **not** need to reverse the lossy `endpointSuffix` truncation:

- For each active production, `open-live` can compute each WHIP assignment's endpoint id with the
  existing `resolveStromWhipUrl(productionId, mixerInput)` (`src/routes/whip.ts:92-97`) and index
  `endpoint_id → { productionId, mixerInput }`.
- `mixerInput → sourceId` is the exact lookup the interim already does:
  `production.sources.find(s => s.mixerInput === mixerInput)?.sourceId`
  (`src/routes/whip.ts:122-123`). (For a WHIP guest slot this `sourceId` is the virtual `'Whip'`
  assignment, `src/routes/productions.ts:509`; the registry keys off whatever `sourceId` the
  assignment carries, exactly as today.)

This index is built from live production docs (held in the same per-production WS relay that
already owns the Strom socket — §4) and rebuilt on activation/source-assignment change. It is
derived, not persisted, so there is no migration. The `endpointSuffix = productionId.slice(0,8)`
truncation makes the id non-unique in principle (two productions sharing the first 8 id chars and
a pad index collide) — a **pre-existing** property of `resolveStromWhipUrl`, called out as a risk
in §7 / OQ-3 rather than introduced here.

---

## 4. Service Interactions

The WHIP session events arrive on the **same Strom `/api/ws` flow-event socket** the meter and
clip relays already consume (`src/services/meter-relay.ts:48`, `src/services/clip-relay.ts:193`,
one ref-counted, auto-reconnecting WS per production). The robust consumer is modelled on those
relays: `src/services/whip-ingest-relay.ts` subscribes to `WhipSessionStarted`,
`WhipSessionEnded`, `BlockHealthChanged` and `FlowStopped` on the shared Strom event socket
(`src/services/strom-recorder-events.ts`), resolves `flow_id → production` and
`endpoint_id → sourceId`, updates the registry, and broadcasts on a real change.

```mermaid
sequenceDiagram
    participant Pub as WHIP publisher (guest browser)
    participant Strom as Strom (external, non-board)
    participant Relay as open-live whip-ingest-relay<br/>(Strom /api/ws consumer)
    participant Reg as whip-ingest-state registry<br/>(in-memory)
    participant WS as Controller WebSocket
    participant Op as Operator UI (Studio)

    Note over Pub,Strom: Media path (ICE/RTP) — Strom owns the session
    Pub->>Strom: RTP media flowing
    Strom-->>Relay: { type: "WhipSessionStarted", data: { flow_id, block_id, endpoint_id, session_id, slot } }
    Relay->>Relay: resolve endpoint_id → production + mixerInput → sourceId
    Relay->>Reg: setWhipIngestState(sourceId, "connected")
    Reg-->>Relay: changed = true
    Relay->>WS: broadcast SOURCE_INGEST_STATE { sourceId, state:"connected", changedAt }
    WS-->>Op: SOURCE_INGEST_STATE connected

    Note over Pub,Strom: Media stalls (no RTP) — publisher never sends DELETE
    Pub--xStrom: RTP stops (tab frozen / network loss)
    Strom-->>Relay: { type: "BlockHealthChanged", data: { flow_id, block_id, status:"failed", causes:[{ kind:"whip_medium", slot, ... }] } }
    Relay->>Reg: setWhipIngestState(sourceId, "stalled")
    Reg-->>Relay: changed = true
    Relay->>WS: broadcast SOURCE_INGEST_STATE { state:"stalled" }
    WS-->>Op: SOURCE_INGEST_STATE stalled

    Note over Strom: Strom reaps the session itself (ICE failure / idle timeout)
    Strom-->>Relay: { type: "WhipSessionEnded", data: { flow_id, block_id, endpoint_id, session_id, slot, reason:"ice_failed" } }
    Relay->>Reg: setWhipIngestState(sourceId, "disconnected")
    Relay->>WS: broadcast SOURCE_INGEST_STATE { state:"disconnected" }
    WS-->>Op: SOURCE_INGEST_STATE disconnected
```

Key interaction notes:

- The event path is **independent of the proxy path**. The existing `reflectWhipIngestState`
  calls in `src/routes/whip.ts` (offer→connected, DELETE→disconnected) can remain as a fast-path
  optimisation, but Strom's events become authoritative; a conflict resolves to the most recent
  event by `changedAt`. (Whether to keep or remove the proxy fast-path is OQ-5.)
- **Subscription lifetime is the main design question** (OQ-1). The meter/clip relays only run
  while an operator controller is connected (ref-counted at connect, torn down on last
  disconnect). But a session Strom reaps on idle timeout can happen with *no* controller
  connected, so a relay scoped to controller connections would miss exactly the events this epic
  exists to catch — the registry would be correct for broadcasts (which only matter with a client
  present) but the REST `liveIngest` field could be stale for a reconnecting client. Two options,
  decided in ADR-008 §Decision / flagged in OQ-1:
  - **(A)** extend the existing per-production relay (cheap, reuses ref-count + reconnect, but
    inherits the controller-scoped lifetime gap above); or
  - **(B)** a single instance-wide Strom WS subscription for WHIP session events that runs for the
    process lifetime, independent of controllers, so ingest state is always current.
  The spec recommends **(B)** for correctness; see ADR-008.

---

## 5. Configuration

No new required configuration. The relay reuses the existing Strom connection config:

- `STROM_URL` (`config.stromUrl`, `src/config.ts:118`) and the public-URL rewrite
  (`STROM_PUBLIC_URL`, `src/config.ts:95`).
- `STROM_AUTH_TOKEN` / `STROM_TOKEN` (`config.stromToken`, `src/config.ts:127`), fetched via
  `getStromToken()` exactly as the meter/clip relays do.
- The event arrives on `/api/ws` (`StromClient.connectWebSocket`, `src/lib/strom.ts:1171`); no new
  endpoint or socket.

Proposed optional env (nice-to-have, default-off so behaviour is unchanged until Strom ships the
event — can be deferred to implementation):

- `WHIP_INGEST_STALL_GRACE_MS` — optional debounce before a `whip_medium` stall is surfaced as
  `stalled`. **Not implemented**: Strom's block health scan already reports on a change only, so a
  stall is surfaced immediately (OQ-2).

**Strom JSON shape**: the only Strom-side shapes are the `WhipSessionStarted` / `WhipSessionEnded`
events and the `whip_medium` block-health cause in §2.3. `open-live` adds no new request
body to Strom.

---

## 6. Open Questions

**OQ-1 (RESOLVED 2026-12-23).** The upstream contract exists: Eyevinn/strom#1702 (merged, `main` @
`3110f1ae`) adds `WhipSessionStarted` / `WhipSessionEnded`; stall/resume is the `whip_medium` cause on
`BlockHealthChanged` (Eyevinn/strom#1586). §2.3 is reconciled with `types/src/events.rs`: no
`WhipSessionStalled`, no `resource_id`; sessions keyed by `session_id` + `endpoint_id`; stalls
matched by `(flow_id, block_id, slot)`. No Strom release is needed; live end-to-end verification
needs the beta Strom rebuilt from `main` ≥ `3110f1ae`.

**OQ-2 (RESOLVED).** A stall is a WHIP slot medium that stopped producing usable media (Strom's
definition, strom#1586); it is reported only for a session that has carried audio and never for a
medium the publisher stopped on purpose. A stalled session can go straight to Ended without a
resume — `open-live` handles that (Ended → `disconnected` regardless). No `open-live` debounce.

**OQ-3.** `resolveStromWhipUrl` truncates the production id to 8 chars
(`productionId.slice(0,8)`, `src/routes/whip.ts:95`), so `endpoint_id` is not guaranteed unique
across productions (collision for two productions sharing the first 8 id chars and a pad index).
This is **pre-existing** (it already affects WHIP publish routing, not just status), but the robust
status feature makes a mis-route visible. Do we (a) accept the astronomically-low collision risk,
(b) lengthen the suffix, or (c) have Strom echo `flow_id` so we disambiguate by the owning flow?
Option (c) is cheap if Strom includes `flow_id`. **Resolved by (c):** Strom always sends `flow_id`,
and the relay routes by flow first (only the `active` production running that flow), then by
`endpoint_id` within it.

**OQ-4.** Should `WhipSessionEnded.reason` (ice-failure / idle-timeout / client / error) be
surfaced to the operator (e.g. an optional `reason` on `SOURCE_INGEST_STATE` and `liveIngest`) so
Studio can distinguish "guest left" from "guest's connection failed"? Deferred to v2 unless PM
wants it in v1 — additive, non-breaking.

**OQ-5.** Keep or remove the #439 proxy fast-path (`reflectWhipIngestState` in
`src/routes/whip.ts`)? Keeping it gives an instant `connected` on offer without waiting for
Strom's event; removing it makes Strom the single source of truth. Recommendation: keep offer→
`connected` as an optimistic fast-path, let Strom events be authoritative for stall/end.

**OQ-6.** Relay lifetime — option (A) controller-scoped vs (B) instance-wide (§4). Recommended
(B); confirm with team-lead given the small always-on Strom WS cost.
**Implemented as (B):** the relay subscribes at startup (`startWhipIngestRelay()`, `src/main.ts`)
for the process lifetime; the #439 proxy fast-path is kept (OQ-5).

---

## 7. Risks

Drawn from `docs/repo-patterns.md` and the lifecycle-health precedent:

- **Stale "connected" is the status quo, not a regression.** Until Strom ships the event, the
  interim #439 limitation stands (a dropped-without-DELETE publisher reads `connected`). This spec
  does not worsen anything; it is the fix, gated on Strom. If the event is only *partially*
  implemented upstream (e.g. end fires but stall does not), `open-live` degrades gracefully to
  #439-equivalent behaviour for the missing edges.
- **A `degraded`/`stalled` value with no verified source was explicitly rejected before.**
  `docs/specs/production-lifecycle-health.md:122-134` records that output health shipped
  **without** `degraded` precisely because "there is no code-verified source for a per-output
  `degraded` distinction." The `stalled` value here is only justified *because* the Strom session
  event is defined to carry a stall edge — so `stalled` must not ship until that upstream signal
  is real (OQ-1/OQ-2). That signal now exists (`whip_medium`, strom#1586), so `stalled` ships with a
  verified source.
- **Over-spread leak hazard.** The `liveIngest` field is injected explicitly in `toApi()`
  (`src/routes/sources.ts:286-289`), not via the `...rest` spread that leaks secret-bearing fields
  (repo-patterns.md §"`toApi()` spreads the whole doc"). Keep it explicit; it carries no secret but
  must stay read-only and out of the input schemas so it can never overwrite `status`.
- **Snapshot ordering.** `SOURCE_INGEST_STATE` is replayed inside the connect snapshot window,
  which buffers broadcasts per-socket until `SNAPSHOT_END` (repo-patterns.md §"Connect-snapshot
  broadcasts are buffered per-socket"). A live event firing mid-snapshot is handled by that
  existing machinery — do not add a bespoke send path that bypasses the buffer.
- **Relay teardown / ref-count correctness.** If option (A) is chosen, the whip-ingest relay must
  follow the same force-stop-with-dying-flow-id discipline as the meter/clip relays
  (repo-patterns.md §"Every flow-teardown path must force-stop the meter/clip relays"), or it
  leaks a Strom socket bound to a dead flow. Option (B) (instance-wide) sidesteps this but needs
  its own single reconnect/backoff.
- **Endpoint-id collision mis-route** (OQ-3): a status event routed to the wrong production's
  source would show a false ingest state. Mitigation: have Strom echo `flow_id` and filter on it
  (as the meter/clip relays already filter `flow_id`, `src/services/meter-relay.ts:52`).
- **Event authenticity / trust boundary.** The events come from the trusted Strom instance over
  the same authenticated WS the relays already use; no new external input is accepted. An
  unrecognised `endpoint_id` is simply ignored (same posture as the clip-relay's unmatched
  `PipelineError` source, `src/services/clip-relay.ts:227-234`).

---

## Relationship to the interim #439 implementation

| Aspect | #439 (shipped, interim) | #440 (this spec, robust) |
|---|---|---|
| Signal source | `open-live` WHIP proxy offer/DELETE only | Strom WHIP session events on `/api/ws` |
| Catches Strom-reaped sessions (ICE fail / idle) | No — stays `connected` | Yes |
| States | `connected` \| `disconnected` | `connected` \| `stalled` \| `disconnected` |
| Registry | `src/services/whip-ingest-state.ts` (in-memory) | same module, widened enum |
| REST field / WS message | `liveIngest` / `SOURCE_INGEST_STATE` | same, widened `state` |
| Blocking dependency | none | Strom `main` ≥ `3110f1ae` (strom#1702, #1586) |

The interim stays in place and functional; this epic replaces its *signal source* with the Strom
event once that exists, reusing every surface (registry, REST field, WS message, connect-snapshot
replay) unchanged except the one widened enum value.
