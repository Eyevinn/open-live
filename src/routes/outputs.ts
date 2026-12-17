import type { FastifyPluginAsync } from 'fastify';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import { getOutputsDb, getDb, getStorageConnectionsDb } from '../db/index.js';
import {
  type OutputDoc,
  type ProductionDoc,
  type OutputStatus,
  type RtmpDestination,
  type StorageConnectionDoc,
  type TamsOutputSettings,
  isS3StorageConnection,
  isTamsStorageConnection,
} from '../db/types.js';
import { mutateProductionDoc, IDLE_PRODUCTION_STATUSES } from './productions.js';
import { deriveOutputStatus } from '../lib/production-health.js';
import { outputErrorsFor } from '../services/flow-health.js';
import { srtUrl } from '../lib/url-validation.js';
import { encryptAddressPassphrase, decryptAddressPassphrase } from '../lib/srt-passphrase-crypto.js';
import { encryptStreamKey } from '../lib/rtmp-credentials-crypto.js';
import { resolveIngestUrl, validateStreamKey } from '../lib/rtmp.js';
import { resolveSrtConnect, type SrtStromInfo } from '../lib/srt-connect.js';
import { srtCapabilitiesFor } from '../services/strom-capabilities.js';
import { config, isObjectStorageConfigured } from '../config.js';
import { DEFAULT_CONNECTION_ID } from '../lib/storage-connection.js';
import { isDocNotFoundError } from '../lib/db-errors.js';
import { srtWriteErrorBody, writeWithSrtAddress } from '../services/srt-address-write.js';
import {
  TAMS_RETENTION_S_MAX,
  TAMS_RETENTION_S_MIN,
  TAMS_SEGMENT_MS_MAX,
  TAMS_SEGMENT_MS_MIN,
  effectiveTamsOutputSettings,
  expectedDelayMs,
  tamsCaptureDefaults,
} from '../lib/tams-capture.js';
import { getTamsCapability } from '../services/strom-tams-capability.js';

const SRT_OUTPUT_TYPES = new Set(['mpegtssrt', 'efpsrt']);

/**
 * The outputs that are currently live: assigned to a production that is
 * `active` with a running Strom flow, each with whether it reported a pipeline
 * error in that run (issue #701: flow-health's `outputErrors`, in memory, no
 * Strom call). Used to derive `Output.status` (issue #255). Returns `null`
 * when the production DB is unreachable, so callers can surface `unknown`
 * rather than incorrectly reporting `down`.
 */
async function liveOutputIds(
  log: { warn: (obj: unknown, msg: string) => void },
): Promise<Map<string, { errored: boolean }> | null> {
  try {
    // findTrusted: literal selector written here, no request data (#257)
    const result = await getDb().findTrusted({
      selector: { type: 'production', status: 'active' },
      fields: ['_id', 'stromFlowId', 'outputAssignments'],
      limit: 200,
    });
    const live = new Map<string, { errored: boolean }>();
    for (const p of result.docs as unknown as ProductionDoc[]) {
      if (!p.stromFlowId) continue; // active but no live flow → not healthy
      const errored = new Set(p._id ? outputErrorsFor(p._id).map((e) => e.outputId) : []);
      for (const a of p.outputAssignments ?? []) {
        live.set(a.outputId, { errored: (live.get(a.outputId)?.errored ?? false) || errored.has(a.outputId) });
      }
    }
    return live;
  } catch (err) {
    log.warn({ err }, 'outputs — could not query productions for health derivation');
    return null;
  }
}

/**
 * Derive an output's health from the live-output map (issue #255). `null` means
 * the production DB was unreachable → `unknown`; otherwise membership decides
 * `healthy` vs `down`, and a live output with an `outputErrors` entry reads
 * `degraded` (issue #701, spec output-failure-reporting.md §3.2).
 */
function outputStatusFor(outputId: string, live: Map<string, { errored: boolean }> | null): OutputStatus {
  if (live === null) return deriveOutputStatus({ stromKnown: false, productionActive: false, flowRunning: false });
  const entry = live.get(outputId);
  const isLive = entry !== undefined;
  return deriveOutputStatus({ stromKnown: true, productionActive: isLive, flowRunning: isLive, errored: entry?.errored ?? false });
}

/**
 * True if `outputId` is assigned to any active/activating production. Used to
 * block a destructive mutation (delete, or an RTMP key/platform change) while a
 * production is live — the composed RTMP URL (`location`) is baked into the running flow at
 * activation time and there is no live-inject primitive, so a change would not
 * take effect until restart and must not silently diverge from what is on air
 * (spec §Error codes 409, ADR-004 security condition 10).
 */
