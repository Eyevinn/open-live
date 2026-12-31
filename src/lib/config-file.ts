/**
 * Open Live config file (OL-78a, issue #637; format in #636).
 *
 * A JSON file that holds an instance's I/O setup (`kind: "io"`) or one
 * production and the I/O it uses (`kind: "production"`), so a setup can be
 * saved and restored on this or another instance. This module owns:
 *  - the zod schemas for the envelope and for every item shape, and
 *  - the pure builders that turn stored documents into a file.
 *
 * Rules the builders follow (all from #636):
 *  - Every item carries its exported document id as `ref`; every reference
 *    inside the file (production assignments, macro targets, a source's
 *    gateway, a clip source's, recording output's or `tams` output's storage
 *    connection) points at a `ref` in the same file.
 *  - TAMS (OL-82, `docs/specs/tams-storage-output.md` §6) is a storage
 *    connection of `kind: 'tams'` in `storage` and an output of type `tams` in
 *    `outputs`; the production's `tams` output assignment carries `feeds`
 *    (the program and the sources it captures, by source reference).
 *  - Secrets are never written. A secret field becomes `secretSet: boolean`
 *    (`whipKeySet` for the intercom connection's second key). The SRT
 *    passphrase lives inside a source's `address` / an SRT output's `url`: the
 *    `passphrase=` parameter is removed and the item gets `passphraseSet`.
 *  - Runtime state is left out by construction: every item is an explicit
 *    whitelist projection, never a spread of the stored document.
 *
 * The import side (plan, apply) is OL-78b/c (#638, #639); its wire contract is
 * documented in `docs/openapi.yaml` next to this file's schema.
 */

import { readFileSync } from 'fs';
import { z } from './zod.js';
import {
  MULTI_FEED_OUTPUT_TYPES,
  PROGRAM_FLAG_OUTPUT_TYPES,
  isTamsStorageConnection,
  type GatewayDoc,
  type GraphicDoc,
  type IntercomConnectionDoc,
  type MacroAction,
  type OutputDoc,
  type OutputFeeds,
  type ProductionDoc,
  type ProgramFeeds,
  type SourceDoc,
  type StorageConnectionDoc,
  type TamsOutputSettings,
} from '../db/types.js';
import { VIRTUAL_SOURCES } from './audio-channels.js';
import { DEFAULT_CONNECTION_ID } from './storage-connection.js';
import { dskInputSchema, effectiveDskAssignments } from './dsk.js';
import { DEFAULT_TAMS_OSC_SERVICE_ID } from './tams-connection.js';
import {
  TAMS_RETENTION_S_MAX,
  TAMS_RETENTION_S_MIN,
  TAMS_SEGMENT_MS_MAX,
  TAMS_SEGMENT_MS_MIN,
} from './tams-capture.js';
import { FEEDS_SOURCES_MAX, mergeFeeds, recordsProgram } from './output-feeds.js';

export const CONFIG_FILE_FORMAT = 'open-live-config';
/** The highest file `schemaVersion` this server reads and the one it writes. */
export const CONFIG_SCHEMA_VERSION = 1;

/**
 * I/O file sections, in the order they are written. TAMS has no section of its
 * own (OL-82 §6): its gateways are in `storage` and its outputs in `outputs`.
 */
export const IO_SECTIONS = ['sources', 'gateways', 'storage', 'intercom', 'graphics', 'outputs', 'recordings'] as const;
export type IoSection = (typeof IO_SECTIONS)[number];

/** Dependency arrays of a production file (same item shapes as the I/O file). */
export const PRODUCTION_DEPENDENCY_SECTIONS = ['sources', 'gateways', 'storage', 'graphics', 'outputs', 'recordings'] as const;

export function isIoSection(value: string): value is IoSection {
  return (IO_SECTIONS as readonly string[]).includes(value);
}

/** Built-in sources a production can assign that have no source document (kept by id, not by ref). */
export const BUILTIN_SOURCE_IDS = Object.keys(VIRTUAL_SOURCES);

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const ref = z.string().min(1).max(256);
const name = z.string().min(1).max(256);

const timerange = z.string().min(1).max(256);

/** A clip source's reference with the storage connection id replaced by `storageRef`. */
export const ClipItemSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('url'), url: z.string().min(1), timerange: timerange.optional() }),
  z.object({
    type: z.literal('s3'),
    bucket: z.string().min(1).max(256),
    key: z.string().min(1).max(1024),
    timerange: timerange.optional(),
    /** Absent = the instance's default (env) storage. */
    storageRef: ref.optional(),
  }),
  z.object({ type: z.literal('tams'), store: z.string().min(1), flowId: z.string().min(1), timerange }),
]);

