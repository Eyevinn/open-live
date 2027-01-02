/**
 * Config import apply (OL-78c, issue #639; rules in #636).
 *
 * Two steps, so a refusal can never leave a half-applied file behind:
 *
 *  1. `buildConfigImport(body, data)` — pure. Re-runs the plan on the stored
 *     documents (`analyseConfigImport`, the same analysis `/import/plan`
 *     returns), refuses a file with an `invalid` item (400), a
 *     `production.mode: "replace"` on a production that is activating or
 *     active, or a `replace` of a source or output such a production uses
 *     (409), and turns every decision into a list of document writes:
 *       - `new` → create it; `identical` → reuse it (no write);
 *       - `conflict` → the resolution for its `ref`, `keepExisting` by default:
 *         keepExisting points references at the existing item, replace
 *         updates the existing item in place (same id), keepBoth creates
 *         `"<name> (restored)"` or the next free `(restored N)`.
 *     Ids for created items are chosen here, so `refMap` is complete before
 *     anything is written and every reference (production assignments and
 *     their `feeds`, a clip source's, recording output's or `tams` output's
 *     storage connection, a source's gateway, a macro's `overlayId`) is
 *     rewritten through it.
 *  2. `executeConfigImport(writes, log)` — performs the writes in order. On
 *     the first failure it deletes what it created and restores the earlier
 *     version of what it replaced, newest first, and reports the failure.
 *
 * Secrets are never taken: a created item holds none and is listed in
 * `needsSecret`; a replaced item keeps a stored secret only where the file says
 * one is set and the place it is sent to is unchanged (see `keptSecret`).
 *
 * Every created or replaced item is checked with the same validators the
 * item's own create route uses (SSRF guards, SRT/HTML/clip address checks), so
 * an import cannot store what the API would refuse. An SRT listener port or
 * relay id goes through `writeWithSrtAddress`, like the sources/outputs routes.
 */

import { randomUUID } from 'crypto';
import type { FastifyBaseLogger } from 'fastify';
import { z } from './zod.js';
import {
  getDb,
  getGatewaysDb,
  getGraphicsDb,
  getIntercomConnectionDb,
  getOutputsDb,
  getSourcesDb,
  getStorageConnectionsDb,
} from '../db/index.js';
import type {
  GatewayDoc,
  GatewayInputStatus,
  GraphicDoc,
  IntercomConnectionDoc,
  Macro,
  MacroAction,
  OutputDoc,
  OutputType,
  ProductionDoc,
  ProductionOutputAssignment,
  ProductionSourceAssignment,
  SourceDoc,
  StorageConnectionDoc,
  S3StorageConnectionDoc,
  TamsStorageConnectionDoc,
} from '../db/types.js';
import { MULTI_FEED_OUTPUT_TYPES, PROGRAM_FLAG_OUTPUT_TYPES, storageKind } from '../db/types.js';
import type { PipConfig } from './strom.js';
import { validateTarget } from '../routes/intercom-connection.js';
import { validateEndpoint } from '../routes/storage-connections.js';
import { listenerPortRequest, withListenerPort, ASSIGN_PORT } from '../services/listener-ports.js';
import { writeWithSrtAddress } from '../services/srt-address-write.js';
import { assertS3Bucket, deserializeClipReference } from './clip-reference.js';
import {
  type GatewayItem,
  type GraphicItem,
  type IntercomItem,
  type OutputItem,
  type ProductionItem,
  type SourceItem,
  type StorageItem,
  type S3StorageItem,
  type TamsStorageItem,
  tamsSettingsItem,
  toIntercomItem,
  toOutputItem,
  toSourceItem,
  toStorageItem,
} from './config-file.js';
import {
  analyseConfigImport,
  needsSecret,
  type AnalysedItem,
  type PlanData,
  type PlanItemKind,
} from './config-import-plan.js';
import { DEFAULT_TAMS_FEEDS, storedProgramFeeds } from './output-feeds.js';
import { validateTamsTarget } from './tams-connection.js';
import { generateGatewayToken } from './gateway-token.js';
import { INTERCOM_CONNECTION_DOC_ID } from './intercom-connection.js';
import { validateCustomIngestUrl } from './rtmp.js';
import { buildSrtRelayAddress, parseSrtRelayAddress, SRT_RELAY_AUTO_ID } from './srt-relay.js';
import { graphicUrl, srtUrl } from './url-validation.js';
import { audioTracksError } from './audio-channels.js';

// ---------------------------------------------------------------------------
// Request and result (docs/openapi.yaml `ConfigImportApplyRequest` / `...Result`)
// ---------------------------------------------------------------------------

export const ResolutionSchema = z.enum(['keepExisting', 'replace', 'keepBoth']);
export type Resolution = z.infer<typeof ResolutionSchema>;

export const ApplyRequestSchema = z.object({
  file: z.unknown(),
  resolutions: z.record(z.string(), ResolutionSchema).optional(),
  production: z
    .object({
      mode: z.enum(['new', 'replace']).default('new'),
      targetId: z.string().min(1).max(256).optional(),
    })
    .optional(),
});
export type ApplyRequest = z.infer<typeof ApplyRequestSchema>;

export type ApplyEntryKind = PlanItemKind | 'production';

export interface ApplyEntry {
  kind: ApplyEntryKind;
  ref: string;
  id: string;
  name: string;
}

