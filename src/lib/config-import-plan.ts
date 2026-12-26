/**
 * Config import plan — the dry run (OL-78b, issue #638; rules in #636).
 *
 * `planConfigImport(raw, data)` checks a config file (see `config-file.ts`)
 * and says, per item, what an import would do with it on this instance:
 * `new`, `identical`, `conflict` (with `differingFields`) or `invalid` (with a
 * `reason`). It is pure: it reads the stored documents it is handed and writes
 * nothing. The apply step (OL-78c, #639, `config-import-apply.ts`) acts on
 * `analyseConfigImport()`, the same analysis with the file items attached.
 *
 * Matching ("the same item") by type, as in #636:
 *  - source: stream type + address with the passphrase removed; a clip source
 *    by storage connection + object reference; a gateway-registered source by
 *    gateway name + gateway input.
 *  - output / recording: output type + URL with the passphrase removed; RTMP by
 *    platform + ingest URL.
 *  - graphic: URL. storage connection: per `kind` — `s3` by endpoint + access
 *    key + default bucket, `tams` by normalised gateway URL (OL-82 §6); a
 *    same-name connection of the same kind is the fallback.
 *  - intercom: always the single connection. gateway: name.
 * An item with no identity value (a WHIP source has an empty address, a WHEP,
 * recording or `tams` output has no URL) is matched by type + name instead.
 *
 * A file in the TAMS layout of an OL-81 development build (a `tams` section,
 * `production.tamsCapture` or a source assignment's `capture`) is refused
 * before planning (`ol81LayoutError`).
 *
 * Status: the same item with the same settings is `identical`; the same item
 * with other settings, or another item with the same name, is a `conflict`;
 * otherwise `new`. Settings are compared on the file item shape: the stored
 * document is projected with the same functions the export uses, so a file
 * exported from this instance plans as all `identical`.
 */

import { z, type ZodTypeAny } from './zod.js';
import { MULTI_FEED_OUTPUT_TYPES, PROGRAM_FLAG_OUTPUT_TYPES, type OutputType, type ProductionDoc } from '../db/types.js';
import { DEFAULT_TAMS_OSC_SERVICE_ID } from './tams-connection.js';
import {
  BUILTIN_SOURCE_IDS,
  CONFIG_FILE_FORMAT,
  CONFIG_SCHEMA_VERSION,
  GatewayItemSchema,
  GraphicItemSchema,
  IntercomItemSchema,
  IoConfigFileSchema,
  OutputItemSchema,
  ProductionConfigFileSchema,
  SourceItemSchema,
  StorageItemSchema,
  stripSrtPassphrase,
  toGatewayItem,
  toGraphicItem,
  toIntercomItem,
  toOutputItem,
  toSourceItem,
  toStorageItem,
  type ConfigData,
  type GatewayItem,
  type GraphicItem,
  type IntercomItem,
  type OutputItem,
  type ProductionItem,
  type SourceItem,
  type StorageItem,
} from './config-file.js';

// ---------------------------------------------------------------------------
// Plan shape (docs/openapi.yaml `ConfigImportPlan`)
// ---------------------------------------------------------------------------

export type PlanItemKind = 'source' | 'gateway' | 'storage' | 'intercom' | 'graphic' | 'output' | 'recording';
export type PlanItemStatus = 'new' | 'identical' | 'conflict' | 'invalid';

export interface PlanItem {
  kind: PlanItemKind;
  ref: string;
  name: string;
  status: PlanItemStatus;
  existingId?: string;
  differingFields?: string[];
  reason?: string;
  needsSecret?: string[];
}

export interface PlanProduction {
  ref: string;
  name: string;
  nameTaken: boolean;
  existingId?: string;
  existingActive?: boolean;
}

export interface ConfigImportPlan {
  warnings: string[];
  items: PlanItem[];
  production?: PlanProduction;
}

/** Everything on this instance a plan compares against. */
export interface PlanData extends ConfigData {
  productions: ProductionDoc[];
}

export type PlanResult = { ok: true; plan: ConfigImportPlan } | { ok: false; error: string };

/** One plan line with the checked, normalised file item behind it (absent for an `invalid` line). */
export interface AnalysedItem {
  line: PlanItem;
  item?: unknown;
}

/** The plan plus what apply (OL-78c) needs to act on it: the file items and the production. */
export type ImportAnalysis =
  | { ok: true; plan: ConfigImportPlan; items: AnalysedItem[]; production?: ProductionItem }
  | { ok: false; error: string };

// ---------------------------------------------------------------------------
// File-level validation
// ---------------------------------------------------------------------------

/** File arrays, in plan order, with the kind of item each holds. */
const SECTION_KINDS = [
  ['gateways', 'gateway'],
  ['storage', 'storage'],
  ['sources', 'source'],
  ['intercom', 'intercom'],
  ['graphics', 'graphic'],
  ['outputs', 'output'],
  ['recordings', 'recording'],
] as const;