export const SourceItemSchema = z.object({
  ref,
  name,
  streamType: z.enum(['srt', 'efp', 'whip', 'html', 'clip', 'test1', 'test2']),
  /** Absent for a clip source (see `clip`). SRT/EFP: the `passphrase=` parameter removed. */
  address: z.string().optional(),
  /** Clip sources only: the clip reference. */
  clip: ClipItemSchema.optional(),
  /** SRT/EFP only: whether the stored address carried a passphrase. */
  passphraseSet: z.boolean().optional(),
  liveCamera: z.boolean().optional(),
  latency: z.number().int().optional(),
  audioStreamIndex: z.number().int().min(0).optional(),
  /** SRT/EFP only: the selected audio tracks and their labels (issue #681). */
  audioTracks: z.array(z.number().int().min(0)).optional(),
  audioTrackLabels: z.array(z.string()).optional(),
  /** HTML sources only. `header.value` is never written; see `secretSet`. */
  auth: z
    .object({
      mode: z.enum(['header', 'profile']),
      header: z.object({ name: z.string().min(1).max(64) }).optional(),
    })
    .optional(),
  /** HTML header-auth sources only: whether a header value is stored. */
  secretSet: z.boolean().optional(),
  /** Gateway-registered sources: the gateway's `ref`, and the gateway input it came from when known. */
  gatewayRef: ref.optional(),
  gatewayInput: z.string().optional(),
});

/** A gateway's per-gateway token is never written; a restored gateway is issued a new one. */
export const GatewayItemSchema = z.object({ ref, name });

/** An S3-compatible storage connection. */
export const S3StorageItemSchema = z.object({
  ref,
  kind: z.literal('s3'),
  name,
  endpoint: z.string().min(1),
  useSsl: z.boolean(),
  region: z.string(),
  accessKey: z.string(),
  defaultBucket: z.string().optional(),
  role: z.enum(['clip', 'recording', 'both']),
  /** Whether a secret key is stored. */
  secretSet: z.boolean(),
});

/**
 * A TAMS gateway storage connection (OL-82 §6). The static token is never
 * written; `secretSet` says whether one is stored.
 */
export const TamsStorageItemSchema = z.object({
  ref,
  kind: z.literal('tams'),
  name,
  gatewayUrl: z.string().min(1).max(2048),
  authMode: z.enum(['osc', 'static']),
  /**
   * Legacy (files saved before OL-84, e.g. v0.10.0): read and ignored on
   * import — the mode always follows the gateway host. Never written.
   */
  modeOverridden: z.boolean().optional(),
  /** `osc` only. */
  oscServiceId: z.string().regex(/^[a-z0-9-]{1,64}$/).optional(),
  /** Whether a static token is stored. */
  secretSet: z.boolean(),
});

/** A storage item without `kind` is an `s3` one (files are written with `kind` always). */
function withStorageKind(value: unknown): unknown {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && (value as { kind?: unknown }).kind === undefined
    ? { ...value, kind: 's3' }
    : value;
}

/** A storage connection, a union on `kind` (absent = `s3`). */
export const StorageItemSchema = z.preprocess(
  withStorageKind,
  z.discriminatedUnion('kind', [S3StorageItemSchema, TamsStorageItemSchema]),
);

export const IntercomItemSchema = z.object({
  ref,
  url: z.string().min(1),
  mode: z.enum(['osc', 'direct']),
  modeOverridden: z.boolean(),
  /** Whether a manager API key is stored (direct mode). */
  secretSet: z.boolean(),
  /** Whether a manager WHIP/WHEP key is stored (direct mode). */
  whipKeySet: z.boolean(),
});

export const GraphicItemSchema = z.object({ ref, name, url: z.string().min(1) });

/**
 * A `tams` output's writing settings (OL-82 §3.2, §6); absent field = the
 * instance default, as stored. Not strict: a file exported before OL-93 (issue
 * #683) may carry `container` and `videoBitrateKbps`, which are no longer
 * settings; parsing strips them, so the file imports without error.
 */
