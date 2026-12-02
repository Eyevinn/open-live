/**
 * Storage-connection REST surface (issue #520, OL-21,
 * `docs/specs/storage-connections.md`, ADR-009).
 *
 * All routes sit behind the existing shared `API_KEY` bearer `onRequest` gate
 * (`src/server.ts`), identical to `/api/v1/gateways` and `/api/v1/sources`. A
 * missing/invalid key is rejected with 401 before any handler runs. DB failures
 * return 503, mirroring `gateways.ts`.
 *
 * The secret key is write-only: accepted on create/patch, encrypted immediately
 * (`encv1:` AES-256-GCM, ADR-009 Decision 1), NEVER returned (the view exposes
 * only `secretKeySet: boolean`) and NEVER logged. Operator-supplied endpoints are
 * SSRF-gated by `TRUSTED_STORAGE_HOSTS` (ADR-009 Decision 2). A connection
 * referenced by a source, output, or recording cannot be deleted (§2.6).
 *
 * OL-82 ticket 1 (`docs/specs/tams-storage-output.md` §3.1): a connection has a
 * `kind` (`s3` | `tams`; absent = `s3`; immutable after create). A `tams`
 * connection is a TAMS gateway; its optional static `token` is write-only,
 * encrypted with the storage-connection key source and exposed only as
 * `tokenSet`. Views and stored documents are built per kind, field by field —
 * never a spread of the request body or of the stored doc. Logs on the `tams`
 * paths carry `{ connectionId, kind, authMode, tokenSet }` only, and a DB
 * failure logs its status and message, never the raw nano error (which carries
 * the request, and so the document, in `err.request`).
 */

import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import {
  getStorageConnectionsDb,
  getSourcesDb,
  getOutputsDb,
  getRecordingsDb,
} from '../db/index.js';
import {
  type StorageConnectionDoc,
  type StorageConnectionKind,
  type S3StorageConnectionDoc,
  type TamsStorageConnectionDoc,
  type SourceDoc,
  type OutputDoc,
  type RecordingDoc,
  isTamsStorageConnection,
  storageKind,
} from '../db/types.js';
import { config } from '../config.js';
import { minioTargetFromConfig, normalizeS3Endpoint } from '../lib/recording-uploader.js';
import { storageEndpointHost } from '../lib/url-validation.js';
import { assertS3Bucket } from '../lib/clip-reference.js';
import { encryptStorageSecret } from '../lib/storage-connection-crypto.js';
import {
  resolveStorageTarget,
  listStorageObjects,
  testStorageConnection,
  resolveStorageCredentials,
  getStorageCapacityCached,
  clearStorageCapacityCache,
  StorageConnectionNotFoundError,
  StorageConnectionKindError,
  StorageListError,
  DEFAULT_CONNECTION_ID,
  targetFromConnectionDoc,
} from '../lib/storage-connection.js';
import {
  TamsConnectionInputError,
  DEFAULT_TAMS_OSC_SERVICE_ID,
  encryptTamsToken,
  inferTamsAuthMode,
  normalizeTamsGatewayUrl,
  tamsTokenSchema,
  testTamsConnection,
  validateTamsTarget,
  type TamsAuthMode,
} from '../lib/tams-connection.js';

const roleEnum = z.enum(['clip', 'recording', 'both']);
const kindEnum = z.enum(['s3', 'tams']);
const KIND_ERROR = 'kind must be s3 or tams';

/** Fields that only apply to an `s3` connection. */
const S3_FIELDS = ['endpoint', 'region', 'useSsl', 'accessKey', 'secretKey', 'defaultBucket', 'role'] as const;
/** Fields that only apply to a `tams` connection. */
const TAMS_FIELDS = ['gatewayUrl', 'authMode', 'oscServiceId', 'token'] as const;
/** Stored ciphertext fields: never accepted from a client, on any kind. */
const STORED_SECRET_FIELDS = ['tokenEnc', 'secretKeyEnc'] as const;

