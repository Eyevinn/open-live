/**
 * Per-production replay capture to TAMS (OL-81 ticket 2, issue #646,
 * `docs/specs/tams-capture.md` §3.2, §3.3, ADR-015).
 *
 *   GET    /api/v1/productions/:id/tams-capture                       settings + defaults + capability + status
 *   PUT    /api/v1/productions/:id/tams-capture                       store settings (omitted = keep, null = default)
 *   DELETE /api/v1/productions/:id/tams-capture                       remove the settings (capture off)
 *   PUT    /api/v1/productions/:id/sources/:mixerInput/capture        flag one input for capture
 *
 * Behind the shared `API_KEY` gate. Settings are read at activation, so a
 * change made while the production is on air applies from the next one.
 * Every write is one insert of the freshly read doc per attempt, retried on a
 * CouchDB conflict up to MAX_DB_WRITE_RETRIES (the `…/record` route's loop).
 *
 * `status.flows` is the per-flow state from Strom's TAMS events, kept in
 * memory by `services/tams-capture-state.ts` (OL-81 ticket 4, #648).
 */

import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { z } from 'zod';
import { getDb, getTamsConnectionsDb } from '../db/index.js';
import type { ProductionDoc, ProductionSourceAssignment, TamsCaptureSettings } from '../db/types.js';
import { isDocConflictError, isDocNotFoundError } from '../lib/db-errors.js';
import { MIXER_INPUT_RE } from '../lib/input-recording.js';
import {
  TAMS_RETENTION_S_MAX,
  TAMS_RETENTION_S_MIN,
  TAMS_SEGMENT_MS_MAX,
  TAMS_SEGMENT_MS_MIN,
  TAMS_VIDEO_BITRATE_KBPS_MAX,
  TAMS_VIDEO_BITRATE_KBPS_MIN,
  capturedVia,
  effectiveTamsCaptureSettings,
  expectedDelayMs,
  tamsCaptureDefaults,
  tamsCaptureStatus,
} from '../lib/tams-capture.js';
import { getTamsCapability } from '../services/strom-tams-capability.js';
import { tamsRuntimeLookup } from '../services/tams-capture-state.js';

const MAX_DB_WRITE_RETRIES = 3;

const mixerInputSchema = z.string().max(20).regex(MIXER_INPUT_RE, 'mixerInput must match video_in_N format');

/** `null` = back to the instance default; omitted = keep the stored value. */
const nullableOptional = <T extends z.ZodTypeAny>(schema: T) => schema.nullable().optional();

const SettingsInput = z.object({
  enabled: z.boolean(),
  connectionId: nullableOptional(z.string().min(1).max(256)),
  program: nullableOptional(z.boolean()),
  segmentMs: nullableOptional(z.number().int().min(TAMS_SEGMENT_MS_MIN).max(TAMS_SEGMENT_MS_MAX)),
  retentionS: nullableOptional(
    z
      .number()
      .int()
      .refine((v) => v === 0 || (v >= TAMS_RETENTION_S_MIN && v <= TAMS_RETENTION_S_MAX), {
        message: `retentionS must be 0 or an integer from ${TAMS_RETENTION_S_MIN} to ${TAMS_RETENTION_S_MAX}`,
      }),
  ),
  container: nullableOptional(z.enum(['mpegts', 'mp4'])),
  videoBitrateKbps: nullableOptional(z.number().int().min(TAMS_VIDEO_BITRATE_KBPS_MIN).max(TAMS_VIDEO_BITRATE_KBPS_MAX)),
});
type SettingsInput = z.infer<typeof SettingsInput>;

const CaptureInput = z.object({ capture: z.boolean() });

const OPTIONAL_KEYS = ['connectionId', 'program', 'segmentMs', 'retentionS', 'container', 'videoBitrateKbps'] as const;

/**
 * The settings to store: `body` over `stored`, field by field (never a spread
 * of either, so nothing unknown is stored). Omitted keeps, `null` removes
 * (= the instance default).
 */