export const TamsOutputSettingsItemSchema = z.object({
  segmentMs: z.number().int().min(TAMS_SEGMENT_MS_MIN).max(TAMS_SEGMENT_MS_MAX).optional(),
  retentionS: z
    .number()
    .int()
    .refine((v) => v === 0 || (v >= TAMS_RETENTION_S_MIN && v <= TAMS_RETENTION_S_MAX), {
      message: `retentionS must be 0 or ${TAMS_RETENTION_S_MIN} to ${TAMS_RETENTION_S_MAX}`,
    })
    .optional(),
});

export const OutputItemSchema = z.object({
  ref,
  name,
  outputType: z.enum(['mpegtssrt', 'efpsrt', 'whep', 'recording', 'rtmp', 'tams']),
  /** SRT outputs: the `passphrase=` parameter removed. */
  url: z.string().optional(),
  /** SRT outputs only: whether the stored URL carried a passphrase. */
  passphraseSet: z.boolean().optional(),
  /** RTMP outputs only. The stream key is never written; see `secretSet`. */
  rtmp: z
    .object({
      platform: z.enum(['youtube', 'twitch', 'facebook', 'custom']),
      ingestUrl: z.string().min(1),
    })
    .optional(),
  /** RTMP outputs only: whether a stream key is stored. */
  secretSet: z.boolean().optional(),
  /**
   * Recording outputs: the (`s3`) storage connection's `ref`; absent = the
   * default (env) storage. `tams` outputs: the `tams` storage connection's
   * `ref`, required.
   */
  storageRef: ref.optional(),
  /** `tams` outputs only: the writing settings. */
  tams: TamsOutputSettingsItemSchema.optional(),
});

const sourceTarget = {
  /** A source in the file. */
  sourceRef: ref.optional(),
  /** A built-in source with no document (`Whip`, `__test1__`, `__test2__`), kept by id. */
  builtinSource: z.string().optional(),
};

export const ProductionSourceAssignmentItemSchema = z.object({
  ...sourceTarget,
  mixerInput: z.string().min(1).max(20),
  returnFeed: z
    .object({ synced: z.enum(['program', 'program-minus']), lowLatency: z.boolean().optional() })
    .optional(),
  commentatorPreview: z.boolean().optional(),
  record: z.enum(['off', 'transcode']).optional(),
});

/**
 * What a multi-feed (`tams`) output assignment receives (OL-82 §3.3, §6): the
 * program and/or sources, each referenced like everywhere else in the file.
 * On a `recording` assignment only `program` (OL-86): `sources` is refused
 * there, and the item is written only when program is off.
 */
export const OutputFeedsItemSchema = z.object({
  program: z.boolean(),
  /** `tams` only; absent there = no sources. */
  sources: z.array(z.object(sourceTarget)).max(FEEDS_SOURCES_MAX).optional(),
});

export const OutputAssignmentItemSchema = z.object({
  outputRef: ref,
  /** Only on an assignment of a `tams` output, or `{ program: false }` on a `recording` one. */
  feeds: OutputFeedsItemSchema.optional(),
});

export const MacroActionItemSchema = z.object({
  type: z.enum(['CUT', 'TRANSITION', 'TAKE', 'GRAPHIC_ON', 'GRAPHIC_OFF', 'DSK_TOGGLE']),
  ...sourceTarget,
  transitionType: z.string().optional(),
  durationMs: z.number().optional(),
  /** An overlay in the production's own `graphics`. */
  overlayRef: ref.optional(),
  layer: z.number().int().optional(),
  visible: z.boolean().optional(),
});

export const ProductionItemSchema = z.object({
  ref,
  name,
  values: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  sources: z.array(ProductionSourceAssignmentItemSchema),
  /** One graphic per DSK pad: a pad listed twice would repeat the flow's DSK element ids (issue #764). */
  graphicAssignments: z.array(z.object({ graphicRef: ref, dskInput: dskInputSchema })).superRefine((items, ctx) => {
    const seen = new Set<string>();
    items.forEach((item, i) => {
      if (seen.has(item.dskInput)) {
        ctx.addIssue({ code: 'custom', path: [i, 'dskInput'], message: `DSK pad ${item.dskInput} is assigned more than once` });
      }
      seen.add(item.dskInput);
    });
  }),
  /** The production's own overlays. `active` is not saved: they restore as off. */
  graphics: z.array(z.object({ ref, name: z.string(), template: z.string(), params: z.record(z.string(), z.unknown()) })),
  outputAssignments: z.array(OutputAssignmentItemSchema),
  /** Kept as stored: zones and transforms use mixer input numbers from the template, not ids. */
  pipConfigs: z.array(
    z.object({
      bg: z.number().nullable(),
      zones: z.array(z.record(z.string(), z.unknown())),
      transforms: z.record(z.string(), z.unknown()).optional(),
    }),
  ),
  macros: z.array(
    z.object({
      ref,
      slot: z.number().int().min(0).max(7),
      label: z.string(),
      color: z.string(),
      actions: z.array(MacroActionItemSchema),
    }),
  ),
  /** Per audio element (`ch1`, `main`, …): stage → parameters. */
  audioProcessing: z.record(z.string(), z.record(z.string(), z.record(z.string(), z.unknown()))).optional(),
});

