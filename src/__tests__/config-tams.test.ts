/**
 * TAMS in config files (OL-82 ticket 5, issue #663,
 * `docs/specs/tams-storage-output.md` §6, AC7): `tams` storage connections in
 * `storage` (token → `secretSet`), `tams` outputs in `outputs` (storage
 * connection by `storageRef`), `feeds` on the production's `tams` assignment
 * (sources by reference), the old OL-81 layout refused with a 400, matching
 * by normalised `gatewayUrl` (name as fallback), and the round trip
 * export → plan identical → apply on an empty instance → export equal.
 * Pure: plan and build, no database.
 */

import { describe, it, expect } from 'vitest';
import {
  ConfigFileSchema,
  IO_SECTIONS,
  buildIoConfigFile,
  buildProductionConfigFile,
  type ConfigFile,
  type IoConfigFile,
  type ProductionConfigFile,
} from '../lib/config-file.js';
import { OL81_LAYOUT_ERROR, planConfigImport, type PlanData } from '../lib/config-import-plan.js';
import { buildConfigImport, type ApplyResult, type ImportWrite } from '../lib/config-import-apply.js';
import type {
  GatewayDoc,
  GraphicDoc,
  IntercomConnectionDoc,
  OutputDoc,
  ProductionDoc,
  SourceDoc,
  StorageConnectionDoc,
  TamsStorageConnectionDoc,
} from '../db/types.js';
import {
  SECRETS,
  seedGateways,
  seedGraphics,
  seedIntercom,
  seedOutputs,
  seedProduction,
  seedSources,
  seedStorage,
  seedTamsOutput,
  seedTamsStorage,
} from './fixtures/config-export-seed.js';

const META = { now: new Date('2026-12-02T12:00:00.000Z'), openLiveVersion: '9.9.9' };

function seeded(): PlanData {
  return {
    sources: seedSources(),
    gateways: seedGateways(),
    storage: [...seedStorage(), ...seedTamsStorage()],
    intercom: seedIntercom(),
    graphics: seedGraphics(),
    outputs: [...seedOutputs(), seedTamsOutput()],
    productions: [seedProduction()],
  };
}

const empty = (): PlanData => ({ sources: [], gateways: [], storage: [], graphics: [], outputs: [], productions: [] });

let n = 0;
const opts = { now: new Date('2026-12-02T12:00:00Z'), newId: (p: string) => `${p}-new${++n}` };

function plan(raw: unknown, data: PlanData) {
  const result = planConfigImport(raw, data);
  if (!result.ok) throw new Error(result.error);
  return result.plan;
}