type SectionName = (typeof SECTION_KINDS)[number][0];

const ITEM_SCHEMAS: Record<PlanItemKind, ZodTypeAny> = {
  source: SourceItemSchema,
  gateway: GatewayItemSchema,
  storage: StorageItemSchema,
  intercom: IntercomItemSchema,
  graphic: GraphicItemSchema,
  output: OutputItemSchema,
  recording: OutputItemSchema,
};

const ENVELOPE_KEYS = { format: true, schemaVersion: true, exportedAt: true, openLiveVersion: true, kind: true, sections: true } as const;

const rawArray = z.array(z.unknown());

/** The I/O file with its item arrays left unchecked (items are checked one by one). */
const IoEnvelopeSchema = IoConfigFileSchema.pick(ENVELOPE_KEYS).extend(
  Object.fromEntries(SECTION_KINDS.map(([section]) => [section, rawArray.optional()])) as Record<SectionName, z.ZodOptional<typeof rawArray>>,
);

/** The production file with its dependency items left unchecked; the production itself is checked whole. */
const ProductionEnvelopeSchema = ProductionConfigFileSchema.pick({ ...ENVELOPE_KEYS, production: true }).extend({
  dependencies: z.object({
    sources: rawArray,
    gateways: rawArray,
    storage: rawArray,
    graphics: rawArray,
    outputs: rawArray,
    recordings: rawArray,
  }),
});

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function formatPath(path: ReadonlyArray<string | number>): string {
  return path.reduce<string>((acc, p) => (typeof p === 'number' ? `${acc}[${p}]` : acc ? `${acc}.${p}` : p), '');
}

function zodReason(error: z.ZodError, prefix: ReadonlyArray<string | number> = []): string {
  return error.issues
    .map((i) => {
      const path = formatPath([...prefix, ...(i.path as Array<string | number>)]);
      return path ? `${path}: ${i.message}` : i.message;
    })
    .join('; ');
}

/**
 * Every key in `value` that `schema` does not know, as a path. zod strips
 * unknown keys when it parses, so they are found by walking the raw value
 * alongside the schema.
 */