const envelope = {
  format: z.literal(CONFIG_FILE_FORMAT),
  schemaVersion: z.number().int().positive(),
  exportedAt: z.string().datetime(),
  openLiveVersion: z.string(),
};

const ioArrays = {
  sources: z.array(SourceItemSchema).optional(),
  gateways: z.array(GatewayItemSchema).optional(),
  storage: z.array(StorageItemSchema).optional(),
  intercom: z.array(IntercomItemSchema).max(1).optional(),
  graphics: z.array(GraphicItemSchema).optional(),
  outputs: z.array(OutputItemSchema).optional(),
  recordings: z.array(OutputItemSchema).optional(),
};

export const IoConfigFileSchema = z.object({
  ...envelope,
  kind: z.literal('io'),
  sections: z.array(z.enum(IO_SECTIONS)),
  ...ioArrays,
});

export const ProductionDependenciesSchema = z.object({
  sources: z.array(SourceItemSchema),
  gateways: z.array(GatewayItemSchema),
  storage: z.array(StorageItemSchema),
  graphics: z.array(GraphicItemSchema),
  outputs: z.array(OutputItemSchema),
  recordings: z.array(OutputItemSchema),
});

export const ProductionConfigFileSchema = z.object({
  ...envelope,
  kind: z.literal('production'),
  sections: z.array(z.enum(PRODUCTION_DEPENDENCY_SECTIONS)),
  production: ProductionItemSchema,
  dependencies: ProductionDependenciesSchema,
});

export const ConfigFileSchema = z.discriminatedUnion('kind', [IoConfigFileSchema, ProductionConfigFileSchema]);

export type SourceItem = z.infer<typeof SourceItemSchema>;
export type GatewayItem = z.infer<typeof GatewayItemSchema>;
export type StorageItem = z.infer<typeof StorageItemSchema>;
export type S3StorageItem = z.infer<typeof S3StorageItemSchema>;
export type TamsStorageItem = z.infer<typeof TamsStorageItemSchema>;
export type IntercomItem = z.infer<typeof IntercomItemSchema>;
export type OutputFeedsItem = z.infer<typeof OutputFeedsItemSchema>;
export type GraphicItem = z.infer<typeof GraphicItemSchema>;
export type OutputItem = z.infer<typeof OutputItemSchema>;
export type ProductionItem = z.infer<typeof ProductionItemSchema>;
export type IoConfigFile = z.infer<typeof IoConfigFileSchema>;
export type ProductionConfigFile = z.infer<typeof ProductionConfigFileSchema>;
export type ConfigFile = z.infer<typeof ConfigFileSchema>;

// ---------------------------------------------------------------------------
// Secret stripping
// ---------------------------------------------------------------------------

/**
 * Remove every `passphrase=` query parameter from an SRT address / URL.
 * Works on the stored form (the value may be an `encv1:` ciphertext or legacy
 * plaintext): the whole parameter goes, so neither is ever written.
 * `passphraseSet` is true when a removed parameter had a value.
 */
export function stripSrtPassphrase(address: string): { address: string; passphraseSet: boolean } {
  const q = address.indexOf('?');
  if (q === -1) return { address, passphraseSet: false };
  let passphraseSet = false;
  const kept = address
    .slice(q + 1)
    .split('&')
    .filter((param) => {
      const eq = param.indexOf('=');
      const key = eq === -1 ? param : param.slice(0, eq);
      if (key.toLowerCase() !== 'passphrase') return true;
      if (eq !== -1 && param.length > eq + 1) passphraseSet = true;
      return false;
    });
  const base = address.slice(0, q);
  return { address: kept.length > 0 ? `${base}?${kept.join('&')}` : base, passphraseSet };
}

// ---------------------------------------------------------------------------
// Item projections
// ---------------------------------------------------------------------------

