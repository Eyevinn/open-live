/**
 * Unit tests for the pure half of config import apply (OL-78c, issue #639):
 * naming, SRT address reassignment and the decisions `buildConfigImport`
 * makes from a plan, without a database.
 */

import { describe, it, expect } from 'vitest';
import type { S3StorageConnectionDoc } from '../db/types.js';
import { assignedAddress, buildConfigImport, restoredName } from '../lib/config-import-apply.js';
import { buildIoConfigFile, buildProductionConfigFile, IO_SECTIONS } from '../lib/config-file.js';
import type { PlanData } from '../lib/config-import-plan.js';
import {
  seedGateways,
  seedGraphics,
  seedIntercom,
  seedOutputs,
  seedProduction,
  seedSources,
  seedStorage,
} from './fixtures/config-export-seed.js';

function seeded(): PlanData {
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

const EMPTY: PlanData = { sources: [], gateways: [], storage: [], graphics: [], outputs: [], productions: [] };

let n = 0;
const opts = { now: new Date('2026-11-29T12:00:00Z'), newId: (p: string) => `${p}-new${++n}` };

describe('restoredName', () => {
  it('adds " (restored)", then the next free number', () => {
    expect(restoredName('Cam', new Set())).toBe('Cam (restored)');
    expect(restoredName('Cam', new Set(['Cam (restored)']))).toBe('Cam (restored 2)');
    expect(restoredName('Cam', new Set(['Cam (restored)', 'Cam (restored 2)']))).toBe('Cam (restored 3)');
  });
});

describe('assignedAddress', () => {
  it('asks for a fresh listener port or relay id, and leaves other addresses alone', () => {
    expect(assignedAddress('srt://:9001?mode=listener')).toBe('srt://:0?mode=listener');
    expect(assignedAddress('srt://:9001')).toBe('srt://:0');
    expect(assignedAddress('srt+relay://abcdefghijklmnop1234@eu?latency=200')).toBe('srt+relay://auto@eu?latency=200');
    expect(assignedAddress('srt://203.0.113.5:9000?mode=caller')).toBeUndefined();
    expect(assignedAddress('srt://:0')).toBeUndefined();
  });
});

describe('buildConfigImport', () => {
  it('plans every write before any is made, with references rewritten through refMap', () => {
    const file = buildProductionConfigFile(seedProduction(), seeded());
    const built = buildConfigImport({ file }, EMPTY, opts);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const { writes, result } = built;
    // Gateways and storage first, the production last.
    expect(writes[0]!.kind).toBe('gateway');
    expect(writes[writes.length - 1]!.kind).toBe('production');
    expect(writes.every((w) => w.op === 'create')).toBe(true);
    const prod = writes[writes.length - 1]!.doc as { sources: Array<{ sourceId: string }>; createdAt: string };
    expect(prod.sources[0]!.sourceId).toBe(result.refMap['src-srt']);
    expect(prod.createdAt).toBe('2026-11-29T12:00:00.000Z');
    // A restored gateway carries its input link, so its source keeps its identity.
    const gw = writes[0]!.doc as { inputs?: Array<{ inputId: string; sourceId: string }> };
    expect(gw.inputs).toEqual([expect.objectContaining({ inputId: 'in-cam-a', sourceId: result.refMap['src-gw'] })]);
  });

  it('gives a keepBoth SRT listener copy a server-chosen port', () => {
    const data = seeded();
    const file = buildIoConfigFile(data, ['outputs']);
    data.outputs.find((o) => o._id === 'output-srt')!.url = 'srt://:9777?mode=listener';
    const built = buildConfigImport({ file, resolutions: { 'output-srt': 'keepBoth' } }, data, opts);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.writes).toHaveLength(1);
    expect(built.writes[0]!.srt).toMatchObject({ address: 'srt://:0?mode=listener', assignWhenTaken: true });
  });

  it('keeps a replaced item’s secret only where it is sent to the same place', () => {
    const data = seeded();
    const file = buildIoConfigFile(data, [...IO_SECTIONS]);
    const rtmp = data.outputs.find((o) => o._id === 'output-rtmp')!;
    rtmp.name = 'YouTube old';
    const storage = (data.storage.find((s) => s._id === 'stconn-clips') as S3StorageConnectionDoc);
    storage.region = 'us-west-2';
    data.productions[0]!.status = 'inactive'; // output-rtmp is assigned to it
    const built = buildConfigImport({ file, resolutions: { 'output-rtmp': 'replace', 'stconn-clips': 'replace' } }, data, opts);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const out = built.writes.find((w) => w.doc._id === 'output-rtmp')!.doc as { rtmp: { streamKeyEnc?: string } };
    expect(out.rtmp.streamKeyEnc).toBe(rtmp.rtmp!.streamKeyEnc);
    const conn = built.writes.find((w) => w.doc._id === 'stconn-clips')!.doc as { secretKeyEnc: string; region: string };
    expect(conn).toMatchObject({ region: 'eu-north-1', secretKeyEnc: storage.secretKeyEnc });
    expect(built.result.needsSecret.find((s) => s.id === 'output-rtmp')).toBeUndefined();
  });

  it('drops a stored secret when a replace points the item somewhere else', () => {
    const data = seeded();
    const file = buildIoConfigFile(data, ['storage']);
    // Another connection with the same name but a different endpoint: replacing it must not keep its key.
    data.storage = [{ ...(data.storage[0] as S3StorageConnectionDoc), _id: 'stconn-other', endpoint: 'other.example.com', secretKeyEnc: 'encv1:other' }];
    const built = buildConfigImport({ file, resolutions: { 'stconn-clips': 'replace' } }, data, opts);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const write = built.writes.find((w) => w.doc._id === 'stconn-other')!;
    expect(write.op).toBe('replace');
    expect((write.doc as { secretKeyEnc: string }).secretKeyEnc).toBe('');
    expect(built.result.needsSecret).toContainEqual({ kind: 'storage', id: 'stconn-other', fields: ['secretKey'] });
  });

  it('a reused item asks for no secret the existing item already holds', () => {
    const data = seeded();
    const file = buildIoConfigFile(data, [...IO_SECTIONS]);
    const built = buildConfigImport({ file }, data, opts);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.result.reused.length).toBeGreaterThan(0);
    expect(built.result.created).toEqual([]);
    expect(built.result.needsSecret).toEqual([]);

    // The same item without its stored secret does ask for it.
    (data.storage.find((s) => s._id === 'stconn-clips') as S3StorageConnectionDoc).secretKeyEnc = '';
    const again = buildConfigImport({ file }, data, opts);
    expect(again.ok && again.result.needsSecret).toEqual([{ kind: 'storage', id: 'stconn-clips', fields: ['secretKey'] }]);
  });

  it('refuses a replace of a source or output an active production uses with 409', () => {
    const data = seeded();
    const file = buildIoConfigFile(data, [...IO_SECTIONS]);
    data.sources.find((s) => s._id === 'src-srt')!.latency = 400;
    data.outputs.find((o) => o._id === 'output-srt')!.url = 'srt://:9777?mode=listener';
    for (const ref of ['src-srt', 'output-srt']) {
      expect(buildConfigImport({ file, resolutions: { [ref]: 'replace' } }, data, opts), ref).toMatchObject({ ok: false, statusCode: 409 });
      // keepExisting and keepBoth do not touch the item on air.
      expect(buildConfigImport({ file, resolutions: { [ref]: 'keepBoth' } }, data, opts).ok, ref).toBe(true);
    }
    data.productions[0]!.status = 'inactive';
    expect(buildConfigImport({ file, resolutions: { 'src-srt': 'replace', 'output-srt': 'replace' } }, data, opts).ok).toBe(true);
  });

  it('refuses mode replace on an activating production with 409', () => {
    const data = seeded();
    data.productions[0]!.status = 'activating';
    const file = buildProductionConfigFile(data.productions[0]!, data);
    const built = buildConfigImport({ file, production: { mode: 'replace', targetId: 'prod-show' } }, data, opts);
    expect(built).toMatchObject({ ok: false, statusCode: 409 });
  });
});
