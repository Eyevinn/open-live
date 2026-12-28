import type { FastifyPluginAsync } from 'fastify';
import { randomUUID } from 'crypto';
import { z } from '../lib/zod.js';
import { getSourcesDb, getGatewaysDb, getDb, getStorageConnectionsDb } from '../db/index.js';
import { type SourceDoc, type ProductionDoc, type HtmlSourceAuth, storageKind } from '../db/types.js';
import { isDocNotFoundError } from '../lib/db-errors.js';
import { DEFAULT_CONNECTION_ID } from '../lib/storage-connection.js';
import { mutateProductionDoc, IDLE_PRODUCTION_STATUSES } from './productions.js';
import { withSourcesPruned } from '../lib/output-feeds.js';
import { graphicUrl, srtUrl } from '../lib/url-validation.js';
import { audioTracksError, sourceAudioTracks } from '../lib/audio-channels.js';
import { deserializeClipReference } from '../lib/clip-reference.js';
import { encryptAddressPassphrase, decryptAddressPassphrase } from '../lib/srt-passphrase-crypto.js';
import { encryptHtmlAuthValue } from '../lib/html-auth-crypto.js';
import { srtWriteErrorBody, writeWithSrtAddress } from '../services/srt-address-write.js';
import { getWhipIngestState } from '../services/whip-ingest-state.js';
import { srtCapabilitiesFor } from '../services/strom-capabilities.js';
import { resolveSrtConnect, type SrtStromInfo } from '../lib/srt-connect.js';
import { config } from '../config.js';
import { StromClient } from '../lib/strom.js';
import { getStromToken } from '../lib/strom-token.js';
import { discoverAudioStreams } from '../services/audio-stream-discovery.js';
import { saveAudioStreams } from '../services/saved-audio-streams.js';
import { sourceChecks, persistCheckResult, clearLastCheck, type SourceCheckDeps } from '../services/source-check.js';
import { getStromCapabilities } from '../services/strom-capabilities.js';
import { deriveOwnerId } from '../services/port-reservation.js';
import { isClipPlaying } from '../services/clip-state.service.js';

/**
 * Token-header name allowlist for a Design-B auth header (issue #314,
 * `docs/specs/authenticated-html-sources.md` §API Design / Error codes). RFC
 * 7230 token chars only, bounded length — rejects header injection (CR/LF,
 * spaces) and absurdly long names. The credential VALUE is bounded separately.
 */
const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/;
/** Upper bound on a stored header credential value (spec: "over length" → 400). */
const HEADER_VALUE_MAX = 8192;

/**
 * Zod schema for the API-facing `auth` object accepted on create/patch of an
 * HTML source. `header.value` is write-only (accepted here, never echoed);
 * `header.valueSet` and `profile.*` are server-managed and rejected on input so
 * a client cannot spoof "a value is stored" or forge a profile status.
 */
const HtmlSourceAuthInput = z.object({
  mode: z.enum(['header', 'profile']),
  header: z
    .object({
      name: z.string().regex(HEADER_NAME_RE, 'Invalid header name'),
      // write-only: accepted, encrypted, never returned. Empty string clears it.
      value: z.string().max(HEADER_VALUE_MAX).optional(),
    })
    .strict()
    .optional(),
  // profile is server-issued; a client may not set profileId/status/timestamps.
  profile: z
    .object({})
    .strict()
    .optional(),
}).strict();

/**
 * Cross-field validation for a source's `address` given its effective
 * `streamType`. Adds a zod issue on `['address']` on failure. Shared by the
 * create and patch schemas so all stream types (including `clip`) validate
 * identically.
 *
 * `clip` sources store a serialized `ClipReference` (JSON) in `address`; it is
 * deserialized, shape-validated and semantically validated here (url → SSRF
 * checks, s3 → bucket/key, tams → 501/not-implemented) — no persisted schema
 * change (issue #275, spec: clip-story-playback.md §"Migration").
 */
function validateSourceAddress(
  streamType: string,
  address: string,
  ctx: z.RefinementCtx,
): void {
  if (streamType === 'html') {
    // html sources use a browser URL — validate for SSRF (file://, javascript:, private IPs, etc.)
    try {
      graphicUrl(address);
    } catch (err) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['address'], message: err instanceof Error ? err.message : 'Invalid HTML source URL' });
    }
  } else if (streamType === 'srt' || streamType === 'efp') {
    // SRT/EFP sources: must be a valid srt:// URI pointing to a non-private host
    try {
      srtUrl(address, { newValue: true });
    } catch (err) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['address'], message: err instanceof Error ? err.message : 'Invalid SRT source address' });
    }
  } else if (streamType === 'clip') {
    // clip sources carry a serialized typed ClipReference (url/s3/tams) as JSON.
    try {
      deserializeClipReference(address);
    } catch (err) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['address'], message: err instanceof Error ? err.message : 'Invalid clip reference' });
    }
  }
}

/**
 * Cross-field validation for an `auth` object on a source. Adds a zod issue on
 * `['auth']` on failure. Enforces (spec §Error codes):
 *  - `auth` only on an `html` source;
 *  - mode/shape consistency (`header` mode carries a `header`, not a `profile`,
 *    and vice-versa).
 * Header-name/value length are already enforced by {@link HtmlSourceAuthInput}.
 */
function validateSourceAuth(
  streamType: string,
  auth: z.infer<typeof HtmlSourceAuthInput> | undefined,
  ctx: z.RefinementCtx,
): void {
  if (auth === undefined) return;
  if (streamType !== 'html') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['auth'], message: 'auth is only valid on an html source' });
    return;
  }
  if (auth.mode === 'header') {
    if (auth.profile !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['auth'], message: 'header-mode auth must not carry a profile' });
    }
    if (auth.header === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['auth'], message: 'header-mode auth requires a header' });
    }
  } else if (auth.mode === 'profile') {
    if (auth.header !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['auth'], message: 'profile-mode auth must not carry a header' });
    }
  }
}