/** A real storage connection id (not absent, not the env default). */
function storageId(connectionId: string | undefined): string | undefined {
  return connectionId && connectionId !== DEFAULT_CONNECTION_ID ? connectionId : undefined;
}

/** The storage connection a clip source points at, or undefined. */
function clipStorageId(source: SourceDoc): string | undefined {
  if (source.streamType !== 'clip') return undefined;
  const clip = parseStoredClip(source.address);
  return clip?.type === 's3' ? storageId(clip.connectionId) : undefined;
}

interface StoredClip {
  type: 'url' | 's3' | 'tams';
  connectionId?: string;
  [key: string]: unknown;
}

function parseStoredClip(address: string): StoredClip | undefined {
  try {
    const parsed = JSON.parse(address) as unknown;
    if (parsed && typeof parsed === 'object' && ['url', 's3', 'tams'].includes((parsed as StoredClip).type)) {
      return parsed as StoredClip;
    }
  } catch {
    /* not JSON */
  }
  return undefined;
}

function clipItem(address: string): z.infer<typeof ClipItemSchema> | undefined {
  const clip = parseStoredClip(address);
  if (!clip) return undefined;
  const { connectionId, ...rest } = clip;
  const sRef = storageId(connectionId);
  const parsed = ClipItemSchema.safeParse(clip.type === 's3' && sRef ? { ...rest, storageRef: sRef } : rest);
  return parsed.success ? parsed.data : undefined;
}

const SRT_STREAM_TYPES = new Set(['srt', 'efp']);
const SRT_OUTPUT_TYPES = new Set(['mpegtssrt', 'efpsrt']);

export function toSourceItem(doc: SourceDoc, gateways: Map<string, GatewayDoc>): SourceItem {
  const item: SourceItem = { ref: doc._id, name: doc.name, streamType: doc.streamType };
  if (doc.streamType === 'clip') {
    const clip = clipItem(doc.address);
    // A stored clip reference that no longer parses is written as is (it holds
    // no secret); the import plan reports it as invalid.
    if (clip) item.clip = clip;
    else item.address = doc.address;
  } else if (SRT_STREAM_TYPES.has(doc.streamType)) {
    const stripped = stripSrtPassphrase(doc.address ?? '');
    item.address = stripped.address;
    item.passphraseSet = stripped.passphraseSet;
  } else {
    item.address = doc.address;
  }
  if (doc.liveCamera !== undefined) item.liveCamera = doc.liveCamera;
  if (doc.latency !== undefined) item.latency = doc.latency;
  if (doc.audioStreamIndex !== undefined) item.audioStreamIndex = doc.audioStreamIndex;
  if (doc.audioTracks !== undefined) item.audioTracks = [...doc.audioTracks];
  if (doc.audioTrackLabels !== undefined) item.audioTrackLabels = [...doc.audioTrackLabels];
  if (doc.auth) {
    // Profile auth: the profile id and its status are server-issued runtime state.
    if (doc.auth.mode === 'header' && doc.auth.header) {
      item.auth = { mode: 'header', header: { name: doc.auth.header.name } };
      item.secretSet = !!doc.authHeaderValueEnc;
    } else {
      item.auth = { mode: doc.auth.mode };
    }
  }
  if (doc.gatewayId && gateways.has(doc.gatewayId)) {
    item.gatewayRef = doc.gatewayId;
    const input = gateways.get(doc.gatewayId)!.inputs?.find((i) => i.sourceId === doc._id);
    if (input) item.gatewayInput = input.inputId;
  }
  return item;
}

export function toGatewayItem(doc: GatewayDoc): GatewayItem {
  return { ref: doc._id, name: doc.name };
}

/** A storage connection as a file item, field by field per `kind` (always written). */
export function toStorageItem(doc: StorageConnectionDoc): StorageItem {
  if (isTamsStorageConnection(doc)) {
    return {
      ref: doc._id,
      kind: 'tams',
      name: doc.name,
      gatewayUrl: doc.gatewayUrl,
      authMode: doc.authMode,
      ...(doc.authMode === 'osc' ? { oscServiceId: doc.oscServiceId ?? DEFAULT_TAMS_OSC_SERVICE_ID } : {}),
      secretSet: !!doc.tokenEnc,
    };
  }
  return {
    ref: doc._id,
    kind: 's3',
    name: doc.name,
    endpoint: doc.endpoint,
    useSsl: doc.useSsl,
    region: doc.region,
    accessKey: doc.accessKey,
    ...(doc.defaultBucket ? { defaultBucket: doc.defaultBucket } : {}),
    role: doc.role,
    secretSet: !!doc.secretKeyEnc,
  };
}