export interface ApplyResult {
  /** Every item this apply created, including those in `renamed`. */
  created: ApplyEntry[];
  reused: ApplyEntry[];
  replaced: ApplyEntry[];
  /** Created under a new name: `keepBoth`, or a production whose name was taken. */
  renamed: ApplyEntry[];
  /** Conflicts kept as they are (`keepExisting`); references point at the existing item. */
  skipped: ApplyEntry[];
  refMap: Record<string, string>;
  needsSecret: Array<{ kind: PlanItemKind; id: string; fields: string[] }>;
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

export type DocKind = 'source' | 'gateway' | 'storage' | 'intercom' | 'graphic' | 'output' | 'production';

type AnyDoc = SourceDoc | GatewayDoc | StorageConnectionDoc | IntercomConnectionDoc | GraphicDoc | OutputDoc | ProductionDoc;

/**
 * An SRT address the write must resolve on the shared Strom (listener port /
 * relay id) before storing. `address` is the plaintext request without a
 * passphrase; `passphraseParam` is a kept, stored-form `passphrase=…` pair.
 */
export interface SrtAddress {
  address: string;
  passphraseParam?: string;
  /** The stored address the document holds today (replace), so `:0` / `auto` keeps it. */
  keepFrom?: string;
  /** A created item: when the file's port or relay id is not free here, have the server choose one. */
  assignWhenTaken: boolean;
}

export interface ImportWrite {
  op: 'create' | 'replace';
  kind: DocKind;
  doc: AnyDoc;
  /** replace: the document as it was, written back on rollback. */
  previous?: AnyDoc;
  srt?: SrtAddress;
}

export type BuildResult =
  | { ok: true; writes: ImportWrite[]; result: ApplyResult }
  | { ok: false; statusCode: 400 | 404 | 409; error: string };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const SRT_STREAM_TYPES = new Set(['srt', 'efp']);
const SRT_OUTPUT_TYPES = new Set(['mpegtssrt', 'efpsrt']);

const DOC_KIND: Record<PlanItemKind, DocKind> = {
  source: 'source',
  gateway: 'gateway',
  storage: 'storage',
  intercom: 'intercom',
  graphic: 'graphic',
  output: 'output',
  recording: 'output',
};

const ID_PREFIX: Record<DocKind, string> = {
  source: 'src',
  gateway: 'gw',
  storage: 'stconn',
  intercom: '',
  graphic: 'gfx',
  output: 'output',
  production: 'prod',
};

/** `"<name> (restored)"`, or `"<name> (restored N)"` with the lowest N ≥ 2 that is free. */
export function restoredName(name: string, taken: ReadonlySet<string>): string {
  const first = `${name} (restored)`;
  if (!taken.has(first)) return first;
  for (let n = 2; ; n++) {
    const candidate = `${name} (restored ${n})`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** The `passphrase=…` pair of a stored address (ciphertext or legacy plaintext), when it has a value. */
function storedPassphraseParam(address: string | undefined): string | undefined {
  const m = /[?&](passphrase=[^&#]+)/i.exec(address ?? '');
  return m ? m[1] : undefined;
}

function withParam(address: string, param: string | undefined): string {
  if (!param) return address;
  return `${address}${address.includes('?') ? '&' : '?'}${param}`;
}

function originOf(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

/** The same address asking the server for a fresh listener port or relay id, or undefined when it holds neither. */
export function assignedAddress(address: string): string | undefined {
  const port = listenerPortRequest(address);
  if (port !== null && port !== ASSIGN_PORT) return withListenerPort(address, ASSIGN_PORT);
  const relay = parseSrtRelayAddress(address);
  if (relay && relay.id !== SRT_RELAY_AUTO_ID) return buildSrtRelayAddress(SRT_RELAY_AUTO_ID, relay.relay, relay.query);
  return undefined;
}

class ImportInputError extends Error {}

function check(what: string, fn: () => void): void {
  try {
    fn();
  } catch (err) {
    throw new ImportInputError(`${what}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

interface BuildOptions {
  now?: Date;
  newId?: (prefix: string) => string;
  /**
   * Whether a clip source is `playing` in a production (the in-memory clip-state
   * registry; the route passes `isClipPlaying`). Injected so the build stays pure.
   * Default: nothing is playing.
   */
  isClipPlaying?: (productionId: string, sourceId: string) => boolean;
}

/**
 * Decide everything an apply does and the writes that do it. Pure: reads only
 * `data` (and `opts.isClipPlaying`). Refuses (400) a file the plan finds invalid,
 * an invalid request, or an item the create routes would refuse; refuses (409) a
 * replace of an activating/active production, of a source or output one uses, or
 * of a clip source one has playing.
 */
export function buildConfigImport(body: unknown, data: PlanData, opts: BuildOptions = {}): BuildResult {
  const req = ApplyRequestSchema.safeParse(body);
  if (!req.success) {
    return { ok: false, statusCode: 400, error: `Invalid request: ${req.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ')}` };
  }
  if (req.data.file === undefined) return { ok: false, statusCode: 400, error: 'Invalid request: file is required' };
  const analysis = analyseConfigImport(req.data.file, data);
  if (!analysis.ok) return { ok: false, statusCode: 400, error: analysis.error };

  const invalid = analysis.items.filter((a) => a.line.status === 'invalid');
  if (invalid.length > 0) {
    const list = invalid.map((a) => `${a.line.kind} "${a.line.ref}": ${a.line.reason ?? 'invalid'}`).join('; ');
    return { ok: false, statusCode: 400, error: `The file has invalid items; fix them or leave them out: ${list}` };
  }

  // ---- Production mode, checked before anything is decided ----------------
  const prodOpts = req.data.production ?? { mode: 'new' as const };
  let target: ProductionDoc | undefined;
  if (analysis.production && prodOpts.mode === 'replace') {
    if (!prodOpts.targetId) return { ok: false, statusCode: 400, error: 'production.targetId is required with production.mode "replace"' };
    target = data.productions.find((p) => p._id === prodOpts.targetId);
    if (!target) return { ok: false, statusCode: 404, error: `Production "${prodOpts.targetId}" not found` };
    if (target.status === 'active' || target.status === 'activating') {
      return {
        ok: false,
        statusCode: 409,
        error: `Production "${target.name}" is ${target.status}; deactivate it before replacing its settings`,
      };
    }
  }

  const resolutions = req.data.resolutions ?? {};
  for (const a of analysis.items) {
    if (a.line.kind === 'intercom' && a.line.status === 'conflict' && resolutions[a.line.ref] === 'keepBoth') {
      return { ok: false, statusCode: 400, error: 'There is one intercom connection per instance: use keepExisting or replace for it, not keepBoth' };
    }
  }

  // ---- A replace of I/O an on-air production uses ------------------------
  // The PATCH routes refuse (409) changing an output's RTMP destination or a
  // source's auth while an active production uses it, and a clip source's
  // address while one has it playing; a replace rewrites the whole item, so it
  // is refused for any source or output in use on air. Like the PATCH guards,
  // this checks the snapshot read before writing (`_rev` does not cover a
  // production going on air in between).
  const isClipPlaying = opts.isClipPlaying ?? (() => false);
  for (const a of analysis.items) {
    const { line } = a;
    if (line.status !== 'conflict' || resolutions[line.ref] !== 'replace' || !line.existingId) continue;
    const onAir = onAirProductionUsing(line.kind, line.existingId, data.productions, isClipPlaying);
    if (onAir) {
      return {
        ok: false,
        statusCode: 409,
        error: `${line.kind} "${line.name}" is used by ${onAir.status} production "${onAir.name}"; deactivate it before replacing the ${line.kind}`,
      };
    }
  }

  try {
    return { ok: true, ...new ImportBuilder(data, resolutions, opts).build(analysis.items, analysis.production, target) };
  } catch (err) {
    if (err instanceof ImportInputError) return { ok: false, statusCode: 400, error: err.message };
    throw err;
  }
}

/**
 * The activating/active production that uses this source (an assignment, or a
 * clip it has playing in any slot, assigned or not) or output/recording (an
 * output assignment), if any — the same "in use" the sources/outputs PATCH
 * guards check. Other kinds are never on air this way.
 */
function onAirProductionUsing(
  kind: PlanItemKind,
  id: string,
  productions: ProductionDoc[],
  isClipPlaying: (productionId: string, sourceId: string) => boolean,
): ProductionDoc | undefined {
  const uses = (p: ProductionDoc) =>
    kind === 'source' ? (p.sources ?? []).some((s) => s.sourceId === id) || isClipPlaying(p._id, id)
    : kind === 'output' || kind === 'recording' ? (p.outputAssignments ?? []).some((o) => o.outputId === id)
    : false;
  return productions.find((p) => (p.status === 'active' || p.status === 'activating') && uses(p));
}

class ImportBuilder {
  private readonly now: string;
  private readonly newId: (prefix: string) => string;
  private readonly writes: ImportWrite[] = [];
  private readonly result: ApplyResult = {
    created: [], reused: [], replaced: [], renamed: [], skipped: [], refMap: {}, needsSecret: [],
  };
  private readonly gatewaysById: Map<string, GatewayDoc>;
  /** Names in use per document namespace (outputs and recordings share one). */
  private readonly names: Record<'source' | 'gateway' | 'storage' | 'graphic' | 'output', Set<string>>;
  /** Created gateways, so restored gateway sources can be linked back to their input. */
  private readonly createdGateways = new Map<string, GatewayDoc>();

  constructor(
    private readonly data: PlanData,
    private readonly resolutions: Record<string, Resolution>,
    opts: BuildOptions,
  ) {
    this.now = (opts.now ?? new Date()).toISOString();
    this.newId = opts.newId ?? ((prefix) => `${prefix}-${randomUUID()}`);
    this.gatewaysById = new Map(data.gateways.map((g) => [g._id, g]));
    this.names = {
      source: new Set(data.sources.map((d) => d.name)),
      gateway: new Set(data.gateways.map((d) => d.name)),
      storage: new Set(data.storage.map((d) => d.name)),
      graphic: new Set(data.graphics.map((d) => d.name)),
      output: new Set(data.outputs.map((d) => d.name)),
    };
  }

  build(items: AnalysedItem[], production: ProductionItem | undefined, target: ProductionDoc | undefined) {
    // References are resolved in the order the plan matched them: gateways and
    // storage first, then what points at them.
    const order: PlanItemKind[] = ['gateway', 'storage', 'source', 'intercom', 'graphic', 'output', 'recording'];
    for (const kind of order) {
      for (const a of items) if (a.line.kind === kind) this.item(a);
    }
    if (production) this.production(production, target);
    return { writes: this.writes, result: this.result };
  }

  private ref(ref: string | undefined): string | undefined {
    return ref === undefined ? undefined : this.result.refMap[ref];
  }

  private entry(kind: ApplyEntryKind, ref: string, id: string, name: string): ApplyEntry {
    return { kind, ref, id, name };
  }

  private secrets(kind: PlanItemKind, id: string, fields: string[] | undefined): void {
    if (fields && fields.length > 0) this.result.needsSecret.push({ kind, id, fields });
  }

  private item(a: AnalysedItem): void {
    const { line } = a;
    const name = line.name;
    if (line.status === 'identical') {
      this.result.refMap[line.ref] = line.existingId!;
      this.result.reused.push(this.entry(line.kind, line.ref, line.existingId!, name));
      this.secrets(line.kind, line.existingId!, line.needsSecret);
      return;
    }
    if (line.status === 'conflict') {
      const resolution = this.resolutions[line.ref] ?? 'keepExisting';
      if (resolution === 'keepExisting') {
        this.result.refMap[line.ref] = line.existingId!;
        this.result.skipped.push(this.entry(line.kind, line.ref, line.existingId!, this.existingName(line.kind, line.existingId!) ?? name));
        return;
      }
      if (resolution === 'replace') {
        this.result.refMap[line.ref] = line.existingId!;
        this.replace(line.kind, line.ref, line.existingId!, a.item);
        return;
      }
      // keepBoth: a new item under a free name.
      this.create(line.kind, line.ref, a.item, true);
      return;
    }
    this.create(line.kind, line.ref, a.item, false);
  }

  private existingName(kind: PlanItemKind, id: string): string | undefined {
    const docs: Array<{ _id: string; name?: string }> =
      kind === 'source' ? this.data.sources
      : kind === 'gateway' ? this.data.gateways
      : kind === 'storage' ? this.data.storage
      : kind === 'graphic' ? this.data.graphics
      // The intercom connection has no name; callers fall back to the file's name (its URL).
      : kind === 'intercom' ? []
      : this.data.outputs;
    return docs.find((d) => d._id === id)?.name;
  }

  private namespace(kind: PlanItemKind): Set<string> | undefined {
    if (kind === 'intercom') return undefined;
    return this.names[kind === 'recording' ? 'output' : kind];
  }

  private create(kind: PlanItemKind, ref: string, item: unknown, keepBoth: boolean): void {
    const docKind = DOC_KIND[kind];
    const id = kind === 'intercom' ? INTERCOM_CONNECTION_DOC_ID : this.newId(ID_PREFIX[docKind]);
    this.result.refMap[ref] = id;
    const fileName = kind === 'intercom' ? (item as IntercomItem).url : (item as { name: string }).name;
    const ns = this.namespace(kind);
    const name = keepBoth && ns ? restoredName(fileName, ns) : fileName;
    ns?.add(name);

    const built = this.buildDoc(kind, id, item, name, undefined);
    if (keepBoth && built.srt) {
      // The existing item still holds the file's port / relay id: the copy gets its own.
      built.srt.address = assignedAddress(built.srt.address) ?? built.srt.address;
    }
    this.writes.push({ op: 'create', kind: docKind, doc: built.doc, ...(built.srt ? { srt: { ...built.srt, assignWhenTaken: true } } : {}) });
    const entry = this.entry(kind, ref, id, name);
    this.result.created.push(entry);
    if (name !== fileName) this.result.renamed.push(entry);
    this.secrets(kind, id, kind === 'gateway' ? ['token'] : needsSecret(kind, item));
  }

  private replace(kind: PlanItemKind, ref: string, id: string, item: unknown): void {
    const docKind = DOC_KIND[kind];
    const previous = this.existingDoc(kind, id);
    if (!previous) throw new ImportInputError(`${kind} "${ref}": the existing item "${id}" was not found`);
    const fileName = kind === 'intercom' ? (item as IntercomItem).url : (item as { name: string }).name;
    const ns = this.namespace(kind);
    if (ns) {
      ns.delete((previous as { name: string }).name);
      ns.add(fileName);
    }
    const built = this.buildDoc(kind, id, item, fileName, previous);
    this.writes.push({
      op: 'replace', kind: docKind, doc: built.doc, previous,
      ...(built.srt ? { srt: { ...built.srt, assignWhenTaken: false } } : {}),
    });
    this.result.replaced.push(this.entry(kind, ref, id, fileName));
    // Secrets the file says are set that the replaced item does not keep.
    const held = new Set(needsSecret(kind, this.project(kind, built.doc)));
    this.secrets(kind, id, needsSecret(kind, item).filter((f) => !held.has(f)));
  }

  private existingDoc(kind: PlanItemKind, id: string): AnyDoc | undefined {
    switch (kind) {
      case 'source': return this.data.sources.find((d) => d._id === id);
      case 'gateway': return this.data.gateways.find((d) => d._id === id);
      case 'storage': return this.data.storage.find((d) => d._id === id);
      case 'intercom': return this.data.intercom?._id === id ? this.data.intercom : undefined;
      case 'graphic': return this.data.graphics.find((d) => d._id === id);
      default: return this.data.outputs.find((d) => d._id === id);
    }
  }

  /** The stored document in file shape, to read which secrets it holds. */
  private project(kind: PlanItemKind, doc: AnyDoc): unknown {
    switch (kind) {
      case 'source': return toSourceItem(doc as SourceDoc, this.gatewaysById);
      case 'storage': return toStorageItem(doc as StorageConnectionDoc);
      case 'intercom': return toIntercomItem(doc as IntercomConnectionDoc);
      case 'output':
      case 'recording': return toOutputItem(doc as OutputDoc);
      default: return {};
    }
  }

  // ---- Documents ----------------------------------------------------------

  private stamp<T extends { createdAt: string }>(previous: T | undefined) {
    return { createdAt: previous?.createdAt ?? this.now, updatedAt: this.now };
  }

  private rev(previous: AnyDoc | undefined) {
    return previous?._rev ? { _rev: previous._rev } : {};
  }

  private buildDoc(
    kind: PlanItemKind,
    id: string,
    item: unknown,
    name: string,
    previous: AnyDoc | undefined,
  ): { doc: AnyDoc; srt?: Omit<SrtAddress, 'assignWhenTaken'> } {
    switch (kind) {
      case 'gateway': return { doc: this.gatewayDoc(id, item as GatewayItem, name, previous as GatewayDoc | undefined) };
      case 'storage': return { doc: this.storageDoc(id, item as StorageItem, name, previous as StorageConnectionDoc | undefined) };
      case 'source': return this.sourceDoc(id, item as SourceItem, name, previous as SourceDoc | undefined);
      case 'intercom': return { doc: this.intercomDoc(item as IntercomItem, previous as IntercomConnectionDoc | undefined) };
      case 'graphic': return { doc: this.graphicDoc(id, item as GraphicItem, name, previous as GraphicDoc | undefined) };
      default: return this.outputDoc(id, item as OutputItem, name, previous as OutputDoc | undefined);
    }
  }

  private gatewayDoc(id: string, item: GatewayItem, name: string, previous: GatewayDoc | undefined): GatewayDoc {
    if (previous) return { ...previous, name, updatedAt: this.now };
    // A restored gateway gets a new token; nobody knows it until it is rotated.
    const doc: GatewayDoc = {
      _id: id, type: 'gateway', name: name || item.name, tokenHash: generateGatewayToken().tokenHash, lastSeenAt: null,
      ...this.stamp(undefined),
    };
    this.createdGateways.set(id, doc);
    return doc;
  }

  /**
   * A storage connection of either kind. The plan matches only within a kind
   * (`kind` is immutable), so a replace across kinds is refused regardless.
   */
  private storageDoc(id: string, item: StorageItem, name: string, prior: StorageConnectionDoc | undefined): StorageConnectionDoc {
    check(`storage "${item.ref}"`, () => {
      if (prior && storageKind(prior) !== item.kind) throw new Error(`the existing connection is a ${storageKind(prior)} connection`);
    });
    return item.kind === 'tams'
      ? this.tamsStorageDoc(id, item, name, prior as TamsStorageConnectionDoc | undefined)
      : this.s3StorageDoc(id, item, name, prior as S3StorageConnectionDoc | undefined);
  }

  private s3StorageDoc(id: string, item: S3StorageItem, name: string, previous: S3StorageConnectionDoc | undefined): S3StorageConnectionDoc {
    let endpoint = '';
    let useSsl = item.useSsl;
    check(`storage "${item.ref}"`, () => {
      ({ endpoint, useSsl } = validateEndpoint(item.endpoint, item.useSsl));
      if (item.defaultBucket) assertS3Bucket(item.defaultBucket);
    });
    // The secret key is kept only for the same endpoint and access key: it is never sent somewhere new.
    const keep = !!previous && item.secretSet && previous.endpoint === endpoint && previous.accessKey === item.accessKey;
    return {
      _id: id, ...this.rev(previous), type: 'storage-connection', kind: 's3', name, endpoint, useSsl, region: item.region,
      accessKey: item.accessKey, secretKeyEnc: keep ? previous.secretKeyEnc : '',
      ...(item.defaultBucket ? { defaultBucket: item.defaultBucket } : {}),
      role: item.role, ...this.stamp(previous),
    };
  }

  private sourceDoc(
    id: string,
    item: SourceItem,
    name: string,
    previous: SourceDoc | undefined,
  ): { doc: SourceDoc; srt?: Omit<SrtAddress, 'assignWhenTaken'> } {
    const what = `source "${item.ref}"`;
    let address = item.address ?? '';
    if (item.streamType === 'clip' && item.clip) {
      const { storageRef, ...clip } = item.clip as typeof item.clip & { storageRef?: string };
      const connectionId = this.ref(storageRef);
      address = JSON.stringify(clip.type === 's3' && connectionId ? { ...clip, connectionId } : clip);
      check(what, () => deserializeClipReference(address));
    } else if (item.streamType === 'html') {
      check(what, () => graphicUrl(address));
    } else if (SRT_STREAM_TYPES.has(item.streamType)) {
      check(what, () => srtUrl(address, { newValue: true }));
    }
    if (item.latency !== undefined && (item.latency < 20 || item.latency > 8000)) {
      throw new ImportInputError(`${what}: latency must be between 20 and 8000`);
    }
    const tracksError = audioTracksError(item.streamType, item.audioTracks, item.audioTrackLabels);
    if (tracksError) throw new ImportInputError(`${what}: ${tracksError}`);

    let auth: SourceDoc['auth'];
    let authHeaderValueEnc: string | undefined;
    if (item.auth) {
      if (item.streamType !== 'html') throw new ImportInputError(`${what}: auth is only valid on an html source`);
      if (item.auth.mode === 'header') {
        if (!item.auth.header) throw new ImportInputError(`${what}: header-mode auth requires a header`);
        auth = { mode: 'header', header: { name: item.auth.header.name } };
        // The header value goes to the source's URL: kept only for the same origin.
        const sameOrigin = previous?.auth?.mode === 'header' && originOf(previous.address) === originOf(address);
        if (item.secretSet && sameOrigin && previous?.authHeaderValueEnc) authHeaderValueEnc = previous.authHeaderValueEnc;
      } else {
        const profile = previous?.auth?.mode === 'profile' && previous.auth.profile
          ? previous.auth.profile
          : { profileId: `hprof-${randomUUID()}`, status: 'unprovisioned' as const };
        auth = { mode: 'profile', profile };
      }
    }

    const gatewayId = this.ref(item.gatewayRef);
    const doc: SourceDoc = {
      _id: id, ...this.rev(previous), type: 'source', name, address, streamType: item.streamType,
      status: previous?.status ?? 'inactive',
      ...(item.liveCamera !== undefined ? { liveCamera: item.liveCamera } : {}),
      ...(item.latency !== undefined ? { latency: item.latency } : {}),
      // `audioTracks` wins over a disagreeing `audioStreamIndex` (issue #681: audioStreamIndex = audioTracks[0]).
      ...(item.audioTracks !== undefined
        ? { audioStreamIndex: item.audioTracks[0], audioTracks: [...item.audioTracks] }
        : item.audioStreamIndex !== undefined ? { audioStreamIndex: item.audioStreamIndex } : {}),
      ...(item.audioTracks !== undefined && item.audioTrackLabels !== undefined ? { audioTrackLabels: [...item.audioTrackLabels] } : {}),
      ...(auth ? { auth } : {}),
      ...(authHeaderValueEnc ? { authHeaderValueEnc } : {}),
      ...(gatewayId ? { gatewayId } : {}),
      ...this.stamp(previous),
    };
    if (gatewayId && item.gatewayInput !== undefined) this.linkGatewayInput(gatewayId, item.gatewayInput, id, name);

    if (!SRT_STREAM_TYPES.has(item.streamType) || address === '') return { doc };
    // The SRT passphrase is kept on replace when the file says one is set.
    const passphraseParam = item.passphraseSet && previous ? storedPassphraseParam(previous.address) : undefined;
    doc.address = withParam(address, passphraseParam);
    return { doc, srt: { address, ...(passphraseParam ? { passphraseParam } : {}), ...(previous ? { keepFrom: previous.address } : {}) } };
  }

  /**
   * A gateway's inputs are its heartbeat snapshot, which is how a gateway
   * source's input is known. A gateway this apply creates gets the input
   * back, so the restored source keeps its identity (the plan matches a
   * gateway source by gateway name + input) until the gateway's first
   * heartbeat replaces the list. An existing gateway's snapshot is left alone.
   */
  private linkGatewayInput(gatewayId: string, inputId: string, sourceId: string, name: string): void {
    const gw = this.createdGateways.get(gatewayId);
    if (!gw) return;
    const input: GatewayInputStatus = { inputId, name, flowState: 'idle', sourceId, uplink: null };
    gw.inputs = [...(gw.inputs ?? []), input];
  }

  private intercomDoc(item: IntercomItem, previous: IntercomConnectionDoc | undefined): IntercomConnectionDoc {
    let target!: ReturnType<typeof validateTarget>;
    check('intercom', () => {
      target = validateTarget(item.url, item.modeOverridden ? item.mode : undefined);
    });
    // Manager keys are kept only for the same origin (as PUT /intercom-connection): the API key
    // only in direct mode, the WHIP key in either mode (#766).
    const keep = (field: 'tokenEnc' | 'whipKeyEnc', set: boolean) =>
      set &&
      (field === 'whipKeyEnc' || (target.mode === 'direct' && previous?.mode === 'direct')) &&
      previous?.[field] &&
      originOf(previous.url) === target.origin
        ? previous[field]
        : undefined;
    const tokenEnc = keep('tokenEnc', item.secretSet);
    const whipKeyEnc = keep('whipKeyEnc', item.whipKeySet);
    return {
      _id: INTERCOM_CONNECTION_DOC_ID, ...this.rev(previous), type: 'intercom-connection', url: target.url,
      mode: target.mode, modeOverridden: target.modeOverridden,
      ...(tokenEnc ? { tokenEnc } : {}), ...(whipKeyEnc ? { whipKeyEnc } : {}),
      ...this.stamp(previous),
    };
  }

  /**
   * A `tams` storage connection, checked like `POST /api/v1/storage-connections`
   * with `kind: 'tams'` (SSRF gate against `TRUSTED_TAMS_HOSTS`, osc/static
   * cross-field rules). A stored static token is kept only on replace, when the
   * file says one is set, and the gateway origin is unchanged in static mode
   * (as the PATCH route): a token is never sent to a new host.
   */
  private tamsStorageDoc(
    id: string,
    item: TamsStorageItem,
    name: string,
    previous: TamsStorageConnectionDoc | undefined,
  ): TamsStorageConnectionDoc {
    let target!: ReturnType<typeof validateTamsTarget>;
    check(`storage "${item.ref}"`, () => {
      target = validateTamsTarget({
        gatewayUrl: item.gatewayUrl,
        // The mode follows the host (OL-84); the file's `modeOverridden` is
        // ignored, and its `authMode` must equal the inferred mode.
        authMode: item.authMode,
        ...(item.authMode === 'osc' && item.oscServiceId !== undefined ? { oscServiceId: item.oscServiceId } : {}),
      });
    });
    const keep =
      item.secretSet && target.authMode === 'static' && previous?.authMode === 'static' && previous.tokenEnc &&
      originOf(previous.gatewayUrl) === originOf(target.gatewayUrl);
    return {
      _id: id, ...this.rev(previous), type: 'storage-connection', kind: 'tams', name, gatewayUrl: target.gatewayUrl,
      authMode: target.authMode,
      ...(target.oscServiceId ? { oscServiceId: target.oscServiceId } : {}),
      ...(keep ? { tokenEnc: previous.tokenEnc } : {}),
      ...this.stamp(previous),
    };
  }

  private graphicDoc(id: string, item: GraphicItem, name: string, previous: GraphicDoc | undefined): GraphicDoc {
    check(`graphic "${item.ref}"`, () => graphicUrl(item.url));
    return { _id: id, ...this.rev(previous), type: 'graphic', name, url: item.url, ...this.stamp(previous) };
  }

  private outputDoc(
    id: string,
    item: OutputItem,
    name: string,
    previous: OutputDoc | undefined,
  ): { doc: OutputDoc; srt?: Omit<SrtAddress, 'assignWhenTaken'> } {
    const what = `${item.outputType === 'recording' ? 'recording' : 'output'} "${item.ref}"`;
    const doc: OutputDoc = {
      _id: id, ...this.rev(previous), type: 'output', name, outputType: item.outputType, ...this.stamp(previous),
    };
    if (item.outputType === 'rtmp') {
      // The file's ingest URL is kept as it was stored (a preset URL may have
      // changed since), with the same scheme and SSRF checks as a custom one.
      const ingestUrl = item.rtmp!.ingestUrl;
      check(what, () => validateCustomIngestUrl(ingestUrl));
      // The stream key is kept only for the same destination.
      const prev = previous?.rtmp;
      const keep = item.secretSet && prev?.streamKeyEnc && prev.platform === item.rtmp!.platform && prev.ingestUrl === ingestUrl;
      doc.rtmp = { platform: item.rtmp!.platform, ingestUrl, ...(keep ? { streamKeyEnc: prev.streamKeyEnc } : {}) };
      return { doc };
    }
    if (item.outputType === 'recording') {
      const connectionId = this.ref(item.storageRef);
      if (connectionId) doc.connectionId = connectionId;
      return { doc };
    }
    if (item.outputType === 'tams') {
      // As `POST /api/v1/outputs`: the connection must be a `tams` storage connection.
      const connectionId = this.ref(item.storageRef);
      check(what, () => {
        if (!connectionId || this.storageKindOf(connectionId) !== 'tams') throw new Error('A tams output needs a tams storage connection');
      });
      doc.connectionId = connectionId;
      doc.tams = tamsSettingsItem(item.tams);
      return { doc };
    }
    if (item.url === undefined) return { doc };
    if (!SRT_OUTPUT_TYPES.has(item.outputType)) {
      doc.url = item.url;
      return { doc };
    }
    check(what, () => srtUrl(item.url!, { newValue: true }));
    const passphraseParam = item.passphraseSet && previous ? storedPassphraseParam(previous.url) : undefined;
    doc.url = withParam(item.url, passphraseParam);
    return { doc, srt: { address: item.url, ...(passphraseParam ? { passphraseParam } : {}), ...(previous?.url ? { keepFrom: previous.url } : {}) } };
  }

  /** The kind of the storage connection an id resolves to: one this apply writes, else a stored one. */
  private storageKindOf(id: string): 's3' | 'tams' | undefined {
    const written = this.writes.find((w) => w.kind === 'storage' && w.doc._id === id)?.doc as StorageConnectionDoc | undefined;
    const doc = written ?? this.data.storage.find((d) => d._id === id);
    return doc ? storageKind(doc) : undefined;
  }

  /** The type of the output an id resolves to: one this apply writes, else a stored one. */
  private outputTypeOf(id: string): OutputType | undefined {
    const written = this.writes.find((w) => w.kind === 'output' && w.doc._id === id)?.doc as OutputDoc | undefined;
    return (written ?? this.data.outputs.find((d) => d._id === id))?.outputType;
  }

  // ---- Production -----------------------------------------------------------

  private production(prod: ProductionItem, target: ProductionDoc | undefined): void {
    const overlayIds = new Map<string, string>();
    const graphics = prod.graphics.map((g) => {
      const id = this.newId('ovl');
      overlayIds.set(g.ref, id);
      this.result.refMap[g.ref] = id;
      return { id, name: g.name, template: g.template, params: g.params, active: false };
    });
    const sourceId = (t: { sourceRef?: string; builtinSource?: string }) =>
      t.sourceRef !== undefined ? this.ref(t.sourceRef) : t.builtinSource;

    const sources: ProductionSourceAssignment[] = prod.sources.flatMap((a) => {
      const id = sourceId(a);
      if (!id) return [];
      return [{
        sourceId: id,
        mixerInput: a.mixerInput,
        ...(a.returnFeed ? { returnFeed: a.returnFeed } : {}),
        ...(a.commentatorPreview !== undefined ? { commentatorPreview: a.commentatorPreview } : {}),
        ...(a.record !== undefined ? { record: a.record } : {}),
      }];
    });
    const graphicAssignments = prod.graphicAssignments.map((g) => ({ graphicId: this.ref(g.graphicRef)!, dskInput: g.dskInput }));
    const outputAssignments = this.outputAssignments(prod, sources, sourceId);
    const macros: Macro[] = prod.macros.map((m) => {
      const id = this.newId('macro');
      this.result.refMap[m.ref] = id;
      return {
        id, slot: m.slot, label: m.label, color: m.color,
        actions: m.actions.map((a) => {
          const action: MacroAction = { type: a.type };
          if (a.transitionType !== undefined) action.transitionType = a.transitionType;
          if (a.durationMs !== undefined) action.durationMs = a.durationMs;
          if (a.layer !== undefined) action.layer = a.layer;
          if (a.visible !== undefined) action.visible = a.visible;
          const sid = sourceId(a);
          if (sid) action.sourceId = sid;
          if (a.overlayRef !== undefined) action.overlayId = overlayIds.get(a.overlayRef)!;
          return action;
        }),
      };
    });
    const settings = {
      sources,
      graphicAssignments,
      outputAssignments,
      graphics,
      macros,
      pipConfigs: prod.pipConfigs as unknown as PipConfig[],
    };

    if (target) {
      const doc: ProductionDoc = { ...target, ...settings, updatedAt: this.now };
      if (prod.values) doc.values = { ...prod.values };
      else delete doc.values;
      if (prod.audioProcessing) doc.audioProcessing = prod.audioProcessing as ProductionDoc['audioProcessing'];
      else delete doc.audioProcessing;
      this.result.refMap[prod.ref] = target._id;
      this.writes.push({ op: 'replace', kind: 'production', doc, previous: target });
      this.result.replaced.push(this.entry('production', prod.ref, target._id, target.name));
      return;
    }

    const taken = new Set(this.data.productions.map((p) => p.name));
    const name = taken.has(prod.name) ? restoredName(prod.name, taken) : prod.name;
    const id = this.newId('prod');
    this.result.refMap[prod.ref] = id;
    const doc: ProductionDoc = {
      _id: id, type: 'production', name, status: 'inactive', ...settings,
      ...(prod.values ? { values: { ...prod.values } } : {}),
      ...(prod.audioProcessing ? { audioProcessing: prod.audioProcessing as ProductionDoc['audioProcessing'] } : {}),
      pipeline: { stromConfig: null, status: 'stopped' },
      tally: { pgm: null, pvw: null },
      createdAt: this.now,
      updatedAt: this.now,
    };
    this.writes.push({ op: 'create', kind: 'production', doc });
    const entry = this.entry('production', prod.ref, id, name);
    this.result.created.push(entry);
    if (name !== prod.name) this.result.renamed.push(entry);
  }

  /**
   * The production's output assignments with ids of this instance. A
   * multi-feed (`tams`) output's assignment always gets `feeds` (the defaults
   * when the file has none, as the assign route stores them); its sources are
   * resolved to this instance's ids and pruned against the production's own
   * pads, as every write path prunes (OL-82 §3.3). The output type is the one
   * the assignment ends up pointing at (a `keepExisting` conflict points at the
   * existing output), checked again here like the assign route: `feeds` only
   * on a `tams` output, at most one `tams` output.
   */
  private outputAssignments(
    prod: ProductionItem,
    sources: ProductionSourceAssignment[],
    sourceId: (t: { sourceRef?: string; builtinSource?: string }) => string | undefined,
  ): ProductionOutputAssignment[] {
    const onPads = new Set(sources.map((s) => s.sourceId));
    let tamsOutputs = 0;
    return prod.outputAssignments.map((o) => {
      const outputId = this.ref(o.outputRef)!;
      const type = this.outputTypeOf(outputId);
      if (type === 'tams' && ++tamsOutputs > 1) {
        throw new ImportInputError(`production "${prod.ref}": only one TAMS output can be assigned to a production`);
      }
      if (type && PROGRAM_FLAG_OUTPUT_TYPES.has(type)) {
        // Program flag only (OL-86): stored when off; a file without it restores with program on.
        const feeds = storedProgramFeeds(o.feeds?.program ?? true);
        return feeds ? { outputId, feeds } : { outputId };
      }
      if (!type || !MULTI_FEED_OUTPUT_TYPES.has(type)) return { outputId };
      const feeds = o.feeds ?? { program: DEFAULT_TAMS_FEEDS.program, sources: [] };
      const ids = (feeds.sources ?? []).flatMap((t) => {
        const id = sourceId(t);
        return id && onPads.has(id) ? [id] : [];
      });
      return { outputId, feeds: { program: feeds.program, sources: [...new Set(ids)] } };
    });
  }
}

// ---------------------------------------------------------------------------
// Execute
// ---------------------------------------------------------------------------

interface Scope {
  insert: (doc: never) => Promise<{ rev: string }>;
  destroy: (id: string, rev: string) => Promise<unknown>;
}

function scopeFor(kind: DocKind): Scope {
  switch (kind) {
    case 'source': return getSourcesDb() as unknown as Scope;
    case 'gateway': return getGatewaysDb() as unknown as Scope;
    case 'storage': return getStorageConnectionsDb() as unknown as Scope;
    case 'intercom': return getIntercomConnectionDb() as unknown as Scope;
    case 'graphic': return getGraphicsDb() as unknown as Scope;
    case 'output': return getOutputsDb() as unknown as Scope;
    case 'production': return getDb() as unknown as Scope;
  }
}

/** A write that was refused or failed. `statusCode` is the reply status (SRT refusals keep theirs). */
export class ImportWriteError extends Error {
  constructor(message: string, readonly statusCode: number) {
    super(message);
  }
}

export type ExecuteResult =
  | { ok: true }
  | { ok: false; statusCode: number; error: string; rollbackFailed: string[] };

interface Done {
  write: ImportWrite;
  rev: string;
}

async function insert(kind: DocKind, doc: AnyDoc): Promise<string> {
  const res = await scopeFor(kind).insert(doc as never);
  return res?.rev ?? '';
}

/**
 * Undo one write: delete what was created, write the earlier version back over
 * what was replaced. Returns the replaced document's new revision.
 */
async function undo(done: Done): Promise<string | undefined> {
  const { write, rev } = done;
  if (write.op === 'create') {
    await scopeFor(write.kind).destroy(write.doc._id, rev);
    return undefined;
  }
  const { _rev: _old, ...previous } = write.previous!;
  return insert(write.kind, { ...previous, _rev: rev } as AnyDoc);
}

/**
 * Write one document; an SRT address is resolved on the shared Strom first, as
 * the create/update routes do. `inFlight.current` holds the write that is in
 * the database while `perform` runs: `writeWithSrtAddress` stores the document
 * and then reads the bindings again (and may undo and retry), so it can throw
 * after the document is stored. The caller rolls `inFlight.current` back with
 * the earlier writes when `perform` throws.
 */
async function perform(write: ImportWrite, log: FastifyBaseLogger, inFlight: { current?: Done }): Promise<Done> {
  const srt = write.srt;
  if (!srt) return { write, rev: await insert(write.kind, write.doc) };

  const self = { kind: write.kind as 'source' | 'output', id: write.doc._id };
  const field = write.kind === 'source' ? 'address' : 'url';
  // The revision the document has now: none until a create is written; a
  // writeWithSrtAddress retry undoes and writes again.
  let rev: string | undefined = write.op === 'replace' ? write.previous?._rev : undefined;
  const attempt = (address: string) =>
    writeWithSrtAddress<Done>({
      address,
      self,
      log,
      ...(srt.keepFrom ? { keepFrom: srt.keepFrom } : {}),
      write: async (resolved) => {
        const { _rev: _ignored, ...base } = write.doc;
        const doc = { ...base, [field]: withParam(resolved, srt.passphraseParam), ...(rev ? { _rev: rev } : {}) } as AnyDoc;
        rev = await insert(write.kind, doc);
        const value: Done = { write: { ...write, doc }, rev };
        inFlight.current = value;
        return {
          value,
          undo: async () => {
            rev = await undo(value);
            // Undone: a create is deleted, a replace holds its earlier version again.
            inFlight.current = undefined;
          },
        };
      },
    });
  let result = await attempt(srt.address);
  const fallback = assignedAddress(srt.address);
  if (!result.ok && srt.assignWhenTaken && fallback && (result.statusCode === 409 || result.statusCode === 422)) {
    // The file's listener port or relay id is taken here (or outside this
    // instance's reserved ports): restore the item with one the server chooses.
    log.info({ self, reason: result.error }, 'config import: SRT port or relay id not free here, assigning another');
    result = await attempt(fallback);
  }
  if (!result.ok) {
    const name = (write.doc as { name?: string }).name ?? write.doc._id;
    throw new ImportWriteError(`${write.kind} "${name}": ${result.error}`, result.statusCode);
  }
  return result.value;
}

/**
 * Perform the writes in order. All or nothing: on the first failure every
 * write already made is undone, newest first, and the failure is returned. A
 * document an undo could not restore is named in `rollbackFailed`.
 */
export async function executeConfigImport(writes: ImportWrite[], log: FastifyBaseLogger): Promise<ExecuteResult> {
  const done: Done[] = [];
  for (const write of writes) {
    const inFlight: { current?: Done } = {};
    try {
      done.push(await perform(write, log, inFlight));
    } catch (err) {
      log.warn({ err, kind: write.kind, id: write.doc._id }, 'config import: write failed, rolling back');
      // A write stored before the failure (an SRT write whose post-write check threw) is undone too.
      if (inFlight.current) done.push(inFlight.current);
      const rollbackFailed: string[] = [];
      for (const d of [...done].reverse()) {
        try {
          await undo(d);
        } catch (undoErr) {
          log.error({ err: undoErr, kind: d.write.kind, id: d.write.doc._id }, 'config import: rollback of a write failed');
          rollbackFailed.push(d.write.doc._id);
        }
      }
      const reason = err instanceof ImportWriteError
        ? err.message
        : (err as { statusCode?: number } | null)?.statusCode === 409
          ? 'an item was changed while importing; plan and apply again'
          : 'database write failed';
      if (rollbackFailed.length > 0) {
        return {
          ok: false,
          statusCode: 500,
          error: `Import failed (${reason}), and rolling it back did not restore: ${rollbackFailed.join(', ')}`,
          rollbackFailed,
        };
      }
      const statusCode = err instanceof ImportWriteError
        ? err.statusCode
        : (err as { statusCode?: number } | null)?.statusCode === 409 ? 409 : 503;
      return { ok: false, statusCode, error: `Import failed and nothing was changed: ${reason}`, rollbackFailed };
    }
  }
  return { ok: true };
}