export function unknownFields(schema: ZodTypeAny, value: unknown, path: ReadonlyArray<string | number> = [], out: string[] = []): string[] {
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable || schema instanceof z.ZodDefault) {
    return unknownFields(schema.unwrap() as ZodTypeAny, value, path, out);
  }
  if (schema instanceof z.ZodPipe) {
    // A preprocess (the storage item's absent-`kind` default) is a pipe from a
    // transform, which runs first, so the output schema sees the value it will parse.
    const input = schema.in as ZodTypeAny;
    if (input instanceof z.ZodTransform) {
      const transform = input.def.transform as (v: unknown, ctx: unknown) => unknown;
      return unknownFields(schema.out as ZodTypeAny, transform(value, { addIssue: () => undefined, issues: [], value }), path, out);
    }
    return unknownFields(input, value, path, out);
  }
  if (schema instanceof z.ZodArray) {
    if (Array.isArray(value)) value.forEach((v, i) => unknownFields(schema.element as ZodTypeAny, v, [...path, i], out));
    return out;
  }
  if (schema instanceof z.ZodDiscriminatedUnion) {
    if (!isPlainObject(value)) return out;
    const discriminator = schema.def.discriminator;
    const option = (schema.options as ZodTypeAny[]).find((o) => {
      const values = (o as ZodTypeAny & { _zod: { propValues?: Record<string, Set<unknown>> } })._zod.propValues?.[discriminator];
      return values?.has(value[discriminator]) ?? false;
    });
    return option ? unknownFields(option, value, path, out) : out;
  }
  if (schema instanceof z.ZodRecord) {
    if (isPlainObject(value)) {
      for (const [k, v] of Object.entries(value)) unknownFields(schema.valueType as ZodTypeAny, v, [...path, k], out);
    }
    return out;
  }
  if (schema instanceof z.ZodObject) {
    if (!isPlainObject(value)) return out;
    const shape = schema.shape as Record<string, ZodTypeAny>;
    for (const [k, v] of Object.entries(value)) {
      if (Object.prototype.hasOwnProperty.call(shape, k)) unknownFields(shape[k], v, [...path, k], out);
      else out.push(formatPath([...path, k]));
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Comparison helpers
// ---------------------------------------------------------------------------

/** JSON with sorted keys and `undefined` dropped, so equal values serialise equally. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) =>
    isPlainObject(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v,
  );
}

/**
 * Fields whose values differ between two items of the same shape, as dotted
 * paths (`url`, `rtmp.ingestUrl`, `clip.timerange`). Arrays compare whole.
 * Paths in `skip` are left out (references, compared through the ref maps).
 */
function diffFields(a: unknown, b: unknown, skip: ReadonlySet<string>, prefix = ''): string[] {
  const out: string[] = [];
  const left = isPlainObject(a) ? a : {};
  const right = isPlainObject(b) ? b : {};
  const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort();
  for (const key of keys) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (skip.has(path)) continue;
    const l = left[key];
    const r = right[key];
    if (isPlainObject(l) && isPlainObject(r)) out.push(...diffFields(l, r, skip, path));
    else if (canonical(l) !== canonical(r)) out.push(path);
  }
  return out;
}

/**
 * Left out of `differingFields` and of the `identical` decision: references
 * (compared through the ref maps) and the secret markers. A secret is not a
 * setting: the file never carries its value and apply does not take one, so
 * a missing secret on a matched item is reported in `needsSecret` instead.
 */
const SKIP_ALWAYS = new Set([
  'ref', 'gatewayRef', 'gatewayInput', 'storageRef', 'clip.storageRef',
  'secretSet', 'passphraseSet', 'whipKeySet',
]);

const SRT_STREAM_TYPES = new Set(['srt', 'efp']);
const SRT_OUTPUT_TYPES = new Set(['mpegtssrt', 'efpsrt']);

/** A stable key for a tuple of identity values. */
const key = (...parts: Array<string | undefined>): string => JSON.stringify(parts.map((p) => p ?? ''));

/** Pick the existing item a file item matches: one with the same name when there are several. */
function pick<T extends { name?: string }>(candidates: T[] | undefined, name: string | undefined): T | undefined {
  if (!candidates || candidates.length === 0) return undefined;
  return candidates.find((c) => c.name === name) ?? candidates[0];
}

function groupBy<T>(items: T[], keyOf: (item: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const k = keyOf(item);
    const list = map.get(k);
    if (list) list.push(item);
    else map.set(k, [item]);
  }
  return map;
}

// ---------------------------------------------------------------------------
// Identity keys
// ---------------------------------------------------------------------------

/**
 * Resolves the references an identity key needs: the gateway name behind a
 * `gatewayRef`, and the storage connection behind a `storageRef` (an existing
 * id when the file's connection matches one, else a file-only marker, so a
 * clip in a connection that does not exist yet never matches).
 */
interface RefResolver {
  gatewayName(ref: string | undefined): string | undefined;
  storage(ref: string | undefined): string;
}

function sourceKey(item: SourceItem, refs: RefResolver): string {
  if (item.gatewayRef !== undefined && item.gatewayInput !== undefined) {
    return key('gateway', refs.gatewayName(item.gatewayRef), item.gatewayInput);
  }
  if (item.streamType === 'clip' && item.clip) {
    const c = item.clip;
    if (c.type === 's3') return key('clip', 's3', refs.storage(c.storageRef), c.bucket, c.key);
    if (c.type === 'url') return key('clip', 'url', c.url);
    return key('clip', 'tams', c.store, c.flowId);
  }
  const address = SRT_STREAM_TYPES.has(item.streamType) ? stripSrtPassphrase(item.address ?? '').address : (item.address ?? '');
  if (item.gatewayRef !== undefined) return key('gateway', refs.gatewayName(item.gatewayRef), 'address', address);
  if (address === '') return key(item.streamType, 'name', item.name);
  return key(item.streamType, address);
}

function outputKey(item: OutputItem): string {
  if (item.outputType === 'rtmp' && item.rtmp) return key('rtmp', item.rtmp.platform, item.rtmp.ingestUrl);
  const url = SRT_OUTPUT_TYPES.has(item.outputType) ? stripSrtPassphrase(item.url ?? '').address : (item.url ?? '');
  if (url === '') return key(item.outputType, 'name', item.name);
  return key(item.outputType, url);
}

/**
 * A TAMS gateway URL in comparable form: scheme and host lower-cased (as
 * `new URL` does), default port dropped, trailing `/` removed. The stored
 * URL is already normalised this way by the create route; a hand-edited file
 * may not be.
 */
export function normaliseGatewayUrl(url: string): string {
  try {
    const u = new URL(url.trim());
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return url.trim().replace(/\/+$/, '').toLowerCase();
  }
}

/** A storage connection is the same connection when it is the same kind and points at the same place. */
const storageKey = (item: StorageItem): string =>
  item.kind === 'tams'
    ? key('tams', normaliseGatewayUrl(item.gatewayUrl))
    : key('s3', item.endpoint, item.accessKey, item.defaultBucket);
/** Storage names are not unique and never match across kinds (a kind cannot change). */
const storageNameKey = (item: StorageItem): string => key(item.kind, item.name);
const graphicKey = (item: GraphicItem): string => key(item.url);
const gatewayKey = (item: GatewayItem): string => key(item.name);

// ---------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------

/** The secret fields an item says are set (file shape: `secretSet`, `passphraseSet`, `whipKeySet`). */
export function needsSecret(kind: PlanItemKind, item: unknown): string[] {
  const fields: string[] = [];
  switch (kind) {
    case 'source': {
      const s = item as SourceItem;
      if (s.passphraseSet) fields.push('passphrase');
      if (s.secretSet) fields.push('auth.header.value');
      break;
    }
    case 'storage': {
      const s = item as StorageItem;
      if (s.secretSet) fields.push(s.kind === 'tams' ? 'token' : 'secretKey');
      break;
    }
    case 'intercom': {
      const i = item as IntercomItem;
      if (i.secretSet) fields.push('apiKey');
      if (i.whipKeySet) fields.push('whipKey');
      break;
    }
    case 'output':
    case 'recording': {
      const o = item as OutputItem;
      if (o.passphraseSet) fields.push('passphrase');
      if (o.secretSet) fields.push('rtmp.streamKey');
      break;
    }
    default:
      break;
  }
  return fields;
}

/**
 * The file item as the server would store it: an SRT/EFP address or URL that
 * still has a `passphrase=` parameter (a hand-edited or third-party file) has
 * it removed, and `passphraseSet` records that it was there. Matching and the
 * settings diff then never see the passphrase.
 */
function normaliseFileItem(kind: PlanItemKind, item: unknown): unknown {
  if (kind === 'source') {
    const s = item as SourceItem;
    if (!SRT_STREAM_TYPES.has(s.streamType) || s.address === undefined) return item;
    const stripped = stripSrtPassphrase(s.address);
    if (stripped.address === s.address) return item;
    return { ...s, address: stripped.address, passphraseSet: !!s.passphraseSet || stripped.passphraseSet };
  }
  if (kind === 'storage') {
    const s = item as StorageItem;
    if (s.kind !== 'tams') return item;
    // The stored URL is normalised by the create route, and an OSC connection always shows its service id.
    const gatewayUrl = normaliseGatewayUrl(s.gatewayUrl);
    const oscServiceId = s.authMode === 'osc' ? (s.oscServiceId ?? DEFAULT_TAMS_OSC_SERVICE_ID) : s.oscServiceId;
    return { ...s, gatewayUrl, ...(oscServiceId !== undefined ? { oscServiceId } : {}) };
  }
  if (kind === 'output' || kind === 'recording') {
    const o = item as OutputItem;
    // A `tams` output's settings are written always (`{}` = every instance default).
    if (o.outputType === 'tams' && o.tams === undefined) return { ...o, tams: {} };
    if (!SRT_OUTPUT_TYPES.has(o.outputType) || o.url === undefined) return item;
    const stripped = stripSrtPassphrase(o.url);
    if (stripped.address === o.url) return item;
    return { ...o, url: stripped.address, passphraseSet: !!o.passphraseSet || stripped.passphraseSet };
  }
  return item;
}

// ---------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------

interface ParsedItem {
  kind: PlanItemKind;
  index: number;
  section: SectionName;
  raw: unknown;
  item?: unknown;
  line: PlanItem;
}

function rawString(raw: unknown, field: string): string | undefined {
  return isPlainObject(raw) && typeof raw[field] === 'string' ? (raw[field] as string) : undefined;
}

/** Check the envelope. Returns an error message for a file this server must refuse (400). */
function checkEnvelope(raw: unknown): string | undefined {
  if (!isPlainObject(raw)) return `Not an Open Live config file: the body must be a JSON object with format "${CONFIG_FILE_FORMAT}"`;
  if (raw['format'] !== CONFIG_FILE_FORMAT) {
    return `Not an Open Live config file: format must be "${CONFIG_FILE_FORMAT}"`;
  }
  const version = raw['schemaVersion'];
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    return 'Invalid config file: schemaVersion must be a positive integer';
  }
  if (version > CONFIG_SCHEMA_VERSION) {
    return `This file has schemaVersion ${version}, but this server reads schemaVersion ${CONFIG_SCHEMA_VERSION} and older. Update Open Live to import it.`;
  }
  if (raw['kind'] !== 'io' && raw['kind'] !== 'production') return 'Invalid config file: kind must be "io" or "production"';
  return undefined;
}