export function toIntercomItem(doc: IntercomConnectionDoc): IntercomItem {
  return {
    ref: doc._id,
    url: doc.url,
    mode: doc.mode,
    modeOverridden: doc.modeOverridden,
    secretSet: !!doc.tokenEnc,
    whipKeySet: !!doc.whipKeyEnc,
  };
}

export function toGraphicItem(doc: GraphicDoc): GraphicItem {
  return { ref: doc._id, name: doc.name, url: doc.url };
}

const TAMS_SETTING_KEYS = ['segmentMs', 'retentionS'] as const;

/** A `tams` output's stored settings, field by field (never a spread). */
export function tamsSettingsItem(settings: TamsOutputSettings | undefined): TamsOutputSettings {
  const out: Record<string, unknown> = {};
  for (const k of TAMS_SETTING_KEYS) if (settings?.[k] !== undefined) out[k] = settings[k];
  return out as TamsOutputSettings;
}

/** The storage connection an output writes to: a recording output's (absent = default) or a `tams` output's. */
function outputStorageId(doc: OutputDoc): string | undefined {
  return doc.outputType === 'recording' || doc.outputType === 'tams' ? storageId(doc.connectionId) : undefined;
}

export function toOutputItem(doc: OutputDoc): OutputItem {
  const item: OutputItem = { ref: doc._id, name: doc.name, outputType: doc.outputType };
  if (doc.url !== undefined) {
    if (SRT_OUTPUT_TYPES.has(doc.outputType)) {
      const stripped = stripSrtPassphrase(doc.url);
      item.url = stripped.address;
      item.passphraseSet = stripped.passphraseSet;
    } else {
      item.url = doc.url;
    }
  } else if (SRT_OUTPUT_TYPES.has(doc.outputType)) {
    item.passphraseSet = false;
  }
  if (doc.rtmp) {
    item.rtmp = { platform: doc.rtmp.platform, ingestUrl: doc.rtmp.ingestUrl };
    item.secretSet = !!doc.rtmp.streamKeyEnc;
  }
  const sRef = outputStorageId(doc);
  if (sRef) item.storageRef = sRef;
  if (doc.outputType === 'tams') item.tams = tamsSettingsItem(doc.tams);
  return item;
}

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

/** Every stored document a file can be built from. */
export interface ConfigData {
  sources: SourceDoc[];
  gateways: GatewayDoc[];
  /** Storage connections of every kind (`s3` and `tams`). */
  storage: StorageConnectionDoc[];
  intercom?: IntercomConnectionDoc;
  graphics: GraphicDoc[];
  outputs: OutputDoc[];
}

export interface ExportMeta {
  now?: Date;
  openLiveVersion?: string;
}

let cachedVersion: string | undefined;

/** The server version, from `package.json` (`src/lib` and `dist/lib` both sit two levels below it). */
export function openLiveVersion(): string {
  if (cachedVersion === undefined) {
    try {
      const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: unknown };
      cachedVersion = typeof pkg.version === 'string' ? pkg.version : 'unknown';
    } catch {
      cachedVersion = 'unknown';
    }
  }
  return cachedVersion;
}

function envelopeFor(meta: ExportMeta) {
  return {
    format: CONFIG_FILE_FORMAT,
    schemaVersion: CONFIG_SCHEMA_VERSION,
    exportedAt: (meta.now ?? new Date()).toISOString(),
    openLiveVersion: meta.openLiveVersion ?? openLiveVersion(),
  } as const;
}

function byId<T extends { _id: string }>(docs: T[]): Map<string, T> {
  return new Map(docs.map((d) => [d._id, d]));
}

function sortByName<T extends { name: string; ref: string }>(items: T[]): T[] {
  return items.sort((a, b) => a.name.localeCompare(b.name) || a.ref.localeCompare(b.ref));
}

/**
 * Collect the dependency arrays for a set of sources and outputs. A source's
 * gateway and a clip source's, recording output's or `tams` output's storage
 * connection are always included, so every reference in the file resolves.
 */
