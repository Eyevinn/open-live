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
 *    gateway, a clip source's or recording output's storage connection) points
 *    at a `ref` in the same file.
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
import { z } from 'zod';
import type {
  GatewayDoc,
  GraphicDoc,
  IntercomConnectionDoc,
  MacroAction,
  OutputDoc,
  OutputType,
  ProductionDoc,
  SourceDoc,
  S3StorageConnectionDoc,
  TamsCaptureSettings,
  TamsConnectionDoc,
} from '../db/types.js';
import { VIRTUAL_SOURCES } from './audio-channels.js';
import { DEFAULT_CONNECTION_ID } from './storage-connection.js';
import { DEFAULT_TAMS_OSC_SERVICE_ID } from './tams-connection.js';

export const CONFIG_FILE_FORMAT = 'open-live-config';
/** The highest file `schemaVersion` this server reads and the one it writes. */
export const CONFIG_SCHEMA_VERSION = 1;

/** I/O file sections, in the order they are written. */
export const IO_SECTIONS = ['sources', 'gateways', 'storage', 'intercom', 'tams', 'graphics', 'outputs', 'recordings'] as const;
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

export const StorageItemSchema = z.object({
  ref,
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

/**
 * A TAMS gateway connection (OL-81, spec tams-capture.md §3.4). The static
 * token is never written; `secretSet` says whether one is stored.
 */
export const TamsItemSchema = z.object({
  ref,
  name: z.string().min(1).max(100),
  gatewayUrl: z.string().min(1).max(2048),
  authMode: z.enum(['osc', 'static']),
  modeOverridden: z.boolean(),
  /** `osc` only. */
  oscServiceId: z.string().regex(/^[a-z0-9-]{1,64}$/).optional(),
  /** Whether a static token is stored. */
  secretSet: z.boolean(),
});

export const GraphicItemSchema = z.object({ ref, name, url: z.string().min(1) });

export const OutputItemSchema = z.object({
  ref,
  name,
  outputType: z.enum(['mpegtssrt', 'efpsrt', 'whep', 'recording', 'rtmp']),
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
  /** Recording outputs only: the storage connection's `ref`. Absent = the default (env) storage. */
  storageRef: ref.optional(),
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
  /** Replay capture to TAMS (OL-81). Written only when true. */
  capture: z.boolean().optional(),
});

/**
 * A production's replay-capture settings (OL-81, spec tams-capture.md §3.4).
 * The TAMS connection is referenced by its name (`connectionName`), resolved
 * to a connection of the importing instance; absent fields mean the instance
 * default, as stored.
 */
export const TamsCaptureItemSchema = z.object({
  enabled: z.boolean(),
  connectionName: z.string().min(1).max(100).optional(),
  program: z.boolean().optional(),
  segmentMs: z.number().int().min(200).max(10_000).optional(),
  retentionS: z
    .number()
    .int()
    .refine((v) => v === 0 || (v >= 30 && v <= 2_592_000), { message: 'retentionS must be 0 or 30 to 2592000' })
    .optional(),
  container: z.enum(['mpegts', 'mp4']).optional(),
  videoBitrateKbps: z.number().int().min(500).max(50_000).optional(),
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
  values: z.record(z.union([z.string(), z.number(), z.boolean()])).optional(),
  sources: z.array(ProductionSourceAssignmentItemSchema),
  graphicAssignments: z.array(z.object({ graphicRef: ref, dskInput: z.string().min(1).max(20) })),
  /** The production's own overlays. `active` is not saved: they restore as off. */
  graphics: z.array(z.object({ ref, name: z.string(), template: z.string(), params: z.record(z.unknown()) })),
  outputAssignments: z.array(z.object({ outputRef: ref })),
  /** Kept as stored: zones and transforms use mixer input numbers from the template, not ids. */
  pipConfigs: z.array(
    z.object({
      bg: z.number().nullable(),
      zones: z.array(z.record(z.unknown())),
      transforms: z.record(z.unknown()).optional(),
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
  audioProcessing: z.record(z.record(z.record(z.unknown()))).optional(),
  /** Replay capture settings (OL-81). Absent = capture off. */
  tamsCapture: TamsCaptureItemSchema.optional(),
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
  tams: z.array(TamsItemSchema).optional(),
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
export type IntercomItem = z.infer<typeof IntercomItemSchema>;
export type TamsItem = z.infer<typeof TamsItemSchema>;
export type TamsCaptureItem = z.infer<typeof TamsCaptureItemSchema>;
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

/**
 * An `s3` storage connection as a file item. `tams` connections are not in the
 * config file until OL-82 ticket 5: `loadConfigData` leaves them out, and the
 * type only accepts an `s3` document.
 */
export function toStorageItem(doc: S3StorageConnectionDoc): StorageItem {
  return {
    ref: doc._id,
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

export function toTamsItem(doc: TamsConnectionDoc): TamsItem {
  return {
    ref: doc._id,
    name: doc.name,
    gatewayUrl: doc.gatewayUrl,
    authMode: doc.authMode,
    modeOverridden: doc.modeOverridden === true,
    ...(doc.authMode === 'osc' ? { oscServiceId: doc.oscServiceId ?? DEFAULT_TAMS_OSC_SERVICE_ID } : {}),
    secretSet: !!doc.tokenEnc,
  };
}

/**
 * A production's stored replay-capture settings in file shape: projected field
 * by field, the connection id replaced by the connection's name (left out when
 * the connection no longer exists).
 */
export function toTamsCaptureItem(settings: TamsCaptureSettings, tams: readonly TamsConnectionDoc[]): TamsCaptureItem {
  const connection = settings.connectionId ? tams.find((t) => t._id === settings.connectionId) : undefined;
  return {
    enabled: settings.enabled === true,
    ...(connection ? { connectionName: connection.name } : {}),
    ...(settings.program !== undefined ? { program: settings.program } : {}),
    ...(settings.segmentMs !== undefined ? { segmentMs: settings.segmentMs } : {}),
    ...(settings.retentionS !== undefined ? { retentionS: settings.retentionS } : {}),
    ...(settings.container !== undefined ? { container: settings.container } : {}),
    ...(settings.videoBitrateKbps !== undefined ? { videoBitrateKbps: settings.videoBitrateKbps } : {}),
  };
}

export function toGraphicItem(doc: GraphicDoc): GraphicItem {
  return { ref: doc._id, name: doc.name, url: doc.url };
}

/**
 * An output the config file can hold. `tams` outputs join the file format in
 * OL-82 ticket 5: until then `loadConfigData` leaves them out, so an export
 * never writes one and an import plan never matches or reuses one.
 */
export type FileOutputDoc = OutputDoc & { outputType: Exclude<OutputType, 'tams'> };

export function toOutputItem(doc: FileOutputDoc): OutputItem {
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
  const sRef = doc.outputType === 'recording' ? storageId(doc.connectionId) : undefined;
  if (sRef) item.storageRef = sRef;
  return item;
}

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

/** Every stored document a file can be built from. */
export interface ConfigData {
  sources: SourceDoc[];
  gateways: GatewayDoc[];
  /** `s3` storage connections only: `tams` connections join the file format in OL-82 ticket 5. */
  storage: S3StorageConnectionDoc[];
  intercom?: IntercomConnectionDoc;
  /** TAMS connections (OL-81). Absent = none. */
  tams?: TamsConnectionDoc[];
  graphics: GraphicDoc[];
  /** Every output except `tams` outputs (OL-82 ticket 5, see {@link FileOutputDoc}). */
  outputs: FileOutputDoc[];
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
 * gateway and a clip source's or recording output's storage connection are
 * always included, so every reference in the file resolves.
 */
function collectIo(
  data: ConfigData,
  sources: SourceDoc[],
  outputs: FileOutputDoc[],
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
    const sid = o.outputType === 'recording' ? storageId(o.connectionId) : undefined;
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
  if (want.has('tams')) file.tams = sortByName((data.tams ?? []).map(toTamsItem));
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
      ...(a.capture === true ? { capture: true } : {}),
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
  const graphicAssignments = (prod.graphicAssignments ?? []).flatMap((g) => {
    if (!graphicsById.has(g.graphicId)) return [];
    usedGraphics.add(g.graphicId);
    return [{ graphicRef: g.graphicId, dskInput: g.dskInput }];
  });

  const usedOutputs = new Set<string>();
  const outputAssignments = (prod.outputAssignments ?? []).flatMap((o) => {
    if (!outputsById.has(o.outputId) || usedOutputs.has(o.outputId)) return [];
    usedOutputs.add(o.outputId);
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
    ...(prod.tamsCapture ? { tamsCapture: toTamsCaptureItem(prod.tamsCapture, data.tams ?? []) } : {}),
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