const CreateInput = z.object({
  kind: z.literal('s3').optional(),
  name: z.string().min(1).max(256),
  endpoint: z.string().min(1).max(512),
  region: z.string().max(64).optional(),
  useSsl: z.boolean().optional(),
  accessKey: z.string().min(1).max(256),
  secretKey: z.string().min(1).max(1024),
  defaultBucket: z.string().min(1).max(256).optional(),
  role: roleEnum.optional(),
});

const PatchInput = z.object({
  kind: z.literal('s3').optional(),
  name: z.string().min(1).max(256).optional(),
  endpoint: z.string().min(1).max(512).optional(),
  region: z.string().max(64).optional(),
  useSsl: z.boolean().optional(),
  accessKey: z.string().min(1).max(256).optional(),
  secretKey: z.string().min(1).max(1024).optional(),
  defaultBucket: z.string().min(1).max(256).optional(),
  role: roleEnum.optional(),
});

const authModeEnum = z.enum(['osc', 'static']);
const oscServiceIdSchema = z.string().regex(/^[a-z0-9-]{1,64}$/, 'oscServiceId must match ^[a-z0-9-]{1,64}$');

/** `kind: 'tams'` create body (spec §3.1). Strict: an unknown field is a 400. */
const TamsCreateInput = z
  .object({
    kind: z.literal('tams'),
    name: z.string().min(1).max(256),
    gatewayUrl: z.string().min(1).max(2048),
    authMode: authModeEnum.optional(),
    oscServiceId: oscServiceIdSchema.optional(),
    token: tamsTokenSchema.optional(),
  })
  .strict();

/** `tams` patch body: any subset of the create fields; `token: null` clears the token. */
const TamsPatchInput = z
  .object({
    kind: z.literal('tams').optional(),
    name: z.string().min(1).max(256).optional(),
    gatewayUrl: z.string().min(1).max(2048).optional(),
    authMode: authModeEnum.optional(),
    oscServiceId: oscServiceIdSchema.optional(),
    token: tamsTokenSchema.nullable().optional(),
  })
  .strict();

const TOKEN_IN_OSC =
  'token is refused with authMode osc: osc uses this instance’s OSC access token (use authMode static for a token)';

const TestInput = z.object({
  bucket: z.string().min(1).max(256).optional(),
  from: z.enum(['open-live', 'strom']).optional(),
});

const ObjectsQuery = z.object({
  prefix: z.string().max(1024).optional(),
  cursor: z.string().max(4096).optional(),
  bucket: z.string().min(1).max(256).optional(),
  maxKeys: z.coerce.number().int().positive().optional(),
});