function collectIo(
  data: ConfigData,
  sources: SourceDoc[],
  outputs: OutputDoc[],
  extra: { gatewayIds?: Iterable<string>; storageIds?: Iterable<string> } = {},
) {
  const gatewaysById = byId(data.gateways);
  const storageById = byId(data.storage);
  const gatewayIds = new Set(extra.gatewayIds ?? []);
  const storageIds = new Set(extra.storageIds ?? []);
  for (const s of sources) {
    if (s.gatewayId && gatewaysById.has(s.gatewayId)) gatewayIds.add(s.gatewayId);
    const sid = clipStorageId(s);
    if (sid) storageIds.add(sid);
  }
  for (const o of outputs) {
    const sid = outputStorageId(o);
    if (sid) storageIds.add(sid);
  }
  return {
    sources: sortByName(sources.map((s) => toSourceItem(s, gatewaysById))),
    gateways: sortByName([...gatewayIds].flatMap((id) => (gatewaysById.has(id) ? [toGatewayItem(gatewaysById.get(id)!)] : []))),
    // A reference to a storage connection that no longer exists has nothing to copy.
    storage: sortByName([...storageIds].flatMap((id) => (storageById.has(id) ? [toStorageItem(storageById.get(id)!)] : []))),
    outputs: sortByName(outputs.filter((o) => o.outputType !== 'recording').map(toOutputItem)),
    recordings: sortByName(outputs.filter((o) => o.outputType === 'recording').map(toOutputItem)),
  };
}

/**
 * Build an I/O file holding the given sections. `outputs` holds every output
 * except recording outputs, which are in `recordings`. An array whose section
 * is not ticked is still written when an exported item references its items
 * (a source's gateway; a clip source's or recording output's storage
 * connection), so the file never points outside itself.
 */
export function buildIoConfigFile(data: ConfigData, sections: readonly IoSection[], meta: ExportMeta = {}): IoConfigFile {
  const want = new Set(sections);
  const ordered = IO_SECTIONS.filter((s) => want.has(s));
  const sources = want.has('sources') ? data.sources : [];
  const outputs = data.outputs.filter((o) =>
    o.outputType === 'recording' ? want.has('recordings') : want.has('outputs'),
  );
  const io = collectIo(data, sources, outputs, {
    gatewayIds: want.has('gateways') ? data.gateways.map((g) => g._id) : [],
    storageIds: want.has('storage') ? data.storage.map((s) => s._id) : [],
  });

  const file: IoConfigFile = { ...envelopeFor(meta), kind: 'io', sections: ordered };
  if (want.has('sources')) file.sources = io.sources;
  if (want.has('gateways') || io.gateways.length > 0) file.gateways = io.gateways;
  if (want.has('storage') || io.storage.length > 0) file.storage = io.storage;
  if (want.has('intercom')) file.intercom = data.intercom ? [toIntercomItem(data.intercom)] : [];
  if (want.has('graphics')) file.graphics = sortByName(data.graphics.map(toGraphicItem));
  if (want.has('outputs')) file.outputs = io.outputs;
  if (want.has('recordings')) file.recordings = io.recordings;
  return file;
}

function isBuiltin(sourceId: string): boolean {
  return Object.prototype.hasOwnProperty.call(VIRTUAL_SOURCES, sourceId);
}

/**
 * Build a production file. References to a source, graphic or output that no
 * longer exists are left out (activation skips them too), so every reference
 * in the file resolves to a `ref` in it. A macro's `overlayId` becomes
 * `overlayRef` into the production's own `graphics`; a macro's `sourceId`
 * becomes `sourceRef`, and that source is copied into `dependencies` even
 * when no input is assigned to it.
 */
