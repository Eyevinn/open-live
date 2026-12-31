/**
 * Unit tests for the config import plan (OL-78b, issue #638): file checks,
 * matching for every item type, statuses, needsSecret and the production line.
 */

import { describe, it, expect } from 'vitest';
import type { S3StorageConnectionDoc } from '../db/types.js';
import {
  CONFIG_SCHEMA_VERSION,
  buildIoConfigFile,
  buildProductionConfigFile,
  type IoConfigFile,
} from '../lib/config-file.js';
import { planConfigImport, unknownFields, type ConfigImportPlan, type PlanData, type PlanItem } from '../lib/config-import-plan.js';
import { IoConfigFileSchema } from '../lib/config-file.js';
import {
  seedGateways,
  seedGraphics,
  seedIntercom,
  seedOutputs,
  seedProduction,
  seedSources,
  seedStorage,
} from './fixtures/config-export-seed.js';

const META = { now: new Date('2026-11-29T12:00:00.000Z'), openLiveVersion: '9.9.9' };

function seedData(): PlanData {
  return {
    sources: seedSources(),
    gateways: seedGateways(),
    storage: seedStorage(),
    intercom: seedIntercom(),
    graphics: seedGraphics(),
    outputs: seedOutputs(),
    productions: [seedProduction()],
  };
}

function emptyData(): PlanData {
  return { sources: [], gateways: [], storage: [], intercom: undefined, graphics: [], outputs: [], productions: [] };
}

function ioFile(data = seedData()): IoConfigFile {
  return buildIoConfigFile(data, ['sources', 'gateways', 'storage', 'intercom', 'graphics', 'outputs', 'recordings'], META);
}

function plan(raw: unknown, data: PlanData): ConfigImportPlan {
  const result = planConfigImport(raw, data);
  if (!result.ok) throw new Error(`plan refused: ${result.error}`);
  return result.plan;
}