/** The `400` for a file in the OL-81 TAMS layout (spec tams-storage-output.md §6). */
export const OL81_LAYOUT_ERROR =
  'This file uses the TAMS layout of an OL-81 development build (tams section, tamsCapture or capture), ' +
  'which this version no longer reads. Export it again from this version.';

/**
 * Whether the raw body has the OL-81 TAMS layout: a top-level `tams` key,
 * `"tams"` in `sections`, `production.tamsCapture`, or a `capture` key on a
 * production source assignment. Read from the raw body because zod strips
 * unknown keys (repo-patterns "Config import plan").
 */
export function hasOl81Layout(raw: Record<string, unknown>): boolean {
  if (Object.prototype.hasOwnProperty.call(raw, 'tams')) return true;
  if (Array.isArray(raw['sections']) && raw['sections'].includes('tams')) return true;
  const prod = raw['production'];
  if (!isPlainObject(prod)) return false;
  if (Object.prototype.hasOwnProperty.call(prod, 'tamsCapture')) return true;
  const sources = prod['sources'];
  return Array.isArray(sources) && sources.some((s) => isPlainObject(s) && Object.prototype.hasOwnProperty.call(s, 'capture'));
}

/**
 * References in a production that do not resolve to an item in the file. The
 * production is not a plan line, so these refuse the whole file.
 */