export function mergeTamsCaptureSettings(stored: TamsCaptureSettings | undefined, body: SettingsInput): TamsCaptureSettings {
  const next: Record<string, unknown> = { enabled: body.enabled };
  for (const key of OPTIONAL_KEYS) {
    const value = body[key];
    if (value === null) continue;
    const kept = value === undefined ? stored?.[key] : value;
    if (kept !== undefined) next[key] = kept;
  }
  return next as unknown as TamsCaptureSettings;
}

function isLive(doc: ProductionDoc): boolean {
  return doc.status === 'active' || doc.status === 'activating';
}

/** The GET body (spec §3.2). */
async function tamsCaptureBody(doc: ProductionDoc) {
  const defaults = tamsCaptureDefaults();
  const settings = effectiveTamsCaptureSettings(doc.tamsCapture, defaults);
  const status = tamsCaptureStatus(doc, tamsRuntimeLookup);
  const capability = await getTamsCapability();
  return {
    settings,
    defaults,
    expectedDelayMs: expectedDelayMs(settings.segmentMs),
    capability: { state: capability.state, ...(capability.reason ? { reason: capability.reason } : {}) },
    status,
  };
}

function productionNotFound(reply: FastifyReply) {
  return reply.status(404).send({ error: 'Production not found', statusCode: 404 });
}

function dbUnavailable(reply: FastifyReply) {
  return reply.status(503).send({ error: 'Database unavailable', statusCode: 503 });
}

const tamsCaptureRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get<{ Params: { id: string } }>('/api/v1/productions/:id/tams-capture', async (req, reply) => {
    let doc: ProductionDoc;
    try {
      doc = await getDb().get(req.params.id);
    } catch (err) {
      if (isDocNotFoundError(err)) return productionNotFound(reply);
      req.log.warn({ err }, 'GET /productions/:id/tams-capture — DB read failed');
      return dbUnavailable(reply);
    }
    return reply.send(await tamsCaptureBody(doc));
  });

  fastify.put<{ Params: { id: string } }>('/api/v1/productions/:id/tams-capture', async (req, reply) => {
    const body = SettingsInput.parse(req.body);

    // An unknown connection is a 400 (spec §3.2), checked once before the write loop.
    if (typeof body.connectionId === 'string') {
      try {
        await getTamsConnectionsDb().get(body.connectionId);
      } catch (err) {
        if (isDocNotFoundError(err)) {
          return reply.status(400).send({ error: 'TAMS connection not found', statusCode: 400 });
        }
        req.log.warn({ err }, 'PUT /productions/:id/tams-capture — connection read failed');
        return dbUnavailable(reply);
      }
    }

    for (let attempt = 0; attempt < MAX_DB_WRITE_RETRIES; attempt++) {
      let doc: ProductionDoc;
      try {
        doc = await getDb().get(req.params.id);
      } catch (err) {
        if (isDocNotFoundError(err)) return productionNotFound(reply);
        req.log.warn({ err }, 'PUT /productions/:id/tams-capture — DB read failed');
        return dbUnavailable(reply);
      }
      const tamsCapture = mergeTamsCaptureSettings(doc.tamsCapture, body);
      if (tamsCapture.enabled && !tamsCapture.connectionId) {
        return reply.status(400).send({ error: 'connectionId is required to enable replay capture', statusCode: 400 });
      }
      const updated: ProductionDoc = { ...doc, tamsCapture, updatedAt: new Date().toISOString() };
      let rev: string;
      try {
        rev = (await getDb().insert(updated)).rev;
      } catch (err) {
        if (isDocConflictError(err)) {
          if (attempt < MAX_DB_WRITE_RETRIES - 1) continue;
          return reply.status(409).send({ error: 'The production was changed concurrently; try again', statusCode: 409 });
        }
        req.log.warn({ err }, 'PUT /productions/:id/tams-capture — DB write failed');
        return dbUnavailable(reply);
      }
      return reply.send({
        ...(await tamsCaptureBody({ ...updated, _rev: rev })),
        appliesFrom: isLive(doc) ? 'next-activation' : 'now',
      });
    }
    return reply.status(409).send({ error: 'The production was changed concurrently; try again', statusCode: 409 });
  });

  fastify.delete<{ Params: { id: string } }>('/api/v1/productions/:id/tams-capture', async (req, reply) => {
    for (let attempt = 0; attempt < MAX_DB_WRITE_RETRIES; attempt++) {
      let doc: ProductionDoc;
      try {
        doc = await getDb().get(req.params.id);
      } catch (err) {
        if (isDocNotFoundError(err)) return productionNotFound(reply);
        req.log.warn({ err }, 'DELETE /productions/:id/tams-capture — DB read failed');
        return dbUnavailable(reply);
      }
      if (doc.tamsCapture === undefined) return reply.status(204).send();
      const { tamsCapture: _removed, ...rest } = doc;
      try {
        await getDb().insert({ ...rest, updatedAt: new Date().toISOString() });
      } catch (err) {
        if (isDocConflictError(err) && attempt < MAX_DB_WRITE_RETRIES - 1) continue;
        req.log.warn({ err }, 'DELETE /productions/:id/tams-capture — DB write failed');
        return dbUnavailable(reply);
      }
      return reply.status(204).send();
    }
    return dbUnavailable(reply);
  });

  // Flag one input for replay capture without touching the rest of its
  // assignment (spec §3.3). Same shape and retry loop as `…/record`.
  fastify.put<{ Params: { id: string; mixerInput: string } }>(
    '/api/v1/productions/:id/sources/:mixerInput/capture',
    async (req, reply) => {
      const mixerInputParsed = mixerInputSchema.safeParse(req.params.mixerInput);
      if (!mixerInputParsed.success) {
        return reply.status(400).send({ error: 'Invalid mixerInput format', statusCode: 400 });
      }
      const mixerInput = mixerInputParsed.data;
      const body = CaptureInput.parse(req.body);
      for (let attempt = 0; attempt < MAX_DB_WRITE_RETRIES; attempt++) {
        let doc: ProductionDoc;
        try {
          doc = await getDb().get(req.params.id);
        } catch (err) {
          if (isDocNotFoundError(err)) return productionNotFound(reply);
          req.log.warn({ err }, 'PUT /sources/:mixerInput/capture — DB read failed');
          return dbUnavailable(reply);
        }
        const current = doc.sources.find((s) => s.mixerInput === mixerInput);
        if (!current) return reply.status(404).send({ error: 'Source assignment not found', statusCode: 404 });
        const { capture: _previous, ...rest } = current;
        const updatedAssignment: ProductionSourceAssignment = body.capture ? { ...rest, capture: true } : rest;
        const sources = doc.sources.map((s) => (s.mixerInput === mixerInput ? updatedAssignment : s));
        const updated: ProductionDoc = { ...doc, sources, updatedAt: new Date().toISOString() };
        let rev: string;
        try {
          rev = (await getDb().insert(updated)).rev;
        } catch (err) {
          if (isDocConflictError(err) && attempt < MAX_DB_WRITE_RETRIES - 1) continue;
          req.log.warn({ err }, 'PUT /sources/:mixerInput/capture — DB write failed');
          return dbUnavailable(reply);
        }
        return reply.send({
          mixerInput,
          sourceId: current.sourceId,
          capture: body.capture,
          appliesFrom: 'next-activation',
          currentlyCapturing:
            doc.status === 'active' &&
            (doc.tamsCaptureRun?.flows ?? []).some((f) => f.role === 'iso' && f.mixerInput === mixerInput),
          captureEnabled: doc.tamsCapture?.enabled === true,
          capturedVia: capturedVia(sources, current.sourceId),
          _rev: rev,
        });
      }
      return dbUnavailable(reply);
    },
  );
};

export default tamsCaptureRoutes;