function line(p: ConfigImportPlan, ref: string): PlanItem {
  const found = p.items.find((i) => i.ref === ref);
  if (!found) throw new Error(`no plan line for ${ref}`);
  return found;
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

describe('planConfigImport — file checks', () => {
  it('refuses a body that is not an open-live-config file', () => {
    for (const body of [null, 'x', [], {}, { ...ioFile(), format: 'something-else' }]) {
      const r = planConfigImport(body, seedData());
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain('open-live-config');
    }
  });

  it('refuses a higher schemaVersion with a message naming both versions', () => {
    const r = planConfigImport({ ...ioFile(), schemaVersion: 2 }, seedData());
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain('schemaVersion 2');
      expect(r.error).toContain(`schemaVersion ${CONFIG_SCHEMA_VERSION}`);
    }
  });

  it('refuses a non-integer schemaVersion and an unknown kind', () => {
    expect(planConfigImport({ ...ioFile(), schemaVersion: '1' }, seedData()).ok).toBe(false);
    expect(planConfigImport({ ...ioFile(), kind: 'everything' }, seedData()).ok).toBe(false);
  });

  it('refuses a file whose envelope or section arrays do not parse', () => {
    const r = planConfigImport({ ...ioFile(), exportedAt: 'yesterday' }, seedData());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('exportedAt');
    expect(planConfigImport({ ...ioFile(), sources: { a: 1 } }, seedData()).ok).toBe(false);
  });

  it('plans a file with unknown fields and lists each one as a warning', () => {
    const file = clone(ioFile()) as unknown as Record<string, unknown>;
    file['comment'] = 'saved before the upgrade';
    (file['outputs'] as Array<Record<string, unknown>>)[0]!['colour'] = 'red';
    const p = plan(file, seedData());
    expect(p.warnings).toEqual(['Unknown field ignored: outputs[0].colour', 'Unknown field ignored: comment']);
    expect(p.items.every((i) => i.status === 'identical')).toBe(true);
  });

  it('unknownFields walks discriminated unions and leaves free-form records alone', () => {
    const file = clone(ioFile()) as unknown as Record<string, unknown>;
    const clip = (file['sources'] as Array<Record<string, unknown>>).find((s) => s['streamType'] === 'clip')!;
    (clip['clip'] as Record<string, unknown>)['extra'] = 1;
    const idx = (file['sources'] as unknown[]).indexOf(clip);
    expect(unknownFields(IoConfigFileSchema, file)).toEqual([`sources[${idx}].clip.extra`]);
  });

  it('marks an item that fails validation invalid with a reason, and plans the rest', () => {
    const file = clone(ioFile());
    (file.graphics![0] as Record<string, unknown>)['url'] = '';
    const p = plan(file, seedData());
    const bad = line(p, file.graphics![0]!.ref);
    expect(bad.status).toBe('invalid');
    expect(bad.reason).toContain('url');
    expect(p.items.filter((i) => i.status === 'invalid')).toHaveLength(1);
  });

  it('marks an item invalid when it points at a ref that is not in the file', () => {
    const file = clone(ioFile());
    file.gateways = [];
    file.recordings![0]!.storageRef = 'stconn-missing';
    const p = plan(file, seedData());
    expect(line(p, 'src-gw')).toMatchObject({ status: 'invalid', reason: expect.stringContaining('gatewayRef "gw-venue" is not in the file') });
    expect(line(p, 'output-rec')).toMatchObject({ status: 'invalid', reason: expect.stringContaining('storageRef "stconn-missing"') });
  });

  it('marks an item invalid when it points at an invalid item, and a duplicate ref invalid', () => {
    const file = clone(ioFile());
    (file.storage!.find((s) => s.ref === 'stconn-clips') as Record<string, unknown>)['role'] = 'everything';
    file.graphics!.push({ ...file.graphics![0]!, name: 'Copy' });
    const p = plan(file, seedData());
    expect(line(p, 'src-clip')).toMatchObject({ status: 'invalid', reason: expect.stringContaining('invalid item') });
    const dupes = p.items.filter((i) => i.ref === file.graphics![0]!.ref);
    expect(dupes.map((d) => d.status)).toEqual(['identical', 'invalid']);
  });

  it('marks an RTMP output without rtmp, and a non-recording in recordings, invalid', () => {
    const file = clone(ioFile());
    delete file.outputs!.find((o) => o.ref === 'output-rtmp')!.rtmp;
    file.recordings!.push({ ref: 'misplaced', name: 'Misplaced', outputType: 'whep' });
    const p = plan(file, seedData());
    expect(line(p, 'output-rtmp').status).toBe('invalid');
    expect(line(p, 'misplaced').status).toBe('invalid');
  });
});

describe('planConfigImport — round trip and empty instance', () => {
  it('plans every item of an I/O file as identical on the instance it came from (AC1)', () => {
    const data = seedData();
    const p = plan(ioFile(data), data);
    expect(p.warnings).toEqual([]);
    expect(p.items.length).toBeGreaterThan(10);
    for (const item of p.items) {
      expect(item.status, `${item.kind} ${item.ref}`).toBe('identical');
      expect(item.existingId).toBe(item.ref);
      expect(item.needsSecret).toBeUndefined();
    }
    expect(new Set(p.items.map((i) => i.kind))).toEqual(
      new Set(['source', 'gateway', 'storage', 'intercom', 'graphic', 'output', 'recording']),
    );
    expect(p.production).toBeUndefined();
  });

  it('plans every item as new on an empty instance and lists needsSecret (AC5)', () => {
    const p = plan(ioFile(), emptyData());
    for (const item of p.items) expect(item.status, item.ref).toBe('new');
    expect(line(p, 'src-srt').needsSecret).toEqual(['passphrase']);
    expect(line(p, 'src-efp').needsSecret).toEqual(['passphrase']);
    expect(line(p, 'src-html').needsSecret).toEqual(['auth.header.value']);
    expect(line(p, 'stconn-clips').needsSecret).toEqual(['secretKey']);
    expect(line(p, 'intercom-connection').needsSecret).toEqual(['apiKey', 'whipKey']);
    expect(line(p, 'output-rtmp').needsSecret).toEqual(['rtmp.streamKey']);
    expect(line(p, 'output-srt').needsSecret).toEqual(['passphrase']);
    expect(line(p, 'output-whep').needsSecret).toBeUndefined();
    expect(line(p, 'gfx-score').needsSecret).toBeUndefined();
    expect(line(p, 'src-gw').needsSecret).toBeUndefined();
  });

  it('names the intercom line by its URL', () => {
    expect(line(plan(ioFile(), emptyData()), 'intercom-connection').name).toBe('https://intercom.example.com/api/v1');
  });
});