const SourceInput = z.object({
  name: z.string().min(1).max(256),
  address: z.string(),
  streamType: z.enum(['srt', 'efp', 'whip', 'html', 'clip']),
  status: z.enum(['active', 'inactive']).default('inactive'),
  liveCamera: z.boolean().optional(),
  latency: z.number().int().min(20).max(8000).optional(),
  // Optional 0-based audio elementary-stream index (ADR-006 Decision 1). SRT/EFP only
  // (enforced in the route handler); absent => 0. Non-live property: no 409 guard.
  audioStreamIndex: z.number().int().min(0).optional(),
  // Multi-track audio (issue #681): the 0-based audio streams this source
  // brings into the mixer, one channel each, plus optional per-track labels.
  // Checked in the route handler (audioTracksError). Writing audioTracks also
  // sets audioStreamIndex = audioTracks[0]; both in one request is a 400.
  audioTracks: z.array(z.number().int().min(0)).optional(),
  audioTrackLabels: z.array(z.string()).optional(),
  // Optional id of the Gateway that registered this source (OL-5, spec
  // studio-gateways.md). Absent for manually-created sources; when present it
  // must name an existing gateway (validated in the route handler).
  gatewayId: z.string().optional(),
  // Authenticated-HTML-source auth material (issue #314). Only valid for html.
  auth: HtmlSourceAuthInput.optional(),
}).superRefine((data, ctx) => {
  validateSourceAddress(data.streamType, data.address, ctx);
  validateSourceAuth(data.streamType, data.auth, ctx);
});

const SourcePatch = z.object({
  name: z.string().min(1).max(256).optional(),
  address: z.string().optional(),
  streamType: z.enum(['srt', 'efp', 'whip', 'html', 'clip']).optional(),
  status: z.enum(['active', 'inactive']).optional(),
  liveCamera: z.boolean().optional(),
  latency: z.number().int().min(20).max(8000).optional(),
  // Optional 0-based audio elementary-stream index (ADR-006 Decision 1). SRT/EFP only
  // (enforced in the route handler); absent => 0. Non-live property: no 409 guard.
  audioStreamIndex: z.number().int().min(0).optional(),
  // Multi-track audio (issue #681), as on create. Writing audioStreamIndex
  // alone clears audioTracks/audioTrackLabels; writing audioTracks without
  // audioTrackLabels clears the labels.
  audioTracks: z.array(z.number().int().min(0)).optional(),
  audioTrackLabels: z.array(z.string()).optional(),
  // A gateway can re-tag or clear a source's gateway link. `null` clears the
  // link (unlinks the source); a string re-links it to an (existing) gateway.
  gatewayId: z.string().nullable().optional(),
  // Set/replace/clear auth on an HTML source. `null` clears it entirely.
  auth: HtmlSourceAuthInput.nullable().optional(),
}).superRefine((data, ctx) => {
  // Cross-field validation only applies when both address and streamType are present in
  // the same patch body. The combined-with-existing-document case is validated procedurally
  // in the route handler, which has access to the stored source document.
  if (data.address === undefined || data.streamType === undefined) {
    return;
  }
  validateSourceAddress(data.streamType, data.address, ctx);
});

/** Masks passphrase values in SRT URIs so credentials are never returned to clients. */
function maskSrtPassphrase(address: string): string {
  return address.replace(/([?&]passphrase=)[^&]*/gi, '$1***');
}

/**
 * Confirms `gatewayId` names an existing gateway. A typo would otherwise create
 * an unreachable link (the forget-gateway cascade would never find the source),
 * so an unknown id is rejected with 400. Looks the gateway up the same way the
 * gateways route does (`getGatewaysDb().get`, `src/routes/gateways.ts`).
 * Returns true when the gateway exists, false on a 404, and rethrows other DB
 * errors so they surface as a 503 like elsewhere in this module.
 */
/**
 * Translate the validated API `auth` input into the stored representation:
 *  - header mode → store `auth.header.name` and, when a value is supplied,
 *    encrypt it onto `authHeaderValueEnc` (bound to `sourceId` via GCM AAD). An
 *    empty-string value clears the stored secret. When `value` is omitted the
 *    existing ciphertext (`prevEnc`) is preserved so a header-name-only patch
 *    does not wipe the credential.
 *  - profile mode → server-issue a `profileId` and start `status:
 *    'unprovisioned'`, preserving an existing profile when one is present.
 * Returns the stored `auth` object and the (possibly updated) ciphertext.
 * Never logs the plaintext.
 */
function buildStoredAuth(
  input: z.infer<typeof HtmlSourceAuthInput>,
  sourceId: string,
  prev: { auth?: HtmlSourceAuth; enc?: string },
): { auth: HtmlSourceAuth; enc: string | undefined } {
  if (input.mode === 'header') {
    let enc = prev.enc;
    if (input.header?.value !== undefined) {
      enc = input.header.value === '' ? undefined : encryptHtmlAuthValue(input.header.value, sourceId);
    }
    return { auth: { mode: 'header', header: { name: input.header!.name } }, enc };
  }
  // profile mode: preserve an existing profile, else issue a fresh one.
  const existing = prev.auth?.mode === 'profile' ? prev.auth.profile : undefined;
  const profile = existing ?? { profileId: `hprof-${randomUUID()}`, status: 'unprovisioned' as const };
  // switching to profile mode drops any header ciphertext.
  return { auth: { mode: 'profile', profile }, enc: undefined };
}

/**
 * True when the source is assigned to an active/activating production. Mutating
 * a source's auth material while it is on air is refused with 409 (spec §Error
 * codes; ADR-003 Decision 4 — the guard covers rotate/clear, not just PATCH).
 * Uses the same `findTrusted` `$elemMatch` selector as the delete guard (#257).
 */
async function isSourceInActiveProduction(sourceId: string): Promise<string | null> {
  const active = await getDb().findTrusted({
    selector: { type: 'production', status: { $in: ['active', 'activating'] }, 'sources': { $elemMatch: { sourceId } } },
    fields: ['_id', 'name'],
    limit: 1,
  });
  if (active.docs.length === 0) return null;
  return (active.docs[0] as unknown as Pick<ProductionDoc, 'name'>).name;
}