function danglingProductionRefs(prod: ProductionItem, refsByKind: Map<PlanItemKind, Set<string>>): string[] {
  const has = (kind: PlanItemKind, ref: string) => refsByKind.get(kind)?.has(ref) ?? false;
  const overlays = new Set(prod.graphics.map((g) => g.ref));
  const out: string[] = [];
  const checkTarget = (t: { sourceRef?: string; builtinSource?: string }, path: string) => {
    if (t.sourceRef !== undefined && !has('source', t.sourceRef)) out.push(`${path}.sourceRef "${t.sourceRef}"`);
    if (t.builtinSource !== undefined && !BUILTIN_SOURCE_IDS.includes(t.builtinSource)) {
      out.push(`${path}.builtinSource "${t.builtinSource}"`);
    }
  };
  prod.sources.forEach((s, i) => checkTarget(s, `production.sources[${i}]`));
  prod.graphicAssignments.forEach((g, i) => {
    if (!has('graphic', g.graphicRef)) out.push(`production.graphicAssignments[${i}].graphicRef "${g.graphicRef}"`);
  });
  prod.outputAssignments.forEach((o, i) => {
    if (!has('output', o.outputRef) && !has('recording', o.outputRef)) {
      out.push(`production.outputAssignments[${i}].outputRef "${o.outputRef}"`);
    }
    o.feeds?.sources?.forEach((t, j) => checkTarget(t, `production.outputAssignments[${i}].feeds.sources[${j}]`));
  });
  prod.macros.forEach((m, mi) =>
    m.actions.forEach((a, ai) => {
      const path = `production.macros[${mi}].actions[${ai}]`;
      checkTarget(a, path);
      if (a.overlayRef !== undefined && !overlays.has(a.overlayRef)) out.push(`${path}.overlayRef "${a.overlayRef}"`);
    }),
  );
  return out;
}

/**
 * The production's `feeds` against the file's own items (OL-82 §3.3, §6), as
 * the assign route checks them: `feeds` only on a `tams` or `recording`
 * output, no `feeds.sources` on a `recording` one (OL-86), one `tams` output
 * per production, and every `feeds.sources` entry assigned to a pad of this
 * production. `outputTypes` holds the output type of each valid output
 * item by ref (an invalid one is reported on its own plan line).
 */
function productionFeedsErrors(prod: ProductionItem, outputTypes: ReadonlyMap<string, OutputType>): string[] {
  const out: string[] = [];
  const target = (t: { sourceRef?: string; builtinSource?: string }) => (t.sourceRef !== undefined ? `ref:${t.sourceRef}` : `builtin:${t.builtinSource ?? ''}`);
  const assigned = new Set(prod.sources.map(target));
  let multiFeed = 0;
  prod.outputAssignments.forEach((o, i) => {
    const type = outputTypes.get(o.outputRef);
    if (type === undefined) return;
    const path = `production.outputAssignments[${i}]`;
    if (type === 'tams' && ++multiFeed === 2) out.push(`${path}: only one TAMS output can be assigned to a production`);
    if (!o.feeds) return;
    if (PROGRAM_FLAG_OUTPUT_TYPES.has(type)) {
      if (o.feeds.sources !== undefined) {
        out.push(`${path}.feeds.sources: not valid on a recording output: use the source's record setting to record an input`);
      }
      return;
    }
    if (!MULTI_FEED_OUTPUT_TYPES.has(type)) {
      out.push(`${path}.feeds: feeds is only valid on a tams or recording output`);
      return;
    }
    (o.feeds.sources ?? []).forEach((t, j) => {
      if (t.sourceRef === undefined && t.builtinSource === undefined) {
        out.push(`${path}.feeds.sources[${j}]: needs a sourceRef or builtinSource`);
      } else if (!assigned.has(target(t))) {
        out.push(`${path}.feeds.sources[${j}]: ${t.sourceRef ?? t.builtinSource} is not assigned in this production`);
      }
    });
  });
  return out;
}