/** Public `s3` view — NEVER includes the secret key (spec §2.1). */
function toS3Api(doc: S3StorageConnectionDoc): Record<string, unknown> {
  return {
    id: doc._id,
    kind: 's3',
    name: doc.name,
    endpoint: doc.endpoint,
    region: doc.region,
    useSsl: doc.useSsl,
    ...(doc.defaultBucket ? { defaultBucket: doc.defaultBucket } : {}),
    role: doc.role,
    accessKey: doc.accessKey,
    secretKeySet: !!doc.secretKeyEnc,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

/**
 * Public `tams` view (OL-82 spec §3.1). Built field by field on purpose
 * (repo-patterns "`toApi()` spreads the whole doc"): `tokenEnc` and any future
 * secret-bearing field can never leak through it. Only `tokenSet` says whether
 * a token is stored.
 */
function toTamsApi(doc: TamsStorageConnectionDoc): Record<string, unknown> {
  return {
    id: doc._id,
    kind: 'tams',
    name: doc.name,
    gatewayUrl: doc.gatewayUrl,
    authMode: doc.authMode,
    modeOverridden: doc.modeOverridden === true,
    ...(doc.authMode === 'osc' ? { oscServiceId: doc.oscServiceId ?? DEFAULT_TAMS_OSC_SERVICE_ID } : {}),
    tokenSet: !!doc.tokenEnc,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

/** The view of the document's kind. */
function toApi(doc: StorageConnectionDoc): Record<string, unknown> {
  return isTamsStorageConnection(doc) ? toTamsApi(doc) : toS3Api(doc);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Field checks that must run on the RAW body, before zod strips unknown keys
 * (security requirement 7): stored ciphertext fields are refused on any kind,
 * and a field of the other kind is a 400. Returns the error or null.
 */
function wrongKindFieldError(raw: unknown, kind: StorageConnectionKind): string | null {
  if (!isPlainObject(raw)) return null; // zod reports the shape error
  for (const f of STORED_SECRET_FIELDS) {
    if (f in raw) return `${f} cannot be set`;
  }
  if (kind === 'tams') {
    for (const f of S3_FIELDS) if (f in raw) return `${f} does not apply to a tams connection`;
  } else {
    for (const f of TAMS_FIELDS) if (f in raw) return `${f} does not apply to an s3 connection`;
  }
  return null;
}

/** Same origin check used to decide whether a stored token may follow a gatewayUrl change. */
function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/**
 * Loggable fields of a DB error: its status and message only. A nano error
 * carries the request it failed on (`err.request`, the whole document body),
 * so it is never logged as `{ err }` on a write path.
 */
function dbErrorFields(err: unknown): { statusCode?: number; error: string } {
  const statusCode = (err as { statusCode?: unknown } | null)?.statusCode;
  const message = err instanceof Error ? err.message : 'unknown error';
  return {
    ...(typeof statusCode === 'number' ? { statusCode } : {}),
    error: message.length > 200 ? `${message.slice(0, 200)}…` : message,
  };
}

function badRequest(reply: FastifyReply, error: string) {
  return reply.status(400).send({ error, statusCode: 400 });
}

const NOT_FOR_TAMS = 'Not available for a tams connection';

/**
 * Synthetic read-only view of the env-derived default connection, or null when
 * no env storage is configured (spec §2.3). Never a stored document; the access
 * key id is not a secret and is surfaced, the secret never is.
 */
function defaultConnectionView(): Record<string, unknown> | null {
  const t = minioTargetFromConfig();
  if (!t) return null;
  return {
    id: DEFAULT_CONNECTION_ID,
    kind: 's3',
    name: 'Default (instance storage)',
    endpoint: t.endpoint,
    region: t.region,
    useSsl: t.useSsl,
    role: 'both',
    accessKey: t.accessKey,
    secretKeySet: true,
    isDefault: true,
    createdAt: null,
    updatedAt: null,
  };
}

/**
 * Validates + normalises the create/patch endpoint/bucket semantics. Returns the
 * normalised `{ endpoint, useSsl }` or throws an Error whose message is safe to
 * surface in a 400 (SSRF rejection or bad bucket name).
 */
export function validateEndpoint(rawEndpoint: string, useSslHint: boolean | undefined): { endpoint: string; useSsl: boolean } {
  const { endpoint, useSsl } = normalizeS3Endpoint(rawEndpoint, useSslHint ?? true);
  // storageEndpointHost re-does the scheme strip on the raw value and throws on
  // a private/loopback/link-local host not in TRUSTED_STORAGE_HOSTS.
  storageEndpointHost(rawEndpoint, config.trustedStorageHosts);
  return { endpoint, useSsl };
}

const storageConnectionsRoutes: FastifyPluginAsync = async (fastify) => {
  /** Create a `tams` connection (spec §3.1). The body has passed the raw-field checks. */
  async function createTams(raw: unknown, reply: FastifyReply) {
    const body = TamsCreateInput.parse(raw);
    let target: ReturnType<typeof validateTamsTarget>;
    try {
      target = validateTamsTarget(body);
    } catch (err) {
      if (err instanceof TamsConnectionInputError) return badRequest(reply, err.message);
      throw err;
    }
    if (target.authMode === 'osc' && body.token !== undefined) return badRequest(reply, TOKEN_IN_OSC);
    const now = new Date().toISOString();
    // Encrypt before anything is written: with no key in production this throws
    // a ConfigurationError (503) and nothing is stored.
    const tokenEnc = target.authMode === 'static' && body.token !== undefined ? encryptTamsToken(body.token) : undefined;
    const doc: TamsStorageConnectionDoc = {
      _id: `stconn-${randomUUID()}`,
      type: 'storage-connection',
      kind: 'tams',
      name: body.name,
      gatewayUrl: target.gatewayUrl,
      authMode: target.authMode,
      modeOverridden: target.modeOverridden,
      ...(target.oscServiceId ? { oscServiceId: target.oscServiceId } : {}),
      ...(tokenEnc ? { tokenEnc } : {}),
      createdAt: now,
      updatedAt: now,
    };
    try {
      await getStorageConnectionsDb().insert(doc);
    } catch (err) {
      fastify.log.warn(
        { connectionId: doc._id, kind: 'tams', ...dbErrorFields(err) },
        'POST /api/v1/storage-connections — DB write failed',
      );
      return reply.status(503).send({ error: 'Database unavailable', statusCode: 503 });
    }
    fastify.log.info(
      { connectionId: doc._id, kind: 'tams', authMode: doc.authMode, tokenSet: !!doc.tokenEnc },
      'Storage connection created',
    );
    return reply.status(201).send(toApi(doc));
  }

  /**
   * Patch a `tams` connection (spec §3.1, OL-81 rules). The stored document is
   * built explicitly, never `{ ...doc, ...patch }`. Token: `osc` never holds
   * one (switching to `osc` clears it); `static`: `null` clears, a value
   * replaces, omitted keeps the stored ciphertext only while the mode stays
   * `static` and the gateway origin is unchanged.
   */
  async function patchTams(doc: TamsStorageConnectionDoc, raw: unknown, reply: FastifyReply) {
    const body = TamsPatchInput.parse(raw);
    const gatewayUrl = body.gatewayUrl ?? doc.gatewayUrl;
    let target: ReturnType<typeof validateTamsTarget>;
    try {
      // An explicit mode wins; a stored explicit mode is kept; otherwise the
      // mode is (re-)inferred from the (possibly new) host.
      const mode: TamsAuthMode =
        body.authMode ?? (doc.modeOverridden ? doc.authMode : inferTamsAuthMode(normalizeTamsGatewayUrl(gatewayUrl).hostname));
      const oscServiceId = mode === 'osc' ? (body.oscServiceId ?? doc.oscServiceId) : body.oscServiceId;
      target = validateTamsTarget({ gatewayUrl, authMode: mode, oscServiceId });
    } catch (err) {
      if (err instanceof TamsConnectionInputError) return badRequest(reply, err.message);
      throw err;
    }
    if (target.authMode === 'osc' && typeof body.token === 'string') return badRequest(reply, TOKEN_IN_OSC);

    let tokenEnc: string | undefined;
    if (target.authMode === 'static') {
      if (typeof body.token === 'string') tokenEnc = encryptTamsToken(body.token);
      else if (body.token === undefined && doc.authMode === 'static' && sameOrigin(doc.gatewayUrl, target.gatewayUrl)) {
        tokenEnc = doc.tokenEnc;
      }
    }

    const updated: TamsStorageConnectionDoc = {
      _id: doc._id,
      ...(doc._rev ? { _rev: doc._rev } : {}),
      type: 'storage-connection',
      kind: 'tams',
      name: body.name ?? doc.name,
      gatewayUrl: target.gatewayUrl,
      authMode: target.authMode,
      modeOverridden: body.authMode !== undefined || doc.modeOverridden === true,
      ...(target.oscServiceId ? { oscServiceId: target.oscServiceId } : {}),
      ...(tokenEnc ? { tokenEnc } : {}),
      createdAt: doc.createdAt,
      updatedAt: new Date().toISOString(),
    };
    try {
      await getStorageConnectionsDb().insert(updated);
    } catch (err) {
      if ((err as { statusCode?: number } | null)?.statusCode === 409) {
        return reply.status(409).send({ error: 'The storage connection was changed concurrently; retry', statusCode: 409 });
      }
      fastify.log.warn(
        { connectionId: doc._id, kind: 'tams', ...dbErrorFields(err) },
        'PATCH /api/v1/storage-connections/:id — DB write failed',
      );
      return reply.status(503).send({ error: 'Database unavailable', statusCode: 503 });
    }
    fastify.log.info(
      { connectionId: updated._id, kind: 'tams', authMode: updated.authMode, tokenSet: !!updated.tokenEnc },
      'Storage connection updated',
    );
    return reply.send(toApi(updated));
  }

  // Create. The body is a union on `kind`; absent = `s3` (existing clients unchanged).
  fastify.post('/api/v1/storage-connections', async (req, reply) => {
    const raw = req.body;
    const kindParsed = kindEnum.optional().safeParse(isPlainObject(raw) ? raw['kind'] : undefined);
    if (!kindParsed.success) return badRequest(reply, KIND_ERROR);
    const kind = kindParsed.data ?? 's3';
    const fieldError = wrongKindFieldError(raw, kind);
    if (fieldError) return badRequest(reply, fieldError);
    if (kind === 'tams') return createTams(raw, reply);

    const body = CreateInput.parse(raw);
    let endpoint: string;
    let useSsl: boolean;
    try {
      ({ endpoint, useSsl } = validateEndpoint(body.endpoint, body.useSsl));
      if (body.defaultBucket) assertS3Bucket(body.defaultBucket);
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Invalid storage connection', statusCode: 400 });
    }
    const now = new Date().toISOString();
    const doc: S3StorageConnectionDoc = {
      _id: `stconn-${randomUUID()}`,
      type: 'storage-connection',
      name: body.name,
      endpoint,
      useSsl,
      region: body.region ?? 'us-east-1',
      accessKey: body.accessKey,
      // Encrypt the secret before it touches CouchDB — never persisted plaintext.
      secretKeyEnc: encryptStorageSecret(body.secretKey),
      ...(body.defaultBucket ? { defaultBucket: body.defaultBucket } : {}),
      role: body.role ?? 'both',
      createdAt: now,
      updatedAt: now,
    };
    try {
      await getStorageConnectionsDb().insert(doc);
    } catch (err) {
      fastify.log.warn({ connectionId: doc._id, kind: 's3', ...dbErrorFields(err) }, 'POST /api/v1/storage-connections — DB write failed');
      return reply.status(503).send({ error: 'Database unavailable', statusCode: 503 });
    }
    return reply.status(201).send(toApi(doc));
  });

  // List (includes the synthetic default entry when env storage is configured).
  // `?kind=s3|tams` filters; the `default` entry counts as `s3`. The query value
  // is validated against the enum and never put into a selector.
  fastify.get<{ Querystring: Record<string, unknown> }>('/api/v1/storage-connections', async (req, reply) => {
    let kind: StorageConnectionKind | undefined;
    const rawKind = (req.query ?? {})['kind'];
    if (rawKind !== undefined) {
      const parsed = kindEnum.safeParse(rawKind);
      if (!parsed.success) return badRequest(reply, KIND_ERROR);
      kind = parsed.data;
    }
    let result: Awaited<ReturnType<ReturnType<typeof getStorageConnectionsDb>['find']>>;
    try {
      result = await getStorageConnectionsDb().find({ selector: { type: 'storage-connection' }, limit: 500 });
    } catch (err) {
      fastify.log.warn({ err }, 'GET /api/v1/storage-connections — DB query failed');
      return reply.status(503).send({ error: 'Database unavailable', statusCode: 503 });
    }
    const docs = Array.isArray(result?.docs) ? result.docs : [];
    const views = docs.filter((d) => kind === undefined || storageKind(d) === kind).map(toApi);
    const def = kind === 'tams' ? null : defaultConnectionView();
    return reply.send(def ? [def, ...views] : views);
  });

  // Read one.
  fastify.get<{ Params: { id: string } }>('/api/v1/storage-connections/:id', async (req, reply) => {
    if (req.params.id === DEFAULT_CONNECTION_ID) {
      const def = defaultConnectionView();
      if (!def) return reply.status(404).send({ error: 'Storage connection not found', statusCode: 404 });
      return reply.send(def);
    }
    try {
      const doc = await getStorageConnectionsDb().get(req.params.id);
      return reply.send(toApi(doc));
    } catch {
      return reply.status(404).send({ error: 'Storage connection not found', statusCode: 404 });
    }
  });

  // Update. `kind` cannot change; fields are validated against the stored kind.
  fastify.patch<{ Params: { id: string } }>('/api/v1/storage-connections/:id', async (req, reply) => {
    if (req.params.id === DEFAULT_CONNECTION_ID) {
      return reply.status(403).send({ error: 'The default connection is read-only', statusCode: 403 });
    }
    let doc: StorageConnectionDoc;
    try {
      doc = await getStorageConnectionsDb().get(req.params.id);
    } catch {
      return reply.status(404).send({ error: 'Storage connection not found', statusCode: 404 });
    }
    const raw = req.body ?? {};
    const kind = storageKind(doc);
    if (isPlainObject(raw) && raw['kind'] !== undefined && raw['kind'] !== kind) {
      return badRequest(reply, 'kind cannot be changed; create a new connection');
    }
    const fieldError = wrongKindFieldError(raw, kind);
    if (fieldError) return badRequest(reply, fieldError);
    if (isTamsStorageConnection(doc)) return patchTams(doc, raw, reply);
    const s3Doc = doc as S3StorageConnectionDoc;

    // s3: secret optional — omitted keeps the stored ciphertext.
    const body = PatchInput.parse(raw);
    const patch: Partial<S3StorageConnectionDoc> = {};
    try {
      if (body.endpoint !== undefined) {
        const { endpoint, useSsl } = validateEndpoint(body.endpoint, body.useSsl);
        patch.endpoint = endpoint;
        patch.useSsl = useSsl;
      } else if (body.useSsl !== undefined) {
        patch.useSsl = body.useSsl;
      }
      if (body.defaultBucket !== undefined) {
        assertS3Bucket(body.defaultBucket);
        patch.defaultBucket = body.defaultBucket;
      }
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : 'Invalid storage connection', statusCode: 400 });
    }
    if (body.name !== undefined) patch.name = body.name;
    if (body.region !== undefined) patch.region = body.region;
    if (body.accessKey !== undefined) patch.accessKey = body.accessKey;
    if (body.role !== undefined) patch.role = body.role;
    // Re-encrypt only when a new secret is submitted; otherwise keep the stored
    // ciphertext (the key is never round-tripped through the client).
    if (body.secretKey !== undefined) patch.secretKeyEnc = encryptStorageSecret(body.secretKey);

    const updated: S3StorageConnectionDoc = { ...s3Doc, ...patch, updatedAt: new Date().toISOString() };
    try {
      await getStorageConnectionsDb().insert(updated);
    } catch (err) {
      fastify.log.warn({ connectionId: doc._id, kind: 's3', ...dbErrorFields(err) }, 'PATCH /api/v1/storage-connections/:id — DB write failed');
      return reply.status(503).send({ error: 'Database unavailable', statusCode: 503 });
    }
    // Endpoint/credentials/bucket may have changed — drop any cached capacity.
    clearStorageCapacityCache(updated._id);
    return reply.send(toApi(updated));
  });

  // Delete (referential-integrity gated across sources, outputs, recordings).
  fastify.delete<{ Params: { id: string } }>('/api/v1/storage-connections/:id', async (req, reply) => {
    const id = req.params.id;
    if (id === DEFAULT_CONNECTION_ID) {
      return reply.status(403).send({ error: 'The default connection is read-only', statusCode: 403 });
    }
    let doc: StorageConnectionDoc;
    try {
      doc = await getStorageConnectionsDb().get(id);
    } catch {
      return reply.status(404).send({ error: 'Storage connection not found', statusCode: 404 });
    }

    let refs: { sources: number; outputs: number; recordings: number };
    try {
      refs = await countReferences(id);
    } catch (err) {
      fastify.log.warn({ err }, 'DELETE /api/v1/storage-connections/:id — reference lookup failed');
      return reply.status(503).send({ error: 'Database unavailable', statusCode: 503 });
    }
    const total = refs.sources + refs.outputs + refs.recordings;
    if (total > 0) {
      return reply.status(409).send({
        error: `Storage connection is referenced by ${refs.sources} source(s), ${refs.outputs} output(s), ${refs.recordings} recording(s) and cannot be deleted`,
        statusCode: 409,
        references: refs,
      });
    }

    try {
      await getStorageConnectionsDb().destroy(doc._id, doc._rev!);
    } catch (err) {
      fastify.log.warn({ err }, 'DELETE /api/v1/storage-connections/:id — delete failed');
      return reply.status(503).send({ error: 'Database unavailable', statusCode: 503 });
    }
    clearStorageCapacityCache(doc._id);
    if (isTamsStorageConnection(doc)) {
      fastify.log.info({ connectionId: doc._id, kind: 'tams' }, 'Storage connection deleted');
    }
    return reply.status(204).send();
  });

  // Test connection — structured probe result at HTTP 200 (spec §2.7), per kind.
  fastify.post<{ Params: { id: string } }>('/api/v1/storage-connections/:id/test', async (req, reply) => {
    const id = req.params.id;
    let doc: StorageConnectionDoc | undefined;
    if (id !== DEFAULT_CONNECTION_ID) {
      try {
        doc = await getStorageConnectionsDb().get(id);
      } catch {
        return reply.status(404).send({ error: 'Storage connection not found', statusCode: 404 });
      }
    }

    if (doc && isTamsStorageConnection(doc)) {
      // The tams probe takes no options: the body must be empty or `{}`. There
      // is no `from: 'strom'` proxy path for a gateway.
      const raw: unknown = req.body;
      if (raw !== undefined && raw !== null) {
        if (!isPlainObject(raw)) return badRequest(reply, 'The request body must be empty for a tams connection');
        if ('bucket' in raw || 'from' in raw) return badRequest(reply, 'bucket and from do not apply to a tams connection');
        if (Object.keys(raw).length > 0) return badRequest(reply, 'The request body must be empty for a tams connection');
      }
      const result = await testTamsConnection(doc);
      fastify.log.info(
        { connectionId: doc._id, kind: 'tams', authMode: doc.authMode, tokenSet: !!doc.tokenEnc, ok: result.ok, stage: result.stage },
        'Storage connection tested',
      );
      return reply.send(result);
    }

    const body = TestInput.parse(req.body ?? {});
    const target = doc ? targetFromConnectionDoc(doc, body.bucket) : await resolveStorageTarget(DEFAULT_CONNECTION_ID, body.bucket);
    if (!target) {
      return reply.status(400).send({
        error: 'No bucket to test — provide "bucket" or set the connection defaultBucket',
        statusCode: 400,
      });
    }
    const result = await testStorageConnection(target, { from: body.from });
    return reply.send(result);
  });

  // Free space + recording-minutes estimate via the MinIO admin API (spec §2.8a).
  // Upstream failures are a structured `unavailable` body at HTTP 200, never 5xx.
  fastify.get<{ Params: { id: string } }>('/api/v1/storage-connections/:id/capacity', async (req, reply) => {
    let conn;
    try {
      conn = await resolveStorageCredentials(req.params.id);
    } catch (err) {
      if (err instanceof StorageConnectionNotFoundError) {
        return reply.status(404).send({ error: 'Storage connection not found', statusCode: 404 });
      }
      if (err instanceof StorageConnectionKindError) return badRequest(reply, NOT_FOR_TAMS);
      throw err;
    }
    const result = await getStorageCapacityCached(req.params.id, conn, { maxKeys: config.storageListMaxKeys });
    return reply.send(result);
  });

  // Read-only object listing for Studio's object picker (spec §2.8).
  fastify.get<{ Params: { id: string }; Querystring: Record<string, string> }>(
    '/api/v1/storage-connections/:id/objects',
    async (req, reply) => {
      const query = ObjectsQuery.parse(req.query);
      let target;
      try {
        target = await resolveStorageTarget(req.params.id, query.bucket);
      } catch (err) {
        if (err instanceof StorageConnectionNotFoundError) {
          return reply.status(404).send({ error: 'Storage connection not found', statusCode: 404 });
        }
        if (err instanceof StorageConnectionKindError) return badRequest(reply, NOT_FOR_TAMS);
        throw err;
      }
      if (!target) {
        return reply.status(400).send({
          error: 'No bucket to list — provide "bucket" or set the connection defaultBucket',
          statusCode: 400,
        });
      }
      const maxKeys = Math.min(query.maxKeys ?? config.storageListMaxKeys, config.storageListMaxKeys);
      try {
        const page = await listStorageObjects(target, { prefix: query.prefix ?? '', cursor: query.cursor, maxKeys });
        return reply.send(page);
      } catch (err) {
        if (err instanceof StorageListError) {
          if (err.kind === 'forbidden') return reply.status(403).send({ error: err.message, statusCode: 403 });
          if (err.kind === 'bucket-not-found') return reply.status(404).send({ error: err.message, statusCode: 404 });
          return reply.status(502).send({ error: 'Object store unreachable', statusCode: 502 });
        }
        throw err;
      }
    },
  );
};

/**
 * Counts live references to a connection id across clip `s3` sources (the
 * connectionId lives inside the serialized `SourceDoc.address` JSON, so these are
 * scanned and parsed), `recording` and `tams` outputs (OL-82), and recordings.
 * Mirrors the gateway forget-guard shape (§2.6).
 */
/** Output types whose `connectionId` names a storage connection. */
const REFERENCING_OUTPUT_TYPES: ReadonlySet<string> = new Set(['recording', 'tams']);

async function countReferences(id: string): Promise<{ sources: number; outputs: number; recordings: number }> {
  // Clip sources — connectionId is embedded in the serialized address.
  let sources = 0;
  const srcResult = await getSourcesDb().findTrusted({
    selector: { type: 'source', streamType: 'clip' },
    fields: ['address'],
    limit: 1000,
  });
  for (const s of (Array.isArray(srcResult?.docs) ? srcResult.docs : []) as Array<Pick<SourceDoc, 'address'>>) {
    try {
      const ref = JSON.parse(s.address) as { type?: string; connectionId?: string };
      if (ref.type === 's3' && ref.connectionId === id) sources++;
    } catch {
      // Not a parseable clip reference — ignore.
    }
  }

  // Recording and tams outputs — connectionId is a first-class field. `id` is a
  // scalar value (not a selector operator), so find()'s injection guard permits
  // it; the output type is filtered here rather than with an `$in` operator.
  const outResult = await getOutputsDb().find({
    selector: { type: 'output', connectionId: id },
    fields: ['_id', 'outputType'],
    limit: 1000,
  });
  const outputs = (Array.isArray(outResult?.docs) ? outResult.docs : [])
    .filter((o) => REFERENCING_OUTPUT_TYPES.has((o as { outputType?: string }).outputType ?? ''))
    .length;

  const recResult = await getRecordingsDb().find({
    selector: { type: 'recording', connectionId: id },
    fields: ['_id'],
    limit: 1000,
  });
  const recordings = (Array.isArray(recResult?.docs) ? recResult.docs : []).length;

  return { sources, outputs, recordings };
}

export default storageConnectionsRoutes;