/**
 * Whether a patch changes the audio track list a source brings into a
 * production (issue #681): the resolved track indexes differ and the source
 * sets `audioTracks` before or after. A legacy single-stream source changing
 * only `audioStreamIndex` is not a track-list change (one channel either way).
 */
function audioTrackListChanged(before: SourceDoc, after: SourceDoc): boolean {
  if (before.audioTracks === undefined && after.audioTracks === undefined) return false;
  const a = sourceAudioTracks(before).tracks.map((t) => t.track);
  const b = sourceAudioTracks(after).tracks.map((t) => t.track);
  return a.length !== b.length || a.some((t, i) => t !== b[i]);
}

/**
 * Why a clip address's storage connection cannot back a clip, or null (OL-82
 * spec §3.1 picker table). Only an `s3` reference with a `connectionId` that
 * RESOLVES is checked: an unknown id stays a Cue-time error, as before
 * (`clip-reference.ts`); a resolving `tams` connection is refused. An invalid
 * address is left to the address validation.
 */
async function clipConnectionKindError(address: string): Promise<string | null> {
  let connectionId: string | undefined;
  try {
    const ref = deserializeClipReference(address);
    if (ref.type === 's3') connectionId = ref.connectionId;
  } catch {
    return null;
  }
  if (!connectionId || connectionId === DEFAULT_CONNECTION_ID) return null;
  let kind: string;
  try {
    kind = storageKind(await getStorageConnectionsDb().get(connectionId));
  } catch (err) {
    if (isDocNotFoundError(err)) return null;
    throw err;
  }
  return kind === 's3' ? null : `Storage connection ${connectionId} is a tams connection; a clip needs an s3 connection`;
}

/**
 * Name of an active production in which the clip source is currently `playing`
 * in some slot (per the in-memory clip-state registry, which tracks the loaded
 * source id as `clipId`), or null. Editing a clip source's address is allowed
 * while it is merely assigned/cued (takes effect at the next Cue) but not while
 * it is on air.
 */
async function clipSourcePlayingIn(sourceId: string): Promise<string | null> {
  // A clip may be cued into ANY slot of an active production, not only the one
  // it is assigned to, so scan every active production's tracked clip states.
  const active = await getDb().findTrusted({
    selector: { type: 'production', status: { $in: ['active', 'activating'] } },
    fields: ['_id', 'name'],
  });
  for (const p of active.docs as unknown as Array<Pick<ProductionDoc, '_id' | 'name'>>) {
    if (isClipPlaying(p._id, sourceId)) return p.name;
  }
  return null;
}

/**
 * Name of an active production that has the clip source cued, or playing, in any
 * slot, or null. A cue lasts until Stop or completion and survives a restart; the
 * registry covers a clip replayed after completion, which has no persisted cue.
 * Only its `playing` state counts, as a stopped player can still report `paused`.
 * A cue also outlives a deactivate, so in an `active` production one whose slot
 * has no clip player any more is ignored. An `activating` production may not have
 * stored its players yet, so every cue counts.
 */
async function clipSourceLoadedIn(sourceId: string): Promise<string | null> {
  const running = await getDb().findTrusted({
    selector: { type: 'production', status: { $in: ['active', 'activating'] } },
    fields: ['_id', 'name', 'status', 'clipCues', 'clipPlayerBlockIds'],
  });
  for (const p of running.docs as unknown as Array<Pick<ProductionDoc, '_id' | 'name' | 'status' | 'clipCues' | 'clipPlayerBlockIds'>>) {
    const cued = Object.entries(p.clipCues ?? {}).some(([mixerInput, cue]) =>
      cue.clipId === sourceId && (p.status === 'activating' || p.clipPlayerBlockIds?.[mixerInput] !== undefined));
    if (cued || isClipPlaying(p._id, sourceId)) return p.name;
  }
  return null;
}

async function gatewayExists(gatewayId: string): Promise<boolean> {
  try {
    await getGatewaysDb().get(gatewayId);
    return true;
  } catch (err: unknown) {
    if (err && typeof err === 'object' && 'statusCode' in err && (err as { statusCode: number }).statusCode === 404) {
      return false;
    }
    throw err;
  }
}

/**
 * Whether a stored address (passphrase possibly encrypted) is the plaintext
 * address `plain`. A stored passphrase that cannot be decrypted counts as
 * different, so the caller errs on the side of "changed".
 */
function storedAddressIs(stored: string, plain: string): boolean {
  try {
    return decryptAddressPassphrase(stored) === plain;
  } catch {
    return false;
  }
}

function toApi(doc: SourceDoc, strom?: SrtStromInfo) {
  // Strip internal-only fields: `_rev`/`type` (CouchDB bookkeeping) and
  // `authHeaderValueEnc` (the encrypted header credential — NEVER returned).
  // `lastAudioStreams` (issue #736) is only given by GET .../audio-streams.
  // `lastCheck` (issue #738) is kept: read-only, it carries no secret.
  const { _id, _rev, type, authHeaderValueEnc, auth, lastAudioStreams: _saved, ...rest } = doc;
  const api: Record<string, unknown> = {
    id: _id,
    ...rest,
    // Passphrases are stored encrypted (encv1:...); decrypt before masking so the
    // mask matches on the "passphrase=" param regardless of storage form. Legacy
    // plaintext passphrases pass through decryption unchanged.
    address: maskSrtPassphrase(decryptAddressPassphrase(rest.address)),
  };
  // Read-only, derived dial-in address for SRT/EFP sources, the same shape as
  // on SRT outputs (lib/srt-connect.ts): where the outside party sends to.
  // For a relay address (`srt+relay://<id>[@<relay>]`) that is that relay's public
  // address with `streamid=<id>`; never carries the passphrase.
  if ((doc.streamType === 'srt' || doc.streamType === 'efp') && rest.address) {
    const connect = resolveSrtConnect(decryptAddressPassphrase(rest.address), {
      stromUrl: config.stromUrl,
      srtPublicHost: config.srtPublicHost,
      strom,
    });
    if (connect) api['connect'] = connect;
  }
  if (auth !== undefined) {
    // Echo the masked auth: `header.valueSet` reflects whether a credential is
    // stored; the value itself is write-only and never included (issue #314).
    api['auth'] = maskAuth(auth, authHeaderValueEnc);
  }
  // Read-only, separate from the client-writable `status` field: the observed
  // WHIP live-ingest state (issues #439, #440): connected | stalled |
  // disconnected. Present only once a state has been observed for this source;
  // absent otherwise. Driven by Strom's WHIP session events
  // (`src/services/whip-ingest-relay.ts`) and the WHIP proxy fast-path
  // (`src/routes/whip.ts`), held in process memory (resets on restart). Clients
  // may read it but CANNOT set it — a client-supplied `liveIngest` on
  // create/patch is ignored (not in the input schemas), so this never
  // overwrites `status`.
  const liveIngest = getWhipIngestState(_id);
  if (liveIngest) {
    api['liveIngest'] = { state: liveIngest.state, changedAt: liveIngest.changedAt };
  }
  return api;
}