/** Item checks beyond the schema: a clip source needs its clip reference, an RTMP output its platform + ingest URL. */
function semanticError(kind: PlanItemKind, item: unknown): string | undefined {
  if (kind === 'source') {
    const s = item as SourceItem;
    if (s.streamType === 'clip' && !s.clip) return 'clip: a clip source needs a valid clip reference';
    if (s.streamType !== 'clip' && s.address === undefined) return 'address: required for this stream type';
  }
  if ((kind === 'output' || kind === 'recording') && (item as OutputItem).outputType === 'rtmp' && !(item as OutputItem).rtmp) {
    return 'rtmp: an RTMP output needs a platform and ingest URL';
  }
  if (kind === 'recording' && (item as OutputItem).outputType !== 'recording') return 'outputType: recordings must have outputType "recording"';
  if (kind === 'storage' && (item as StorageItem).kind === 'tams') {
    const s = item as StorageItem & { kind: 'tams' };
    if (s.authMode !== 'osc' && s.oscServiceId !== undefined) return 'oscServiceId: only used with authMode osc';
  }
  if (kind === 'output' && (item as OutputItem).outputType === 'recording') return 'outputType: recording outputs belong in recordings';
  if (kind === 'output' || kind === 'recording') {
    const o = item as OutputItem;
    if (o.outputType === 'tams') {
      if (o.storageRef === undefined) return 'storageRef: required on a tams output (a tams storage connection)';
      if (o.url !== undefined) return 'url: not valid on a tams output';
      if (o.rtmp !== undefined) return 'rtmp: not valid on a tams output';
    } else {
      if (o.tams !== undefined) return 'tams: only valid on a tams output';
    }
  }
  return undefined;
}

export function planConfigImport(raw: unknown, data: PlanData): PlanResult {
  const analysis = analyseConfigImport(raw, data);
  return analysis.ok ? { ok: true, plan: analysis.plan } : analysis;
}

/**
 * The plan, plus the checked file items and the production it was made from.
 * Apply re-runs this on the server and acts on the result, so the plan and
 * apply always agree on matching.
 */
