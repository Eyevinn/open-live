# Repo patterns & non-obvious gotchas

Running notes on non-obvious behaviours in `open-live` that have bitten (or nearly bitten)
implementers. Add to this as you discover them — one short section per pattern.

## The SSRF `TRUSTED_SRT_HOSTS` matcher is spec-only — the shared matcher lives in `url-validation.ts`

ADR-009 and `docs/specs/storage-connections.md` §5 say the storage-endpoint SSRF guard "reuses
the `TRUSTED_SRT_HOSTS` matcher verbatim". That matcher does **not** exist in code yet —
`docs/specs/configurable-srt-private-host-allowlist.md` (issue #246) is still an unimplemented
spec, and `srtUrl()` has no `trustedSrtHosts` parameter. So #520 introduced the shared matcher
fresh: `isTrustedHost(hostname, trusted)` + `storageEndpointHost(endpoint, trusted)` in
`src/lib/url-validation.ts` (IPv4/IPv6 CIDR + IPv4-mapped-IPv6 canonicalisation, fail-closed on a
malformed entry, DNS names never match). When #246 is finally implemented, wire `srtUrl()`'s new
gate through `isTrustedHost` rather than writing a second matcher — the whole point of ADR-009
Decision 2 is one SSRF matching implementation to audit.

## Storage-connection secrets share the credential key, but `SRT_PASSPHRASE_KEY`-only deployments need `STORAGE_CONNECTION_KEY`

`storage-connection-crypto.ts` uses `KeySource { envVar: 'STORAGE_CONNECTION_KEY',
allowStoredKeyFallback: true }` — the SHARED credential-key family (ADR-009 Decision 1), like
SRT/HTML. Zero-config on OSC: no env key set → `ensureCredentialEncryptionKey()` generates the
shared stored key → storage secrets encrypt fine. **Gotcha:** `ensureCredentialEncryptionKey()`
early-returns `null` (no stored key generated) when `SRT_PASSPHRASE_KEY` is set. So a self-hosted
deployment that sets `SRT_PASSPHRASE_KEY` but NOT `STORAGE_CONNECTION_KEY` has no key for storage
secrets and fails closed in production. Such deployments must also set `STORAGE_CONNECTION_KEY`
(unlike HTML-auth, whose bespoke `loadHtmlAuthKey()` reads `SRT_PASSPHRASE_KEY` as a second env
fallback; the generic `KeySource` abstraction reads only its one `envVar`).

Since OL-82 (#659) the same key source also encrypts the static token of a `kind: 'tams'` storage
connection:
`encryptTamsToken`/`decryptTamsToken` call `encryptStorageSecret`/`decryptStorageSecret`. So the
gotcha covers TAMS tokens too — an `SRT_PASSPHRASE_KEY`-only deployment must set
`STORAGE_CONNECTION_KEY` to store one. `TAMS_CONNECTION_KEY` is no longer read (a startup warning
names it, never its value). Never accept a client value starting with `encv1:` as a secret:
`encryptPassphrase` stores it unchanged ("already encrypted") and a later decrypt with the shared
key would turn a ciphertext from another field of the same key family into plaintext sent to a
caller-chosen host. `tamsTokenSchema` and `encryptTamsToken` both refuse it.

## `toApi()` spreads the whole doc — new secret-bearing fields leak by default

`src/routes/outputs.ts` `toApi()` builds its response with `const { _id, _rev, type, status, ...rest } = doc; { id: _id, ...rest }`. The `...rest` spread echoes **every** other field of the
stored `OutputDoc` verbatim. Any new structured field that carries a credential (e.g.
`rtmp.streamKeyEnc`) is therefore returned to the client unless you explicitly destructure it
out of the spread and re-project a key-free view.

Pattern: destructure the secret-bearing object out of `...rest` and add an explicit projection
(`rtmp` → `{ platform, ingestUrl, streamKeySet }`). Add a regression test asserting no response
body contains the ciphertext field name or the plaintext value (see
`src/__tests__/outputs-rtmp.test.ts`). The same caution applies to `SourceDoc`
(`authHeaderValueEnc` is kept off the `...rest` path deliberately — issue #314).

## A top-level route (e.g. `/metrics`) is NOT guarded by keeping it out of `AUTH_EXEMPT_PATHS`

The shared-key `onRequest` gate in `src/server.ts` only *guards* paths that start
with `/api/v1`, `/ws/`, `/documentation` **or `/metrics`** — every other path hits
the `return;` and is served **without auth**, exempt list or not. So for a
top-level route, keeping it out of `AUTH_EXEMPT_PATHS` is **necessary but not
sufficient**: it must also be added to that guarded-prefix check, or it answers
anonymously even when `API_KEY` is set. `GET /metrics` (issue #500, shared-GPU
usage) is the current example — it exposes per-tenant GPU usage, so it is both
absent from `AUTH_EXEMPT_PATHS` *and* listed in the prefix check, and a test
asserts `GET /metrics` with no token returns `401`
(`src/__tests__/metrics-route.test.ts`). A route under `/api/v1` (e.g.
`/api/v1/usage/gpu`) is guarded automatically — just do not add it to the exempt
set. When adding any new top-level path, extend the prefix check in the same
commit and cover the no-token path with a 401 test.

## Internal `ProductionDoc` accrual fields must be stripped from production responses

`activatedAt` and `gpuHours` (issue #500, shared-GPU metering) are internal
accrual state on `ProductionDoc`. `gpuHours` can hold up to
`GPU_USAGE_RETENTION_HOURS` keys (90 days ≈ 2160), so echoing the raw doc on the
production GET/list/PATCH responses would bloat and confuse existing clients — the
same `...doc` over-spread hazard as the `toApi()` section below. They are surfaced
**only** via `GET /api/v1/usage/gpu` and `GET /metrics`. The productions routes
pass every returned doc through `toProductionView()` (`src/routes/productions.ts`),
which destructures both fields out. Any new production response (or any new
internal-only `ProductionDoc` field) must go through the same projection; never
`reply.send(doc)` the raw production doc.

## `new URL()` on non-special schemes (rtmp/rtmps/srt) and IPv6 brackets

The WHATWG `URL` parser **does** parse the authority of non-special schemes when they use `//`
(e.g. `new URL('rtmp://live.twitch.tv/app').hostname === 'live.twitch.tv'`), so it is usable for
rtmp(s) validation. But an IPv6 literal host comes back **bracketed** (`new URL('rtmp://[::1]/').hostname === '[::1]'`). Strip the surrounding brackets (`.replace(/^\[|\]$/g, '')`) before
handing the host to `isPrivateHost()` — exactly as `httpUrlOnly()` already does — or a bracketed
loopback/link-local literal sails through the SSRF check. See `validateCustomIngestUrl()` in
`src/lib/rtmp.ts`.

## `srt-passphrase-crypto` key cache is now per-env-var

`src/lib/srt-passphrase-crypto.ts` was generalised (ADR-004) to load a key from an arbitrary
`KeySource` (which env var to read), so distinct at-rest credentials — `SRT_PASSPHRASE_KEY`,
`RTMP_CREDENTIALS_KEY` — reuse the same AES-256-GCM / `encv1:` / fail-closed-in-prod core. The
internal key cache is a `Map` keyed by env-var name; `resetKeyCache()` clears **all** sources.
Dedicated credential keys (RTMP) deliberately have **no** fallback to `SRT_PASSPHRASE_KEY`
(ADR-004 Resolved Decision 2) — do not add one, or a stream-key rotation would be coupled to the
SRT passphrase key.

## The guest-invite signing key is backend-generated and stored, not just an env var

Guest calling is on by default (issue #391). The signing key is resolved via
`src/lib/guest-signing-key.ts`, NOT by reading `config.guestInviteSecret` directly:

- `getGuestSigningKey()` returns `config.guestInviteSecret ?? <cached stored key>`. Routes that
  sign/verify invite tokens must call `getGuestSigningKey()`, never `config.guestInviteSecret`
  (the env var is now only an optional override and is usually unset).
- `isGuestCallingEnabled()` (`src/config.ts`) delegates to `isGuestSigningKeyAvailable()`, so it is
  true once *either* the env override or the stored key is present.
- `ensureGuestSigningKey()` runs once at startup (`src/main.ts`, after `connectDb()`). It is a
  no-op when the env override is set; otherwise it reads the single fixed-id doc
  (`GUEST_SIGNING_KEY_DOC_ID = 'guest-invite-signing-key'`) or creates it if absent. A
  concurrent-create `409` is handled by re-reading the winner's key, so all processes converge on
  one key. The key is cached in-memory so the route hot path stays synchronous.
- `config.ts` imports `guest-signing-key.ts`, which imports `db/index.ts`, which imports
  `config.ts` — an intentional ESM cycle. It is safe only because no binding is used at module-eval
  time; keep it that way (do not call these at top level).
- The stored key lives in `GuestSigningKeyDoc.signingSecret`. The `secret` substring makes it
  redacted by `log-redact.ts`; `server.ts` also lists `signingSecret` / `*.signingSecret` in the
  Fastify logger redact paths. Never add a route that returns the doc.

## The credential encryption key is backend-generated and stored, not just an env var

On OSC no `SRT_PASSPHRASE_KEY` / `HTML_AUTH_KEY` is provisioned, so storing an SRT passphrase or
an authenticated-HTML-source credential used to fail closed with a 503 ("Credential storage is
not configured"). Mirroring the guest signing key (#391), the backend now generates and stores a
credential key itself (issue #438), via `src/lib/credential-encryption-key.ts`:

- `ensureCredentialEncryptionKey()` runs once at startup (`src/main.ts`, after `connectDb()`). It
  reads the single fixed-id doc (`CREDENTIAL_ENCRYPTION_KEY_DOC_ID = 'credential-encryption-key'`)
  or creates it (32-byte AES-256, base64) if absent, decodes it to a Buffer and caches it. A
  concurrent-create `409` is handled by re-reading the winner's key. It is a **no-op that returns
  `null`** when `SRT_PASSPHRASE_KEY` is set — that env var is the shared base key both the SRT and
  HTML crypto already resolve to, so a stored key is unnecessary and the DB is never touched (keeps
  self-hosted deployments unchanged).
- The crypto modules consume it as a *fallback*, not a replacement for the env override. In
  `srt-passphrase-crypto.ts`, `loadKey()` falls back to a stored key only for a `KeySource` with
  `allowStoredKeyFallback: true`. The fallback key comes from `source.storedKeyProvider` when the
  source sets one, otherwise from the shared `getStoredCredentialKey()`. `SRT_PASSPHRASE_KEY_SOURCE`
  sets `allowStoredKeyFallback: true` with no provider, so it uses the shared credential key.
  `html-auth-crypto.ts` `loadHtmlAuthKey()` falls back to the same shared stored key when neither
  `HTML_AUTH_KEY` nor `SRT_PASSPHRASE_KEY` is set.
- **RTMP has its OWN dedicated stored key — it never reuses the shared credential key** (issue
  #447, ADR-004 Resolved Decision 2, which requires a dedicated `RTMP_CREDENTIALS_KEY` with no
  reuse of the SRT key). `RTMP_CREDENTIALS_KEY_SOURCE` sets `allowStoredKeyFallback: true` with
  `storedKeyProvider: getStoredRtmpCredentialKey` (`src/lib/rtmp-credential-key.ts`), a parallel
  module that generates/stores a SEPARATE key under its OWN doc id
  (`RTMP_CREDENTIAL_KEY_DOC_ID = 'rtmp-credentials-key'`, distinct from
  `CREDENTIAL_ENCRYPTION_KEY_DOC_ID`). `ensureRtmpCredentialKey()` runs at startup right after
  `ensureCredentialEncryptionKey()` and no-ops when `RTMP_CREDENTIALS_KEY` (env) is set. The two key
  families never cross: SRT/HTML fall back to the credential key, RTMP falls back to the RTMP key.
- Resolution order per kind: env override wins, then that kind's stored key, then fail-closed-in-prod /
  loud-plaintext-in-dev as before. Env overrides always win, so self-hosted setups are unchanged.
- The stored keys live in `CredentialEncryptionKeyDoc.encryptionSecret` and
  `RtmpCredentialKeyDoc.encryptionSecret`. The `secret` substring makes them redacted by
  `log-redact.ts`; `server.ts` also lists `encryptionSecret` / `*.encryptionSecret` in the Fastify
  logger redact paths (the field name is shared, so both docs are covered). Never add a route that
  returns either doc.
- `credential-encryption-key.ts` / `rtmp-credential-key.ts` import `db/index.ts` (→ `config.ts`) —
  the same intentional ESM cycle as `guest-signing-key.ts`; it is safe only because no binding is
  used at module-eval time. `getStoredCredentialKey()` / `getStoredRtmpCredentialKey()` are
  synchronous so the crypto hot path stays synchronous.

## A new `/api/v1/guests/:inviteId/...` route needs the `isGuestTokenAuthedPath` allowlist

Guest-facing routes authenticate with the per-invite HMAC token *inside the handler*
(`resolveGuestSession` / `verifyGuestInviteToken`), not the shared `API_KEY`. The shared-key
`onRequest` gate in `src/server.ts` blocks every `/api/v1` request that is neither a valid
`API_KEY` nor an eligible guest token, so a new guest route 401s before its handler ever runs
unless its path is added to the `isGuestTokenAuthedPath()` regex (the explicit exemption list).
When you add a guest route, extend that regex and keep it anchored (`$`) and narrow — it is a
security boundary, not a convenience. This is distinct from `isGuestEligibleWhipReturnPath()`,
which is the *crew* `/api/v1/productions/...` WHIP/return paths where a guest token is *also*
accepted (setting `req.guestScope`); guest-scoped `/api/v1/guests/...` aliases use the
`isGuestTokenAuthedPath` exemption instead and verify the token themselves.

Why two mechanisms at all: on OSC the ingress gate only passes `^/guest` and `^/api/v1/guests`
(osaas-app#6143), so WHIP/WHEP that a guest browser must reach has to live under
`/api/v1/guests/:inviteId/...` (issue #423). The mixerInput for those aliases comes from the
guest's LIVE session, never the URL or the invite — a left guest's token must not be able to act
on the slot a later guest now holds.

## RTMP outputs never populate `OutputDoc.url` and are never in `SRT_OUTPUT_TYPES`

An `outputType: 'rtmp'` destination keeps its ingest URL + key in the structured `rtmp` object,
never in `url`. Keep `'rtmp'` out of `SRT_OUTPUT_TYPES` so the derived `connect` field
(`outputs.ts`) is never computed from a key-bearing URL, and skip the SRT listener port-lease
branch for it (RTMP is an outbound connect, not a listener). The stream key is decrypted and
composed into the `builtin.rtmp_output` block's `location` property **only** in the flow
generator at activation time, never persisted composed, and only ever logged through
`safeFlowProjection()` (which strips all block properties). Strom's `builtin.rtmp_output`
(Eyevinn/strom `backend/src/blocks/builtin/rtmp.rs`, Strom#827) takes its URL as `location` and
has exactly two input pads, `video_in` (H.264) and `audio_in` (raw or AAC) — **not**
`audio_in_0` like `builtin.mpegtssrt_output`. An unknown property is silently ignored (the block
falls back to its loopback default URL), while a wrong pad name fails flow start with
`External pad '…' not found` (issue #612).

## A rejected Strom `/transition` must roll back the whole switch, not just the PiP announce

In `ws/controller.ts`, CUT/TRANSITION/TAKE (interactive and macro) mutate the tally, the PiP
maps (`pgmPip`/`pvwPip`/`pvwBeforePip`/`pgmBg`) and the persisted doc, and broadcast `TALLY`,
**before** awaiting Strom's `/transition`. #355/#370 only deferred the *PIP_STATE displacement
broadcast + preview restore* until the transition succeeded — the tally, the map mutations and
the persisted doc were still left on the new value when Strom rejected the cut, so clients kept
showing the new source while Strom aired the old one (#430). Any new switch path must snapshot
state before mutating (`snapshotSwitchState`) and, on a `false` from `stromTransition` (or a
caught Strom error in the TAKE PiP branches), call `restoreSwitchState` to roll back tally + the
four PiP maps + the persisted doc and re-broadcast `TALLY`/`PIP_STATE`, then notify the operator
(`notifySwitchRejected` — NACK with a cmdId, else ERROR; macro paths `throw` so the loop reports
`MACRO_ERROR`). Never ACK `executed` on a rejected switch.

## Every flow-teardown path must force-stop the meter/clip relays with the dying flow id

`runActivationFlow` persists `stromFlowId` on the doc while status is still `activating`, and a
controller connecting in that window starts the meter and clip relays on that flow (the connect
path keys only off `connectDoc.stromFlowId`). The relays are ref-counted and only rebind off a
flow that was *recorded as retired* (`forceStop{Meter,Clip}Relay(id, flowId)`, #433) — a plain
`stop`/new `start` on a live flow just ref-counts. So **any** path that tears a flow down must call
both `forceStopMeterRelay`/`forceStopClipRelay` with that flow id, exactly like `deactivate`:
otherwise the relays stay bound to the dead flow and the next activation only ref-counts the stale
relay, starving every client of METER_DATA / LOUDNESS_DATA / reactive CLIP_STATE until all
controllers disconnect. This bit the activation-failure and abort paths in `runActivationFlow`
(#435), which tore down the flow + reset the doc but never touched the relays. The paths are now
covered by `forceStopRelaysForDyingFlow()` (a local closure over the run's `stromFlowId`), invoked
from the catch failure path and every `signal.aborted` early-return. Idle auto-deactivate has the
same obligation (`idle-watchdog.ts`). `forceStop*` is idempotent and a no-op when no relay exists,
so calling it defensively on abort (where `deactivate` also stops them) is safe.

## Connect-snapshot broadcasts are buffered per-socket until SNAPSHOT_END

The controller WS (`src/ws/controller.ts`, `controllerWs`) `subscribe()`s a socket to broadcasts
*before* it builds the connect snapshot (HELLO … per-point `socket.send` frames … SNAPSHOT_END),
and the snapshot `await`s Strom/CouchDB in the middle. So a `broadcast()` fired during that window
used to reach the socket interleaved between snapshot frames and indistinguishable from them —
most snapshot frames carry no `seq`/`ts`, but some (`GRAPHIC_STATE`, `RETURN_STATE`, the connect
`TALLY`) stamp both from the same `nextSeq(id)` `broadcast()` uses, so `seq` alone could not tell
them apart. Worse, a *staler* snapshot frame emitted after a newer live broadcast could overwrite
it on the client (#456).

Fix (in `tally.service.ts`, not per-frame tagging): `beginSnapshot(ws)` is called right after
`subscribe()` (before `notifySubscriberJoin`, which can itself broadcast). While a socket is
"snapshotting", `broadcast()` pushes its copy into a per-socket buffer instead of sending. The
whole snapshot body runs inside a `try`; the `finally` calls `endSnapshot(ws)` — which flushes the
buffer *in order* — and then sends SNAPSHOT_END. Invariants that keep this correct:

- `beginSnapshot` must be before any code path that can `broadcast()`, or a live frame slips
  through unbuffered ahead of HELLO.
- `endSnapshot` must run with **no `await` before the SNAPSHOT_END send** (both live in the same
  synchronous `finally` tail) so a later broadcast cannot overtake SNAPSHOT_END.
- Flushing *before* SNAPSHOT_END (not after) is deliberate: buffered broadcasts were allocated
  their `seq` during the window, so they are all `<= currentSeq(id)` = SNAPSHOT_END's `seq`. A
  client resumes live events at `seq > snapshotEnd.seq`; delivering them inside the snapshot phase
  keeps the contract (`docs/specs/automation-control-contract.md` §4) intact and means the final
  applied state is snapshot-then-latest, never a stale frame clobbering a newer one.
- The `try/finally` also guarantees SNAPSHOT_END (and the flush) on a throw after HELLO — without
  it a thrown snapshot would leave the socket stuck buffering and it would never get another
  broadcast (strictly worse than the original bug). A *hung* Strom call is still unbounded; that is
  out of scope (no new timeouts were added beyond what the surrounding code already uses).
- `unsubscribe()` drops the buffer, so a socket closing mid-snapshot does not leak or deliver late;
  `endSnapshot`/the SNAPSHOT_END send are both guarded by `readyState === OPEN`.

## A guest slot's multiview label must be set to `Guest N` at flow build — the source name is not enough

A guest slot is a source assignment carrying a `returnFeed` (same definition as
`guestSlotAssignment` in `routes/guests.ts` and `assignReturnBuses`). Its WHIP source is the
virtual `Whip` (`audio-channels.ts`, name `WHIP Input`) or a nameless WHIP input, so the
vision-mixer `input_${padIndex}_label` loop in `flow-generator.ts` — which otherwise writes the
source name — would either emit the generic `WHIP Input` or leave the label unset, and Strom's
`parse_input_labels` then falls back to its default `In N+1`. Either way the multiviewer disagrees
with the Studio controller, which labels the same slots `Guest 1`/`Guest 2` (open-live-studio#171,
issue #458). So for a WHIP guest slot the generator now emits a `Guest N` label that takes
**precedence** over the generic source name. The numbering must match the controller exactly:
`returnFeed` assignments ordered by **trailing pad index DESCENDING** (Studio allocates guest
slots from the top of the mixer-input range down — `video_in_15` is Guest 1 — see
`guestSlotMixerInput`/`guestSlotIndex` in open-live-studio), numbered `1..N`. Note this is NOT the
ascending `mixerInput.localeCompare` order the audio-channel / return-bus numbering uses, so do not
reuse `returnBuses` order for the label. The label is a non-live creation-time property; updating
it to the joined guest's invite label live is a separate stretch goal (needs Strom live-label
support).

The same precedence must be repeated in the `GET /audio` route (`src/routes/audio.ts`, issue
#464): the generator writes the guest slot's `ch{N}_label = Guest N` on the audio mixer block, but
the route resolved each strip's label from `loadAudioChannels` FIRST — and a WHIP guest slot
resolves to the virtual `Whip` source's name `WHIP Input`, so a naive
`audioChannelNameMap.get(i) ?? ch{N}_label` short-circuits and every guest strip reads
`WHIP Input`. So the route detects a WHIP guest slot the same way the generator does (an
assignment carrying a `returnFeed` whose resolved source has `streamType === 'whip'`) and, for
those channels only, prefers the flow's `ch{N}_label` over the resolved name; every non-guest
channel keeps resolved-name-first. The flow-generator property test is not enough on its own — a
guest-slot label regression only shows at the endpoint, so cover it with an endpoint-level test
(`src/__tests__/audio-guest-slot-labels.test.ts` generates a real flow, serves it from a throwaway
Strom, and asserts `GET /audio` returns `Guest N`).

## The controller WS reads `?mode` by exact key — confusable keys must be rejected, not ignored

The controller WebSocket route (`src/ws/controller.ts`, `controllerWs`) decides watch-only vs
operator from `req.query.mode`. Fastify's default querystring parser (node `querystring`) does
**no** case-folding or bracket-array expansion, so `?Mode=watch` parses to the key `Mode` and
`?mode[]=watch` to the literal key `mode[]` — neither populates `req.query.mode`. Left alone, a
passive client (e.g. a tally logger) that typo'd the key silently opens as an **operator** and
runs the first-connect audio-mixer reset (#424). The route therefore rejects any query key that
is confusable with `mode` — a case variant or array-bracket form, matched by
`/^mode(\[.*\])?$/i` with the exact `mode` key excluded — with an `ERROR` frame + WS close 1008,
*before* the unknown-value check. Deliberately **not** `additionalProperties:false`: genuinely
unrelated params (cache-busters, etc.) must still work, so only `mode`-confusable keys are
rejected. An exact `mode` key keeps its existing value check (`watch` → watch-only, anything
else → ERROR + 1008).

## Audio mix changes are broadcast twice: optimistic move, then `applied: true` after Strom

The audio paths in `src/ws/controller.ts` (`AUDIO_SET` volume, `AUX_SEND_SET`, `AUX_MASTER_SET`,
`GRP_SEND_SET`, `GRP_MASTER_SET`, `MONITOR_SET`, `SOURCE_OFFSET_SET`) **debounce** the Strom write
(~150 ms) but broadcast the operator's move immediately for UI responsiveness. So during a drag
every step is broadcast, while Strom only ever receives the final value when the fader stops
(#453). The convention (issue #453): once the debounced write to Strom *succeeds*, re-broadcast the
value that was written in the same `*_STATE` shape, with an added **`applied: true`** flag, so all
clients converge on what actually reached Strom. The flag is additive — clients that ignore it keep
working. Any new debounced audio path must emit the same confirmation on success. Do **not** emit
`applied: true` on failure/refusal: refusal handling is tracked separately (#394), and the existing
`StromPropertiesRejectedError` branch in the volume path broadcasts Strom's *actual* level
(without `applied`), which must stay untouched. The REST route
`PATCH /api/v1/productions/:id/audio/:elementId` (`src/routes/audio.ts`) is **not** debounced but
previously broadcast nothing; it now emits the same `AUDIO_STATE { ..., applied: true }` after its
write so a REST mix change no longer leaves live WS clients stale. `broadcast()`
(`src/services/tally.service.ts`) takes `message: unknown`, so there is no outgoing-message union
to extend — the extra field is accepted as-is.

## Audio processing: one Strom mixer property is construction-time (`chN_hpf_enabled`)

The `builtin.mixer` audio processing (issue #527, OL-25) maps all stages to **live** block
properties **except** the per-channel HPF on/off flag `chN_hpf_enabled`, which Strom marks
`live: false` (`backend/src/blocks/builtin/mixer/definition.rs:674-690` @`8fce2ee`). A live
`PATCH .../blocks/{id}/properties` carrying it is **rejected** (lands in the `rejected` map →
`StromPropertiesRejectedError`), exactly like `chN_aux{M}_pre` (#395). So `src/lib/audio-processing.ts`
splits a stage's Strom props into `{ live, construct }`: `stageToStromProps` puts only
`chN_hpf_enabled` in `construct`. The WS/REST handlers write **only `live`** to the running flow;
the construct key is persisted on `ProductionDoc.audioProcessing` and applied by
`flow-generator.ts` at **build** time (`buildStromPropsFromStore`), so HPF on/off **takes effect on
next activation** — documented as such in the contract. The HPF *cutoff* (`chN_hpf_freq`) is live.

Related: the connect-time mixer reset (`src/ws/controller.ts`, first-connect init) only writes
`chN_fader`/`chN_mute`/`chN_to_main`/`main_fader` — it never touches processing keys, so persisted
processing is **naturally excluded** from the reset. On first connect it is **re-applied** (live
keys only) and `AUDIO_PROC_STATE` is replayed for each stored stage. Ranges mirror Strom exactly
(cross-checked against `frontend/src/mixer/detail.rs` slider ranges, not just the backend
descriptions, which round e.g. attack to `0-200` where the UI enforces `0.1-200`).

## Controller WS rate-limit drops are coalesced and idempotent setters are replayed

The per-connection WS rate limiter (`src/ws/controller.ts`, `checkRateLimit`, 20 msg/s general +
5/s expensive) used to emit one `ERROR`/`NACK` per dropped message and log nothing, so an
unthrottled slider drag (~100 `SET_EFFECT`/s) became a storm of toasts and a dropped *final*
slider position left the effect stale (#469). `handleRateLimitedMessage` now opens a single
**drop window** (one `RATE_LIMIT_WINDOW_MS` timer, scheduled on the first drop) in which:

- correlated commands (those carrying a `cmdId`) still get their **own** `NACK` — the automation
  contract (§2) requires every `cmdId` to resolve, so these are deliberately NOT folded into the
  coalesced frame;
- all *uncorrelated* drops share **one** `ERROR` frame (`errorSentThisWindow`);
- the latest value of each idempotent setter is retained per target in `pendingSetters`, keyed by
  `coalesceKey(msg)` (`SET_EFFECT` by target, `AUDIO_SET`/`AUX_*`/`GRP_*`/`MONITOR_SET`/
  `SOURCE_*_OFFSET_SET` by element/bus). `coalesceKey` returns `null` for commands and anything
  whose intermediate values matter — those keep the old drop-outright semantics.

When the window drains (`drainDropWindow`) it logs the aggregate count once at `warn` and
**re-enters `handleMessage`** for each retained setter. Non-obvious invariants:

- The drain **must** receive the full `ControllerMsgCtx` (not just the `RateLimitState`), because
  the replayed `AUDIO_SET` relies on `ctx.audioBlockId` resolved at connect time; passing a bare
  ctx would force a redundant flow fetch.
- Replay runs through the *now-drained* sliding window, so if a burst is still saturating the
  limiter the replay is simply re-dropped and re-retained — the final value still converges across
  successive windows rather than being lost.
- The drain timer is `unref()`ed so a pending window never keeps the process alive, and
  `createRateLimitState()` (not an inline literal) must be used to seed the state or the new
  `pendingSetters`/counter fields are undefined. Tests drive the window with
  `vi.advanceTimersByTimeAsync(RATE_LIMIT_WINDOW_MS)` — a plain `setSystemTime` jump does **not**
  fire the drain timer.

## Strom ends a WHIP publish only on the session RESOURCE, never the endpoint

Strom routes `DELETE` only on the WHIP session resource
(`/whip/{endpoint_id}/resource/{resource_id}`), not on the bare endpoint URL
`resolveStromWhipUrl()` (`src/routes/whip.ts`) builds (`/whip/{endpoint_id}`). A `DELETE` on the
endpoint returns but does **not** end the session — Strom keeps the publisher alive until its 10 s
inactivity reaper. So guest leave/kick appeared to work (204) yet a rejoining guest could be off
air for tens of seconds (#467). The resource URL is only knowable from the `Location` header Strom
returns on the WHIP offer POST; the proxy (`proxyWhipOffer`) rewrites that for the client but the
server must also *keep* it. It is now persisted on the guest session as
`GuestSessionDoc.whipSessionUrl` (via `proxyWhipOffer`'s `onStromLocation` sink →
`persistGuestWhipSessionUrl`, guest POST path only — crew teardown stays client-driven through the
proxy), and `teardownGuestWhip` (`src/routes/guests.ts`) DELETEs **that** URL, not the endpoint.
Any new server-side WHIP teardown must target the stored session resource, re-check it is
`assertSameStromOrigin` before the DELETE (the stored Location is defence-in-depth untrusted), and
**log** a non-2xx/network failure instead of swallowing it — a swallowed teardown is an invisible
lingering session. `whipSessionUrl` is internal: it is destructured out of `sessionToApi` so it
never reaches operator clients, and it is absent on return-only slots / before the first publish
(teardown no-ops then) and stale after a reconnect until the next offer overwrites it.

## Ending a guest's WHIP session does NOT clear the slot picture — black it, and restore it on join

Tearing down a guest's WHIP session (previous section, #467) stops the *publisher*, but the
`whip_input` block holds its **last decoded frame**, so the vision mixer keeps compositing the
dropped guest's frozen frame onto PGM and the multiview (#493). There is no `whip_input` "go
black" property (the block exposes only `endpoint_id`), so the clear is done one level down, on
the vision mixer: `input_{N}_alpha` is a LIVE per-input property (0.0–1.0, strom-block-config.md)
set via the same `updateBlockProperties` channel as the live `input_{N}_label` (#466). On
leave/kick/revoke `clearGuestSlotPicture` (`src/lib/guest-slot-label.ts`) pushes that slot input's
alpha to **0** (best-effort, never throws — same contract as the label reset; an older Strom that
rejects the property just keeps the frame). The alpha targets the **COMPACT** pad
(`mixerInputToStromPad`, #463), exactly like the label.

Non-obvious invariant: alpha 0 is sticky on a live flow, so the **join path must restore it to 1**
(`restoreGuestSlotPicture`) — otherwise the next guest (or a rejoin) on the same slot of the same
live flow is composited at alpha 0 and stays **invisible**. The two live writes are coupled at the
route helper `resetGuestSlot` (label reset + picture black on teardown) and in the join handler
(label set + picture restore); keep both halves together when adding a new teardown/join path.
Numeric *block* properties go out as plain JSON (`input_N_alpha: 0` serialises to `0`), which Strom
accepts — the float-coercion `"value":N→N.0` hack in `StromClient.request()` only rewrites the
`value` key of element/pad writes, not the `properties` map (the existing `ch{N}_fader = 1.0`
block-property writes rely on the same). Known gap: this blacks the composited/PGM output for
certain; whether Strom also dims the raw multiview tile for a 0-alpha input is a Strom-internal
detail not verifiable from this repo — if a frozen *multiview* tile persists, that is a Strom-side
follow-up, not a backend bug.

## Shared-GPU metering has one predicate — never read `process.env.GPU_POOL` directly

Whether an instance is metered (and gated at zero balance, `production-gate.ts`) is
`isGpuMeteringEnabled()` = `Boolean(config.gpuPool)`, and `config.gpuPool` is *resolved*, not
the raw env: explicit `GPU_POOL` wins, otherwise `resolveGpuMetering()`
(`src/lib/gpu-metering-defaults.ts`, issue #537) derives a pool for an OSC-managed instance
(`OSC_HOSTNAME`) on the platform shared Strom (`https://strom-se-stoNN.osaas.io:8080`), always
(there is no switch, #547). A new check that reads `process.env.GPU_POOL` would silently disagree
with the meter on every managed shared-Strom instance, which has no `GPU_POOL`. On a platform
match the class is always `shared` (`GPU_CLASS` is ignored there), so never derive "billable"
from the raw `GPU_CLASS` env either. Note that WHATWG `URL` normalises `:443` on
an `https` URL to `port === ''`, so the port allowlist treats it like "no port".

## Shared-GPU accrual never starts from raw `activatedAt` — use `accrualStartMs()`

`activatedAt` is written on every activation even with metering off and survives a restart
(reconcile), so a production live across the restart that enables metering would be
back-charged if accrual started at `activatedAt`. Every `computeHourBuckets` caller in
`src/services/gpu-usage.ts` passes `accrualStartMs(activatedAtMs)` = `max(activatedAt, enabledAt)`
(issue #535). `enabledAt` is the `gpu-metering-state` marker doc, written once by
`startGpuUsageSweep` and never overwritten; with the DB down the floor is the in-memory sweep
start. A new accrual path that skips `accrualStartMs()` reintroduces the back-charge. The floor is
`null` (no clamp) only when the sweep never started, which is why unit tests that call the accrual
functions directly see raw `activatedAt`.

## The recording upload target is the activation snapshot, not the current assignments

Deactivate uploads a recording to `ProductionDoc.recording` (`{ outputId, connectionId?,
startedAt }`), written at activation next to `recorderBlockId` (issue #534). Do not re-read
`outputAssignments` at deactivate to find the target: assignments can change on a live production
and only take effect at the next activation, so re-reading would send (or silently drop) the
running recording's upload somewhere else. `firstRecordingOutput()` is only the fallback for a
production activated before the snapshot existed. Every deactivate with a recorder writes
`lastRecordingUpload` through `writeDeactivatedDoc` (not a separate write before the upload: the
uploader's `isStillRecording` guard compares `_rev`, and an extra write would make it skip the
delete-after-upload pass). Extra signed S3 query params such as `response-content-disposition`
sort after the `X-Amz-*` ones (lowercase after uppercase), so `presignGetUrl` appends them last;
the result was checked against botocore's `S3SigV4QueryAuth`.

## Recording segments are streamed, never buffered whole

`uploadRecordings` pipes the Strom media download straight into `uploadStream` (issue #552): it
buffers one 16 MiB part, uses a single PutObject if the stream ends inside it, and otherwise sends
one UploadPart at a time, pulling the next part only after the previous one is acknowledged. Do
not reintroduce `res.arrayBuffer()` or collect the chunks for a later step: anything that needs
the bytes (the MP4 duration) must consume them as they pass, as `Mp4DurationScanner` does by
following top-level box headers and keeping only `moov` (capped at `MOOV_MAX_BYTES`; over the cap
it reports no duration). Strom's media download has no Range support, so the file can only be read
once, front to back. `new Uint8Array(buffer)` copies; `signedS3Request` passes a view
(`new Uint8Array(buf.buffer, buf.byteOffset, buf.length)`) so a part is not duplicated in memory.

## Every guest-ending path must broadcast `GUEST_STATE` — including invite revoke

Studio re-fetches `GET /audio` for the authoritative strip label on every `GUEST_STATE`, and
nothing else tells the *other* connected operator clients that a slot was freed. Leave and kick
broadcast `left`; revoking an invite (`DELETE .../guests/invites/:inviteId`) did not, so only the
revoking client reverted its strip (issue #561). Revoke now broadcasts `left` with no `label` per
live session of the invite, or — when nobody had joined — one event keyed by the invite id that
still carries the pinned `mixerInput`. A new guest-ending path needs the same broadcast. In
`guests-routes.test.ts`, seed sessions straight into `sessionsStore` instead of calling
`POST /guests/:inviteId/join`: that route is rate-limited to 10/min per client and the suite is
already close to the limit, so extra joins fail with 429 and an undefined `guestId`.

## Guest PeerConnections take the join's ICE servers — build them with `newPeerConnection()`

The guest join response carries `iceServers`, Strom's `STROM_SERVER_ICE_SERVERS` (issue #563),
and the page applies them before the return-only check, so the publish and every return use the
deployment's TURN server. Build any new guest-page `RTCPeerConnection` with `newPeerConnection()`,
never `new RTCPeerConnection(ICE)`: a browser rejects the *whole* configuration if one entry is bad
(a TURN URL without a username and credential, which Strom passes through), and the helper falls
back to the STUN server instead of failing the guest's go-live. The join's lookup
(`getIceServers({ timeoutMs: JOIN_ICE_SERVERS_TIMEOUT_MS })`) is bounded at 3s; the crew route
calls it without a deadline. Every test that reaches the real join route must mock
`../lib/ice-servers.js` (`getIceServers` rejecting, as `guests-return-only.test.ts` does):
otherwise the join asks `config.stromUrl` for real, so a stubbed `fetch` counts the lookup, and a
Strom running locally on the default port answers and fills the module-level cache.

## Recording parts are uploaded while live — the newest file is never touched

With `RECORDING_SEGMENT_SECS` > 0, `services/live-recording-upload.ts` uploads closed parts during
the production (issue #556). It listens on the shared recorder-event socket
(`services/strom-recorder-events.ts`, one Strom WebSocket for every production, reconnecting with
1 s → 30 s backoff); reuse that listener for any new `RecorderFileChanged` consumer instead of
opening a socket per production. `RecorderFileChanged` for file N closes every earlier file in
`recordings/<productionId>`; after a (re)connect the sweep treats everything but the newest file
(by session stem, then `_%05d` index) as closed. A part is deleted from Strom only after its listed
size held still for `PART_STABLE_MS`, the uploaded byte count equals that size, and the
`upsertRecordingDoc` registration succeeded; any failure leaves it for the next event, sweep or
deactivate. Every stop path (deactivate, idle auto-deactivate, delete, failed activation) must
`await stopLiveRecordingUpload()` before its own teardown: it waits for the running pass, so the
deactivate sweep never downloads a file the live pass is deleting.

Recorder events are matched to a session by **exact directory** (`isFileInDir`: the file's
directory, after any media-root prefix, equals the session's `outputDir`) or by block id — never by
path prefix. OL-32 nests input recordings under `recordings/<productionId>/<mixerInput>/`, and a
prefix match would let every input event move the program session's open file. (Since OL-32 there is one session per recorder; see "Input recordings" below.) The session also
records each file's first-seen time (`openedAt`, part start rule 2 of
`docs/specs/iso-input-recording.md` §6), so it subscribes even with `RECORDING_SEGMENT_SECS=0`
(then only the upload passes are skipped). On the Live Recorder path (`recorderType:
'liverecorder'`) deactivate stops the flow before the upload sweep and never calls split-now:
the block finalises its open file inside the stop.

Part 0 opens at `flows.start`, before activation reaches `active` and starts the sessions. So
`runActivationFlow` takes `holdRecorderEvents()` before `activateStromFlow` (when a `recording`
output is assigned; waits ≤ 2 s for the socket, never fails activation) and releases it in its
`finally`; the socket keeps a short per-flow buffer (`RECENT_EVENT_TTL_MS`), and each session
subscribes with `replayFlowId` so part 0 keeps its original receipt time (`startedAtSource:
'event'`) instead of falling back to the file name. Any new early consumer must replay the same way:
an event's time is `RecorderFileEvent.receivedAtMs`, never `Date.now()` in the subscriber.

The receipt time is only close to a file's t=0 when the **first** file opens. At a Live Recorder
split, `RecorderFileChanged` arrives 3-5 s after the new file's t=0, by a different amount per
recorder (#569 run, issue #575). So `resolvePartTimings` takes `recorderType` and, on
`liverecorder`, chains a part with index > 0 from its predecessor (start + exact duration) ahead of
the event, as long as the chain is anchored on a `strom`/`event` start (`KnownPartStart.anchor`).
Pass the activation's `recorderType` from every caller; `builtin.recorder` keeps the event first
(its splits are not gapless, #571).

Do not try to "correct" a first part's event receipt time from the file's contents. #578 subtracted
the late-track offset (latest track's first sample minus the earliest's) from an input's part 0 and
landed about 1.1 s early (#569 attempt 6); without it, attempt 5 was 1.03 s late. On input
recorders the event's delay after t=0 varies by about 1 s and does not follow the track offset, so
#579 reverted it. The only reliable anchor for input parts is Strom's `start_utc_us` (rule 1,
Eyevinn/strom#1057); spec §6 "Anchor for AC 3" records the decision.

## Input recordings: one live session per recorder, input directories swept before program

OL-32 records chosen inputs to `recordings/<productionId>/<mixerInput>/`, nested under the program
directory. Three rules follow. (1) `services/live-recording-upload.ts` runs one session per
recorder (program plus one per `ProductionDoc.inputRecordings` entry), each matched to recorder
events by exact directory; `stopLiveRecordingUpload()` stops all of them and returns the program
session with the input sessions under `inputs` (by stored `mixerInput`) — pass each one to its own
directory's sweep, or that input's last part loses its event start time and `activationId`.
(2) Deactivate sweeps every `<mixerInput>` directory Strom lists (leftovers of earlier activations
too) **before** the program directory: `uploadRecordings` lists one directory non-recursively and
deletes it only when empty, so a program sweep run first would leave `recordings/<productionId>`
behind. (3) Input recorders exist only on the Live Recorder path and only beside a program
recorder (they share the `recording` snapshot); `inputRecordings` entries carry internal
`recorderBlockId` / `outputDir`, which `toProductionView()` strips — keep any new production
response on that projection. A leftover input file only knows its directory, so its
`RecordingDoc` gets `kind: 'input'` and `mixerInput` but no `sourceId` / `sourceName`.

## A `builtin.videoenc` fed from a decoded input needs Strom v0.7.2+ on a GPU Strom

On a GPU Strom, decoded SRT/EFP/WHIP inputs stay in `video/x-raw(memory:CUDAMemory)`. Strom v0.7.2
and later (Eyevinn/strom#1111, `a0e32bb`) adapt encoder input memory inside `builtin.videoenc`
itself, so feed it straight from the queue — no `capsfilter` pinning system memory (removed in
#588; it was the #569 workaround, `e-inrec-vmem-<n>-<suffix>`). On an older GPU Strom,
`autovideoconvert` hands `nvh264enc` GLMemory it never encodes, Live Recorder drops the video
track after ~20 s and ISO files are audio-only. There is no runtime version gate; ISO recording
simply requires Strom v0.7.2 or later.

## Anything that needs CouchDB at boot belongs in `connectDbAndInit()`, not in `main.ts`

The key bootstraps (`ensureGuestSigningKey`, `ensureCredentialEncryptionKey`,
`ensureRtmpCredentialKey`), the one-time migrations, reconcile and the live-upload resume all run
from `connectDbAndInit()` in `src/lib/post-connect-init.ts`. Startup, `POST /api/v1/reconnect`
and the background DB retry all call it. Before #581 this init sat inline in `main.ts`'s startup
DB-success branch. An instance whose first connect failed (a 401 on a fresh managed instance) then
recovered the DB through `/reconnect` with empty key caches, so every credential write failed
closed with a 503 until a restart. Add a new post-connect step to the helper: idempotent steps go
in `bootstrapKeys()` (run on every call), once-per-process steps go in `runOnceSteps()`. Never add
a bare `connectDb()` call anywhere else.

## A new element id on the guest page must be added to `guest-page-return-only.test.ts`'s fake DOM

The guest page (`src/routes/guest-page.ts`) looks up every element once at boot with
`document.getElementById`. Most guest-page tests (`guest-page-return-mode`, `-pip`, `-devices`)
create fake elements on demand, but `guest-page-return-only.test.ts` builds a fixed list of ids,
and an unknown id comes back `undefined`. A new element the script touches at boot (an
`addEventListener` on it, say) then throws inside the VM, and every test in that file fails with
`Cannot read properties of undefined`. Add the new id to that list (and to `hiddenAtStart` if the
HTML starts it hidden) in the same PR (hit in #583).

## Guest-page VM tests: the page now runs more than one `setInterval`

The guest page (`src/routes/guest-page.ts`) runs two independent polls while live: the
return-mode poll (`pollReturnMode`, only when the return switch is offered) and the on-air poll
(`pollOnAir`, issue #592, only on a WHIP slot). A VM test fake that keeps a single
`interval` slot (`setInterval: (fn) => { interval = fn }`) silently ends up driving whichever
poll registered last. Fakes that tick a poll must keep intervals by id and pick the one they
want by function name (`fn.name === 'pollReturnMode'`), as `guest-page-return-mode.test.ts`
and `guest-page-on-air.test.ts` do. The on-air answer (`GET …/session/status`) is the guest's own
`{ onAir }` boolean only — never widen it with other tally fields; the guest is untrusted.

## Writing a CouchDB doc twice in one request: carry the `_rev` from the first write

`nano`'s `insert` of an existing doc needs that doc's current `_rev`; a missing or stale one is a
`409 conflict`. Guest join wrote the session, then wrote it again to add `intercomLineId`,
without taking the `rev` the first `insert` returned. Every join with a talkback line would have
hit the 409 on real CouchDB, but test mocks that accept any write hid it (found in #598). When a
handler writes the same doc twice, set `_rev` from the first `insert`'s result. A mock DB that a
test relies on for a multi-write flow should enforce revisions, as
`guests-intercom.test.ts`'s sessions mock does.

## intercom-manager line routes answer with the whole production's line list

`GET` and `POST /production/:p/line` on Eyevinn/intercom-manager both return `LineResponse[]`
(every line of the production), never the created line alone, and a duplicate line name on
`POST` is a `400 { message }`. `INTERCOM_MANAGER_URL` must include `/api/v1`. Pick lines out of
the array by `name`, and test with these real shapes, not an invented `{ id, name, joinUrl }`
object (#598, `docs/specs/guest-talkback.md` §3.1).

## Proxying intercom-manager WHIP/WHEP: own fetch, own SDP parser, log-capture seam

The talkback proxy (#599) cannot reuse `intercom-manager.ts`'s `request()`: it forces JSON and
parses the body, but SDP must pass through untouched and the raw `Location`/`ETag`/`Retry-After`
headers are needed. Use `postTalkbackOffer` / `deleteTalkbackSession` there, and
`talkbackAuthorization()` for the auth headers (a headers object since #766: `direct` → WHIP key
Bearer or none; `osc` without a WHIP key → SAT Bearer via `managerBearer()`; `osc` with a WHIP key
→ WHIP key Bearer plus the SAT in the `eyevinn-intercom-manager.sat` cookie, URL-encoded
`Bearer <SAT>`). The SAT is not the connection's `credential` (that is the PAT), so `scrubKey()`
must be handed the SAT, raw and cookie-encoded, as `extra` secrets on every path that echoes
manager text or a fetch error. Never send the cookie on management calls. Never forward the
manager's `Link` header (TURN creds).
Fastify content-type parsers are scoped to the plugin that registers them, so `guests.ts` has its
own `application/sdp` parser (with the 64 KiB `bodyLimit`) next to the ones in `whip.ts` and
`returns.ts`. To assert something never reaches the logs, build the server with
`buildServer({ logStream })` and inspect the captured lines (`guests-talkback.test.ts`).

## There are two in-repo SigV4 signers — verify changes against the AWS vector

`src/lib/recording-uploader.ts` `signedS3Request()` (PUT/POST/DELETE with a body hash, object
keys) and `src/lib/storage-connection.ts` `signS3GetRequest()` (empty-body GET for any path +
query: ListObjectsV2, and the MinIO admin API `storageinfo` / `get-bucket-quota` for #613) are
separate implementations of the same algorithm. A change to canonicalisation in one does not
reach the other. `src/__tests__/storage-capacity.test.ts` pins `signS3GetRequest()` to the
AWS-documented "GET Bucket Lifecycle" vector and to admin-path vectors captured from
`curl --aws-sigv4`; run it after touching either signer. Also note madmin's `Backend.Type` is
serialised as an int (`1` FS, `2` erasure), not a string.

## intercom-manager GET routes are not API-key guarded — probe auth with a guarded no-op

In `Eyevinn/intercom-manager` the static `API_KEY` check is a per-route `preHandler:
requireApiKey` on the mutating routes only; `GET /production/:id`, `GET /production/:id/line`
etc. answer without it. So a GET cannot tell a wrong key from a right one, and
`GET /productionlist` 500s on 4.1.0 (#598). The connection test (`testIntercomConnection`,
#617) uses `PATCH /production/<30 nines>` with a schema-valid body: Fastify validates params/body
before `preHandler`, so the body must be valid for the guard to run (`401` on a wrong key), and
the handler then answers `404 { message }` without changing anything. Also: the intercom
connection is resolved per call (`resolveIntercomConnection()`), so any new intercom call site
must take/resolve a connection — never read `config.intercom*` directly — and must use
`redirect: 'manual'`.

## A bad-setting error inside `connectDb()` must be a `FatalStartupError`

`connectDb()` runs under the background retry loop in `src/lib/post-connect-init.ts`, so an error
thrown there for a bad setting (rather than an unreachable server) would be retried forever with
backoff instead of stopping startup. Validate in `config.ts` where you can; where the verdict needs
the server, throw `FatalStartupError` (`src/lib/fatal-startup-error.ts`): `startDbConnectRetry()`
does not retry it and `main.ts` exits. `COUCHDB_NAME` (OL-49, #619) is the case: it is read by
`buildCouchdbName()` but judged in `resolveDbName()` (`src/db/index.ts`), because an existing OSC
instance whose `DatabaseUrl` tail is not a valid name (e.g. `/OpenLive`) ran on `open-live` and
must keep doing so — an invalid name with a data-bearing `open-live` uses `open-live` and logs an
error; otherwise it is fatal. For a valid name: while the configured database is missing or lacks
the `open-live-database` marker doc and `open-live` holds data (anything but design docs and the
per-instance bookkeeping docs listed in `BOOKKEEPING_DOC_IDS` / `migration:*`), it keeps using
`open-live` (error-level log) and neither creates nor writes the configured one. Only the marker
claims a database — "has documents" is not enough, since the tail may name another app's DB. When it
settles on the configured database it writes the marker, so it is never pulled back to `open-live`
later. A new bookkeeping doc written on every start must be added to `BOOKKEEPING_DOC_IDS`, or a
merely-started `open-live` counts as holding data. `vitest.config.ts` sets
`COUCHDB_NAME=open-live-test`, so tests see that as `config.couchdbName`.

## There are two stop paths — the idle watchdog must share the explicit deactivate's teardown

A production is stopped either by the explicit `deactivate()` in `src/routes/productions.ts` or
by `deactivateProduction()` in `src/services/idle-watchdog.ts`. They drifted apart once already
(issue #625: the idle stop skipped `clearClipStateForProduction()`, the Open Intercom sweep and
teardown, and cleared fewer doc fields). Both now call the same exported helpers —
`teardownIntercomForProduction()` (never throws) and `writeDeactivatedDoc(..., trigger)` (the
`deactivatedDoc()` field set plus the revision-conflict guard). When you add a new piece of
per-run teardown or a new live-session `ProductionDoc` field, put it in a shared helper or in
`deactivatedDoc()` so both paths get it, and cover the idle path in
`src/__tests__/idle-deactivate-intercom-clip.test.ts`.

## Strom's `pad-caps` is keyed by GStreamer element name, and `decodebin` numbers pads by type, then by stream-id/PID

`GET /api/flows/{id}/pad-caps` (used by audio-stream discovery, issue #631) returns
`{ "<element name>": [{ "pad", "direction", "caps" }] }` for every element in the pipeline,
recursing into bins; an unnegotiated pad reports the literal caps string `"NOT NEGOTIATED"`, and
a flow that is not running is a 404, not an empty map. Block elements are named
`<blockId>:<role>`, so an SRT input's decoder is `b-input-<padIndex>-<suffix>:decodebin`. Its
`src_N` pads are numbered in exposure order (decodebin puts video before audio), so filter by
`audio/` caps and re-number from 0 — `src_1` is usually the *first* audio stream. Among audio,
N is ascending PID order, the same order `map_audio_by_pid` ranks by: decodebin2 sorts its end
pads before naming them (`gstdecodebin2.c` `sort_end_pads` — by media class, then `strcmp` of
the stream-id), and tsdemux stream-ids end in the PID as `%08x` behind a shared prefix (Strom
v0.8.3 `backend/src/blocks/builtin/mpegtssrt_input/audio_by_pid.rs:411` relies on this). So
discovered index k is what `audioStreamIndex = k` selects, whatever order the PMT lists the
streams in. Decoded caps carry `channels` but no codec or language.

## `updateProductionDoc` spreads its patch as-is — derive array edits inside `mutateProductionDoc`

`updateProductionDoc(id, patch)` re-reads `_rev` on a 409, but it spreads the SAME `patch` over the
fresh doc. A patch computed from an earlier read (a filtered `sources`, an appended
`deletionWarnings`) therefore overwrites a concurrent writer's change on retry: two overlapping
`DELETE /api/v1/sources/:id` calls left the first-deleted id in the production (#633). Use
`mutateProductionDoc(id, (fresh) => next | null)` for any read-modify-write of an array field — the
mutator runs on the freshly read doc on every attempt. Separately, source/graphic/output deletes
clean every production in `IDLE_PRODUCTION_STATUSES` (`inactive` **and** `ended`); `ended` is a
deactivated production and was missed before. At activation, an assignment whose source doc is
gone is dropped from the whole build (`liveAssignments` in `activateStromFlow`) with a
`source-missing` warning — it gets no `mixerInputMap` entry but stays in `production.sources`, so
Studio can still address it. An input with no map entry (this orphan, or an input assigned after
activation) is never sent to Strom: when a map exists, `mixerInputToStromPad` and
`storedPadToStromPad` return `null` instead of the stored index (which would be another input's
compact pad — `video_in_5` → pad 5 = the guest in `video_in_15`). CUT, TRANSITION and every TAKE
to it, including the reverse-PiP TAKE (PiP on PGM, the unmapped input on PVW), are refused with no
`/transition` call: the tally is rolled back and the command NACKed. All take paths share the
`hasNoLivePad` check in `src/ws/controller.ts`, so a new take path must use it too. SET_PVW to it is
still accepted and ACKed (tally PVW names it) but sends no preview select to Strom. SET_EFFECT sends
nothing and returns an `FX:` error, and PiP backgrounds/zone sources drop it. Only a production with no `mixerInputMap` at all still uses the stored index.

## CouchDB `find()` returns at most 25 documents unless you pass `limit`

Mango `_find` has a default `limit` of 25 and truncates without an error. `withTypeGuard`
(`src/db/index.ts`) therefore gives every `find()` and `findTrusted()` that names no limit
`DEFAULT_FIND_LIMIT` (10 000), so queries go through the collection getters (`getSourcesDb()`
and the rest), not the raw nano handle. A limit the query does name is kept, however small.

## Config files: project, never spread, and strip the passphrase from the stored form

The config export (`src/lib/config-file.ts`, OL-78a #637) builds every item as an explicit
whitelist projection of the stored doc, so new runtime or secret fields on a doc never reach a
file by default (the opposite of the `toApi()` spread hazard above). The SRT `passphrase=`
parameter is removed from the *stored* address/URL without decrypting it, so the export works
with no credential key and writes neither ciphertext nor plaintext. When adding a field to
`SourceDoc`/`OutputDoc`/… that belongs in a saved setup, add it to the item schema and
projection there and to `docs/openapi.yaml` (`Config*Item`).

## Config import plan: compare file shape to file shape

The import plan (`src/lib/config-import-plan.ts`, OL-78b #638) never compares a file item to a
stored document directly. It projects every stored document with the export's own `to*Item()`
functions and diffs the two items, so a file exported from an instance plans as all `identical`
with no per-field mapping to maintain, and `differingFields` uses file field names. Two traps:
references (`gatewayRef`, `storageRef`, `clip.storageRef`) hold ids from the exporting instance
and must be resolved (file storage ref → matched existing connection) before comparing; and zod
silently strips unknown keys, so the plan's "unknown field" warnings come from walking the raw
body alongside the schema (`unknownFields()`), not from the parse result. The secret markers
(`secretSet`, `passphraseSet`, `whipKeySet`) are not settings: apply never takes a secret, so an
item it created has them false, and diffing them would make a re-restored instance plan as
`conflict` forever. They are skipped in the diff and a missing one goes to `needsSecret`. The file
item is also normalised first (`passphrase=` stripped from SRT addresses/URLs), because the stored
side's projection is already stripped.

## Config import apply: decide every write first, then write with undo

Apply (`src/lib/config-import-apply.ts`, OL-78c #639) is all or nothing without CouchDB
transactions. `buildConfigImport()` is pure: it re-runs the plan (`analyseConfigImport()`, the same
analysis `/import/plan` returns), picks every new id up front so `refMap` is complete before
anything is written, validates each item with the same checks its create route uses (an import must
not store what the API refuses — SSRF, SRT/HTML/clip address checks), and returns a list of writes.
Only then does `executeConfigImport()` write, in order, keeping each write's `_rev`; on the first
failure it destroys what it created and writes the earlier version back over what it replaced,
newest first. Anything that can be refused (400/404/409, including `mode: "replace"` on an active
production) must be refused in the build step, never mid-write. Three traps: a replaced item keeps
a stored secret only when it is still sent to the same place (storage endpoint + access key, RTMP
destination, HTML/intercom origin) — the same rule as `PUT /intercom-connection`'s `keepSecret`; a
gateway's source identity (gateway name + input) lives in the gateway's heartbeat `inputs`, so a
restored gateway is written with its inputs, or a second apply plans its sources as `conflict`; and
SRT listener ports / relay ids go through `writeWithSrtAddress` like the routes, falling back to a
server-chosen one when the file's is taken or outside this instance's reserved ports.
`writeWithSrtAddress` stores the document and then reads the bindings again (and may undo and
retry), so it can throw *after* the insert: `perform()` tracks the write that is in the database
(`inFlight`) and the caller rolls it back with the earlier ones. A `replace` of a source or output an
active/activating production uses is refused (409) in the build step, like the PATCH guards. Tests:
the route test's in-memory CouchDB enforces `_rev`, can fail the Nth `insert`, and can fail a `find`
(`beforeFind`); keep it that way.

## TAMS gateway tokens: storage-connection key, and a stored token never follows a new origin

A TAMS gateway is a `kind: 'tams'` storage connection since OL-82 (the OL-81 `/api/v1/tams-connections`
documents are gone, #662). `src/lib/tams-connection.ts` encrypts a `static` token with the storage-connection key source
(`STORAGE_CONNECTION_KEY`, else the shared stored credential key; see the storage-connection entry
above for the `SRT_PASSPHRASE_KEY`-only gotcha). OL-81 (#645) used its own `TAMS_CONNECTION_KEY`;
OL-82 (#659) removed it. OL-81 tokens are dropped, not re-encrypted: one stored under a
`TAMS_CONNECTION_KEY` that differs from the storage key no longer decrypts, and both the `/test`
probe and activation (`resolveTamsConnection`) fail closed with "set it again" — never an empty or
garbled bearer. These rules apply to `kind: 'tams'` storage connections (`src/routes/storage-connections.ts`),
whose view and stored document are built field by field. `PATCH` keeps the stored ciphertext only while the gateway **origin** is unchanged (same rule as
the intercom connection's `keepSecret`): moving `gatewayUrl` to another host without a new
`token` drops it (`tokenSet: false`), so `/test` can never send an old token to a new host. The
`DELETE` reference check counts the `tams` outputs whose `connectionId` is the connection
(`countReferences`, explicit `limit`).

## TAMS capture state: derived on read, and `parseIntRangeEnv` is fatal

`tamsCaptureState` on the production view is derived on read (`tamsCaptureStatus` in
`src/lib/tams-capture.ts`) from the `tams` assignment's `feeds` and `tamsCaptureRun` — do not store
it. `toProductionView` strips `tamsCredentialKeys` and every `tamsCaptureRun.flows[].blockId`; a new
internal TAMS field must be stripped there too. `parseIntRangeEnv` (`src/config.ts`) throws
`FatalStartupError` for an out-of-range value (spec §9.1), so every setting parsed with it fails
startup without a retry loop. Config files no longer carry `tamsCapture`/`capture` (OL-82 ticket 5;
see "Config files carry TAMS").

## OL-81 TAMS shapes are gone: refused at the API, dropped at startup, guarded by a grep test

OL-82 ticket 4 (#662, `docs/specs/tams-storage-output.md` §3.5, §4.2) removed the OL-81 model:
`TamsConnectionDoc` / `type: 'tams-connection'`, `getTamsConnectionsDb()`, `ProductionDoc.tamsCapture`,
`ProductionSourceAssignment.capture`, and the routes `/api/v1/tams-connections*`,
`/productions/:id/tams-capture` and `/productions/:id/sources/:mixerInput/capture` (now `404`).
`POST /productions/:id/sources` checks the **raw** body for `capture` and answers `400` (zod would
strip it silently and a stale Studio would believe capture is on). Nothing is migrated:
`cleanupOl81TamsDocs` (`src/services/cleanup-ol81-tams.ts`, in `connectDbAndInit()`'s once-steps
after reconcile, before the TAMS resume) deletes `tams-connection` docs and strips `tamsCapture` /
`capture` through `mutateProductionDoc` (no write when clean) on every start, one `[cleanup:ol81]`
log line per document, `limit: 1000`, never throwing. It keeps `tamsCaptureRun` and
`tamsCredentialKeys`. It is the only module allowed to name those shapes — reading them anywhere
else fails `__tests__/ol81-removed-grep.test.ts` (comments are ignored; add a module to its
`ALLOWED` set only for a guard that *refuses* old data, e.g. the config-file old-layout check).
Delete the module, its call and the `ALLOWED` entry once the first release containing OL-82 has
run once on openlivedev.

## TAMS PAT push: secrets are scrubbed by value, and every dying flow takes its PAT key with it

The flow generator (OL-81 ticket 3, #647) pushes the instance OSC PAT to Strom per flow
(`StromClient.osc.setPat`, `src/lib/tams-credentials.ts`). Key-based log redaction cannot catch a
secret that an upstream service echoes inside an error *string*, so `StromClientError` and the
OSC token-exchange error run their text through `scrubSecrets()` (`src/lib/secret-scrub.ts`,
instance secrets registered by `config.ts` as a getter); pass a per-call secret (a decrypted static
TAMS token) as `extra`. Log `{ productionId, stromFlowId, attempt, status }` and a scrubbed message,
never a raw error object (its `cause` is uncontrolled) or a request body. The PAT key is written to
`tamsCredentialKeys` *before* the PUT; any path that deletes a flow before it goes live must call
`discardTamsKey` (DELETE on Strom, else `retireAt = now`) — `runActivationFlow` tracks the key in
`tamsCredentialKey` for its abort and failure paths. The §4.6 fallback flow is built from the same
topology minus the TAMS parts (`createFlow(false)`) and never gets a PAT. Retry/backoff in tests:
`__setTamsRetrySleepForTests`.

## TAMS capture status: events in memory, and every stop path retires the PAT key

Capture status (OL-81 ticket 4, #648) comes from Strom's `TamsSegmentRegistered` / `TamsError`
on the shared recorder-event socket (`strom-recorder-events.ts`, `onTamsEvent`), folded per
`(stromFlowId, blockId)` by `services/tams-capture-state.ts` and read through
`tamsCaptureStatus(doc, tamsRuntimeLookup)` — pass the lookup, or every flow reads
`starting`/`stalled`. The TAMS replay buffer keeps only the newest segment and error per block (one
event per segment would otherwise push `RecorderFileChanged` out of the shared 1000-event buffer).
What Strom sends when the gateway's storage refuses writes (Strom `tams/uploader.rs` @ `1654bec`):
one `TamsError` when the uploader starts failing, then segments park quietly with no further event,
so the newest event stays the error (`error`), and without it the flow reads `stalled` after
`max(3 × segmentMs, 5000)` ms — either way `degraded`, never `capturing`. Tracking starts after
`tamsCaptureRun` is persisted (with the buffered events replayed; activation holds the socket when a
`tams` output is assigned) and is resumed by `connectDbAndInit()`. Every stop path must
`stopTamsCaptureTracking()`; `deactivatedDoc()` (both stop paths) and reconcile's flow-lost reset
clear `tamsCaptureRun` and retire active keys (`retireActiveTamsKeys`, not deleted, so parked
segments drain); production delete deletes every key on Strom first (`deleteAllTamsKeys`). The
sweep (`services/tams-credential-sweep.ts`, only with `config.oscPat`) re-pushes every unexpired
key every round whether Strom lists it or not, and deletes expired ones.

## `tams` outputs: view built field by field

An `outputType: 'tams'` output (OL-82 ticket 2, #660) does not go through the spreading `toApi()`
path in `src/routes/outputs.ts`: `toTamsApi()` builds the view field by field (`tams`,
`tamsEffective`, `expectedDelayMs`, no `status`/`url`/`rtmp`), and create/patch store `tams`
through `tamsSettingsOf`/`mergeTamsSettings`, so a stray stored field never reaches a response.
PATCH builds the stored doc explicitly too (no `{ ...doc, ...patch }`). Its `connectionId` must be
a `kind: 'tams'` storage connection (`tamsTargetError`; `default` is the env S3 store and is
refused). The storage-connection delete count (`countReferences`) selects outputs by
`connectionId` only and filters `recording`/`tams` in memory, so `find()` needs no `$in`.
The flow generator skips a `tams` assignment explicitly; ticket 3 builds its TAMS blocks from the
output and the assignment's `feeds`.

## `feeds` on output assignments: source ids, pruned in the same write, one `tams` per production

Since OL-82 ticket 3 (#661) activation reads replay capture from the production's `tams` output
(settings, `connectionId` → a `kind: 'tams'` storage connection) and that assignment's `feeds`
(`{ program, sources }`); the OL-81 `tamsCapture`/`capture` fields were removed in ticket 4 (#662).
`feeds` exists only on `MULTI_FEED_OUTPUT_TYPES` (`tams`), so code that has no `OutputDoc` at hand
(the production view's `tamsCaptureState`) may treat "the assignment with `feeds`" as the `tams`
one; anything that can read the output (activation, `tams-status`, the assign route) checks
`outputType` and treats a `tams` assignment stored without `feeds` as the defaults (program on,
no sources). `feeds.sources` holds **source ids**, not pads: every write that changes which
sources are on a production's pads (`POST`/`DELETE …/sources`, `DELETE /sources/:id`) must run
its new `sources` through `withSourcesPruned()` (`src/lib/output-feeds.ts`) in the **same** doc
write, or a removed source stays ticked. The assign/PATCH routes write through
`mutateProductionDoc` (which now returns `{ doc, rev }`) and throw `AssignmentRefusal` from the
mutate callback for checks that must hold on the fresh doc. The activation guard "output already
active in another production" skips `tams` like `whep`. The OL-81 parity snapshot
(`__tests__/tams-ol81-parity.test.ts`) compares against a flow JSON recorded from the OL-81 code
(`__tests__/fixtures/tams-ol81-parity.json`); never regenerate that fixture from the new code. The one amendment so far (ADR-015 A17, 2026-12-11) removed the `b-tams-vfmt-*` blocks and their links by hand; the test header says so.

## Config files carry TAMS in `storage` and `outputs`, and refuse the OL-81 layout

Since OL-82 ticket 5 (#663, spec `tams-storage-output.md` §6) there is no `tams` section: a TAMS
gateway is a `kind: 'tams'` item in `storage` (`StorageItemSchema` is a `z.preprocess` that defaults
an absent `kind` to `s3`, wrapping a discriminated union; `unknownFields()` runs the preprocess
before walking, or an old `s3` item would report nothing), a `tams` output is in `outputs` with
`storageRef` (required) and `tams` (always written, `{}` = every default), and the production's
`tams` assignment always carries `feeds` with sources as `sourceRef`/`builtinSource`. Three rules:
storage matching is per kind (identity and the name fallback both include `kind`), so a file item
never matches, and a replace never rewrites, a connection of the other kind; `feeds.sources` are
filtered to sources on the production's pads both on export and on apply (the pruning rule), and a
file naming one that is not assigned is a 400, not a dropped entry; and a file with the OL-81
layout (top-level `tams`, `"tams"` in `sections`, `production.tamsCapture`, `capture` on a source
assignment) is refused before planning by `hasOl81Layout()` on the raw body — that check is the
one place outside the OL-81 clean-up that names those keys, so `lib/config-import-plan.ts` is on
`ol81-removed-grep.test.ts`'s `ALLOWED` list. AC7's round trip
(`__tests__/config-tams.test.ts`) builds the restored instance from the apply's writes and compares
the two exports with refs renamed through `refMap` and the secret markers cleared.

## `feeds` on an output assignment does not mean "the TAMS output", and `recorderBlockId` does not mean "something records"

Since OL-86 (#671) a `recording` assignment may carry `feeds: { program: false }`
(`ProgramFeeds`, `PROGRAM_FLAG_OUTPUT_TYPES`), so `ProductionOutputAssignment.feeds` is
`OutputFeeds | ProgramFeeds`. Code that looks for the TAMS assignment must check the output type
(`assignedTypes`, `selectTamsOutput`) or, where no output doc is at hand, the shape with
`isOutputFeeds()` (only `OutputFeeds` has `sources`), never `a.feeds !== undefined`. Read the
recording flag with `recordsProgram(assignment)` (absent = on).

With program off there is no program recorder, so `ProductionDoc.recorderBlockId` is unset while
input recorders run. Gate the `recording` snapshot, the live part upload, its resume after a
restart and the deactivate upload on `activationRecords(doc)` (program or inputs), not on
`recorderBlockId`; `recorderBlockId` is only for program-specific work (split-now, the program
live session).

## An input can own several audio channels — never assume one channel per `mixerInput`

Since multi-track audio (issue #681) a source with `audioTracks` takes one audio mixer channel per
track, consecutive and in track order. Anything that maps a `mixerInput` to a channel must take
**all** entries of `assignAudioChannels`/`loadAudioChannels` for that input (AFV_SET, audio follow),
not the first `find()`; `num_channels` counts tracks, not sources; and per-channel persisted
settings (`ch{N}_aux{M}_pre`, `audioProcessing.chN`) are only stable because activation remaps
them by `ProductionDoc.audioChannelLayout` (`audioChannelLayoutPatch`). A new channel-numbered
persisted setting must be added to `remapChannelSettings` or it will drift onto another strip
when a track is added. Extra tracks' offset blocks are named `Offset A<pad>.<p>` so the
`^Offset A(\d+)$` re-resolve in `productions.ts` keeps matching only the first track.
Runtime paths number channels from the *current* source docs, not the running flow, so a source
PATCH that changes the track list is a 409 while the source is on air (`audioTrackListChanged` in
`routes/sources.ts`). The layout remap loads sources with `loadAudioChannels(..., { strict: true })`:
only a 404 counts as a removed source; any other lookup error skips the remap for that activation.

## Strom media listings flag folders with `is_directory` — read it via `isMediaDir`

Strom's `GET /api/media` entries (`MediaFileEntry` in Strom's `types/src/api.rs`, v0.8.4) carry
`is_directory`, numeric `size` (0 for folders) and numeric `modified` (epoch seconds). Until OL-97
(#691) open-live's `MediaEntry` read `is_dir`, which Strom never sends, so every folder looked like
a file: deactivate reported `recordings/<pid>/video_in_N` as a failed download (404) and never swept
leftover input folders. Classify entries only through `isMediaDir()` in `src/lib/strom-media.ts`
(kept out of `strom.ts` because many tests replace that module wholesale), and write listing
fixtures in Strom's real wire shape.

## Deactivate's recording upload runs after the response — tests must wait for it

Since OL-96 (#690) deactivate (explicit and idle) stops Strom, snapshots the recorder files into
a `recording-upload-job` doc and returns; the upload, the `RecordingDoc` upserts, the Strom
deletes and `lastRecordingUpload` all happen afterwards in `services/recording-upload-job.ts`.
A test that asserts any of those after `POST .../deactivate` or `deactivateProduction()` must
`await waitForRecordingUploadJobs()` first, and call `resetRecordingUploadJobsForTests()` in
`afterEach`. A test that mocks `../db/index.js` should also mock `getRecordingUploadJobsDb`
(without it the job still runs, just unpersisted, and logs a warning). The ended doc no longer
carries `lastRecordingUpload` (except a `no-storage-target`/`connection-*` outcome): it is the
second production write.

Two more non-obvious points from the same change:
- Strom's `builtin.recorder` registers no stop drain, so `flows.stop` sets the pipeline to NULL
  without an EOS through `splitmuxsink` and the open part is never finalised. Deactivate
  therefore splits first and waits (≤ 2 s, `setSplitBeforeStopMaxMsForTests(0)` in tests) for the
  next part to appear before stopping. The Live Recorder finalises inside the stop.
- The #366 `_rev` guard (`isStillRecording`) cannot protect a background upload — ending the
  production always changes `_rev`. Protection is the fixed snapshot plus in-memory claims
  (`services/recording-file-claims.ts`) that the live part upload and the next snapshot skip.

## Strom WS events sent at `flows.start` need the activation hold — `MpegTsSrtAudioMap` too

Strom sends `MpegTsSrtAudioMap` (issue #591) when an SRT input's caller connects, which can be
right after `flows.start` and long before activation reaches its tracking step. It is re-sent
only on the next caller reconnect, so a missed one is gone for the whole broadcast. Activation
therefore takes the shared socket hold (`holdRecorderEvents`, `strom-recorder-events.ts`)
whenever an SRT source selects a stream k > 0, not only for recording/TAMS outputs, and the
socket's replay buffer keeps the newest map per `(flow_id, block_id)`. Every stop path that stops
TAMS tracking must also call `stopAudioMapTracking` (deactivate, idle watchdog, delete,
activation failure/abort). Runtime `stream-not-present` warnings are appended to and removed from
`activationWarnings` with `mutateProductionDoc`, guarded on `stromFlowId` + live status, so a late
event cannot bring a warning back after a stop.

## A new stop path must untrack the flow from flow-health before it stops the flow

`src/services/flow-health.ts` (issue #697) ends an `active` production with
`endedReason: 'flow-error'` when Strom reports its flow stopped (`FlowStopped`, a
non-`Playing` `FlowStateChanged`, or `running: false` on the 5 s flow-list poll), and with
`'flow-lost'` when Strom no longer has the flow. Strom
sends `FlowStopped` for **our own** stops too, and the doc stays `active` on that flow
until the stop's final write. So every stop path calls `untrackProductionFlow(id)`
before it stops or deletes the flow — the explicit deactivate (`runDeactivation`), the
idle watchdog and production delete all do. A new stop path that skips it races into a
second deactivation, recorded as `flow-error` or `flow-lost`. The explicit deactivate is additionally covered by
`isDeactivationInFlight`. The flow-health watch is also one more subscriber on the
shared Strom event socket while any production is active, so a test that asserts
`recorderEventSubscriberCount()` or leaves a production active across tests must
account for it (`__resetFlowHealthForTests()`).

## Output errors are attributed by `outputBlocks`, never by slug

A Strom `PipelineError` from an output, a recording or a TAMS capture is shown as an
`outputErrors` entry and a `degraded` output (issue #701, spec
`docs/specs/output-failure-reporting.md`, ADR-016). Attribution is an exact lookup of the error's
block id (the `source` prefix before the first `:`) in `ProductionDoc.outputBlocks`, which the flow
generator writes at activation. Never match back from the `b-out-<idSlug>-…` id: `idSlug` is only
the last 8 alphanumerics of the output id and cannot name helpers, input recorders or TAMS blocks.
So **a new block or element the generator builds for an output part must be added to
`outputBlocks`** (`addOutputBlock` in `flow-generator.ts`, `TamsFlowParts.flowIds` in
`tams-flow.ts`), or its errors are silently not shown. A shared helper maps to every part it
feeds (`mapSharedEncoders`: `Enc PGM` → recorder/RTMP/SRT, `Enc View` → WHEP outputs only).
`outputBlocks` is internal: `toProductionView` strips it, and both fields are cleared by
`deactivatedDoc`, the activation-failure reset and the activation write. REST, `PRODUCTION_STATUS`
and the WS connect snapshot all read flow-health's in-memory `outputErrorsFor()`; the doc copy is
written only when an entry is first created and is read back only by `seedActiveProductions()` after
a restart. Every `PipelineError` text (also `lastError`/`endedError`) goes through
`scrubPipelineError()` — `scrubUrlSecrets` + the production's own secret values
(`collectProductionSecrets`) + the instance secrets — before the 500-character cut, never after it.

## A contained Strom failure is a `PipelineWarning`, not a `PipelineError`

Since Eyevinn/strom#1527 (Strom `main` @ `e47e18de`, issue #704), an error from inside a branch
Strom has contained (a guarded output consumer of the mixer's `pgm_out`/`multiview_out`, a
mixer-input guard, a recorder track) is posted as `PipelineWarning` with
`contained: { block_id, part? }`, **not** as `PipelineError`. So the `PipelineError` attribution
path never sees it: flow-health's contained path must *create* the `outputErrors` entry
(`state: 'stopped'`), not only upgrade an `'error'` one. `strom-recorder-events.ts` dispatches a
`PipelineWarning` only when `contained` is present (kind `contained`); ordinary warnings are dropped
there. A contained warning never runs the fatal rules and never becomes `lastError`, so a contained
failure of the mixer's own parts (`block_id` = the mixer block, `part: "input"`) ends nothing.
`'stopped'` is sticky for the activation: a later `PipelineError` updates the entry's text and count
but never reverts it. Look up `contained.block_id`, not the `source` prefix — they agree today, but
`block_id` is the field Strom defines for this.

## WHIP ingest status: Strom's `WhipSessionEnded` does not always follow `WhipSessionStarted`

`src/services/whip-ingest-relay.ts` (issue #440) drives `liveIngest` / `SOURCE_INGEST_STATE` from
Strom's `WhipSessionStarted` / `WhipSessionEnded` (strom#1702) and the `whip_medium` cause on
`BlockHealthChanged` (strom#1586) — there is no `WhipSessionStalled`/`Resumed` event. A Strom
shutdown sends no Ended, and an upstream register-vs-ICE-cleanup race (strom#1100) can leave a
session with only a Started, so the relay never waits for the pair: a Started on an occupied
`(flow, block, slot)` drops the old session, an unseen session's Ended is routed by `endpoint_id`,
and `FlowStopped` drops the flow's sessions. New sessions are routed through flow-health's tracked
flows (`productionForStromFlow`); every stop path untracks *before* stopping the flow, so the relay
clears a production's sessions and WHIP sources on flow-health's `untracked` notification
(`onTrackedFlowChange`) and ignores that flow's late `flow_stopped` Ended / `FlowStopped` — don't
make the clear depend on those events. The reverse gap is activation: Strom serves WHIP from
PLAYING but the flow is tracked only once the production is `active`, so the relay buffers WHIP
events for an untracked flow (`RECENT_EVENT_TTL_MS`) and replays them on `tracked`. For the
shutdown case, the relay's `onConnected` (after a drop, not the first connect) drops the sessions of
flows that are untracked or that `flows.get` reports not running.

## zod: import `z` from `src/lib/zod.ts`, never from `'zod'` — the issue output is pinned to zod 3

Since #722 the repo runs zod 4, but validation messages and issue shapes are part of the API: the
REST 400 body sends `issues` (the studio shows `path` + `message`), and the WS `ERROR` frame, the
recordings list 400, the audio-processing reason and the config-import reasons forward
`issue.message`. `src/lib/zod.ts` installs a global `customError` that rewrites every zod 4 issue
into its zod 3 code, fields, key order and message (`Required`, `Invalid enum value. …`,
`invalid_union_discriminator`, …), and the server's error handler passes issues through
`toClientIssues()` (schema-supplied messages skip the error map; `unionErrors` get full paths).
A module that imports `z` from `'zod'` directly still gets the map once `src/lib/zod.ts` has loaded,
but a unit test that loads only that module does not — so always import from `src/lib/zod.ts`.
`src/__tests__/validation-error-contract.test.ts` and `zod-compat.test.ts` hold snapshots recorded
on zod 3: a diff there is a client-visible change, not a snapshot to update. Never set
`reportInput`. Other zod 4 traps: `z.record()` needs a key schema (`z.record(z.string(), X)`);
`.default()` inside `.optional()` now fills the default (write `.optional()` and default in the
handler if absent must stay `undefined`); `.passthrough()` is `z.looseObject`; `z.number()` now
rejects `±Infinity` and `.int()` rejects integers beyond `Number.MAX_SAFE_INTEGER`; and the
config-import `unknownFields` walker reads zod internals (`ZodPipe`/`ZodTransform` for a preprocess,
`_zod.propValues` for a discriminated-union option) — revisit it on the next zod major.

## A grouped channel reaches MAIN only through its groups; mute is "no path open"

Strom's mixer sends each channel to MAIN (`ch{N}_to_main`) and to each group bus
(`ch{N}_to_grp{G}`), and every group bus feeds MAIN. Closing only `to_main` (the manual mute and
AFV routing until #730) leaves a grouped channel audible in the program through the group, and
leaving `to_main` open for a grouped channel (until #733) means turning the group off does not
silence it. So "routed" (not muted / on PGM for AFV) is kept apart from `to_main`:
`to_main = routed && no group assigned` and `to_grp{G} = routed && assigned to G`, built by
`channelRoutingProps()` and written in ONE update (same ramp overrides on every key) by AUDIO_SET
mute, AFV_SET, `applyAudioFollow` and the GRP_SEND_SET debounce (which computes it from the cache
when the timer fires, plus an explicit close of the group being unassigned). GRP_SEND_SET caches
and broadcasts the operator's `enabled` unchanged. Consequences:

- **Never read `ch{N}_to_main` alone as the mute state.** A live grouped channel has it `false`.
  Derive mute with `stromChannelRouted()` / `stromMuteState()` (open if `to_main` or any
  `to_grp` is open), or use the mute registry.
- **The guest-return mirror takes `routed`**, not the new `to_main`
  (`mirrorToMainForPersistedReturns(..., new Map([[ch, routed]]))`).
- The assignment lives only in the in-memory `grpSendByProduction`, so the
  first-connect/reactivation init opens `to_main`, closes every group send (from the mixer block's
  `num_groups`) and clients get GRP_STATE_RESET — a backend restart drops the groups.

Never mute with `ch{N}_mute` for this — it also silences post-fader aux sends, PFL and meters. Any
new path that writes a channel's program routing must go through `channelRoutingProps()`
(`src/__tests__/ws-mute-group-sends.test.ts`, `src/__tests__/ws-group-only-routing.test.ts`).

## `decryptAddressPassphrase` throws on a stored passphrase it cannot decrypt

A stored SRT address may hold an `encv1:` passphrase this process cannot decrypt (another key, a
truncated bundle, or a test fixture like `encv1:AAAA`), and `decryptAddressPassphrase` then throws.
Do not call it on `doc.address` in a write path just to compare addresses: a PATCH that never
needed the old plaintext turns into a 500. Wrap the comparison and treat "cannot decrypt" as
"changed" (`storedAddressIs` in `src/routes/sources.ts`, issue #736; caught by
`src/__tests__/srt-relay-routes.test.ts`).

## Source-check flows are `source-check:<owner>:` tagged, ephemeral, and yield to activation

`POST /api/v1/sources/:id/check` (issue #738, `docs/specs/source-check.md`, ADR-019) creates a
short-lived Strom flow per check (`src/services/source-check.ts`). Rules that keep it from ever
touching a production or leaking a decoder:

- **The flow id is chosen at registration, before `flows.create`** (`SourceChecks.register`), and
  sent as the flow's `id`. The sweep deletes this instance's flows whose `properties.description`
  starts with `source-check:<deriveOwnerId()>:` and that are older than 30 s or not registered, so a
  flow whose create is still in flight is never swept. Do not let Strom assign the id.
- **Register before reading production statuses**, and `runActivationFlow` calls
  `cancelSourceChecks(sourceIds, productionId, { timeoutMs: 5000 })` after the `activating` write
  and before `activateStromFlow`. Either the check is in the registry when activation cancels it, or
  it sees `activating`. Moving either call breaks that guarantee.
- **Every awaited call's timeout is `min(stepCap, mark - now)`** against absolute marks from
  request receipt (`SOURCE_CHECK_MARKS`); never add a call without clamping it, or the 15 s ceiling
  goes. The `lastCheck` / `lastAudioStreams` writes run after the reply (`setImmediate`), never
  before it.
- **A delete that does not confirm keeps the entry registered** (the source answers
  `busy`/`checking`) until the 5 s retry or the sweep removes the flow. `DELETE` answering 204 only
  means the record is gone: Strom logs "pipeline resources may leak" on a failed stop and still
  answers 204, so a real leak is only visible in Strom's `SystemStats` (spec §2.7).
- **`lastCheck` is cleared wherever `lastAudioStreams` is** (PATCH of address/streamType), and also
  on an `available` live read and when a production with the source reaches `active`. A new path
  that changes a source's feed must clear both.
- Check flows are `ephemeral: true` and never tagged `prod:`, so reconcile and flow-health ignore
  them. Tests: `src/__tests__/source-check*.test.ts`.

## A route test's `ws/controller.js` mock must export everything `runActivationFlow` calls

`runActivationFlow` (`src/routes/productions.ts`) ends with `reinitConnectedControllers`. A test
that mocks `../ws/controller.js` without that export throws there, and the catch block resets the
production to `inactive` after it was written `active`. An assertion made earlier (a broadcast, a
field in one insert) still passes, so the failure path stays hidden. Anything checked after the
loop's last step (the multiview grid read, OL-121, `src/__tests__/activation.test.ts`) needs
`reinitConnectedControllers: vi.fn().mockResolvedValue(undefined)` in the mock, plus a store-backed
`get` so conditional writes see the doc as written.