/**
 * Build the API-facing `auth` object from the stored form. The stored
 * `HtmlSourceAuth` never holds the plaintext credential — the ciphertext lives
 * on the separate `authHeaderValueEnc` field — so masking here just sets
 * `header.valueSet` from the presence of that ciphertext. Profile material is
 * echoed as-is (it holds no secret in v1). Never returns any secret material.
 */
function maskAuth(auth: HtmlSourceAuth, authHeaderValueEnc: string | undefined): HtmlSourceAuth {
  if (auth.mode === 'header') {
    return {
      mode: 'header',
      header: {
        name: auth.header?.name ?? '',
        valueSet: Boolean(authHeaderValueEnc),
      },
    };
  }
  // profile mode: echo the server-managed profile (no secret in v1).
  return { mode: 'profile', ...(auth.profile ? { profile: auth.profile } : {}) };
}

/** The Strom/CouchDB wiring of a source check (`services/source-check.ts`). */
function sourceCheckDeps(log: SourceCheckDeps['log']): SourceCheckDeps {
  return {
    strom: async () => {
      const token = await getStromToken(config.stromToken).catch(() => undefined);
      return new StromClient({ baseUrl: config.stromUrl, token: token ?? undefined });
    },
    getSource: (id) => getSourcesDb().get(id),
    // findTrusted: operators are literals; no request value in the selector (#257).
    // limit: CouchDB find() returns 25 docs by default.
    findLiveProductions: async () => (await getDb().findTrusted({
      selector: { type: 'production', status: { $in: ['active', 'activating'] } },
      fields: ['_id', 'sources'],
      limit: 1000,
    })).docs as unknown as Array<Pick<ProductionDoc, '_id' | 'sources'>>,
    getSources: async (ids) => {
      const docs: Array<SourceDoc | null> = await Promise.all(ids.map((id) => getSourcesDb().get(id).catch((err: unknown) => {
        if (isDocNotFoundError(err)) return null;
        throw err;
      })));
      return docs.filter((d): d is SourceDoc => d !== null);
    },
    capabilities: () => getStromCapabilities(),
    ownerId: deriveOwnerId(config),
    stromUrl: config.stromUrl,
    srtPublicHost: config.srtPublicHost,
    windowMs: config.sourceCheckTimeoutMs,
    maxConcurrent: config.sourceCheckMaxConcurrent,
    log,
  };
}

