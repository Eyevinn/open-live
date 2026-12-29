# Spec: Control room — production start time and the live picture on the card (OL-115)

**Issue**: Eyevinn/open-live-studio#318 (OL-115, "New look 10: control room page with what is running
first"; classification: cross-service, needs-spec)
**Part of**: Eyevinn/open-live-studio#309 (OL-106, new look). Studio dependencies #310 (OL-107),
#319 (OL-116) and #328 (OL-116b) are closed.
**Decision record**: none (see §8, "Why there is no ADR").
**Implementation**: one open-live PR (§7, PR 1, can land on its own) and one open-live-studio PR
(§7, PR 2) for Eyevinn/open-live-studio#318.
**Strom changes**: none.
**Status**: Proposed.
**Checked against**: open-live `main` @ `ddaeb4f`, open-live-studio `main` @ `2c07f82`, Strom
`main` @ `9569b09` (only for the `SystemStats` event used in §6).

---

## 1. Problem Statement

The new-look control room shows each running production first, in a card with its name, **how long
it has run**, the live program picture and the state of its outputs. Two things are missing or
undecided today:

1. **Open Live does not send the start time.** `ProductionDoc.activatedAt` (`src/db/types.ts:1719`)
   already holds the time the production's Strom flow reached `playing`, but `toProductionView()`
   (`src/routes/productions.ts:235-265`) strips it from every production response together with
   `gpuHours`, as metering-internal state (#500). Studio therefore cannot show "running 1:23:45".
2. **The picture on the card must not change who keeps a production alive**, must stop when nobody
   can see it, and only one may play at a time. The rules for this live in Studio, but they depend
   on how open-live counts presence, so they are fixed here.

What already exists and needs **no** backend change:

- Output state: the list and get responses carry `outputErrors` (`toProductionView`, #701) and
  `outputAssignments`, so "4 running" / "1 of 4 has a problem" is derived in Studio.
- Connected users: the list response carries `subscriberCount` and `idleExpiresAt` for an active
  production (`src/routes/productions.ts:1767-1771`), used by Deactivate's "N connected" and the
  shutdown countdown.
- The program stream: `pgmWhepEndpoint` on an active production (`src/routes/productions.ts:1279`),
  the same stream Studio's PGM panel plays (`open-live-studio src/pages/ControllerPage/index.tsx:531-539`).

Acceptance criteria from #318 and where this spec meets them:

| Criterion | Where |
|---|---|
| Running production first with a live picture, same as the PGM panel | §2.1 (start time), §4.1 (same `pgmWhepEndpoint`) |
| Tab in the background 30 s → the picture's stream is closed | §4.2 |
| Two running productions → only one picture plays | §4.3 |
| The picture does not change automatic shutdown; an unselected production shuts down at the usual time | §4.1, §5 |
| "1 of N has a problem" with a link | no backend change (§1) |
| Deactivate asks and shows connected users | no backend change (§1) |
| Network traffic and server CPU/GPU load measured with the page open and closed | §6 |

The remaining criteria (Activate with warnings, Classic parity, read-only below 768 px) are Studio
only and are not specified here.

---

## 2. API Design

### 2.1 New read-only field `startedAt` on the production

```
startedAt?: string   // ISO 8601 UTC, e.g. "2026-12-29T18:30:04.512Z"
```

**Meaning.** The time the production's current run went on air: the moment its Strom flow reached
`playing` and the production became `active`. It is the start of "how long it has run".

**Present only while `status === 'active'`.** Absent for `inactive`, `activating` and `ended`
productions. It is never `null`; absent means "not running".

**Not the same as `airTime`.** `airTime` (`src/db/types.ts:1569`) is the *scheduled* on-air time an
operator sets with `PATCH`. `startedAt` is the *actual* start of the current run, set by the server.
Both may be present at once.

**Source of the value (decision).** `startedAt` is a **projection** of the stored
`ProductionDoc.activatedAt`, added by `toProductionView()`. It is **not** a new stored field.

```ts
// toProductionView(), after `activatedAt` is destructured out of `rest`:
const startedAt = doc.status === 'active' && doc.activatedAt && Number.isFinite(Date.parse(doc.activatedAt))
  ? doc.activatedAt
  : undefined;
// ...view = { ...rest, ..., ...(startedAt ? { startedAt } : {}) }
```

- `activatedAt` and `gpuHours` stay stripped. The public contract is the name `startedAt`; the
  metering field remains internal. If metering ever needs a different stored value, the projection
  switches its source without an API change.
- `activatedAt` already has exactly the semantics the card needs (§3.1): it is written in the same
  update that sets `status: 'active'`, it is never rewritten while the run lasts (the GPU settle
  sweep writes `gpuHours` only, `src/services/gpu-usage.ts:338-345`; the metering accrual floor is
  computed, never stored, `gpu-usage.ts:166-169`), it survives an open-live restart and it is
  cleared on every stop path. A second stored field would be written in the same places and could
  only drift from it.
- Invariant that PR 1 pins with a test and a comment on `ProductionDoc.activatedAt`: **`activatedAt`
  is the wall-clock time the flow reached `playing`; no metering code may rewrite it during a run.**
  Anyone changing that must change the `startedAt` projection in the same PR.

### 2.2 Which responses carry it

`startedAt` is added in `toProductionView()`, so every response built from it carries it
automatically, with no per-route code:

| Endpoint | Carries `startedAt` | Note |
|---|---|---|
| `GET /api/v1/productions` | yes, per active production | `src/routes/productions.ts:1757-1773` |
| `GET /api/v1/productions/:id` | yes, when active | both branches, with and without `inputResolutions` (`:1797-1822`) |
| `PATCH /api/v1/productions/:id` | yes, when active | `:1825-1838` |
| `POST /api/v1/productions` | no | a new production is `inactive` (returns the raw doc) |
| `POST /api/v1/productions/:id/activate` | no | answers while `activating` (`:1984-1990`); Studio already re-reads the production when it turns `active` (`productions.store.ts` `refreshOne`) |
| `POST /api/v1/productions/:id/deactivate` | no | the production is no longer running |
| Config export (`/api/v1/config/export`, `/api/v1/productions/:id/config/export`) | no | `startedAt` is not a doc field; export is unaffected. PR 1 adds `'startedAt'` to `FORBIDDEN_KEYS` in `src/__tests__/fixtures/config-export-seed.ts` so the export test pins it |

**Controller WebSocket: not added (decision).** `PRODUCTION_STATUS`
(`buildProductionStatusEvent`, `src/lib/production-health.ts:93-100`) and the connect-time snapshot
stay as they are. Reasons:

- The control room does not, and must not, hold a controller WebSocket per production. An operator
  connection counts as presence and keeps the production alive (§5); a watch-only connection
  (`?mode=watch`) does not, but starts the meter relay for that production
  (`docs/controller-websocket.md`, "Watch-only connections"), which is server work per open page.
- The control room already polls the list every 5 s while any production is active
  (`open-live-studio src/pages/SetupPage/ProductionsPanel.tsx:1455-1460`). `startedAt` changes only
  when a run starts or stops, which that poll sees within 5 s; the duration itself ticks on the
  client.
- The production page reads the production over REST when it becomes active, so it gets
  `startedAt` the same way if a later issue wants a run timer there.

### 2.3 Errors

No new error codes and no new error paths. `startedAt` is derived from the doc already read; a
malformed stored value (not parseable as a date) yields an absent field, never a 500.

### 2.4 OpenAPI

`docs/openapi.yaml`, `components.schemas.Production.properties`, next to `airTime`:

```yaml
        startedAt:
          type: string
          format: date-time
          readOnly: true
          description: >-
            When the current run went on air: the time the production's Strom
            flow reached `playing` and the production became `active` (OL-115).
            Present only while `status` is `active`; absent otherwise. Kept
            across an open-live restart that finds the flow still running.
            Set by the server and ignored if sent. Not the same as `airTime`,
            which is the scheduled on-air time.
```

---

## 3. Data Model

### 3.1 No stored change, no migration

No new field on `ProductionDoc`, no CouchDB view or index change, no migration. `startedAt` exists
only in responses.

How the value behaves, by case (all already true of `activatedAt` on `main`):

| Case | `startedAt` | Code |
|---|---|---|
| Activation reaches `playing` | set to now, in the same write as `status: 'active'` | `src/routes/productions.ts:1272-1277` |
| `activating` (flow not yet playing) | absent | `activatedAt` not yet written |
| Deactivate, idle shutdown, flow error | absent (cleared) | `deactivatedDoc()`, `productions.ts:324` |
| open-live restarts, doc `active`, same flow still running | **unchanged**: the run continues | `src/services/reconcile.ts:112-114` (doc not rewritten) |
| open-live restarts, flow still running but doc not `active` or flow id differs | kept from the doc (`doc.activatedAt ?? now`) | `reconcile.ts:88-103` |
| open-live restarts, flow gone | absent; production `ended` (`flow-lost`) or `inactive` | `reconcile.ts:115-133` |
| Flow listed but stopped | absent; ends through the normal stop path | `reconcile.ts:79-87` |
| Strom restarted / flow re-created | a new activation, so a new `startedAt` | activation path |

**Restart semantics (decision).** `startedAt` is the time of the run's **activation**, the moment the
flow first reached `playing`, and it does **not** reset when open-live restarts while the flow keeps
running. Viewers saw the program the whole time, so the run did not stop. It is not "the time the
flow was last seen playing".

One edge case: a production that was active since before #500 shipped has no `activatedAt`, and
reconcile stamps the restart time (`reconcile.ts:101`), so its `startedAt` reads short. Such a run
would have had to survive every deploy since #500, so this is accepted and not handled.

### 3.2 Studio types

`open-live-studio src/lib/api.ts`: add `startedAt?: string` to `RawProduction` and `Production`, and
map it in the raw-to-model mapping next to `subscriberCount` / `idleExpiresAt` (`api.ts:496-534`).
Studio must handle it being absent (an older open-live), by showing no duration.

---

## 4. Studio: the live picture on the card

Studio only; recorded here because it depends on how open-live counts presence (§5) and on the
WHEP proxy limits.

### 4.1 Which stream, and why it is not presence

- The card plays **`pgmWhepEndpoint`**, through the existing `POST /api/v1/whep-proxy` with
  `WhepClient` (`open-live-studio src/lib/webrtc.ts`), like `PgmPreview`. It is the same Strom
  `PGM Output` WHEP block, fed by the shared `Enc View` encode (`src/lib/default-flow.ts:79-86`,
  #413), so what is on air matches the PGM panel.
- The card **opens no controller WebSocket, sends no `KEEP_ALIVE`, and does not change Studio's
  selected production** (`activeProductionId`). Open Live's idle watchdog counts only operator
  controller connections (`getSubscriberCount`, `src/services/tally.service.ts:111-113`, used by
  `src/services/idle-watchdog.ts`); a WHEP session through the proxy is not seen by it at all. So
  the picture does not keep a production alive, and needs no backend change.
- Studio keeps the **selected** production alive exactly as today, through `useSessionKeepAlive`
  (app shell, independent of the card). An active production that is not selected is shut down at
  `IDLE_TIMEOUT_SEC` while the control room shows its picture, and its card shows the countdown
  from `idleExpiresAt`, as today.

### 4.2 When the stream is open

The card's picture is **watchable** when all of these hold:

1. the production is `active` and has a `pgmWhepEndpoint`;
2. it is the one card chosen to play (§4.3);
3. `document.visibilityState === 'visible'`;
4. at least half of the picture is in the viewport (`IntersectionObserver`, threshold `0.5`).

Rules:

- **Not watchable → the video pauses at once** (no picture drawn, sound stops).
- **Not watchable for 30 s without a break → the stream is closed**: `WhepClient.disconnect()`,
  which sends the WHEP `DELETE` through the proxy and closes the peer connection. The same 30 s
  holds for a hidden tab and for a card scrolled out of view. One constant,
  `CARD_PICTURE_CLOSE_AFTER_MS = 30_000`.
- **Watchable again → play**: if the stream is still open, resume; if it was closed, reconnect.
- The 30 s grace avoids a new WHEP session on every quick tab switch or scroll. That matters because
  `POST /api/v1/whep-proxy` allows **10 requests per minute per client IP**
  (`src/routes/whep-proxy.ts:40`, keyed on IP in `src/server.ts:374`).
- Leaving the page (unmount), switching cards (§4.3) or the production stopping → close at once
  with `DELETE`.
- `CARD_PICTURE_CLOSE_AFTER_MS` is a Studio constant, not configuration.

### 4.3 One picture at a time

- The page holds **at most one `WhepClient`**, owned by the page (a small control-room store or a
  page-level hook), not by each card. The playing card receives its `MediaStream`; the others show
  a still frame with **Show picture**.
- **Which card plays** (in this order): the card the user chose with Show picture, while that
  production runs; otherwise the selected production (`activeProductionId`) if it runs; otherwise the
  first running card in page order.
- **Show picture on another card**: close the current stream with `DELETE` first, then open the new
  one. Never two sessions at once, not even briefly.
- When the playing production stops, its stream closes and the rule above picks the next card. That
  card connects only once it is watchable (§4.2).
- Several open Studio tabs each play their own picture. That is accepted: it costs no GPU (§6) and
  keeping tabs in sync would need cross-tab coordination this issue does not need.

### 4.4 Sound, connection loss, duration

- **Sound**: the video starts muted (`muted`, so autoplay is allowed). A sound button unmutes it,
  playing the main program track only (the first audio track). Switching cards mutes again.
- **Connection lost** (`connectionState` `failed`, or `disconnected` for more than 5 s, or the WHEP
  `POST` fails): the card shows "Picture lost" over the last frame and retries 3 times after 3, 6 and
  12 s. After that it shows **Retry**. Each retry closes the previous peer connection first. At most
  4 WHEP `POST`s per minute per card, within the proxy limit. A 429 from the proxy counts as a failed
  attempt.
- **Duration**: `now − startedAt`, ticking each second on the client (the existing program clock
  tick), as `H:MM:SS`. Clamped to 0 if the browser's clock is behind the server's; this skew is
  accepted, as for `idleExpiresAt` today. No `startedAt` → no duration shown.

---

## 5. Service Interactions

### 5.1 Start time

```mermaid
sequenceDiagram
    autonumber
    participant S as Studio (control room)
    participant OL as open-live
    participant DB as CouchDB
    participant ST as Strom

    S->>OL: POST /api/v1/productions/:id/activate
    OL-->>S: 200 { status: "activating" }
    OL->>ST: create + start flow
    ST-->>OL: flow state "playing"
    OL->>DB: update { status: "active", activatedAt: now, pgmWhepEndpoint, ... }
    loop every 5 s while any production is active
        S->>OL: GET /api/v1/productions
        OL->>DB: find type=production
        OL-->>S: [ { status: "active", startedAt, pgmWhepEndpoint, outputErrors?, subscriberCount, idleExpiresAt? } ]
    end
    Note over S: duration = now − startedAt, ticks locally each second

    Note over OL: open-live restarts, flow still running
    OL->>ST: list flows (reconcile)
    OL->>DB: doc already active on that flow: not rewritten
    S->>OL: GET /api/v1/productions
    OL-->>S: same startedAt (run continues)
```

### 5.2 Card picture and presence

```mermaid
sequenceDiagram
    autonumber
    participant CR as Studio control room card
    participant KA as Studio useSessionKeepAlive
    participant OL as open-live
    participant IW as idle watchdog
    participant ST as Strom (PGM Output WHEP)

    KA->>OL: WS /ws/productions/{selected}/controller + KEEP_ALIVE every 60 s
    OL->>IW: operator subscriber for the selected production only
    CR->>OL: POST /api/v1/whep-proxy?target=pgmWhepEndpoint (SDP offer)
    OL->>ST: POST WHEP (SAT token added)
    ST-->>OL: 201 SDP answer + Location
    OL-->>CR: 201 SDP answer + Location (through the proxy)
    ST-->>CR: RTP (Enc View encode, shared with the PGM panel)
    Note over IW: the WHEP session is not a subscriber;<br/>an unselected production idles out at IDLE_TIMEOUT_SEC
    Note over CR: tab hidden or card off screen: pause at once
    CR->>CR: 30 s without a break
    CR->>OL: DELETE /api/v1/whep-proxy?target=Location
    OL->>ST: DELETE WHEP session
```

---

## 6. Measuring network and server load (last acceptance criterion)

Done by the Studio PR's author on the `openlivedev` beta once PR 1 is deployed there, and written in
the Studio PR as a table. The point is to confirm the expectation and to test the issue's
disconfirming evidence ("one open control room page adds measurable GPU load on the server").

**Expectation.** The card adds no encode: `PGM Output` is fed by `Enc View`, which runs for the whole
activation whether or not anyone watches (#413). One more WHEP viewer should add about the
`Enc View` bitrate (4000 kbit/s in the default template) of egress from Strom and a little Strom CPU
for packetizing and encrypting, with **no measurable GPU change**.

**Setup.** One production from the default template, active, with a moving test source. A second
Studio tab, on the Setup page with that production selected, keeps it alive in every scenario, so
the production does not idle out between scenarios. Each scenario runs for 2 minutes, then 60 s is
read.

| # | Scenario |
|---|---|
| A | Control room **closed** (baseline) |
| B | Control room open, card picture playing, muted |
| C | Control room open, tab in the background for more than 30 s |
| D | Two active productions, control room open: one picture playing |

**What is recorded, and from where:**

| Quantity | Source |
|---|---|
| Strom CPU (%) | Strom `SystemStats` event on Strom's `/api/ws` (`cpu_usage`; Strom `types/src/system_monitor.rs`), mean over 60 s |
| Strom GPU utilization and GPU memory | the same event, `gpu_stats[].utilization`, `gpu_stats[].used_memory` |
| WHEP viewers on the flow | `GET /api/v1/productions/:id/stats/streaming` (`webrtcStats`): one more consumer in B, back to A's count in C |
| Browser media download (kbit/s) | `chrome://webrtc-internals`, `inbound-rtp` `bytesReceived` rate |
| Browser REST traffic (requests/min, KB/min) | DevTools Network panel, filtered to the open-live origin |
| open-live load | requests per minute from the row above. open-live has no process CPU metric (`/metrics` has GPU usage only), so give the instance CPU from the OSC console if it shows one, or write "not available" |

**Pass.** B − A in GPU utilization is within the noise of A (the spread of A's samples). C equals A
within noise, and the viewer count is back to A's. D equals B (one stream, not two). If B shows a
measurable GPU increase, the issue's disconfirming evidence holds: the Studio PR still lands, and a
follow-up issue is filed for a still picture every few seconds instead of the stream.

---

## 7. PR split

1. **open-live PR (backend-developer), Refs Eyevinn/open-live-studio#318.** Can land first, on its
   own.
   - `toProductionView()`: add `startedAt` as in §2.1. Doc comment on `ProductionDoc.activatedAt`
     names the invariant and the projection.
   - `docs/openapi.yaml`: `startedAt` as in §2.4.
   - Tests (vitest): list/get/PATCH carry `startedAt === activatedAt` for an active production; it is
     absent for `inactive`, `activating`, `ended` and for an unparseable `activatedAt`; `activatedAt`
     and `gpuHours` are still absent from every response; a reconcile-restored production
     (`reconcile.ts:88-103`) keeps its original `startedAt`; `'startedAt'` added to `FORBIDDEN_KEYS`
     in the config-export fixture.
   - No env var, no migration, no README change.
2. **open-live-studio PR (frontend-developer), for Eyevinn/open-live-studio#318.** After PR 1 is on
   the `openlivedev` beta.
   - `startedAt` in `api.ts` (§3.2); the control room page per the issue and §4.
   - Tests: no controller WebSocket and no `KEEP_ALIVE` from the card for an unselected production;
     only one `WhepClient` exists with two running productions; Show picture sends `DELETE` before
     the next `POST`; hidden tab for 30 s → `disconnect()` (fake timers); hidden for less than 30 s →
     no reconnect; no duration without `startedAt`.
   - The §6 measurement table in the PR body.

---

## 8. Configuration

None. No new env var, no Strom flow change. `IDLE_TIMEOUT_SEC` and `IDLE_WARNING_LEAD_SEC` keep
their meaning. `CARD_PICTURE_CLOSE_AFTER_MS` (30 s) is a Studio constant.

**Why there is no ADR.** The `epic-workflow.md` criteria are not met: the change adds one optional,
read-only, derived field to an existing response (no data model change, nothing removed or renamed);
it changes no protocol, transport or pipeline (the card uses the existing WHEP stream and proxy); it
adds no dependency; and the one trade-off (projecting the metering field instead of storing a
second one) can be reversed later without an API change (§2.1).

---

## 9. Open Questions — resolved

| # | Question (from the 2026-12-29 triage) | Decision |
|---|---|---|
| 1 | Field name; separate from `activatedAt`? | `startedAt`, public and read-only. `activatedAt` stays internal and stripped. The value is projected from `activatedAt`, not stored twice (§2.1) |
| 1b | Meaning after a restart/reconcile: time it reached `playing`, or activation? | The time the run's flow first reached `playing`, which is the moment of activation. Kept across an open-live restart while the flow runs; a new run gets a new value (§3.1) |
| 2 | Which responses; WebSocket? | List, get and PATCH, through `toProductionView`. Not on the controller WebSocket (§2.2) |
| 3a | The card's picture must not count as presence | No controller WS, no `KEEP_ALIVE`, no change of selection. The idle watchdog does not see WHEP sessions. No backend change (§4.1) |
| 3b | When the stream closes | Pause at once when the tab is hidden or the card less than half visible; close (`DELETE`) after 30 s without a break; close at once on leaving the page, switching cards or a stop (§4.2) |
| 3c | One picture at a time | One page-owned `WhepClient`; the user's choice, else the selected production, else the first running card; close before open (§4.3) |
| 4 | How to measure network and CPU/GPU load | Scenarios A–D with Strom `SystemStats`, Strom WebRTC stats, `webrtc-internals` and DevTools; pass and fail rules (§6) |
| 5 | Sound, connection loss, clock skew | Muted by default, main track only; 3 retries then Retry; duration clamped at 0 (§4.4) |

**Still open: none.** The issue fixes the product choices (picture from the program stream, muted,
one at a time, 30 s), and its disconfirming evidence already says what happens if the load is too
high (§6).

---

## 10. Risks

- **Coupling to the metering field.** A future metering change that rewrites `activatedAt` during a
  run would move the card's duration. Mitigated by the invariant comment and the PR 1 tests (§2.1).
- **WHEP proxy rate limit shared per IP.** `POST /api/v1/whep-proxy` allows 10 per minute per
  client IP. Several operators behind one NAT, each with the control room and production pages
  open, share that budget. The 30 s grace and the retry cap keep one card at most 4 per minute.
  If 429s show up on the beta, raising the per-route limit is a separate open-live issue.
- **Clock skew.** The duration uses the browser clock against a server timestamp; a skewed client
  shows a wrong duration (clamped at 0). Accepted, as for `idleExpiresAt`.
- **Pre-#500 runs.** A run active since before #500 shows a `startedAt` from its first restart
  after the upgrade (§3.1). Accepted.
- **Over-spread hazard** (repo-patterns.md, "toApi() spreads the whole doc"): `startedAt` is added
  explicitly after the strip, so `activatedAt` and `gpuHours` must stay out of `rest`. The PR 1 test
  asserting their absence guards this.

---

## 11. Dependencies

No new dependency in either repo. Visibility uses the browser's `IntersectionObserver` and
`visibilitychange`; the stream uses Studio's existing `WhepClient`.
