/**
 * TAMS-connection REST surface (OL-81 ticket 1, issue #645,
 * `docs/specs/tams-capture.md` §3.1, ADR-015 D7, ADR-009 pattern).
 *
 *   POST   /api/v1/tams-connections            create
 *   GET    /api/v1/tams-connections            list (sorted by name)
 *   GET    /api/v1/tams-connections/:id        read
 *   PATCH  /api/v1/tams-connections/:id        update (any subset; applies from the next activation)
 *   DELETE /api/v1/tams-connections/:id        delete (409 while a production references it)
 *   POST   /api/v1/tams-connections/:id/test   credential + `GET <gatewayUrl>/service` probe
 *
 * All routes sit behind the shared `API_KEY` bearer `onRequest` gate
 * (`src/server.ts`). DB failures return 503 `{ error: "Database unavailable" }`.
 *
 * The `static` token is write-only: encrypted immediately (`encv1:`,
 * `STORAGE_CONNECTION_KEY` / shared credential key since OL-82), NEVER returned (the view is
 * built field by field and exposes only `tokenSet`) and NEVER logged — no
 * handler here logs a request body or a doc. Gateway URLs are SSRF-gated by
 * `TRUSTED_TAMS_HOSTS` (`tamsGatewayHost`).
 */

import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import { getDb, getTamsConnectionsDb } from '../db/index.js';
import type { TamsConnectionDoc } from '../db/types.js';
import {
  TamsConnectionInputError,
  encryptTamsToken,
  inferTamsAuthMode,
  normalizeTamsGatewayUrl,
  tamsTokenSchema,
  testTamsConnection,
  toTamsConnectionView,
  validateTamsTarget,
  type TamsAuthMode,
} from '../lib/tams-connection.js';

/** Explicit `find` limits (repo-patterns: CouchDB `find` returns at most 25 by default). */
const CONNECTIONS_FIND_LIMIT = 1000;
const PRODUCTIONS_FIND_LIMIT = 10_000;

const authModeEnum = z.enum(['osc', 'static']);
const oscServiceIdSchema = z.string().regex(/^[a-z0-9-]{1,64}$/, 'oscServiceId must match ^[a-z0-9-]{1,64}$');

const CreateInput = z.object({
  name: z.string().trim().min(1).max(100),
  gatewayUrl: z.string().min(1).max(2048),
  authMode: authModeEnum.optional(),
  oscServiceId: oscServiceIdSchema.optional(),
  token: tamsTokenSchema.optional(),
});

const PatchInput = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  gatewayUrl: z.string().min(1).max(2048).optional(),
  authMode: authModeEnum.optional(),
  oscServiceId: oscServiceIdSchema.optional(),
  /** `null` clears the token. */
  token: tamsTokenSchema.nullable().optional(),
});

const TOKEN_IN_OSC =
  'token is refused with authMode osc: osc uses this instance’s OSC access token (use authMode static for a token)';

function badRequest(reply: FastifyReply, error: string) {
  return reply.status(400).send({ error, statusCode: 400 });
}

function notFound(reply: FastifyReply) {
  return reply.status(404).send({ error: 'TAMS connection not found', statusCode: 404 });
}

function dbUnavailable(reply: FastifyReply) {
  return reply.status(503).send({ error: 'Database unavailable', statusCode: 503 });
}

function statusOf(err: unknown): number | undefined {
  return (err as { statusCode?: number } | null)?.statusCode;
}

async function listConnections(): Promise<TamsConnectionDoc[]> {
  const result = await getTamsConnectionsDb().find({
    selector: { type: 'tams-connection' },
    limit: CONNECTIONS_FIND_LIMIT,
  });
  return Array.isArray(result?.docs) ? result.docs : [];
}

/** The stored connection whose name equals `name` case-insensitively (other than `exceptId`), if any. */
async function findNameClash(name: string, exceptId?: string): Promise<TamsConnectionDoc | undefined> {
  const wanted = name.toLowerCase();
  return (await listConnections()).find((d) => d._id !== exceptId && d.name.toLowerCase() === wanted);
}

/**
 * Productions referencing connection `id` via `ProductionDoc.tamsCapture.connectionId`
 * (stored by ticket 2; none before). `id` is a scalar value, not an operator,
 * so `find()`'s injection guard permits it. Explicit `limit`.
 */