const sourcesRoutes: FastifyPluginAsync = async (fastify) => {
  // List all sources
  fastify.get<{ Querystring: { streamType?: string } }>('/api/v1/sources', async (req, reply) => {
    const db = getSourcesDb();
    // Optional ?streamType= filter (e.g. `clip` so a UI can list available clips).
    const streamTypeParsed = z.enum(['srt', 'efp', 'whip', 'html', 'clip']).optional().safeParse(req.query?.streamType);
    if (!streamTypeParsed.success) {
      return reply.status(400).send({ error: 'Invalid streamType filter', statusCode: 400 });
    }
    let result: Awaited<ReturnType<typeof db.find>>;
    try {
      result = await db.find({
        selector: { type: 'source', ...(streamTypeParsed.data ? { streamType: streamTypeParsed.data } : {}) },
      });
    } catch (err) {
      fastify.log.warn({ err }, 'GET /api/v1/sources — DB query failed');
      return reply.status(503).send({ error: 'Database unavailable' });
    }
    const docs = Array.isArray(result?.docs) ? result.docs : [];
    const strom = await srtCapabilitiesFor(docs.map((d) => d.address));
    return reply.send(docs.map((doc) => toApi(doc, strom)));
  });

  // Create a source
  fastify.post('/api/v1/sources', async (req, reply) => {
    const body = SourceInput.parse(req.body);
    // A provided gatewayId must name an existing gateway — reject a typo so the
    // source is never linked to a gateway that can never reach it (spec
    // studio-gateways.md, forget-cascade selector `{ type: 'source', gatewayId }`).
    if (body.gatewayId !== undefined && !(await gatewayExists(body.gatewayId))) {
      return reply.status(400).send({ error: `Gateway "${body.gatewayId}" not found`, statusCode: 400 });
    }
    const isSrt = body.streamType === 'srt' || body.streamType === 'efp';
    if (body.audioStreamIndex !== undefined && !isSrt) {
      return reply.status(400).send({ error: 'audioStreamIndex is only valid for srt/efp sources', statusCode: 400 });
    }
    if (body.audioStreamIndex !== undefined && body.audioTracks !== undefined) {
      return reply.status(400).send({ error: 'Send either audioStreamIndex or audioTracks, not both', statusCode: 400 });
    }
    const tracksError = audioTracksError(body.streamType, body.audioTracks, body.audioTrackLabels);
    if (tracksError) return reply.status(400).send({ error: tracksError, statusCode: 400 });
    if (body.streamType === 'clip') {
      const kindError = await clipConnectionKindError(body.address);
      if (kindError) return reply.status(400).send({ error: kindError, statusCode: 400 });
    }
    const id = `src-${randomUUID()}`;
    const buildDoc = (address: string): SourceDoc => {
      const now = new Date().toISOString();
      // Translate any auth material into its stored form (header value encrypted
      // at rest, bound to the source id via GCM AAD; profile server-issued).
      const stored = body.auth !== undefined ? buildStoredAuth(body.auth, id, {}) : undefined;
      return {
        _id: id,
        type: 'source',
        name: body.name,
        // Encrypt any embedded SRT passphrase before it touches CouchDB (issue #160).
        address: encryptAddressPassphrase(address),
        streamType: body.streamType,
        status: body.status,
        liveCamera: body.liveCamera,
        latency: body.latency,
        ...(body.audioStreamIndex !== undefined ? { audioStreamIndex: body.audioStreamIndex } : {}),
        ...(body.audioTracks !== undefined ? { audioStreamIndex: body.audioTracks[0], audioTracks: body.audioTracks } : {}),
        ...(body.audioTrackLabels !== undefined ? { audioTrackLabels: body.audioTrackLabels } : {}),
        // Only persist gatewayId when supplied — existing clients omit it and
        // the field stays absent, keeping the doc backward-compatible.
        ...(body.gatewayId !== undefined ? { gatewayId: body.gatewayId } : {}),
        ...(stored ? { auth: stored.auth } : {}),
        ...(stored?.enc ? { authHeaderValueEnc: stored.enc } : {}),
        createdAt: now,
        updatedAt: now,
      };
    };
    if (!isSrt) {
      const doc = buildDoc(body.address);
      await getSourcesDb().insert(doc);
      return reply.status(201).send(toApi(doc));
    }
    // An SRT source may hold something on the shared Strom: a listener port
    // (inside this instance's lease, `srt://:0` assigns the lowest free one) or
    // a relay id (`srt+relay://auto` generates one, stored once and kept from
    // then on). Neither may be held by another source or output.
    const result = await writeWithSrtAddress({
      address: body.address,
      self: { kind: 'source', id },
      log: fastify.log,
      write: async (address) => {
        const doc = buildDoc(address);
        const written = await getSourcesDb().insert(doc);
        return { value: doc, undo: async () => { await getSourcesDb().destroy(id, written.rev); } };
      },
    });
    if (!result.ok) return reply.status(result.statusCode).send(srtWriteErrorBody(result));
    return reply.status(201).send(toApi(result.value, await srtCapabilitiesFor([result.value.address])));
  });

  // Get a source
  fastify.get<{ Params: { id: string } }>('/api/v1/sources/:id', async (req, reply) => {
    try {
      const doc = await getSourcesDb().get(req.params.id);
      return reply.send(toApi(doc, await srtCapabilitiesFor([doc.address])));
    } catch {
      return reply.status(404).send({ error: 'Source not found', statusCode: 404 });
    }
  });

  // Update a source
  fastify.patch<{ Params: { id: string } }>('/api/v1/sources/:id', async (req, reply) => {
    const body = SourcePatch.parse(req.body);
    // A non-null gatewayId in the patch must name an existing gateway (same
    // guard as create). `null` clears the link and needs no lookup.
    if (typeof body.gatewayId === 'string' && !(await gatewayExists(body.gatewayId))) {
      return reply.status(400).send({ error: `Gateway "${body.gatewayId}" not found`, statusCode: 400 });
    }
    try {
      const doc = await getSourcesDb().get(req.params.id);
      // Determine effective streamType and address after the patch. Validate
      // against the plaintext form — a new body.address is already plaintext,
      // while the stored doc.address may hold an encrypted passphrase.
      const effectiveStreamType = body.streamType ?? doc.streamType;
      const effectiveAddress = body.address ?? decryptAddressPassphrase(doc.address);
      if (body.audioStreamIndex !== undefined && effectiveStreamType !== 'srt' && effectiveStreamType !== 'efp') {
        return reply.status(400).send({ error: 'audioStreamIndex is only valid for srt/efp sources', statusCode: 400 });
      }
      // Multi-track audio (issue #681, decision 3), checked on the effective
      // track list: the sent one, else the stored one (labels-only patch).
      if (body.audioStreamIndex !== undefined && (body.audioTracks !== undefined || body.audioTrackLabels !== undefined)) {
        return reply.status(400).send({ error: 'Send either audioStreamIndex or audioTracks, not both', statusCode: 400 });
      }
      if (body.audioTracks !== undefined || body.audioTrackLabels !== undefined) {
        const tracksError = audioTracksError(effectiveStreamType, body.audioTracks ?? doc.audioTracks, body.audioTrackLabels);
        if (tracksError) return reply.status(400).send({ error: tracksError, statusCode: 400 });
      } else if (body.streamType !== undefined && body.audioStreamIndex === undefined && (doc.audioTracks?.length ?? 0) > 1 && effectiveStreamType !== 'srt') {
        return reply.status(400).send({ error: 'Only srt sources can carry more than one audio track; set audioStreamIndex to keep one', statusCode: 400 });
      }
      if (effectiveAddress) {
        try {
          if (effectiveStreamType === 'html') {
            graphicUrl(effectiveAddress);
          } else if (effectiveStreamType === 'srt' || effectiveStreamType === 'efp') {
            // A sent address is checked as GStreamer reads it; the stored one
            // (a patch without an address) only by the older, lenient rules.
            srtUrl(effectiveAddress, { newValue: body.address !== undefined });
          } else if (effectiveStreamType === 'clip') {
            // clip sources carry a serialized typed ClipReference (JSON) in address.
            deserializeClipReference(effectiveAddress);
          }
        } catch (err) {
          return reply.status(400).send({ error: err instanceof Error ? err.message : 'Invalid source address' });
        }
      }
      if (effectiveStreamType === 'clip' && effectiveAddress && (body.address !== undefined || body.streamType !== undefined)) {
        const kindError = await clipConnectionKindError(effectiveAddress);
        if (kindError) return reply.status(400).send({ error: kindError, statusCode: 400 });
      }
      // An SRT address that holds something on the shared Strom (listener port,
      // relay id) is resolved and checked whenever the address or the stream
      // type changes, against the EFFECTIVE address: a patch that only turns a
      // whip source into srt must not store `srt+relay://auto` literally or an id
      // another document holds. A rename is not checked, so it never fails
      // because an older source predates the lease. `:0` / `auto` keep what the
      // source already holds.
      const storedSrt = doc.streamType === 'srt' || doc.streamType === 'efp';
      const resolveSrt =
        !!effectiveAddress &&
        (body.address !== undefined || body.streamType !== undefined) &&
        (effectiveStreamType === 'srt' || effectiveStreamType === 'efp');
      // Auth material (issue #314): validated procedurally here because the
      // schema-level cross-check only fires when both address+streamType are in
      // the body. `auth` is only valid on an html source, and mode/shape must be
      // consistent (spec §Error codes → 400).
      if (body.auth !== undefined && body.auth !== null) {
        if (effectiveStreamType !== 'html') {
          return reply.status(400).send({ error: 'auth is only valid on an html source', statusCode: 400 });
        }
        if (body.auth.mode === 'header' && body.auth.header === undefined) {
          return reply.status(400).send({ error: 'header-mode auth requires a header', statusCode: 400 });
        }
        if (body.auth.mode === 'header' && body.auth.profile !== undefined) {
          return reply.status(400).send({ error: 'header-mode auth must not carry a profile', statusCode: 400 });
        }
        if (body.auth.mode === 'profile' && body.auth.header !== undefined) {
          return reply.status(400).send({ error: 'profile-mode auth must not carry a header', statusCode: 400 });
        }
      }
      // A source on air must not have its auth material mutated (spec §Error
      // codes → 409; ADR-003 Decision 4). Only guard when the patch actually
      // touches auth, so unrelated patches (rename) still work during a show.
      if (body.auth !== undefined) {
        const activeName = await isSourceInActiveProduction(doc._id);
        if (activeName !== null) {
          return reply.status(409).send({ error: `Source auth cannot be changed while in use by active production "${activeName}"`, statusCode: 409 });
        }
      }
      // A clip source may be re-addressed while assigned/cued in an active
      // production (the change takes effect at the next Cue), but not while it
      // is currently playing in a slot.
      if (doc.streamType === 'clip' && body.address !== undefined) {
        const playingIn = await clipSourcePlayingIn(doc._id);
        if (playingIn !== null) {
          return reply.status(409).send({ error: `Clip source is playing in active production "${playingIn}"; stop it before changing its address`, statusCode: 409 });
        }
      }
      // Encrypt the passphrase in an updated address before persisting. When the
      // patch leaves the address untouched, keep the already-stored value as-is.
      const addressPatch = body.address !== undefined
        ? { address: encryptAddressPassphrase(body.address) }
        : {};
      // gatewayId is handled explicitly: a string re-links, `null` clears the
      // link (the field is removed so `findTrusted({ gatewayId })` no longer
      // matches), and an absent value leaves the stored link untouched. Strip
      // it from the spread so a raw `null` never lands in the persisted doc.
      // `auth` is likewise stripped: it needs stored-form translation (encrypt
      // header value onto `authHeaderValueEnc`) and must never land as-is.
      const { gatewayId: patchGatewayId, auth: patchAuth, ...bodyRest } = body;
      const updated: SourceDoc = { ...doc, ...bodyRest, ...addressPatch, updatedAt: new Date().toISOString() };
      if (body.audioTracks !== undefined) {
        updated.audioStreamIndex = body.audioTracks[0];
        if (body.audioTrackLabels === undefined) delete updated.audioTrackLabels;
      } else if (body.audioStreamIndex !== undefined) {
        // A single stream again: the track list and its labels no longer apply.
        delete updated.audioTracks;
        delete updated.audioTrackLabels;
      }
      if (updated.streamType !== 'srt' && updated.streamType !== 'efp') {
        // Only srt/efp sources select audio streams: a type change away from
        // them drops the track list, so an exported config re-imports cleanly.
        delete updated.audioTracks;
        delete updated.audioTrackLabels;
      }
      // Changing the track list changes how many mixer channels the source
      // takes and so the channel numbering of every later input. A running
      // flow keeps its numbering, so this is refused while the source is on
      // air (issue #681 review C1). A single-stream audioStreamIndex change
      // (no audioTracks before or after) keeps one channel and stays allowed.
      if (audioTrackListChanged(doc, updated)) {
        const activeName = await isSourceInActiveProduction(doc._id);
        if (activeName !== null) {
          return reply.status(409).send({ error: `Source audio tracks cannot be changed while in use by active production "${activeName}"; deactivate it first`, statusCode: 409 });
        }
      }
      // The saved audio-stream list (issue #736) belongs to the feed at the
      // old address: a new address (a passphrase change included) or stream
      // type removes it. Addresses compare in plaintext, as the passphrase
      // ciphertext differs on every write.
      // The last source check (issue #738) is cleared by the same rule.
      if (updated.streamType !== doc.streamType || (body.address !== undefined && !storedAddressIs(doc.address, body.address))) {
        delete updated.lastAudioStreams;
        delete updated.lastCheck;
      }
      if (patchGatewayId === null) {
        delete updated.gatewayId;
      } else if (typeof patchGatewayId === 'string') {
        updated.gatewayId = patchGatewayId;
      }
      if (patchAuth === null) {
        // Clear all auth material and any stored credential ciphertext.
        delete updated.auth;
        delete updated.authHeaderValueEnc;
      } else if (patchAuth !== undefined) {
        const stored = buildStoredAuth(patchAuth, doc._id, { auth: doc.auth, enc: doc.authHeaderValueEnc });
        updated.auth = stored.auth;
        if (stored.enc) {
          updated.authHeaderValueEnc = stored.enc;
        } else {
          delete updated.authHeaderValueEnc;
        }
      }
      if (resolveSrt) {
        let rev = doc._rev;
        const result = await writeWithSrtAddress({
          address: effectiveAddress,
          self: { kind: 'source', id: doc._id },
          keepFrom: storedSrt ? doc.address : null,
          log: fastify.log,
          write: async (address) => {
            // Unchanged and not re-submitted: keep the stored ciphertext as-is.
            const keepStored = body.address === undefined && address === effectiveAddress;
            const next: SourceDoc = { ...updated, _rev: rev, address: keepStored ? doc.address : encryptAddressPassphrase(address) };
            // An address resolved to something new (`:0` / `auto` given a new
            // port or id) is a new feed too (issue #736).
            if (!keepStored && !storedAddressIs(doc.address, address)) {
              delete next.lastAudioStreams;
              delete next.lastCheck;
            }
            rev = (await getSourcesDb().insert(next))?.rev ?? rev;
            return {
              value: next,
              undo: async () => {
                rev = (await getSourcesDb().insert({ ...doc, _rev: rev }))?.rev ?? rev;
              },
            };
          },
        });
        if (!result.ok) return reply.status(result.statusCode).send(srtWriteErrorBody(result));
        return reply.send(toApi(result.value, await srtCapabilitiesFor([result.value.address])));
      }
      await getSourcesDb().insert(updated);
      return reply.send(toApi(updated, await srtCapabilitiesFor([updated.address])));
    } catch (err: unknown) {
      if (err && typeof err === 'object' && 'statusCode' in err && (err as { statusCode: number }).statusCode === 404) {
        return reply.status(404).send({ error: 'Source not found', statusCode: 404 });
      }
      throw err;
    }
  });

  // Rotate (or clear) the stored Design-B header credential on an HTML source
  // (issue #314; mirrors POST /api/v1/gateways/:id/rotate-token, ADR-001). The
  // new value is write-only: accepted, encrypted at rest, never echoed. An empty
  // string (or `{ clear: true }`) clears the stored credential.
  const RotateBody = z.object({
    value: z.string().max(HEADER_VALUE_MAX).optional(),
    clear: z.boolean().optional(),
  }).strict();
  fastify.post<{ Params: { id: string } }>('/api/v1/sources/:id/auth/rotate', async (req, reply) => {
    const body = RotateBody.parse(req.body ?? {});
    let doc: SourceDoc;
    try {
      doc = await getSourcesDb().get(req.params.id);
    } catch (err: unknown) {
      if (err && typeof err === 'object' && 'statusCode' in err && (err as { statusCode: number }).statusCode === 404) {
        return reply.status(404).send({ error: 'Source not found', statusCode: 404 });
      }
      throw err;
    }
    // Rotating a credential is a mutation on the source's auth material and is
    // refused on an on-air source, same as PATCH (ADR-003 Decision 4 — the guard
    // covers rotate/clear, not just PATCH).
    const activeName = await isSourceInActiveProduction(doc._id);
    if (activeName !== null) {
      return reply.status(409).send({ error: `Source auth cannot be changed while in use by active production "${activeName}"`, statusCode: 409 });
    }
    // Rotate only applies to a header-mode auth (spec §Error codes: profile op on
    // a header-mode source, or vice-versa → 400).
    if (doc.auth?.mode !== 'header') {
      return reply.status(400).send({ error: 'Source has no header-mode auth to rotate', statusCode: 400 });
    }
    const updated: SourceDoc = { ...doc, updatedAt: new Date().toISOString() };
    if (body.clear === true || body.value === '' || body.value === undefined) {
      delete updated.authHeaderValueEnc;
    } else {
      updated.authHeaderValueEnc = encryptHtmlAuthValue(body.value, doc._id);
    }
    await getSourcesDb().insert(updated);
    return reply.send(toApi(updated));
  });

  // Audio-stream discovery (ADR-006 Decision 3 and addendum, issues #631,
  // #736). The stream list is derived at read time from the live Strom flow's
  // negotiated pad caps (`services/audio-stream-discovery.ts`); when it cannot
  // be read the answer is `unavailable` with the cause as `reason`. A live list
  // is saved on the source (`services/saved-audio-streams.ts`, never failing
  // the read), and an `unavailable` answer carries it as `saved` when there is
  // one. `selectedIndex` is local state and always present (absent
  // audioStreamIndex => 0).
  fastify.get<{ Params: { id: string } }>('/api/v1/sources/:id/audio-streams', async (req, reply) => {
    let doc: SourceDoc;
    try {
      doc = await getSourcesDb().get(req.params.id);
    } catch (err: unknown) {
      if (err && typeof err === 'object' && 'statusCode' in err && (err as { statusCode: number }).statusCode === 404) {
        return reply.status(404).send({ error: 'Source not found', statusCode: 404 });
      }
      throw err;
    }
    const selectedIndex = doc.audioStreamIndex ?? 0;
    const productions = doc.streamType === 'srt'
      // findTrusted: operators are literals; doc._id is only a scalar value
      // inside $elemMatch, never a selector fragment (#257).
      ? (await getDb().findTrusted({
          selector: { type: 'production', status: { $in: ['active', 'activating'] }, sources: { $elemMatch: { sourceId: doc._id } } },
          fields: ['_id', 'sources', 'stromFlowId'],
        })).docs as unknown as Array<Pick<ProductionDoc, '_id' | 'sources' | 'stromFlowId'>>
      : [];
    const result = await discoverAudioStreams(doc, productions, async () => {
      const stromToken = await getStromToken(config.stromToken).catch(() => undefined);
      return new StromClient({ baseUrl: config.stromUrl, token: stromToken });
    });
    if (result.discovery === 'available') {
      await saveAudioStreams(getSourcesDb(), doc, result.streams, req.log);
      // The source is live: its last check no longer applies (issue #738,
      // spec source-check.md §3). Run on every `available` answer, not only
      // when the saved list changed.
      if (doc.lastCheck !== undefined) await clearLastCheck(getSourcesDb(), doc, req.log);
      return reply.send({ selectedIndex, ...result });
    }
    req.log.debug({ sourceId: doc._id, reason: result.reason }, 'audio-stream discovery unavailable');
    const saved = doc.lastAudioStreams;
    return reply.send({
      selectedIndex,
      ...result,
      ...(saved ? { saved: { streams: saved.streams, readAt: saved.readAt } } : {}),
    });
  });

  // On-demand source check (issue #738, docs/specs/source-check.md, ADR-019).
  // Opens a saved SRT source in a short-lived Strom flow for a few seconds and
  // answers what arrived; synchronous, at most 15 s, the flow is deleted before
  // the reply. Takes no body: the stored source is always what is checked. The
  // result is saved as `lastCheck` after the reply is sent, never delaying it.
  fastify.post<{ Params: { id: string } }>(
    '/api/v1/sources/:id/check',
    { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const outcome = await sourceChecks.check(req.params.id, sourceCheckDeps(req.log));
      if (outcome.status !== 200) return reply.status(outcome.status).send(outcome.body);
      req.log.info({ sourceId: req.params.id, result: outcome.body.result, durationMs: outcome.body.durationMs }, 'source check');
      reply.send(outcome.body);
      setImmediate(() => { void persistCheckResult(getSourcesDb(), outcome.source, outcome.body, req.log); });
      return reply;
    },
  );

  // Design-C interactive-login provisioning — GATED. Stock upstream cefsrc has
  // no per-source isolated user-data dir (ADR-003 OQ2 → CONFIRMED-NO) and the
  // provisioning channel (OQ1) is undecided/unreviewed, so this returns 501 (the
  // same "accepted at the type level, not implemented" posture as clip `tams`,
  // spec §Error codes). The 501 is only lifted after a fresh security review.
  fastify.post<{ Params: { id: string } }>('/api/v1/sources/:id/auth/profile/provision', async (req, reply) => {
    try {
      await getSourcesDb().get(req.params.id);
    } catch (err: unknown) {
      if (err && typeof err === 'object' && 'statusCode' in err && (err as { statusCode: number }).statusCode === 404) {
        return reply.status(404).send({ error: 'Source not found', statusCode: 404 });
      }
      throw err;
    }
    return reply.status(501).send({
      error: 'Interactive-login profile provisioning is not implemented in v1 (upstream cefsrc gap; ADR-003 OQ1/OQ2)',
      statusCode: 501,
    });
  });

  // Report a Design-C profile's passive status so Studio can warn before
  // activation that a source login has expired (spec §API Design; ADR-003 OQ4).
  // Returns `unprovisioned` when the source has no profile-mode auth yet.
  fastify.get<{ Params: { id: string } }>('/api/v1/sources/:id/auth/profile/status', async (req, reply) => {
    let doc: SourceDoc;
    try {
      doc = await getSourcesDb().get(req.params.id);
    } catch (err: unknown) {
      if (err && typeof err === 'object' && 'statusCode' in err && (err as { statusCode: number }).statusCode === 404) {
        return reply.status(404).send({ error: 'Source not found', statusCode: 404 });
      }
      throw err;
    }
    if (doc.auth?.mode !== 'profile' || !doc.auth.profile) {
      return reply.send({ status: 'unprovisioned' as const });
    }
    const { profileId, status, lastProvisionedAt } = doc.auth.profile;
    return reply.send({ profileId, status, ...(lastProvisionedAt ? { lastProvisionedAt } : {}) });
  });

  // Delete a source
  fastify.delete<{ Params: { id: string } }>('/api/v1/sources/:id', async (req, reply) => {
    try {
      const doc = await getSourcesDb().get(req.params.id);

      // Block deletion if source is used by an active/activating production
      // findTrusted: operators are literals here; req.params.id is only ever a
      // scalar value inside $elemMatch, never a selector fragment (#257)
      const activeProductions = await getDb().findTrusted({
        selector: { type: 'production', status: { $in: ['active', 'activating'] }, 'sources': { $elemMatch: { sourceId: req.params.id } } },
        fields: ['_id', 'name'],
        limit: 1,
      });
      if (activeProductions.docs.length > 0) {
        const prod = activeProductions.docs[0] as unknown as Pick<ProductionDoc, '_id' | 'name'>;
        return reply.status(409).send({ error: `Source is in use by active production "${prod.name}"` });
      }

      // A clip can be loaded in a slot it is not assigned to, which the check
      // above does not see.
      if (doc.streamType === 'clip') {
        const loadedIn = await clipSourceLoadedIn(doc._id);
        if (loadedIn !== null) {
          return reply.status(409).send({ error: `Clip source is loaded in active production "${loadedIn}"; stop it before deleting it` });
        }
      }

      // Remove references from every production that is not on air — `inactive`
      // AND `ended` (a deactivated production, issue #633) — and record a
      // warning. The filter and the warning are applied to the freshly read doc
      // inside the retry loop, so two overlapping deletes both land.
      // findTrusted: operators are literals here; req.params.id is only ever a
      // scalar value inside $elemMatch, never a selector fragment (#257)
      const idleProductions = await getDb().findTrusted({
        selector: { type: 'production', status: { $in: [...IDLE_PRODUCTION_STATUSES] }, 'sources': { $elemMatch: { sourceId: req.params.id } } },
        fields: ['_id'],
        limit: 100,
      });
      for (const p of idleProductions.docs) {
        await mutateProductionDoc((p as unknown as Pick<ProductionDoc, '_id'>)._id, (prod) => {
          if (!IDLE_PRODUCTION_STATUSES.includes(prod.status)) return null;
          const sources = prod.sources.filter((s) => s.sourceId !== req.params.id);
          if (sources.length === prod.sources.length) return null;
          // Pruned from every `feeds.sources` in this same write (OL-82 spec §3.3).
          return {
            ...withSourcesPruned(prod, sources),
            deletionWarnings: [...(prod.deletionWarnings ?? []), { type: 'source', name: doc.name }],
          };
        });
      }

      await getSourcesDb().destroy(doc._id, doc._rev!);
      return reply.status(204).send();
    } catch (err: unknown) {
      if (err && typeof err === 'object' && 'statusCode' in err && (err as { statusCode: number }).statusCode === 404) {
        return reply.status(404).send({ error: 'Source not found' });
      }
      throw err;
    }
  });
};

export default sourcesRoutes;