describe('planConfigImport — matching per item type', () => {
  it('output: a changed URL is a conflict on url (AC2)', () => {
    const data = seedData();
    const file = ioFile(data);
    data.outputs.find((o) => o._id === 'output-srt')!.url = 'srt://:9600?mode=listener&passphrase=other';
    const p = plan(file, data);
    expect(line(p, 'output-srt')).toMatchObject({ status: 'conflict', existingId: 'output-srt', differingFields: ['url'] });
    expect(p.items.filter((i) => i.status !== 'identical').map((i) => i.ref)).toEqual(['output-srt']);
  });

  it('output: same type + URL with another passphrase is the same, identical item', () => {
    const data = seedData();
    const file = ioFile(data);
    data.outputs.find((o) => o._id === 'output-srt')!.url = 'srt://:9500?mode=listener&passphrase=changed';
    expect(line(plan(file, data), 'output-srt').status).toBe('identical');
  });

  it('output: a renamed output matched by URL is a conflict on name', () => {
    const data = seedData();
    const file = ioFile(data);
    data.outputs.find((o) => o._id === 'output-srt')!.name = 'Renamed';
    expect(line(plan(file, data), 'output-srt')).toMatchObject({ status: 'conflict', differingFields: ['name'] });
  });

  it('output: RTMP matches by platform + ingest URL; another platform is new', () => {
    const data = seedData();
    const file = ioFile(data);
    const yt = data.outputs.find((o) => o._id === 'output-rtmp')!;
    yt._id = 'output-rtmp-other';
    yt.name = 'YT main';
    expect(line(plan(file, data), 'output-rtmp')).toMatchObject({
      status: 'conflict', existingId: 'output-rtmp-other', differingFields: ['name'],
    });
    yt.rtmp!.platform = 'custom';
    yt.name = 'Custom';
    expect(line(plan(file, data), 'output-rtmp')).toMatchObject({ status: 'new', needsSecret: ['rtmp.streamKey'] });
  });

  it('output: a different output with the same name is a conflict (AC3)', () => {
    const data = seedData();
    const file = ioFile(data);
    const srt = data.outputs.find((o) => o._id === 'output-srt')!;
    srt._id = 'output-other';
    srt.url = 'srt://other.example.com:1234?mode=caller';
    const l = line(plan(file, data), 'output-srt');
    expect(l).toMatchObject({ status: 'conflict', existingId: 'output-other' });
    expect(l.differingFields).toContain('url');
    expect(l.differingFields).not.toContain('passphraseSet');
    // The matched output has no passphrase; the file's does.
    expect(l.needsSecret).toEqual(['passphrase']);
  });

  it('recording: matched by name (no URL); a different storage connection is a conflict on storageRef', () => {
    const data = seedData();
    const file = ioFile(data);
    data.outputs.find((o) => o._id === 'output-rec')!.connectionId = 'stconn-clips';
    expect(line(plan(file, data), 'output-rec')).toMatchObject({ status: 'conflict', differingFields: ['storageRef'] });
  });

  it('recording: a file storage connection that is new makes the recording differ from the existing one', () => {
    const data = seedData();
    const file = ioFile(data);
    data.storage = data.storage.filter((s) => s._id !== 'stconn-rec');
    const p = plan(file, data);
    expect(line(p, 'stconn-rec').status).toBe('new');
    expect(line(p, 'output-rec')).toMatchObject({ status: 'conflict', differingFields: ['storageRef'] });
  });

  it('source: SRT matches by stream type + address without passphrase; latency differs', () => {
    const data = seedData();
    const file = ioFile(data);
    const src = data.sources.find((s) => s._id === 'src-srt')!;
    src._id = 'src-srt-2';
    src.name = 'Cam one';
    src.latency = 400;
    src.address = 'srt://203.0.113.5:9000?latency=200&passphrase=different&pbkeylen=16';
    expect(line(plan(file, data), 'src-srt')).toMatchObject({
      status: 'conflict', existingId: 'src-srt-2', differingFields: ['latency', 'name'],
    });
  });

  it('source: another stream type at the same address is not the same item', () => {
    const data = seedData();
    const file = ioFile(data);
    data.sources.find((s) => s._id === 'src-srt')!.streamType = 'efp';
    // Still a conflict, but by name, against a different item.
    const l = line(plan(file, data), 'src-srt');
    expect(l.status).toBe('conflict');
    expect(l.differingFields).toContain('streamType');
  });

  it('source: a different source with the same name is a conflict (AC3)', () => {
    const data = seedData();
    const file = ioFile(data);
    data.sources = data.sources.filter((s) => s._id !== 'src-html');
    data.sources.push({ ...seedSources().find((s) => s._id === 'src-whip')!, _id: 'src-other', name: 'Scoreboard' });
    const l = line(plan(file, data), 'src-html');
    expect(l).toMatchObject({ status: 'conflict', existingId: 'src-other' });
    expect(l.differingFields).toEqual(expect.arrayContaining(['address', 'streamType']));
  });

  it('source: HTML auth header name change is a conflict on auth.header.name', () => {
    const data = seedData();
    const file = ioFile(data);
    data.sources.find((s) => s._id === 'src-html')!.auth!.header!.name = 'X-Other';
    expect(line(plan(file, data), 'src-html')).toMatchObject({ status: 'conflict', differingFields: ['auth.header.name'] });
  });

  it('source: clip matches by storage connection + object reference', () => {
    const data = seedData();
    const file = ioFile(data);
    // Same object in another connection → not the same item (name conflict only).
    const clip = data.sources.find((s) => s._id === 'src-clip')!;
    clip.address = JSON.stringify({ type: 's3', bucket: 'clips', key: 'opener.mp4', connectionId: 'stconn-rec' });
    let l = line(plan(file, data), 'src-clip');
    expect(l).toMatchObject({ status: 'conflict', differingFields: ['clip.storageRef'] });
    // Another object key → not the same item; renamed too → new.
    clip.address = JSON.stringify({ type: 's3', bucket: 'clips', key: 'closer.mp4', connectionId: 'stconn-clips' });
    clip.name = 'Closer';
    l = line(plan(file, data), 'src-clip');
    expect(l.status).toBe('new');
    // Same object, timerange added on the instance → same item, conflict on clip.timerange.
    clip.address = JSON.stringify({ type: 's3', bucket: 'clips', key: 'opener.mp4', connectionId: 'stconn-clips', timerange: '[0:10)' });
    l = line(plan(file, data), 'src-clip');
    expect(l).toMatchObject({ status: 'conflict', existingId: 'src-clip', differingFields: ['clip.timerange', 'name'] });
  });

  it('source: a clip in a storage connection the instance does not have is new', () => {
    const data = seedData();
    const file = ioFile(data);
    data.storage = data.storage.filter((s) => s._id !== 'stconn-clips');
    data.sources.find((s) => s._id === 'src-clip')!.name = 'Other name';
    expect(line(plan(file, data), 'src-clip').status).toBe('new');
  });

  it('source: gateway-registered matches by gateway name + input, not by address', () => {
    const data = seedData();
    const file = ioFile(data);
    const src = data.sources.find((s) => s._id === 'src-gw')!;
    src.address = 'srt://198.51.100.99:9100?mode=caller';
    expect(line(plan(file, data), 'src-gw')).toMatchObject({ status: 'conflict', existingId: 'src-gw', differingFields: ['address'] });
    // Same address on a gateway with another name → not the same item.
    src.address = 'srt://198.51.100.7:9100?mode=caller';
    data.gateways[0]!.name = 'Other gateway';
    src.name = 'Unrelated';
    const p = plan(file, data);
    expect(line(p, 'src-gw').status).toBe('new');
    expect(line(p, 'gw-venue').status).toBe('new');
  });

  it('source: WHIP with an empty address matches by name', () => {
    const data = seedData();
    const file = ioFile(data);
    expect(line(plan(file, data), 'src-whip').status).toBe('identical');
    data.sources.find((s) => s._id === 'src-whip')!.name = 'Other guest';
    expect(line(plan(file, data), 'src-whip').status).toBe('new');
  });

  it('graphic: matched by URL; a renamed graphic conflicts on name, another URL with the same name conflicts on url', () => {
    const data = seedData();
    const file = ioFile(data);
    const g = data.graphics.find((x) => x._id === 'gfx-score')!;
    g.name = 'Bug';
    expect(line(plan(file, data), 'gfx-score')).toMatchObject({ status: 'conflict', differingFields: ['name'] });
    g.name = 'Score bug';
    g.url = 'https://graphics.example.com/bug-v2';
    expect(line(plan(file, data), 'gfx-score')).toMatchObject({ status: 'conflict', differingFields: ['url'] });
    g.name = 'Other';
    expect(line(plan(file, data), 'gfx-score').status).toBe('new');
  });

  it('storage: matched by endpoint + access key + default bucket', () => {
    const data = seedData();
    const file = ioFile(data);
    const s = (data.storage.find((x) => x._id === 'stconn-clips') as S3StorageConnectionDoc);
    s.region = 'eu-west-1';
    expect(line(plan(file, data), 'stconn-clips')).toMatchObject({ status: 'conflict', differingFields: ['region'] });
    s.region = 'eu-north-1';
    s.defaultBucket = 'other';
    expect(line(plan(file, data), 'stconn-clips')).toMatchObject({ status: 'conflict', differingFields: ['defaultBucket'] });
    s.name = 'Different';
    expect(line(plan(file, data), 'stconn-clips')).toMatchObject({ status: 'new', needsSecret: ['secretKey'] });
  });

  it('storage: a stored secret missing on the instance is identical and listed in needsSecret', () => {
    const data = seedData();
    const file = ioFile(data);
    (data.storage.find((x) => x._id === 'stconn-clips') as S3StorageConnectionDoc).secretKeyEnc = '';
    const l = line(plan(file, data), 'stconn-clips');
    expect(l).toMatchObject({ status: 'identical', existingId: 'stconn-clips', needsSecret: ['secretKey'] });
    expect(l.differingFields).toBeUndefined();
  });

  it('secret markers never make a conflict; a matched conflict still lists the missing secret', () => {
    const data = seedData();
    const file = ioFile(data);
    // The instance holds a secret the file says is not set: nothing to enter, still identical.
    const fileStorage = file.storage!.find((x) => x.ref === 'stconn-clips')!;
    fileStorage.secretSet = false;
    expect(line(plan(file, data), 'stconn-clips')).toEqual({
      kind: 'storage', ref: 'stconn-clips', name: fileStorage.name, status: 'identical', existingId: 'stconn-clips',
    });
    // A real setting differs and the secret is missing: conflict on the setting only, plus needsSecret.
    const stored = (data.storage.find((x) => x._id === 'stconn-clips') as S3StorageConnectionDoc);
    fileStorage.secretSet = true;
    stored.secretKeyEnc = '';
    stored.region = 'eu-west-1';
    expect(line(plan(file, data), 'stconn-clips')).toMatchObject({
      status: 'conflict', differingFields: ['region'], needsSecret: ['secretKey'],
    });
    // Only the secrets the matched item lacks are listed.
    data.intercom = { ...data.intercom!, whipKeyEnc: undefined };
    expect(line(plan(file, data), 'intercom-connection')).toMatchObject({ status: 'identical', needsSecret: ['whipKey'] });
    const srcSrt = data.sources.find((x) => x._id === 'src-srt')!;
    srcSrt.address = 'srt://203.0.113.5:9000?latency=200&pbkeylen=16';
    expect(line(plan(file, data), 'src-srt')).toMatchObject({ status: 'identical', needsSecret: ['passphrase'] });
  });

  it('a passphrase left in a file SRT address or URL is stripped before matching and diffing', () => {
    const data = seedData();
    const file = ioFile(data);
    const src = file.sources!.find((x) => x.ref === 'src-srt')!;
    src.address = 'srt://203.0.113.5:9000?latency=200&passphrase=fromfile&pbkeylen=16';
    delete src.passphraseSet;
    const out = file.outputs!.find((x) => x.ref === 'output-srt')!;
    out.url = 'srt://:9500?mode=listener&passphrase=fromfile';
    out.passphraseSet = false;
    const p = plan(file, data);
    expect(line(p, 'src-srt')).toEqual({ kind: 'source', ref: 'src-srt', name: src.name, status: 'identical', existingId: 'src-srt' });
    expect(line(p, 'output-srt')).toEqual({ kind: 'output', ref: 'output-srt', name: out.name, status: 'identical', existingId: 'output-srt' });
    expect(JSON.stringify(p)).not.toContain('fromfile');
    // The stripped passphrase counts as passphraseSet: an item to create, or a matched one without it, needs it.
    expect(line(plan(file, emptyData()), 'src-srt')).toMatchObject({ status: 'new', needsSecret: ['passphrase'] });
    data.outputs.find((x) => x._id === 'output-srt')!.url = 'srt://:9500?mode=listener';
    expect(line(plan(file, data), 'output-srt')).toMatchObject({ status: 'identical', needsSecret: ['passphrase'] });
  });

  it('intercom: always the single connection', () => {
    const data = seedData();
    const file = ioFile(data);
    data.intercom = { ...data.intercom!, url: 'https://other-intercom.example.com/api/v1', mode: 'osc' };
    expect(line(plan(file, data), 'intercom-connection')).toMatchObject({
      status: 'conflict', existingId: 'intercom-connection', differingFields: ['mode', 'url'],
    });
    data.intercom = undefined;
    expect(line(plan(file, data), 'intercom-connection')).toMatchObject({ status: 'new', needsSecret: ['apiKey', 'whipKey'] });
  });

  it('gateway: matched by name', () => {
    const data = seedData();
    const file = ioFile(data);
    data.gateways[0]!._id = 'gw-other-id';
    expect(line(plan(file, data), 'gw-venue')).toMatchObject({ status: 'identical', existingId: 'gw-other-id' });
    data.gateways[0]!.name = 'Renamed';
    expect(line(plan(file, data), 'gw-venue').status).toBe('new');
  });
});