async function outputInActiveProduction(outputId: string): Promise<boolean> {
  const allProds = await getDb().find({
    selector: { type: 'production' },
    fields: ['_id', 'status', 'outputAssignments'],
    limit: 200,
  });
  return allProds.docs.some((p) => {
    const prod = p as unknown as ProductionDoc;
    return (prod.status === 'active' || prod.status === 'activating') &&
      prod.outputAssignments?.some((a) => a.outputId === outputId);
  });
}

/**
 * Why a `recording` output with this `connectionId` has nowhere to upload to,
 * or null when it does (issue #534). A real connection must exist and name a
 * bucket; no connection (or the reserved `"default"`) needs the MINIO_* env, or
 * the default-off `RECORDING_LOCAL_ONLY` opt-in (the recording stays on Strom).
 */
async function recordingTargetError(connectionId: string | undefined): Promise<string | null> {
  if (!connectionId || connectionId === DEFAULT_CONNECTION_ID) {
    return isObjectStorageConfigured() || config.recordingLocalOnly
      ? null
      : 'Recording needs object storage: set the MINIO_* environment variables or choose a storage connection (connectionId)';
  }
  let conn: StorageConnectionDoc;
  try {
    conn = await getStorageConnectionsDb().get(connectionId);
  } catch (err) {
    // 404, or an id that names a document of another type (the type guard).
    if (isDocNotFoundError(err)) return 'Storage connection not found';
    throw err;
  }
  // A recording writes to S3; a TAMS gateway is not a recording target (OL-82).
  if (!isS3StorageConnection(conn)) {
    return `Storage connection ${connectionId} is a tams connection; a recording needs an s3 connection`;
  }
  // Recordings upload into the connection's default bucket (resolveStorageTarget).
  return conn.defaultBucket ? null : 'Storage connection has no default bucket';
}

const TAMS_NEEDS_TAMS_CONNECTION = 'A tams output needs a tams storage connection';

/**
 * Why a `tams` output cannot write through this `connectionId`, or null when
 * it can (OL-82 spec §3.2). It must be a stored storage connection of
 * `kind: 'tams'`; the reserved `"default"` is the env S3 store, so it is
 * refused like any `s3` connection. A database failure other than not-found
 * is thrown (the caller answers 503).
 */
async function tamsTargetError(connectionId: string): Promise<string | null> {
  if (connectionId === DEFAULT_CONNECTION_ID) return TAMS_NEEDS_TAMS_CONNECTION;
  let conn: StorageConnectionDoc;
  try {
    conn = await getStorageConnectionsDb().get(connectionId);
  } catch (err) {
    if (isDocNotFoundError(err)) return 'Storage connection not found';
    throw err;
  }
  return isTamsStorageConnection(conn) ? null : TAMS_NEEDS_TAMS_CONNECTION;
}

// `tams` output settings (OL-82 spec §3.2): same ranges as OL-81's capture settings.
const tamsSettingFields = {
  segmentMs: z.number().int().min(TAMS_SEGMENT_MS_MIN).max(TAMS_SEGMENT_MS_MAX),
  retentionS: z
    .number()
    .int()
    .refine((v) => v === 0 || (v >= TAMS_RETENTION_S_MIN && v <= TAMS_RETENTION_S_MAX), {
      message: `retentionS must be 0 or an integer from ${TAMS_RETENTION_S_MIN} to ${TAMS_RETENTION_S_MAX}`,
    }),
};
const TAMS_SETTING_KEYS = ['segmentMs', 'retentionS'] as const;

/**
 * Former `tams` settings (OL-93, issue #683): capture always writes MPEG-TS at
 * the storage encode rule's bitrate. For one release a request may still send
 * them, with any value including `null`: they are accepted, never stored, and
 * the response says so in `warnings`. A later release makes them a 400.
 */
const REMOVED_TAMS_SETTING_KEYS = ['container', 'videoBitrateKbps'] as const;
const removedTamsSettingFields = {
  container: z.unknown().optional(),
  videoBitrateKbps: z.unknown().optional(),
};

/** Create: every field optional (absent = instance default). Unknown keys are a 400. */
const TamsSettingsInput = z.object({
  segmentMs: tamsSettingFields.segmentMs.optional(),
  retentionS: tamsSettingFields.retentionS.optional(),
  ...removedTamsSettingFields,
}).strict();