function build(body: Parameters<typeof buildConfigImport>[0], data: PlanData) {
  const built = buildConfigImport(body, data, opts);
  if (!built.ok) throw new Error(`${built.statusCode} ${built.error}`);
  return built;
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

describe('config export: TAMS in storage and outputs', () => {
  it('has no tams section', () => {
    expect(IO_SECTIONS).not.toContain('tams');
  });

  it('writes tams storage connections with kind and without the token, and tams outputs with storageRef and settings', () => {
    const file = buildIoConfigFile(seeded(), ['storage', 'outputs']);
    expect(file).not.toHaveProperty('tams');
    expect(file.storage!.filter((s) => s.kind === 'tams')).toEqual([
      {
        ref: 'stconn-tams-osc', kind: 'tams', name: 'OSC replay store',
        gatewayUrl: 'https://acme-replay.eyevinn-tams-gateway.auto.prod.osaas.io',
        authMode: 'osc', oscServiceId: 'eyevinn-tams-gateway', secretSet: false,
      },
      {
        ref: 'stconn-tams-static', kind: 'tams', name: 'Venue TAMS', gatewayUrl: 'https://tams.example.com',
        authMode: 'static', secretSet: true,
      },
    ]);
    // OL-84 AC5: a stored legacy `modeOverridden` (the static seed has `true`) is never written.
    for (const s of file.storage!) expect(s).not.toHaveProperty('modeOverridden');
    expect(file.storage!.filter((s) => s.kind === 's3').map((s) => s.ref)).toEqual(['stconn-clips', 'stconn-rec']);
    expect(file.outputs!.find((o) => o.ref === 'output-tams')).toEqual({
      ref: 'output-tams', name: 'Replay', outputType: 'tams', storageRef: 'stconn-tams-static',
      tams: { segmentMs: 500 },
    });
    expect(file.recordings ?? []).toEqual([]);
    const body = JSON.stringify(file);
    expect(body).not.toContain(SECRETS.tamsToken);
    expect(body).not.toContain('tokenEnc');
    expect(body).not.toContain('connectionId');
  });

  it('writes the tams assignment with feeds by reference, dropping a source with no document', () => {
    const file = buildProductionConfigFile(seedProduction(), seeded());
    expect(file.production.outputAssignments.at(-1)).toEqual({
      outputRef: 'output-tams',
      feeds: { program: true, sources: [{ sourceRef: 'src-srt' }, { builtinSource: 'Whip' }] },
    });
    expect(file.production).not.toHaveProperty('tamsCapture');
    expect(file.dependencies.outputs.map((o) => o.ref)).toContain('output-tams');
    expect(file.dependencies.storage.map((s) => s.ref)).toEqual(['stconn-clips', 'stconn-rec', 'stconn-tams-static']);
  });

  it('writes the default feeds for a tams assignment stored without them, and none on other outputs', () => {
    const prod = seedProduction();
    prod.outputAssignments = [{ outputId: 'output-tams' }, { outputId: 'output-srt', feeds: { program: true, sources: [] } }];
    const file = buildProductionConfigFile(prod, seeded());
    expect(file.production.outputAssignments).toEqual([
      { outputRef: 'output-tams', feeds: { program: true, sources: [] } },
      { outputRef: 'output-srt' },
    ]);
  });
});

describe('config import: the OL-81 layout is refused with a clear 400', () => {
  const io = () => buildIoConfigFile(seeded(), [...IO_SECTIONS]) as unknown as Record<string, unknown>;
  const prodFile = () => buildProductionConfigFile(seedProduction(), seeded()) as unknown as Record<string, unknown>;

  const cases: Array<[string, () => unknown]> = [
    ['a top-level tams key', () => ({ ...io(), tams: [] })],
    ['"tams" in sections', () => ({ ...io(), sections: ['sources', 'tams'] })],
    ['production.tamsCapture', () => {
      const f = prodFile();
      (f['production'] as Record<string, unknown>)['tamsCapture'] = { enabled: true, connectionName: 'Venue TAMS' };
      return f;
    }],
    ['capture on a source assignment', () => {
      const f = prodFile();
      ((f['production'] as Record<string, unknown>)['sources'] as Array<Record<string, unknown>>)[0]!['capture'] = true;
      return f;
    }],
  ];

  for (const [what, file] of cases) {
    it(`plan and apply refuse ${what}`, () => {
      expect(planConfigImport(file(), seeded())).toEqual({ ok: false, error: OL81_LAYOUT_ERROR });
      expect(buildConfigImport({ file: file() }, seeded(), opts)).toEqual({ ok: false, statusCode: 400, error: OL81_LAYOUT_ERROR });
    });
  }

  it('names the cause and the way out', () => {
    expect(OL81_LAYOUT_ERROR).toContain('OL-81');
    expect(OL81_LAYOUT_ERROR).toContain('Export it again');
  });
});

describe('config import plan: TAMS', () => {
  it('a tams connection is matched by normalised gatewayUrl', () => {
    const data = seeded();
    const file = buildIoConfigFile(data, ['storage']);
    const item = file.storage!.find((s) => s.ref === 'stconn-tams-static')! as { gatewayUrl: string; name: string };
    item.gatewayUrl = 'HTTPS://TAMS.example.com:443/';
    item.name = 'Renamed';
    expect(plan(file, data).items.find((i) => i.ref === 'stconn-tams-static')).toMatchObject({
      status: 'conflict', existingId: 'stconn-tams-static', differingFields: ['name'],
    });
  });

  it('falls back to a same-name tams connection, never to an s3 one', () => {
    const file = buildIoConfigFile(seeded(), ['storage']);
    const moved: TamsStorageConnectionDoc = { ...seedTamsStorage()[1]!, _id: 'stconn-here', gatewayUrl: 'https://other.example.com' };
    const data: PlanData = { ...empty(), storage: [moved] };
    expect(plan(file, data).items.find((i) => i.ref === 'stconn-tams-static')).toMatchObject({
      status: 'conflict', existingId: 'stconn-here', differingFields: ['gatewayUrl'],
    });
    // An s3 connection called "Venue TAMS" is not the same connection.
    const s3: StorageConnectionDoc = { ...seedStorage()[0]!, _id: 'stconn-s3', name: 'Venue TAMS' };
    expect(plan(file, { ...empty(), storage: [s3] }).items.find((i) => i.ref === 'stconn-tams-static')).toMatchObject({
      status: 'new', needsSecret: ['token'],
    });
  });

  it('reads a storage item without kind as s3', () => {
    const data = seeded();
    const file = buildIoConfigFile(data, ['storage']);
    for (const s of file.storage!) if (s.kind === 's3') delete (s as { kind?: string }).kind;
    const p = plan(file, data);
    expect(p.warnings).toEqual([]);
    expect(p.items.every((i) => i.status === 'identical')).toBe(true);
  });

  it('a tams output needs a tams storageRef; a recording output or clip an s3 one', () => {
    const data = seeded();
    const file = buildIoConfigFile(data, ['sources', 'storage', 'outputs', 'recordings']) as IoConfigFile;
    file.outputs!.find((o) => o.ref === 'output-tams')!.storageRef = 'stconn-rec';
    file.recordings!.find((o) => o.ref === 'output-rec')!.storageRef = 'stconn-tams-osc';
    const clip = file.sources!.find((s) => s.ref === 'src-clip')!;
    clip.clip = { ...clip.clip!, storageRef: 'stconn-tams-osc' } as typeof clip.clip;
    const lines = plan(file, data).items;
    expect(lines.find((i) => i.ref === 'output-tams')).toMatchObject({
      status: 'invalid', reason: 'storageRef: stconn-rec is not a tams storage connection',
    });
    expect(lines.find((i) => i.ref === 'output-rec')).toMatchObject({ status: 'invalid', reason: expect.stringContaining('is a tams storage connection') });
    expect(lines.find((i) => i.ref === 'src-clip')).toMatchObject({ status: 'invalid', reason: expect.stringContaining('clip.storageRef') });

    delete file.outputs!.find((o) => o.ref === 'output-tams')!.storageRef;
    expect(plan(file, data).items.find((i) => i.ref === 'output-tams')).toMatchObject({
      status: 'invalid', reason: expect.stringContaining('storageRef: required on a tams output'),
    });
  });

  it('refuses tams settings on another output type and out-of-range settings', () => {
    const data = seeded();
    const file = buildIoConfigFile(data, ['storage', 'outputs']);
    file.outputs!.find((o) => o.ref === 'output-srt')!.tams = { segmentMs: 1000 };
    file.outputs!.find((o) => o.ref === 'output-tams')!.tams = { segmentMs: 50 };
    const lines = plan(file, data).items;
    expect(lines.find((i) => i.ref === 'output-srt')).toMatchObject({ status: 'invalid', reason: 'tams: only valid on a tams output' });
    expect(lines.find((i) => i.ref === 'output-tams')).toMatchObject({ status: 'invalid', reason: expect.stringContaining('tams.segmentMs') });
  });

  it('a changed tams setting is a conflict on that field', () => {
    const data = seeded();
    const file = buildIoConfigFile(data, ['storage', 'outputs']);
    file.outputs!.find((o) => o.ref === 'output-tams')!.tams = { segmentMs: 1000 };
    expect(plan(file, data).items.find((i) => i.ref === 'output-tams')).toMatchObject({
      status: 'conflict', existingId: 'output-tams', differingFields: ['tams.segmentMs'],
    });
  });

  it('refuses feeds.sources that are not assigned in the file production, feeds on another output, two tams outputs', () => {
    const data = seeded();
    const base = () => clone(buildProductionConfigFile(seedProduction(), data));

    let file: ProductionConfigFile = base();
    file.production.outputAssignments.at(-1)!.feeds!.sources!.push({ sourceRef: 'src-efp' });
    let result = planConfigImport(file, data);
    expect(result).toEqual({
      ok: false,
      error: 'Invalid config file: production.outputAssignments[3].feeds.sources[2]: src-efp is not assigned in this production',
    });

    file = base();
    file.production.outputAssignments[0]!.feeds = { program: true, sources: [] };
    result = planConfigImport(file, data);
    expect(result.ok === false && result.error).toContain('feeds is only valid on a tams or recording output');

    file = base();
    file.dependencies.outputs.push({ ...file.dependencies.outputs.find((o) => o.ref === 'output-tams')!, ref: 'output-tams-2', name: 'Replay 2' });
    file.production.outputAssignments.push({ outputRef: 'output-tams-2' });
    result = planConfigImport(file, data);
    expect(result.ok === false && result.error).toContain('only one TAMS output can be assigned to a production');
  });
});

describe('config import apply: TAMS', () => {
  it('creates tams connections without a token, checked like the create route', () => {
    const built = build({ file: buildIoConfigFile(seeded(), ['storage']) }, empty());
    const tams = built.writes.filter((w) => (w.doc as StorageConnectionDoc).kind === 'tams').map((w) => w.doc as TamsStorageConnectionDoc);
    expect(tams).toHaveLength(2);
    expect(tams[0]).toMatchObject({
      _id: built.result.refMap['stconn-tams-osc'], type: 'storage-connection', kind: 'tams', authMode: 'osc',
      oscServiceId: 'eyevinn-tams-gateway',
    });
    expect(tams[1]).toMatchObject({ kind: 'tams', authMode: 'static' });
    expect(tams[1]).not.toHaveProperty('tokenEnc');
    for (const t of tams) expect(t).not.toHaveProperty('modeOverridden');
    expect(built.result.needsSecret).toContainEqual({ kind: 'storage', id: built.result.refMap['stconn-tams-static'], fields: ['token'] });
  });

  it('OL-84 AC5: a v0.10.0 file with modeOverridden restores, and so does one without it; the flag is ignored', () => {
    for (const legacy of [true, false, undefined]) {
      const file = buildIoConfigFile(seeded(), ['storage']);
      for (const s of file.storage!) {
        if (s.kind !== 'tams') continue;
        if (legacy === undefined) delete (s as { modeOverridden?: boolean }).modeOverridden;
        else (s as { modeOverridden?: boolean }).modeOverridden = legacy;
      }
      expect(ConfigFileSchema.safeParse(clone(file)).success).toBe(true);
      const built = build({ file: clone(file) }, empty());
      const tams = built.writes.filter((w) => (w.doc as StorageConnectionDoc).kind === 'tams').map((w) => w.doc as TamsStorageConnectionDoc);
      expect(tams.map((t) => t.authMode)).toEqual(['osc', 'static']);
      for (const t of tams) expect(t).not.toHaveProperty('modeOverridden');
    }
  });

  it('OL-84: a file whose authMode does not match the gateway host is refused', () => {
    const file = buildIoConfigFile(seeded(), ['storage']);
    (file.storage!.find((s) => s.ref === 'stconn-tams-static') as { authMode: string }).authMode = 'osc';
    expect(buildConfigImport({ file }, empty(), opts)).toMatchObject({ ok: false, statusCode: 400 });
  });

  it('refuses a gateway URL the create route would refuse (SSRF)', () => {
    const file = buildIoConfigFile(seeded(), ['storage']);
    (file.storage!.find((s) => s.ref === 'stconn-tams-static') as { gatewayUrl: string }).gatewayUrl = 'https://10.0.0.5';
    expect(buildConfigImport({ file }, empty(), opts)).toMatchObject({ ok: false, statusCode: 400 });
  });

  it('replace keeps the stored token for the same origin only', () => {
    const data = seeded();
    const file = buildIoConfigFile(data, ['storage']);
    const item = file.storage!.find((s) => s.ref === 'stconn-tams-static') as { name: string; gatewayUrl: string };
    item.name = 'Venue TAMS (main)';
    let built = build({ file, resolutions: { 'stconn-tams-static': 'replace' } }, data);
    expect(built.writes.find((w) => w.op === 'replace')!.doc).toMatchObject({
      _id: 'stconn-tams-static', kind: 'tams', name: 'Venue TAMS (main)', tokenEnc: SECRETS.tamsToken,
    });

    // Same name, other host: matched by name, and a replace drops the token.
    item.name = 'Venue TAMS';
    item.gatewayUrl = 'https://tams2.example.com';
    built = build({ file, resolutions: { 'stconn-tams-static': 'replace' } }, data);
    const doc = built.writes.find((w) => w.op === 'replace')!.doc as TamsStorageConnectionDoc;
    expect(doc.gatewayUrl).toBe('https://tams2.example.com');
    expect(doc).not.toHaveProperty('tokenEnc');
    expect(built.result.needsSecret).toEqual([{ kind: 'storage', id: 'stconn-tams-static', fields: ['token'] }]);
  });

  it('imports a file exported before OL-93: tams.container and tams.videoBitrateKbps are dropped, not refused', () => {
    const data = seeded();
    const file = buildIoConfigFile(data, ['storage', 'outputs']);
    (file.outputs!.find((o) => o.ref === 'output-tams')!.tams as Record<string, unknown>) = {
      segmentMs: 1000, container: 'mp4', videoBitrateKbps: 8000,
    };
    // Planned as a change to segmentMs only: the removed fields are not compared.
    expect(plan(file, data).items.find((i) => i.ref === 'output-tams')).toMatchObject({
      status: 'conflict', existingId: 'output-tams', differingFields: ['tams.segmentMs'],
    });
    data.outputs = data.outputs.filter((o) => o._id !== 'output-tams');
    const built = build({ file }, data);
    const out = built.writes.find((w) => (w.doc as OutputDoc).outputType === 'tams')!.doc as OutputDoc;
    expect(out.tams).toEqual({ segmentMs: 1000 });
  });

  it('a tams output keeping an existing connection points at it', () => {
    const data = seeded();
    const file = buildIoConfigFile(data, ['storage', 'outputs']);
    data.outputs = data.outputs.filter((o) => o._id !== 'output-tams');
    const built = build({ file }, data);
    const out = built.writes.find((w) => (w.doc as OutputDoc).outputType === 'tams')!.doc as OutputDoc;
    expect(out).toMatchObject({ outputType: 'tams', connectionId: 'stconn-tams-static', tams: { segmentMs: 500 } });
  });

  it('writes the default feeds for a tams assignment without them, and only feeds of sources on a pad', () => {
    const file = clone(buildProductionConfigFile(seedProduction(), seeded()));
    delete file.production.outputAssignments.at(-1)!.feeds;
    let built = build({ file }, empty());
    let prod = built.writes.at(-1)!.doc as ProductionDoc;
    expect(prod.outputAssignments!.at(-1)).toEqual({ outputId: built.result.refMap['output-tams'], feeds: { program: true, sources: [] } });

    // keepExisting on a same-name output of another type: the assignment points at it, without feeds.
    const data = seeded();
    data.outputs = data.outputs.map((o) => (o._id === 'output-tams' ? { ...o, _id: 'output-whep-replay', outputType: 'whep', connectionId: undefined, tams: undefined } : o));
    built = build({ file: buildProductionConfigFile(seedProduction(), seeded()) }, data);
    prod = built.writes.at(-1)!.doc as ProductionDoc;
    expect(prod.outputAssignments!.at(-1)).toEqual({ outputId: 'output-whep-replay' });
  });

  it('a production replace drops nothing it does not own and writes the file feeds', () => {
    const target: ProductionDoc = { ...seedProduction(), _id: 'prod-target', name: 'Target', status: 'inactive', _rev: '1-x' };
    const data: PlanData = { ...seeded(), productions: [target] };
    const built = build({ file: buildProductionConfigFile(seedProduction(), data), production: { mode: 'replace', targetId: 'prod-target' } }, data);
    const doc = built.writes.at(-1)!.doc as ProductionDoc;
    expect(doc._id).toBe('prod-target');
    expect(doc.outputAssignments!.at(-1)).toEqual({ outputId: 'output-tams', feeds: { program: true, sources: ['src-srt', 'Whip'] } });
  });
});

// ---------------------------------------------------------------------------
// AC7: export → import plan identical → apply on an empty instance → export equal
// ---------------------------------------------------------------------------

/** The instance an apply leaves behind: the build's documents, as `executeConfigImport` writes them. */
function restored(writes: ImportWrite[]): PlanData {
  const data = empty();
  for (const { kind, doc } of writes) {
    if (kind === 'source') data.sources.push(doc as SourceDoc);
    else if (kind === 'gateway') data.gateways.push(doc as GatewayDoc);
    else if (kind === 'storage') data.storage.push(doc as StorageConnectionDoc);
    else if (kind === 'intercom') data.intercom = doc as IntercomConnectionDoc;
    else if (kind === 'graphic') data.graphics.push(doc as GraphicDoc);
    else if (kind === 'output') data.outputs.push(doc as OutputDoc);
    else data.productions.push(doc as ProductionDoc);
  }
  return clone(data);
}

/**
 * The file with every ref renamed through `refMap` and the secret markers
 * cleared: an apply never takes a secret (its items are created without one
 * and listed in `needsSecret`), so the markers are the one thing a round
 * trip cannot carry.
 */
function comparable(file: ConfigFile, refMap: ApplyResult['refMap'] = {}): unknown {
  return JSON.parse(JSON.stringify(file), (k, v: unknown) => {
    if (k === 'secretSet' || k === 'passphraseSet' || k === 'whipKeySet') return false;
    return typeof v === 'string' && Object.prototype.hasOwnProperty.call(refMap, v) ? refMap[v] : v;
  });
}

describe('config round trip with TAMS (AC7)', () => {
  it('I/O file: plans identical, restores on an empty instance, exports the same file', () => {
    const data = seeded();
    const file = buildIoConfigFile(data, [...IO_SECTIONS], META);
    expect(file.storage!.some((s) => s.kind === 'tams')).toBe(true);
    expect(file.outputs!.some((o) => o.outputType === 'tams')).toBe(true);

    const p = plan(clone(file), data);
    expect(p.warnings).toEqual([]);
    for (const line of p.items) expect(line.status, line.ref).toBe('identical');

    const built = build({ file: clone(file) }, empty());
    const instance = restored(built.writes);
    const again = buildIoConfigFile(instance, [...IO_SECTIONS], META);
    expect(comparable(again)).toEqual(comparable(file, built.result.refMap));

    // And the restored instance plans the original file as identical again.
    for (const line of plan(clone(file), instance).items) expect(line.status, line.ref).toBe('identical');
  });

  it('production file: the tams output, its connection and feeds survive the round trip', () => {
    const data = seeded();
    const file = buildProductionConfigFile(seedProduction(), data, META);
    for (const line of plan(clone(file), data).items) expect(line.status, line.ref).toBe('identical');

    const built = build({ file: clone(file) }, empty());
    const instance = restored(built.writes);
    const prod = instance.productions[0]!;
    const again = buildProductionConfigFile(prod, instance, META);
    expect(comparable(again)).toEqual(comparable(file, built.result.refMap));
    expect(again.production.outputAssignments.at(-1)).toEqual({
      outputRef: built.result.refMap['output-tams'],
      feeds: { program: true, sources: [{ sourceRef: built.result.refMap['src-srt'] }, { builtinSource: 'Whip' }] },
    });
  });
});

describe('config file: program-only flag on a recording assignment (OL-86, issue #671 AC 3)', () => {
  const withProgramOff = (): ProductionDoc => {
    const prod = seedProduction();
    prod.outputAssignments = prod.outputAssignments!.map((o) => (o.outputId === 'output-rec' ? { ...o, feeds: { program: false } } : o));
    return prod;
  };
  const recItem = (file: ProductionConfigFile, ref = 'output-rec') => file.production.outputAssignments.find((o) => o.outputRef === ref);

  it('exports { program: false } only when program is off', () => {
    expect(recItem(buildProductionConfigFile(seedProduction(), seeded()))).toEqual({ outputRef: 'output-rec' });
    expect(recItem(buildProductionConfigFile(withProgramOff(), seeded()))).toEqual({ outputRef: 'output-rec', feeds: { program: false } });
  });

  it('round-trips feeds.program: false through save and restore', () => {
    const data = { ...seeded(), productions: [withProgramOff()] };
    const file = buildProductionConfigFile(withProgramOff(), data, META);
    for (const line of plan(clone(file), data).items) expect(line.status, line.ref).toBe('identical');

    const built = build({ file: clone(file) }, empty());
    const instance = restored(built.writes);
    const prod = instance.productions[0]!;
    const recId = built.result.refMap['output-rec']!;
    expect(prod.outputAssignments!.find((o) => o.outputId === recId)).toEqual({ outputId: recId, feeds: { program: false } });
    const again = buildProductionConfigFile(prod, instance, META);
    expect(comparable(again)).toEqual(comparable(file, built.result.refMap));
  });

  it('a file without it restores with program on (no feeds stored); program: true stores none either', () => {
    for (const feeds of [undefined, { program: true }]) {
      const file = clone(buildProductionConfigFile(seedProduction(), seeded()));
      if (feeds) recItem(file)!.feeds = feeds;
      else expect(recItem(file)).not.toHaveProperty('feeds');
      const built = build({ file }, empty());
      const prod = built.writes.at(-1)!.doc as ProductionDoc;
      const recId = built.result.refMap['output-rec']!;
      expect(prod.outputAssignments!.find((o) => o.outputId === recId)).toEqual({ outputId: recId });
    }
  });

  it("refuses feeds.sources on a recording assignment (use the source's record)", () => {
    const file = clone(buildProductionConfigFile(withProgramOff(), seeded()));
    recItem(file)!.feeds = { program: false, sources: [{ sourceRef: 'src-srt' }] };
    const result = planConfigImport(file, seeded());
    expect(result.ok === false && result.error).toContain(
      "feeds.sources: not valid on a recording output: use the source's record setting to record an input",
    );
    expect(buildConfigImport({ file }, seeded(), opts).ok).toBe(false);
  });

  it('a tams feeds item without sources reads as no sources', () => {
    const file = clone(buildProductionConfigFile(seedProduction(), seeded()));
    const tams = recItem(file, 'output-tams')!;
    tams.feeds = { program: true };
    const built = build({ file }, empty());
    const prod = built.writes.at(-1)!.doc as ProductionDoc;
    expect(prod.outputAssignments!.at(-1)).toEqual({ outputId: built.result.refMap['output-tams'], feeds: { program: true, sources: [] } });
  });
});