export function buildProductionConfigFile(
  prod: ProductionDoc,
  data: ConfigData,
  meta: ExportMeta = {},
): ProductionConfigFile {
  const sourcesById = byId(data.sources);
  const graphicsById = byId(data.graphics);
  const outputsById = byId(data.outputs);
  const usedSources = new Set<string>();

  const target = (sourceId: string | undefined): { sourceRef?: string; builtinSource?: string } | undefined => {
    if (sourceId === undefined) return {};
    if (isBuiltin(sourceId)) return { builtinSource: sourceId };
    if (sourcesById.has(sourceId)) {
      usedSources.add(sourceId);
      return { sourceRef: sourceId };
    }
    return undefined;
  };

  const sources: ProductionItem['sources'] = [];
  for (const a of prod.sources ?? []) {
    const t = target(a.sourceId);
    if (!t || (!t.sourceRef && !t.builtinSource)) continue;
    sources.push({
      ...t,
      mixerInput: a.mixerInput,
      ...(a.returnFeed ? { returnFeed: { ...a.returnFeed } } : {}),
      ...(a.commentatorPreview !== undefined ? { commentatorPreview: a.commentatorPreview } : {}),
      ...(a.record !== undefined ? { record: a.record } : {}),
    });
  }

  const overlays = prod.graphics ?? [];
  const overlayIds = new Set(overlays.map((o) => o.id));

  const macroAction = (a: MacroAction): ProductionItem['macros'][number]['actions'][number] => {
    const { sourceId, overlayId, ...rest } = a;
    const out: ProductionItem['macros'][number]['actions'][number] = { ...rest };
    const t = target(sourceId);
    if (t) Object.assign(out, t);
    if (overlayId !== undefined && overlayIds.has(overlayId)) out.overlayRef = overlayId;
    return out;
  };

  const usedGraphics = new Set<string>();
  // Only the assignments activation links (issue #764): a stored out-of-range or
  // repeated pad would make the file fail its own import schema.
  const graphicAssignments = effectiveDskAssignments(prod.graphicAssignments ?? []).flatMap((g) => {
    if (!graphicsById.has(g.graphicId)) return [];
    usedGraphics.add(g.graphicId);
    return [{ graphicRef: g.graphicId, dskInput: g.dskInput }];
  });

  // `feeds` name sources by id; only those on a pad written above are kept
  // (activation ignores the others too), so every entry resolves in the file.
  const assignedTargets = new Set(sources.map((s) => s.sourceRef ?? s.builtinSource));
  const feedsItem = (feeds: OutputFeeds | ProgramFeeds | undefined): OutputFeedsItem => {
    const f = mergeFeeds(feeds, undefined);
    const seen = new Set<string>();
    const feedSources: OutputFeedsItem['sources'] = [];
    for (const id of f.sources) {
      if (seen.has(id) || !assignedTargets.has(id)) continue;
      seen.add(id);
      feedSources.push(isBuiltin(id) ? { builtinSource: id } : { sourceRef: id });
    }
    return { program: f.program, sources: feedSources };
  };

  const usedOutputs = new Set<string>();
  const outputAssignments = (prod.outputAssignments ?? []).flatMap((o) => {
    const output = outputsById.get(o.outputId);
    if (!output || usedOutputs.has(o.outputId)) return [];
    usedOutputs.add(o.outputId);
    // A multi-feed (`tams`) assignment always carries its feeds; one stored
    // without them reads as the defaults, as at activation.
    if (MULTI_FEED_OUTPUT_TYPES.has(output.outputType)) return [{ outputRef: o.outputId, feeds: feedsItem(o.feeds) }];
    // A recording carries `{ program: false }` only when program is off
    // (OL-86); a file without it restores with program on.
    if (PROGRAM_FLAG_OUTPUT_TYPES.has(output.outputType) && !recordsProgram(o)) {
      return [{ outputRef: o.outputId, feeds: { program: false } }];
    }
    return [{ outputRef: o.outputId }];
  });

  const production: ProductionItem = {
    ref: prod._id,
    name: prod.name,
    ...(prod.values ? { values: { ...prod.values } } : {}),
    sources,
    graphicAssignments,
    graphics: overlays.map((o) => ({ ref: o.id, name: o.name, template: o.template, params: o.params ?? {} })),
    outputAssignments,
    pipConfigs: (prod.pipConfigs ?? []).map((p) => ({
      bg: p.bg,
      zones: p.zones as unknown as Array<Record<string, unknown>>,
      ...(p.transforms !== undefined ? { transforms: p.transforms as unknown as Record<string, unknown> } : {}),
    })),
    macros: (prod.macros ?? []).map((m) => ({
      ref: m.id,
      slot: m.slot,
      label: m.label,
      color: m.color,
      actions: (m.actions ?? []).map(macroAction),
    })),
    ...(prod.audioProcessing ? { audioProcessing: prod.audioProcessing as Record<string, Record<string, Record<string, unknown>>> } : {}),
  };

  const io = collectIo(
    data,
    [...usedSources].map((id) => sourcesById.get(id)!),
    [...usedOutputs].map((id) => outputsById.get(id)!),
  );

  return {
    ...envelopeFor(meta),
    kind: 'production',
    sections: [...PRODUCTION_DEPENDENCY_SECTIONS],
    production,
    dependencies: {
      sources: io.sources,
      gateways: io.gateways,
      storage: io.storage,
      graphics: sortByName([...usedGraphics].map((id) => toGraphicItem(graphicsById.get(id)!))),
      outputs: io.outputs,
      recordings: io.recordings,
    },
  };
}