/** Patch: omitted keeps the stored value, `null` goes back to the instance default. */
const TamsSettingsPatch = z.object({
  segmentMs: tamsSettingFields.segmentMs.nullable().optional(),
  retentionS: tamsSettingFields.retentionS.nullable().optional(),
  ...removedTamsSettingFields,
}).strict();
type TamsSettingsPatch = z.infer<typeof TamsSettingsPatch>;

/** One warning per removed setting the request sent (OL-93); empty when none. */
function removedTamsSettingWarnings(sent: Record<string, unknown> | undefined): string[] {
  if (!sent) return [];
  return REMOVED_TAMS_SETTING_KEYS
    .filter((key) => Object.prototype.hasOwnProperty.call(sent, key))
    .map((key) => `tams.${key} is no longer a setting and was ignored`);
}

/** The settings to store or return, field by field (never a spread, so nothing unknown is carried). */
function tamsSettingsOf(source: TamsOutputSettings | undefined): TamsOutputSettings {
  const out: Record<string, unknown> = {};
  for (const key of TAMS_SETTING_KEYS) {
    if (source?.[key] !== undefined) out[key] = source[key];
  }
  return out as TamsOutputSettings;
}

/** `patch` over `stored`, field by field: omitted keeps, `null` removes (= the instance default). */
function mergeTamsSettings(stored: TamsOutputSettings | undefined, patch: TamsSettingsPatch | undefined): TamsOutputSettings {
  const out: Record<string, unknown> = {};
  for (const key of TAMS_SETTING_KEYS) {
    const value = patch?.[key];
    if (value === null) continue;
    const kept = value === undefined ? stored?.[key] : value;
    if (kept !== undefined) out[key] = kept;
  }
  return out as TamsOutputSettings;
}

// RTMP destination fields on create/patch. `streamKey` is write-only (accepted
// here, never returned); `ingestUrl` is only honoured for the 'custom' platform
// — named presets resolve their ingest URL server-side from the static table.
const RtmpInput = z.object({
  platform: z.enum(['youtube', 'twitch', 'facebook', 'custom']),
  streamKey: z.string().optional(),
  ingestUrl: z.string().optional(),
});

const OutputInput = z.object({
  name: z.string().min(1).max(256),
  outputType: z.enum(['mpegtssrt', 'efpsrt', 'whep', 'recording', 'rtmp', 'tams']),
  url: z.string().optional(),
  rtmp: RtmpInput.optional(),
  // Optional storage connection for a `recording` output (issue #520). Absent =
  // the default (env) connection, exactly as today. Must exist (checked in the
  // handler, issue #534) so a bad id is a 400 here, not a silent upload failure.
  // Required on a `tams` output, where it must be a `tams` connection (OL-82).
  connectionId: z.string().min(1).max(128).optional(),
  // Writing settings of a `tams` output (OL-82 spec §3.2).
  tams: TamsSettingsInput.optional(),
}).superRefine((data, ctx) => {
  const isRtmp = data.outputType === 'rtmp';
  const isTams = data.outputType === 'tams';
  if (data.connectionId !== undefined && data.outputType !== 'recording' && !isTams) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['connectionId'], message: 'connectionId is only valid on a recording or tams output' });
  }
  if (isTams && data.connectionId === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['connectionId'], message: 'connectionId is required on a tams output' });
  }
  if (!isTams && data.tams !== undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['tams'], message: 'tams is only valid on a tams output' });
  }
  // A tams output writes to its storage connection; it has no SRT/RTMP address.
  if (isTams && data.url !== undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['url'], message: 'url is not valid on a tams output' });
  }
  // `rtmp` must be present on an rtmp output and absent on every other type.
  if (isRtmp && !data.rtmp) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['rtmp'], message: 'rtmp is required for an rtmp output' });
  }
  if (!isRtmp && data.rtmp) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['rtmp'], message: 'rtmp is only valid on an rtmp output' });
  }
  // `url` is an SRT-only field — reject it on an rtmp output so the key can
  // never be smeared into a URL / the derived connect address.
  if (isRtmp && data.url !== undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['url'], message: 'url is not valid on an rtmp output' });
  }
  if (SRT_OUTPUT_TYPES.has(data.outputType) && data.url) {
    try {
      srtUrl(data.url, { newValue: true });
    } catch (err) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['url'], message: err instanceof Error ? err.message : 'Invalid SRT URL' });
    }
  }
  if (isRtmp && data.rtmp) {
    // streamKey is required on create (non-empty, no control chars, no encv1:).
    try {
      validateStreamKey(data.rtmp.streamKey ?? '');
    } catch (err) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['rtmp', 'streamKey'], message: err instanceof Error ? err.message : 'Invalid streamKey' });
    }
    // Resolve/validate the ingest URL (named preset → static table; custom →
    // rtmp(s)-only, SSRF-checked operator URL).
    try {
      resolveIngestUrl(data.rtmp.platform, data.rtmp.ingestUrl);
    } catch (err) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['rtmp', 'ingestUrl'], message: err instanceof Error ? err.message : 'Invalid ingestUrl' });
    }
  }
});