async function productionsUsing(id: string): Promise<Array<{ _id: string; status?: string }>> {
  const result = await getDb().find({
    selector: { type: 'production', 'tamsCapture.connectionId': id },
    fields: ['_id', 'status'],
    limit: PRODUCTIONS_FIND_LIMIT,
  });
  return (Array.isArray(result?.docs) ? result.docs : []) as Array<{ _id: string; status?: string }>;
}

/** Same origin check used to decide whether a stored token may follow a gatewayUrl change. */
function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

const tamsConnectionsRoutes: FastifyPluginAsync = async (fastify) => {
  /** Load one connection: the doc, or a reply already sent (404 / 503). */
  async function load(id: string, reply: FastifyReply, route: string): Promise<TamsConnectionDoc | undefined> {
    try {
      return await getTamsConnectionsDb().get(id);
    } catch (err) {
      if (statusOf(err) === 404) {
        await notFound(reply);
      } else {
        fastify.log.warn({ err, connectionId: id }, `${route} — DB read failed`);
        await dbUnavailable(reply);
      }
      return undefined;
    }
  }

  // Create.
  fastify.post('/api/v1/tams-connections', async (req, reply) => {
    const body = CreateInput.parse(req.body);
    let target: ReturnType<typeof validateTamsTarget>;
    try {
      target = validateTamsTarget(body);
    } catch (err) {
      if (err instanceof TamsConnectionInputError) return badRequest(reply, err.message);
      throw err;
    }
    if (target.authMode === 'osc' && body.token !== undefined) return badRequest(reply, TOKEN_IN_OSC);

    try {
      if (await findNameClash(body.name)) {
        return reply.status(409).send({ error: `A TAMS connection named "${body.name}" exists`, statusCode: 409 });
      }
    } catch (err) {
      fastify.log.warn({ err }, 'POST /api/v1/tams-connections — DB query failed');
      return dbUnavailable(reply);
    }

    const now = new Date().toISOString();
    const doc: TamsConnectionDoc = {
      _id: `tamsconn-${randomUUID()}`,
      type: 'tams-connection',
      name: body.name,
      gatewayUrl: target.gatewayUrl,
      authMode: target.authMode,
      modeOverridden: target.modeOverridden,
      ...(target.oscServiceId ? { oscServiceId: target.oscServiceId } : {}),
      // Encrypt before it touches CouchDB — never persisted plaintext.
      ...(target.authMode === 'static' && body.token !== undefined ? { tokenEnc: encryptTamsToken(body.token) } : {}),
      createdAt: now,
      updatedAt: now,
    };
    try {
      await getTamsConnectionsDb().insert(doc);
    } catch (err) {
      fastify.log.warn({ err }, 'POST /api/v1/tams-connections — DB write failed');
      return dbUnavailable(reply);
    }
    fastify.log.info(
      { connectionId: doc._id, authMode: doc.authMode, tokenSet: !!doc.tokenEnc },
      'TAMS connection created',
    );
    return reply.status(201).send(toTamsConnectionView(doc));
  });

  // List, sorted by name.
  fastify.get('/api/v1/tams-connections', async (_req, reply) => {
    let docs: TamsConnectionDoc[];
    try {
      docs = await listConnections();
    } catch (err) {
      fastify.log.warn({ err }, 'GET /api/v1/tams-connections — DB query failed');
      return dbUnavailable(reply);
    }
    const connections = docs
      .map(toTamsConnectionView)
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
    return reply.send({ connections });
  });

  // Read one.
  fastify.get<{ Params: { id: string } }>('/api/v1/tams-connections/:id', async (req, reply) => {
    const doc = await load(req.params.id, reply, 'GET /api/v1/tams-connections/:id');
    if (!doc) return reply;
    return reply.send(toTamsConnectionView(doc));
  });

  // Update: any subset of the create fields. Applies from the next activation.
  fastify.patch<{ Params: { id: string } }>('/api/v1/tams-connections/:id', async (req, reply) => {
    const body = PatchInput.parse(req.body ?? {});
    const doc = await load(req.params.id, reply, 'PATCH /api/v1/tams-connections/:id');
    if (!doc) return reply;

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

    // Token: osc never holds one (switching to osc clears it). static: null
    // clears, a value replaces, omitted keeps the stored ciphertext — but only
    // while the gateway origin is unchanged, so a stored token is never sent to
    // a new host the operator did not re-enter it for.
    let tokenEnc: string | undefined;
    if (target.authMode === 'static') {
      if (typeof body.token === 'string') tokenEnc = encryptTamsToken(body.token);
      else if (body.token === undefined && doc.authMode === 'static' && sameOrigin(doc.gatewayUrl, target.gatewayUrl)) {
        tokenEnc = doc.tokenEnc;
      }
    }

    const name = body.name ?? doc.name;
    let active: string[];
    try {
      if (body.name !== undefined && (await findNameClash(name, doc._id))) {
        return reply.status(409).send({ error: `A TAMS connection named "${name}" exists`, statusCode: 409 });
      }
      active = (await productionsUsing(doc._id)).filter((p) => p.status === 'active').map((p) => p._id);
    } catch (err) {
      fastify.log.warn({ err, connectionId: doc._id }, 'PATCH /api/v1/tams-connections/:id — DB query failed');
      return dbUnavailable(reply);
    }

    const updated: TamsConnectionDoc = {
      _id: doc._id,
      ...(doc._rev ? { _rev: doc._rev } : {}),
      type: 'tams-connection',
      name,
      gatewayUrl: target.gatewayUrl,
      authMode: target.authMode,
      modeOverridden: body.authMode !== undefined || doc.modeOverridden === true,
      ...(target.oscServiceId ? { oscServiceId: target.oscServiceId } : {}),
      ...(tokenEnc ? { tokenEnc } : {}),
      createdAt: doc.createdAt,
      updatedAt: new Date().toISOString(),
    };
    try {
      await getTamsConnectionsDb().insert(updated);
    } catch (err) {
      if (statusOf(err) === 409) {
        return reply.status(409).send({ error: 'The TAMS connection was changed concurrently; retry', statusCode: 409 });
      }
      fastify.log.warn({ err, connectionId: doc._id }, 'PATCH /api/v1/tams-connections/:id — DB write failed');
      return dbUnavailable(reply);
    }
    fastify.log.info(
      { connectionId: updated._id, authMode: updated.authMode, tokenSet: !!updated.tokenEnc },
      'TAMS connection updated',
    );
    return reply.send({
      ...toTamsConnectionView(updated),
      ...(active.length > 0 ? { appliesFrom: 'next-activation' } : {}),
    });
  });

  // Delete, refused while any production references the connection.
  fastify.delete<{ Params: { id: string } }>('/api/v1/tams-connections/:id', async (req, reply) => {
    const doc = await load(req.params.id, reply, 'DELETE /api/v1/tams-connections/:id');
    if (!doc) return reply;
    let productionIds: string[];
    try {
      productionIds = (await productionsUsing(doc._id)).map((p) => p._id);
    } catch (err) {
      fastify.log.warn({ err, connectionId: doc._id }, 'DELETE /api/v1/tams-connections/:id — reference lookup failed');
      return dbUnavailable(reply);
    }
    if (productionIds.length > 0) {
      return reply.status(409).send({
        error: `TAMS connection is used by ${productionIds.length} production(s) and cannot be deleted`,
        statusCode: 409,
        productionIds,
      });
    }
    try {
      await getTamsConnectionsDb().destroy(doc._id, doc._rev!);
    } catch (err) {
      if (statusOf(err) === 404) return notFound(reply);
      fastify.log.warn({ err, connectionId: doc._id }, 'DELETE /api/v1/tams-connections/:id — delete failed');
      return dbUnavailable(reply);
    }
    fastify.log.info({ connectionId: doc._id }, 'TAMS connection deleted');
    return reply.status(204).send();
  });

  // Test: credential, then GET <gatewayUrl>/service. Structured result at HTTP 200.
  fastify.post<{ Params: { id: string } }>('/api/v1/tams-connections/:id/test', async (req, reply) => {
    const doc = await load(req.params.id, reply, 'POST /api/v1/tams-connections/:id/test');
    if (!doc) return reply;
    const result = await testTamsConnection(doc);
    fastify.log.info(
      { connectionId: doc._id, authMode: doc.authMode, ok: result.ok, stage: result.stage },
      'TAMS connection tested',
    );
    return reply.send(result);
  });
};

export default tamsConnectionsRoutes;