export function analyseConfigImport(raw: unknown, data: PlanData): ImportAnalysis {
  const envelopeError = checkEnvelope(raw);
  if (envelopeError) return { ok: false, error: envelopeError };
  const file = raw as Record<string, unknown>;
  if (hasOl81Layout(file)) return { ok: false, error: OL81_LAYOUT_ERROR };
  const isProduction = file['kind'] === 'production';

  const envelope = (isProduction ? ProductionEnvelopeSchema : IoEnvelopeSchema).safeParse(file);
  if (!envelope.success) return { ok: false, error: `Invalid config file: ${zodReason(envelope.error)}` };

  const warnings = unknownFields(isProduction ? ProductionConfigFileSchema : IoConfigFileSchema, file).map(
    (path) => `Unknown field ignored: ${path}`,
  );

  // ---- Parse every item on its own --------------------------------------
  const container = (isProduction ? file['dependencies'] : file) as Record<string, unknown>;
  const pathPrefix = isProduction ? 'dependencies.' : '';
  const parsed: ParsedItem[] = [];
  const seenRefs = new Set<string>();
  for (const [section, kind] of SECTION_KINDS) {
    const list = container[section];
    if (!Array.isArray(list)) continue;
    list.forEach((rawItem, index) => {
      const ref = rawString(rawItem, 'ref') ?? `${pathPrefix}${section}[${index}]`;
      const name = rawString(rawItem, kind === 'intercom' ? 'url' : 'name') ?? '';
      const entry: ParsedItem = { kind, index, section, raw: rawItem, line: { kind, ref, name, status: 'new' } };
      const result = ITEM_SCHEMAS[kind].safeParse(rawItem);
      if (!result.success) {
        entry.line = { kind, ref, name, status: 'invalid', reason: zodReason(result.error) };
      } else if (seenRefs.has(ref)) {
        entry.line = { kind, ref, name, status: 'invalid', reason: `ref "${ref}" is used by another item in the file` };
      } else {
        const semantic = semanticError(kind, result.data);
        if (semantic) entry.line = { kind, ref, name, status: 'invalid', reason: semantic };
        else entry.item = normaliseFileItem(kind, result.data);
      }
      seenRefs.add(ref);
      parsed.push(entry);
    });
  }

  const valid = (kind: PlanItemKind) => parsed.filter((p) => p.kind === kind && p.item !== undefined);
  const fileGateways = new Map(valid('gateway').map((p) => [(p.item as GatewayItem).ref, p.item as GatewayItem]));
  const fileStorage = new Map(valid('storage').map((p) => [(p.item as StorageItem).ref, p.item as StorageItem]));

  // ---- References inside the file ---------------------------------------
  const allRefsByKind = new Map<PlanItemKind, Set<string>>();
  for (const p of parsed) {
    if (!allRefsByKind.has(p.kind)) allRefsByKind.set(p.kind, new Set());
    allRefsByKind.get(p.kind)!.add(p.line.ref);
  }
  const refError = (what: string, ref: string, kind: PlanItemKind, valid: Map<string, unknown>): string | undefined => {
    if (valid.has(ref)) return undefined;
    return allRefsByKind.get(kind)?.has(ref) ? `${what} "${ref}" points at an invalid item` : `${what} "${ref}" is not in the file`;
  };
  /** A `tams` output needs a `tams` connection; a recording output or a clip an `s3` one (OL-82 §6). */
  const kindError = (what: string, ref: string, wanted: 's3' | 'tams'): string | undefined => {
    const kind = fileStorage.get(ref)?.kind;
    if (kind === wanted) return undefined;
    return wanted === 'tams' ? `${what}: ${ref} is not a tams storage connection` : `${what}: ${ref} is a tams storage connection, not an s3 one`;
  };
  for (const p of parsed) {
    if (p.item === undefined) continue;
    let reason: string | undefined;
    if (p.kind === 'source') {
      const s = p.item as SourceItem;
      if (s.gatewayRef !== undefined) reason = refError('gatewayRef', s.gatewayRef, 'gateway', fileGateways);
      if (!reason && s.clip?.type === 's3' && s.clip.storageRef !== undefined) {
        reason = refError('clip.storageRef', s.clip.storageRef, 'storage', fileStorage)
          ?? kindError('clip.storageRef', s.clip.storageRef, 's3');
      }
    } else if ((p.kind === 'output' || p.kind === 'recording') && (p.item as OutputItem).storageRef !== undefined) {
      const o = p.item as OutputItem;
      reason = refError('storageRef', o.storageRef!, 'storage', fileStorage)
        ?? kindError('storageRef', o.storageRef!, o.outputType === 'tams' ? 'tams' : 's3');
    }
    if (reason) {
      p.line = { ...p.line, status: 'invalid', reason };
      p.item = undefined;
    }
  }

  // ---- The production ----------------------------------------------------
  let production: PlanProduction | undefined;
  const prod = isProduction ? (envelope.data as { production: ProductionItem }).production : undefined;
  if (prod) {
    const dangling = danglingProductionRefs(prod, allRefsByKind);
    if (dangling.length > 0) {
      return { ok: false, error: `Invalid config file: the production points at items not in the file: ${dangling.join(', ')}` };
    }
    const outputTypes = new Map(
      [...valid('output'), ...valid('recording')].map((p) => [(p.item as OutputItem).ref, (p.item as OutputItem).outputType] as const),
    );
    const feedsErrors = productionFeedsErrors(prod, outputTypes);
    if (feedsErrors.length > 0) return { ok: false, error: `Invalid config file: ${feedsErrors.join('; ')}` };
    const existing = data.productions.find((p) => p.name === prod.name);
    production = { ref: prod.ref, name: prod.name, nameTaken: !!existing };
    if (existing) {
      production.existingId = existing._id;
      production.existingActive = existing.status === 'active' || existing.status === 'activating';
    }
  }

  // ---- Matching -----------------------------------------------------------
  const gatewaysById = new Map(data.gateways.map((g) => [g._id, g]));

  // Gateways and storage connections first: source and output identities use them.
  const existingGateways = groupBy(data.gateways.map(toGatewayItem), gatewayKey);
  const existingStorage = groupBy(data.storage.map(toStorageItem), storageKey);
  /** file ref → id of the existing item that is the same item. */
  const gatewayMap = new Map<string, string>();
  const storageMap = new Map<string, string>();

  const fileRefs: RefResolver = {
    gatewayName: (ref) => (ref === undefined ? undefined : fileGateways.get(ref)?.name),
    storage: (ref) => (ref === undefined ? 'default' : (storageMap.get(ref) ?? `file:${ref}`)),
  };
  const existingRefs: RefResolver = {
    gatewayName: (ref) => (ref === undefined ? undefined : gatewaysById.get(ref)?.name),
    storage: (ref) => ref ?? 'default',
  };

  /** Reference fields that differ, compared through the ref maps. */
  const refDiffs = (kind: PlanItemKind, fileItem: unknown, existingItem: unknown): string[] => {
    const out: string[] = [];
    if (kind === 'source') {
      const f = fileItem as SourceItem;
      const e = existingItem as SourceItem;
      if (fileRefs.gatewayName(f.gatewayRef) !== existingRefs.gatewayName(e.gatewayRef)) out.push('gatewayRef');
      if (f.gatewayInput !== e.gatewayInput) out.push('gatewayInput');
      const fs = f.clip?.type === 's3' ? fileRefs.storage(f.clip.storageRef) : undefined;
      const es = e.clip?.type === 's3' ? existingRefs.storage(e.clip.storageRef) : undefined;
      if (fs !== es) out.push('clip.storageRef');
    } else if (kind === 'output' || kind === 'recording') {
      const f = fileItem as OutputItem;
      const e = existingItem as OutputItem;
      if (fileRefs.storage(f.storageRef) !== existingRefs.storage(e.storageRef)) out.push('storageRef');
    }
    return out;
  };

  const differing = (kind: PlanItemKind, fileItem: unknown, existingItem: unknown): string[] =>
    [...diffFields(fileItem, existingItem, SKIP_ALWAYS), ...refDiffs(kind, fileItem, existingItem)].sort();

  /**
   * Decide one item's status. `byIdentity` is the existing item that is the
   * same item, `byName` an existing item of the same type with the same name.
   */
  const decide = <T extends { ref: string; name?: string }>(
    p: ParsedItem,
    byIdentity: T | undefined,
    byName: T | undefined,
  ): T | undefined => {
    const fileItem = p.item as { name?: string };
    const match = byIdentity ?? byName;
    if (!match) {
      const secrets = needsSecret(p.kind, p.item);
      p.line = { ...p.line, status: 'new', ...(secrets.length > 0 ? { needsSecret: secrets } : {}) };
      return undefined;
    }
    const fields = differing(p.kind, fileItem, match);
    // Secrets the file says are set but the matched item does not hold.
    const held = new Set(needsSecret(p.kind, match));
    const missing = needsSecret(p.kind, p.item).filter((f) => !held.has(f));
    const secrets = missing.length > 0 ? { needsSecret: missing } : {};
    if (byIdentity && fields.length === 0) {
      p.line = { ...p.line, status: 'identical', existingId: match.ref, ...secrets };
    } else {
      // A different item with the same name always differs in at least its identity.
      p.line = { ...p.line, status: 'conflict', existingId: match.ref, differingFields: fields.length > 0 ? fields : ['name'], ...secrets };
    }
    return byIdentity;
  };

  const byName = <T extends { name: string }>(items: T[]) => groupBy(items, (i) => i.name);

  for (const p of valid('gateway')) {
    const item = p.item as GatewayItem;
    const same = decide(p, pick(existingGateways.get(gatewayKey(item)), item.name), undefined);
    if (same) gatewayMap.set(item.ref, same.ref);
  }

  const storageByName = groupBy(data.storage.map(toStorageItem), storageNameKey);
  for (const p of valid('storage')) {
    const item = p.item as StorageItem;
    const identity = pick(existingStorage.get(storageKey(item)), item.name);
    const same = decide(p, identity, identity ? undefined : pick(storageByName.get(storageNameKey(item)), item.name));
    if (same) storageMap.set(item.ref, same.ref);
  }

  const existingSourceItems = data.sources.map((s) => toSourceItem(s, gatewaysById));
  const sourcesByKey = groupBy(existingSourceItems, (s) => sourceKey(s, existingRefs));
  const sourcesByName = byName(existingSourceItems);
  for (const p of valid('source')) {
    const item = p.item as SourceItem;
    const identity = pick(sourcesByKey.get(sourceKey(item, fileRefs)), item.name);
    decide(p, identity, identity ? undefined : pick(sourcesByName.get(item.name), item.name));
  }

  const intercom = data.intercom ? toIntercomItem(data.intercom) : undefined;
  for (const p of valid('intercom')) {
    decide(p, intercom, undefined);
  }

  const existingGraphics = data.graphics.map(toGraphicItem);
  const graphicsByKey = groupBy(existingGraphics, graphicKey);
  const graphicsByName = byName(existingGraphics);
  for (const p of valid('graphic')) {
    const item = p.item as GraphicItem;
    const identity = pick(graphicsByKey.get(graphicKey(item)), item.name);
    decide(p, identity, identity ? undefined : pick(graphicsByName.get(item.name), item.name));
  }

  // Output names share one namespace with recording outputs (both are output documents).
  const existingOutputs = data.outputs.map(toOutputItem);
  const outputsByKey = groupBy(existingOutputs, outputKey);
  const outputsByName = byName(existingOutputs);
  for (const p of [...valid('output'), ...valid('recording')]) {
    const item = p.item as OutputItem;
    const identity = pick(outputsByKey.get(outputKey(item)), item.name);
    decide(p, identity, identity ? undefined : pick(outputsByName.get(item.name), item.name));
  }

  const plan: ConfigImportPlan = { warnings, items: parsed.map((p) => p.line) };
  if (production) plan.production = production;
  return {
    ok: true,
    plan,
    items: parsed.map((p) => (p.item === undefined ? { line: p.line } : { line: p.line, item: p.item })),
    ...(prod ? { production: prod } : {}),
  };
}