const OutputPatch = z.object({
  name: z.string().min(1).max(256).optional(),
  url: z.string().optional(),
  rtmp: z.object({
    platform: z.enum(['youtube', 'twitch', 'facebook', 'custom']).optional(),
    streamKey: z.string().optional(),
    ingestUrl: z.string().optional(),
  }).optional(),
  // Re-point a recording output at a different storage connection (issue #520),
  // or a tams output at another tams connection (OL-82).
  connectionId: z.string().min(1).max(128).optional(),
  tams: TamsSettingsPatch.optional(),
});

/** Masks passphrase values in SRT URIs so credentials are never returned to clients. */
function maskSrtPassphrase(url: string): string {
  return url.replace(/([?&]passphrase=)[^&]*/gi, '$1***');
}

/**
 * The view of a `tams` output (OL-82 spec §3.2), built field by field: `tams`
 * is what is stored, `tamsEffective` fills in the instance defaults, and
 * `expectedDelayMs` is the ADR-015 budget for the effective segment length.
 * No `url`, `rtmp` or `status`.
 */
function toTamsApi(doc: OutputDoc) {
  const tamsEffective = effectiveTamsOutputSettings(doc.tams);
  return {
    id: doc._id,
    name: doc.name,
    outputType: doc.outputType,
    connectionId: doc.connectionId,
    tams: tamsSettingsOf(doc.tams),
    tamsEffective,
    expectedDelayMs: expectedDelayMs(tamsEffective.segmentMs),
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

function toApi(doc: OutputDoc, status?: OutputStatus, strom?: SrtStromInfo) {
  if (doc.outputType === 'tams') return toTamsApi(doc);
  // Destructure `rtmp` out of the spread so the stored object (which holds
  // `streamKeyEnc`) is NEVER echoed. We re-add an explicit, key-free projection
  // below — the API only ever exposes platform, ingestUrl, and a streamKeySet
  // boolean (ADR-004 security condition 1).
  const { _id, _rev, type, status: _persistedStatus, rtmp, ...rest } = doc;
  const api: Record<string, unknown> = { id: _id, ...rest };
  if (rtmp) {
    api['rtmp'] = {
      platform: rtmp.platform,
      ingestUrl: rtmp.ingestUrl,
      streamKeySet: !!rtmp.streamKeyEnc,
    };
  }
  // Passphrases are stored encrypted (encv1:...); decrypt before masking so the
  // mask matches on the "passphrase=" param regardless of storage form. Legacy
  // plaintext passphrases pass through decryption unchanged (issue #260).
  if (doc.url) {
    api['url'] = maskSrtPassphrase(decryptAddressPassphrase(doc.url));
  }
  // Surface a read-only, derived dial-in address for SRT outputs so operators
  // can see the connectable host, not just the bind port (issue #176). Omitted
  // for whep outputs and for SRT outputs with no bind URL (those are inert).
  // Derive from the decrypted URL — resolveSrtConnect only reads host/port/mode,
  // which are cleartext, and its output never carries the passphrase param.
  if (SRT_OUTPUT_TYPES.has(doc.outputType) && doc.url) {
    // A relay address (`srt+relay://<id>[@<relay>]`) resolves to that relay's public
    // address plus `streamid=<id>`; a mode Strom reports as unsupported adds `warning`.
    const connect = resolveSrtConnect(decryptAddressPassphrase(doc.url), {
      stromUrl: config.stromUrl,
      srtPublicHost: config.srtPublicHost,
      strom,
    });
    if (connect) api['connect'] = connect;
  }
  // Derived output health (issue #255). Computed on read from the owning
  // production's live flow state, not persisted, so it is always current.
  if (status !== undefined) api['status'] = status;
  return api;
}

const outputsRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/api/v1/outputs', async (_req, reply) => {
    const db = getOutputsDb();
    let result: Awaited<ReturnType<typeof db.find>>;
    try {
      result = await db.find({ selector: { type: 'output' } });
    } catch (err) {
      fastify.log.warn({ err }, 'GET /api/v1/outputs — DB query failed');
      return reply.status(503).send({ error: 'Database unavailable' });
    }
    const docs = Array.isArray(result?.docs) ? result.docs : [];
    const [live, strom] = await Promise.all([liveOutputIds(fastify.log), srtCapabilitiesFor(docs.map((d) => d.url))]);
    return reply.send(docs.map((doc) => toApi(doc, outputStatusFor(doc._id, live), strom)));
  });

  // What Studio needs for a tams output form before an output exists (OL-82
  // spec §3.2). Registered before `/api/v1/outputs/:id`; a static route wins in
  // Fastify anyway, and output ids are `output-<uuid>`, so there is no clash.
  fastify.get('/api/v1/outputs/tams-defaults', async (_req, reply) => {
    const defaults = tamsCaptureDefaults();
    const capability = await getTamsCapability();
    return reply.send({
      defaults: {
        segmentMs: defaults.segmentMs,
        retentionS: defaults.retentionS,
        maxInputs: defaults.maxInputs,
      },
      ranges: {
        segmentMs: [TAMS_SEGMENT_MS_MIN, TAMS_SEGMENT_MS_MAX],
        retentionS: [TAMS_RETENTION_S_MIN, TAMS_RETENTION_S_MAX],
      },
      capability: { state: capability.state, ...(capability.reason ? { reason: capability.reason } : {}) },
    });
  });

  fastify.post('/api/v1/outputs', async (req, reply) => {
    const body = OutputInput.parse(req.body);
    // A 'recording' output needs somewhere to upload to — Strom's recorder writes
    // local files that open-live uploads to object storage on deactivate. Accept
    // it when the named storage connection resolves, or (no connection) when the
    // MINIO_* env store is configured; otherwise 400 (issues #41, #534).
    if (body.outputType === 'recording') {
      const targetError = await recordingTargetError(body.connectionId);
      if (targetError) return reply.status(400).send({ error: targetError, statusCode: 400 });
    }
    const id = `output-${randomUUID()}`;
    // A tams output writes through a `tams` storage connection (OL-82 spec §3.2).
    // It leases no SRT port and has no url; settings are stored field by field.
    if (body.outputType === 'tams') {
      const connectionId = body.connectionId!; // superRefine guarantees presence
      try {
        const targetError = await tamsTargetError(connectionId);
        if (targetError) return reply.status(400).send({ error: targetError, statusCode: 400 });
      } catch (err) {
        fastify.log.warn({ connectionId, error: err instanceof Error ? err.message : String(err) }, 'POST /api/v1/outputs — storage connection read failed');
        return reply.status(503).send({ error: 'Database unavailable', statusCode: 503 });
      }
      const now = new Date().toISOString();
      const doc: OutputDoc = {
        _id: id,
        type: 'output',
        name: body.name,
        outputType: 'tams',
        connectionId,
        tams: tamsSettingsOf(body.tams),
        createdAt: now,
        updatedAt: now,
      };
      try {
        await getOutputsDb().insert(doc);
      } catch (err) {
        fastify.log.warn({ outputId: id, error: err instanceof Error ? err.message : String(err) }, 'POST /api/v1/outputs — insert failed');
        return reply.status(503).send({ error: 'Database unavailable', statusCode: 503 });
      }
      const warnings = removedTamsSettingWarnings(body.tams);
      return reply.status(201).send({ ...toApi(doc), ...(warnings.length > 0 ? { warnings } : {}) });
    }
    // RTMP is an outbound connect to the platform — it leases NO SRT listener
    // port (unlike the SRT-listener path below), so skip that branch entirely.
    // The ingest URL is resolved server-side (named preset → static table; a
    // 'custom' URL was scheme/SSRF-validated in the schema) and the stream key
    // is encrypted at rest under RTMP_CREDENTIALS_KEY. `url` is never populated.
    if (body.outputType === 'rtmp') {
      const rtmpBody = body.rtmp!; // superRefine guarantees presence + valid key
      const ingestUrl = resolveIngestUrl(rtmpBody.platform, rtmpBody.ingestUrl);
      const now = new Date().toISOString();
      const doc: OutputDoc = {
        _id: id,
        type: 'output',
        name: body.name,
        outputType: 'rtmp',
        rtmp: {
          platform: rtmpBody.platform,
          ingestUrl,
          // Encrypt the raw key before it touches CouchDB. Validation already
          // rejected an `encv1:` prefix, so this always produces ciphertext
          // (given a configured key) — a key beginning with `encv1:` can never
          // be stored plaintext (ADR-004 security condition 4).
          streamKeyEnc: encryptStreamKey(rtmpBody.streamKey!),
        },
        createdAt: now,
        updatedAt: now,
      };
      await getOutputsDb().insert(doc);
      return reply.status(201).send(toApi(doc));
    }
    const buildDoc = (url: string | undefined): OutputDoc => {
      const now = new Date().toISOString();
      return {
        _id: id,
        type: 'output',
        name: body.name,
        outputType: body.outputType,
        // Encrypt any embedded SRT passphrase before it touches CouchDB (issue #260).
        url: url !== undefined ? encryptAddressPassphrase(url) : url,
        // Storage connection for a recording output (issue #520); absent = default.
        ...(body.outputType === 'recording' && body.connectionId ? { connectionId: body.connectionId } : {}),
        createdAt: now,
        updatedAt: now,
      };
    };
    if (!SRT_OUTPUT_TYPES.has(body.outputType) || !body.url) {
      const doc = buildDoc(body.url);
      await getOutputsDb().insert(doc);
      return reply.status(201).send(toApi(doc));
    }
    // An SRT output may hold something on the shared Strom, like an SRT source:
    // a listener port (same lease, same `srt://:0` assignment) or a relay id
    // (`srt+relay://auto` generates one, stored once and kept from then on).
    // Neither may be held by another source or output.
    const result = await writeWithSrtAddress({
      address: body.url,
      self: { kind: 'output', id },
      log: fastify.log,
      write: async (url) => {
        const doc = buildDoc(url);
        const written = await getOutputsDb().insert(doc);
        return { value: doc, undo: async () => { await getOutputsDb().destroy(id, written.rev); } };
      },
    });
    if (!result.ok) return reply.status(result.statusCode).send(srtWriteErrorBody(result));
    return reply.status(201).send(toApi(result.value, undefined, await srtCapabilitiesFor([result.value.url])));
  });

  fastify.get<{ Params: { id: string } }>('/api/v1/outputs/:id', async (req, reply) => {
    try {
      const doc = await getOutputsDb().get(req.params.id);
      const [live, strom] = await Promise.all([liveOutputIds(fastify.log), srtCapabilitiesFor([doc.url])]);
      return reply.send(toApi(doc, outputStatusFor(doc._id, live), strom));
    } catch {
      return reply.status(404).send({ error: 'Output not found', statusCode: 404 });
    }
  });

  fastify.patch<{ Params: { id: string } }>('/api/v1/outputs/:id', async (req, reply) => {
    const body = OutputPatch.parse(req.body);
    try {
      const doc = await getOutputsDb().get(req.params.id);

      // Separate the rtmp patch from the generic field spread so a plaintext
      // streamKey is NEVER written straight onto the persisted doc.
      const { rtmp: rtmpPatch, tams: tamsPatch, ...scalarPatch } = body;

      // Field/type coherence: rtmp fields only on an rtmp output; url only off it.
      if (rtmpPatch && doc.outputType !== 'rtmp') {
        return reply.status(400).send({ error: 'rtmp is only valid on an rtmp output', statusCode: 400 });
      }
      if (doc.outputType === 'rtmp' && body.url !== undefined) {
        return reply.status(400).send({ error: 'url is not valid on an rtmp output', statusCode: 400 });
      }
      if (tamsPatch !== undefined && doc.outputType !== 'tams') {
        return reply.status(400).send({ error: 'tams is only valid on a tams output', statusCode: 400 });
      }
      if (doc.outputType === 'tams' && body.url !== undefined) {
        return reply.status(400).send({ error: 'url is not valid on a tams output', statusCode: 400 });
      }
      if (body.connectionId !== undefined && doc.outputType !== 'recording' && doc.outputType !== 'tams') {
        return reply.status(400).send({ error: 'connectionId is only valid on a recording or tams output', statusCode: 400 });
      }
      if (body.connectionId !== undefined && doc.outputType === 'recording') {
        const targetError = await recordingTargetError(body.connectionId);
        if (targetError) return reply.status(400).send({ error: targetError, statusCode: 400 });
      }

      // ---- tams patch (OL-82 spec §3.2) ----
      // Allowed while a production using it is on air: settings are read at
      // activation, so `appliesFrom` says when the change takes effect.
      if (doc.outputType === 'tams') {
        let active: boolean;
        try {
          if (body.connectionId !== undefined) {
            const targetError = await tamsTargetError(body.connectionId);
            if (targetError) return reply.status(400).send({ error: targetError, statusCode: 400 });
          }
          active = await outputInActiveProduction(doc._id);
        } catch (err) {
          fastify.log.warn({ outputId: doc._id, error: err instanceof Error ? err.message : String(err) }, 'PATCH /api/v1/outputs/:id — DB read failed');
          return reply.status(503).send({ error: 'Database unavailable', statusCode: 503 });
        }
        const updated: OutputDoc = {
          _id: doc._id,
          _rev: doc._rev,
          type: 'output',
          name: body.name ?? doc.name,
          outputType: 'tams',
          connectionId: body.connectionId ?? doc.connectionId,
          tams: mergeTamsSettings(doc.tams, tamsPatch),
          createdAt: doc.createdAt,
          updatedAt: new Date().toISOString(),
        };
        try {
          await getOutputsDb().insert(updated);
        } catch (err) {
          fastify.log.warn({ outputId: doc._id, error: err instanceof Error ? err.message : String(err) }, 'PATCH /api/v1/outputs/:id — write failed');
          return reply.status(503).send({ error: 'Database unavailable', statusCode: 503 });
        }
        const warnings = removedTamsSettingWarnings(tamsPatch);
        return reply.send({
          ...toTamsApi(updated),
          appliesFrom: active ? 'next-activation' : 'now',
          ...(warnings.length > 0 ? { warnings } : {}),
        });
      }

      // ---- RTMP patch: re-resolve ingestUrl, re-encrypt/clear/keep key ----
      let rtmpDoc: RtmpDestination | undefined = doc.rtmp;
      if (doc.outputType === 'rtmp' && rtmpPatch) {
        const mutatesCredential =
          rtmpPatch.platform !== undefined || rtmpPatch.streamKey !== undefined || rtmpPatch.ingestUrl !== undefined;
        // Block key/platform mutation while the destination is live (409) — the
        // composed RTMP URL (`location`) is baked into the running flow at activation time and
        // there is no live-inject primitive (ADR-004 security condition 10).
        if (mutatesCredential && (await outputInActiveProduction(doc._id))) {
          return reply.status(409).send({ error: 'Output is used in an active production', statusCode: 409 });
        }
        const current = doc.rtmp ?? { platform: 'custom' as const, ingestUrl: '' };
        const platform = rtmpPatch.platform ?? current.platform;
        // Re-resolve the ingest URL (named preset → static table; custom → the
        // new or existing operator URL). 400 on unknown platform / bad custom URL.
        let ingestUrl: string;
        try {
          const customUrl = rtmpPatch.ingestUrl ?? (current.platform === 'custom' ? current.ingestUrl : undefined);
          ingestUrl = resolveIngestUrl(platform, customUrl);
        } catch (err) {
          return reply.status(400).send({ error: err instanceof Error ? err.message : 'Invalid rtmp destination', statusCode: 400 });
        }
        // streamKey: omitted → keep stored ciphertext; "" → clear; else validate
        // + re-encrypt (mirrors the SRT "leave URL as-is when patch omits it").
        let streamKeyEnc = current.streamKeyEnc;
        if (rtmpPatch.streamKey !== undefined) {
          if (rtmpPatch.streamKey === '') {
            streamKeyEnc = undefined;
          } else {
            try {
              validateStreamKey(rtmpPatch.streamKey);
            } catch (err) {
              return reply.status(400).send({ error: err instanceof Error ? err.message : 'Invalid streamKey', statusCode: 400 });
            }
            streamKeyEnc = encryptStreamKey(rtmpPatch.streamKey);
          }
        }
        rtmpDoc = { platform, ingestUrl, ...(streamKeyEnc !== undefined ? { streamKeyEnc } : {}) };
      }

      // Validate the effective URL if output type is SRT-based. Validate against
      // the plaintext form — a new body.url is already plaintext, while the
      // stored doc.url may hold an encrypted passphrase.
      const effectiveUrl = body.url ?? (doc.url ? decryptAddressPassphrase(doc.url) : doc.url);
      if (SRT_OUTPUT_TYPES.has(doc.outputType) && effectiveUrl) {
        try {
          // A sent URL is checked as GStreamer reads it; the stored one (a
          // patch without a url) only by the older, lenient rules.
          srtUrl(effectiveUrl, { newValue: body.url !== undefined });
        } catch (err) {
          return reply.status(400).send({ error: err instanceof Error ? err.message : 'Invalid SRT URL' });
        }
      }
      // A new SRT URL that holds something on the shared Strom (listener port,
      // relay id) is resolved and checked like on create. A rename is not, so it
      // never fails because an older output predates the lease. `:0` / `auto`
      // keep what the output already holds, so the dial-in address never changes.
      const resolveSrt = SRT_OUTPUT_TYPES.has(doc.outputType) && body.url !== undefined && !!effectiveUrl;
      // Encrypt the passphrase in an updated URL before persisting. When the
      // patch leaves the URL untouched, keep the already-stored value as-is.
      const urlPatch = body.url !== undefined
        ? { url: encryptAddressPassphrase(body.url) }
        : {};
      // Spread only the scalar patch (name/url) — never the raw rtmp patch, which
      // would smear a plaintext streamKey onto the doc. The rtmp object is
      // rebuilt above (ciphertext only) and replaces the stored one wholesale so
      // a cleared key does not linger.
      const rtmpUpdate = doc.outputType === 'rtmp' ? { rtmp: rtmpDoc } : {};
      const updated: OutputDoc = { ...doc, ...scalarPatch, ...urlPatch, ...rtmpUpdate, updatedAt: new Date().toISOString() };
      if (resolveSrt) {
        let rev = doc._rev;
        const result = await writeWithSrtAddress({
          address: effectiveUrl!,
          self: { kind: 'output', id: doc._id },
          keepFrom: doc.url ?? null,
          log: fastify.log,
          write: async (url) => {
            const next: OutputDoc = { ...updated, _rev: rev, url: encryptAddressPassphrase(url) };
            rev = (await getOutputsDb().insert(next))?.rev ?? rev;
            return {
              value: next,
              undo: async () => {
                rev = (await getOutputsDb().insert({ ...doc, _rev: rev }))?.rev ?? rev;
              },
            };
          },
        });
        if (!result.ok) return reply.status(result.statusCode).send(srtWriteErrorBody(result));
        return reply.send(toApi(result.value, undefined, await srtCapabilitiesFor([result.value.url])));
      }
      await getOutputsDb().insert(updated);
      return reply.send(toApi(updated, undefined, await srtCapabilitiesFor([updated.url])));
    } catch (err: unknown) {
      if (err && typeof err === 'object' && 'statusCode' in err && (err as { statusCode: number }).statusCode === 404) {
        return reply.status(404).send({ error: 'Output not found', statusCode: 404 });
      }
      throw err;
    }
  });

  fastify.delete<{ Params: { id: string } }>('/api/v1/outputs/:id', async (req, reply) => {
    try {
      const doc = await getOutputsDb().get(req.params.id);

      // Block deletion if output is used by an active/activating production
      const allProds = await getDb().find({
        selector: { type: 'production' },
        fields: ['_id', 'name', 'status', 'outputAssignments', 'deletionWarnings'],
        limit: 200,
      });
      const activeInUse = allProds.docs.some((p) => {
        const prod = p as unknown as ProductionDoc;
        return (prod.status === 'active' || prod.status === 'activating') &&
          prod.outputAssignments?.some((a) => a.outputId === req.params.id);
      });
      if (activeInUse) {
        return reply.status(409).send({ error: 'Output is used in an active production', statusCode: 409 });
      }

      // Remove references from every production that is not on air (`inactive`
      // and `ended`, #633) and record a warning — re-derived from the freshly
      // read doc on every write attempt so overlapping deletes both land.
      for (const p of allProds.docs) {
        const prod = p as unknown as ProductionDoc;
        if (!IDLE_PRODUCTION_STATUSES.includes(prod.status)) continue;
        if (!(prod.outputAssignments ?? []).some((a) => a.outputId === req.params.id)) continue;
        await mutateProductionDoc(prod._id, (fresh) => {
          if (!IDLE_PRODUCTION_STATUSES.includes(fresh.status)) return null;
          const current = fresh.outputAssignments ?? [];
          const outputAssignments = current.filter((a) => a.outputId !== req.params.id);
          if (outputAssignments.length === current.length) return null;
          return {
            ...fresh,
            outputAssignments,
            deletionWarnings: [...(fresh.deletionWarnings ?? []), { type: 'output', name: doc.name }],
          };
        });
      }

      await getOutputsDb().destroy(doc._id, doc._rev!);
      return reply.status(204).send();
    } catch (err: unknown) {
      if (err && typeof err === 'object' && 'statusCode' in err && (err as { statusCode: number }).statusCode === 404) {
        return reply.status(404).send({ error: 'Output not found' });
      }
      throw err;
    }
  });
};

export default outputsRoutes;