describe('planConfigImport — production files', () => {
  function prodFile(data = seedData()) {
    return buildProductionConfigFile(seedProduction(), data, META);
  }

  it('reports nameTaken with existingId and existingActive for a production with the same name', () => {
    const data = seedData();
    const p = plan(prodFile(data), data);
    expect(p.production).toEqual({ ref: 'prod-show', name: 'Evening show', nameTaken: true, existingId: 'prod-show', existingActive: true });
    for (const item of p.items) expect(item.status, item.ref).toBe('identical');
  });

  it('existingActive is true while activating and false when inactive or ended', () => {
    const data = seedData();
    const file = prodFile(data);
    data.productions[0]!.status = 'activating';
    expect(plan(file, data).production!.existingActive).toBe(true);
    data.productions[0]!.status = 'ended';
    expect(plan(file, data).production!.existingActive).toBe(false);
  });

  it('nameTaken is false on an empty instance; every dependency is new', () => {
    const p = plan(prodFile(), emptyData());
    expect(p.production).toEqual({ ref: 'prod-show', name: 'Evening show', nameTaken: false });
    for (const item of p.items) expect(item.status).toBe('new');
    expect(line(p, 'src-srt').needsSecret).toEqual(['passphrase']);
  });

  // Issue #764: assignments stored before the stricter schema may name a pad the
  // mixer does not have or repeat a pad. Export drops what activation skips (the
  // first assignment of a pad wins), so the file imports again.
  it('exports a production with legacy or repeated DSK pads as a file that imports again', () => {
    const data = seedData();
    const prod = seedProduction();
    prod.graphicAssignments = [
      { graphicId: 'gfx-score', dskInput: 'dsk_in_0' },
      { graphicId: 'gfx-unused', dskInput: 'dsk_in_5' },
      { graphicId: 'gfx-unused', dskInput: 'dsk_in_0' },
      { graphicId: 'gfx-unused', dskInput: 'dsk_in_01' },
      { graphicId: 'gfx-unused', dskInput: 'dsk_in_12' },
    ];
    data.productions = [prod];
    const file = clone(buildProductionConfigFile(prod, data, META));
    expect(file.production.graphicAssignments).toEqual([{ graphicRef: 'gfx-score', dskInput: 'dsk_in_0' }]);
    expect(file.dependencies.graphics.map((g) => g.ref)).toEqual(['gfx-score']);
    const r = planConfigImport(file, data);
    expect(r.ok, r.ok ? '' : r.error).toBe(true);
  });

  it('keeps a valid pad that follows a skipped legacy one, and the graphic it needs', () => {
    const data = seedData();
    const prod = seedProduction();
    prod.graphicAssignments = [
      { graphicId: 'gfx-score', dskInput: 'dsk_in_4' },
      { graphicId: 'gfx-unused', dskInput: 'dsk_in_2' },
      { graphicId: 'gfx-score', dskInput: 'dsk_in_2' },
    ];
    data.productions = [prod];
    const file = clone(buildProductionConfigFile(prod, data, META));
    expect(file.production.graphicAssignments).toEqual([{ graphicRef: 'gfx-unused', dskInput: 'dsk_in_2' }]);
    expect(file.dependencies.graphics.map((g) => g.ref)).toEqual(['gfx-unused']);
    expect(planConfigImport(file, data).ok).toBe(true);
  });

  it('refuses a production that points at a ref not in the file', () => {
    const file = clone(prodFile());
    file.dependencies.sources = file.dependencies.sources.filter((s) => s.ref !== 'src-srt');
    const r = planConfigImport(file, seedData());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('"src-srt"');
  });

  it('refuses a production that does not validate', () => {
    const file = clone(prodFile()) as unknown as { production: { macros: Array<{ slot: number }> } };
    file.production.macros[0]!.slot = 99;
    const r = planConfigImport(file, seedData());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('production.macros[0].slot');
  });

  it('warns about unknown fields inside the production and its dependencies', () => {
    const file = clone(prodFile()) as unknown as { production: Record<string, unknown>; dependencies: { graphics: Array<Record<string, unknown>> } };
    file.production['notes'] = 'x';
    file.dependencies.graphics[0]!['opacity'] = 1;
    expect(plan(file, seedData()).warnings).toEqual([
      'Unknown field ignored: production.notes',
      'Unknown field ignored: dependencies.graphics[0].opacity',
    ]);
  });

  it('does not modify the stored documents or the file it is given', () => {
    const data = seedData();
    const file = prodFile(data);
    const before = JSON.stringify({ data, file });
    plan(file, data);
    expect(JSON.stringify({ data, file })).toBe(before);
  });
});
