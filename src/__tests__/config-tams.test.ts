/**
 * Config export/import of TAMS capture (OL-81 ticket 2, issue #646,
 * `docs/specs/tams-capture.md` §3.4): the `tams` I/O section (connections with
 * `secretSet` instead of the token), the production's `tamsCapture` (the
 * connection referenced by name, resolved to an id on import) and the
 * per-assignment `capture` flag. Pure: plan and build, no database.
 */

import { describe, it, expect } from 'vitest';
import { buildIoConfigFile, buildProductionConfigFile, IO_SECTIONS, toTamsCaptureItem } from '../lib/config-file.js';
import { planConfigImport, type PlanData } from '../lib/config-import-plan.js';
import { buildConfigImport } from '../lib/config-import-apply.js';
import type { ProductionDoc, TamsConnectionDoc } from '../db/types.js';
import {
  SECRETS,
  seedGateways,
  seedGraphics,
  seedIntercom,
  seedOutputs,
  seedProduction,
  seedSources,
  seedStorage,
  seedTams,
} from './fixtures/config-export-seed.js';

function seeded(): PlanData {
  return {
    sources: seedSources(),
    gateways: seedGateways(),
    storage: seedStorage(),
    intercom: seedIntercom(),
    tams: seedTams(),
    graphics: seedGraphics(),
    outputs: seedOutputs(),
    productions: [seedProduction()],
  };
}

const EMPTY: PlanData = { sources: [], gateways: [], storage: [], tams: [], graphics: [], outputs: [], productions: [] };

let n = 0;
const opts = { now: new Date('2026-11-30T12:00:00Z'), newId: (p: string) => `${p}-new${++n}` };

function plan(raw: unknown, data: PlanData) {
  const result = planConfigImport(raw, data);
  if (!result.ok) throw new Error(result.error);
  return result.plan;
}

describe('config export: tams', () => {
  it('lists tams as an I/O section and writes connections without the token', () => {
    expect(IO_SECTIONS).toContain('tams');
    const file = buildIoConfigFile(seeded(), ['tams']);
    expect(file.sections).toEqual(['tams']);
    expect(file.tams).toEqual([
      {
        ref: 'tamsconn-osc', name: 'OSC replay store', gatewayUrl: 'https://acme-replay.eyevinn-tams-gateway.auto.prod.osaas.io',
        authMode: 'osc', modeOverridden: false, oscServiceId: 'eyevinn-tams-gateway', secretSet: false,
      },
      {
        ref: 'tamsconn-static', name: 'Venue TAMS', gatewayUrl: 'https://tams.example.com', authMode: 'static',
        modeOverridden: true, secretSet: true,
      },
    ]);
    expect(JSON.stringify(file)).not.toContain(SECRETS.tamsToken);
  });

  it('writes the production tamsCapture with the connection by name and no run state', () => {
    const file = buildProductionConfigFile(seedProduction(), seeded());
    expect(file.production.tamsCapture).toEqual({ enabled: true, connectionName: 'Venue TAMS', segmentMs: 500, container: 'mpegts' });
    const body = JSON.stringify(file);
    for (const k of ['tamsCaptureRun', 'tamsCredentialKeys', 'blockId', 'tamsconn-static']) expect(body).not.toContain(k);
  });

  it('leaves the connection out when it no longer exists', () => {
    expect(toTamsCaptureItem({ enabled: true, connectionId: 'tamsconn-gone', retentionS: 0 }, seedTams())).toEqual({
      enabled: true, retentionS: 0,
    });
  });
});

describe('config import plan: tams', () => {
  it('plans an exported tams section as identical', () => {
    const data = seeded();
    const p = plan(buildIoConfigFile(data, ['tams']), data);
    expect(p.items.map((i) => [i.kind, i.ref, i.status])).toEqual([
      ['tams', 'tamsconn-osc', 'identical'],
      ['tams', 'tamsconn-static', 'identical'],
    ]);
  });

  it('a new connection with a stored token needs its token', () => {
    const p = plan(buildIoConfigFile(seeded(), ['tams']), EMPTY);
    expect(p.items.find((i) => i.ref === 'tamsconn-static')).toMatchObject({ status: 'new', needsSecret: ['token'] });
    expect(p.items.find((i) => i.ref === 'tamsconn-osc')).not.toHaveProperty('needsSecret');
  });

  it('another gateway under the same name (any case) is a conflict', () => {
    const file = buildIoConfigFile(seeded(), ['tams']);
    const data: PlanData = {
      ...EMPTY,
      tams: [{ ...seedTams()[1]!, _id: 'tamsconn-here', name: 'VENUE tams', gatewayUrl: 'https://other.example.com' }],
    };
    const p = plan(file, data);
    expect(p.items.find((i) => i.ref === 'tamsconn-static')).toMatchObject({
      status: 'conflict', existingId: 'tamsconn-here', differingFields: ['gatewayUrl', 'name'],
    });
  });

  it('refuses oscServiceId on a static connection', () => {
    const file = buildIoConfigFile(seeded(), ['tams']);
    file.tams![1]!.oscServiceId = 'eyevinn-tams-gateway';
    expect(plan(file, EMPTY).items.find((i) => i.ref === 'tamsconn-static')).toMatchObject({ status: 'invalid' });
  });

  it('warns when the production names a connection this instance does not have', () => {
    const file = buildProductionConfigFile(seedProduction(), seeded());
    expect(plan(file, EMPTY).warnings).toEqual([
      expect.stringContaining('production.tamsCapture.connectionName "Venue TAMS" matches no TAMS connection'),
    ]);
    expect(plan(file, seeded()).warnings).toEqual([]);
  });
});

describe('config import apply: tams', () => {
  it('creates connections without a token, checked like the create route', () => {
    const built = buildConfigImport({ file: buildIoConfigFile(seeded(), ['tams']) }, EMPTY, opts);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const docs = built.writes.map((w) => w.doc as TamsConnectionDoc);
    expect(built.writes.every((w) => w.kind === 'tams' && w.op === 'create')).toBe(true);
    expect(docs.map((d) => d._id)).toEqual([built.result.refMap['tamsconn-osc'], built.result.refMap['tamsconn-static']]);
    expect(docs[0]).toMatchObject({ type: 'tams-connection', authMode: 'osc', modeOverridden: false, oscServiceId: 'eyevinn-tams-gateway' });
    expect(docs[1]).toMatchObject({ authMode: 'static', modeOverridden: true });
    expect(docs[1]).not.toHaveProperty('tokenEnc');
    expect(built.result.needsSecret).toEqual([{ kind: 'tams', id: built.result.refMap['tamsconn-static'], fields: ['token'] }]);
  });

  it('refuses a gateway URL the create route would refuse (SSRF)', () => {
    const file = buildIoConfigFile(seeded(), ['tams']);
    file.tams![1]!.gatewayUrl = 'https://10.0.0.5';
    const built = buildConfigImport({ file }, EMPTY, opts);
    expect(built).toMatchObject({ ok: false, statusCode: 400 });
  });

  it('replace keeps the stored token for the same origin only', () => {
    const data = seeded();
    const file = buildIoConfigFile(data, ['tams']);
    file.tams![1]!.name = 'Venue TAMS (main)';
    let built = buildConfigImport({ file, resolutions: { 'tamsconn-static': 'replace' } }, data, opts);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const replaced = built.writes.find((w) => w.op === 'replace')!.doc as TamsConnectionDoc;
    expect(replaced).toMatchObject({ _id: 'tamsconn-static', name: 'Venue TAMS (main)', tokenEnc: SECRETS.tamsToken });

    // Same name, other host: a conflict whose replace drops the token.
    const moved = buildIoConfigFile(data, ['tams']);
    moved.tams![1]!.gatewayUrl = 'https://tams2.example.com';
    built = buildConfigImport({ file: moved, resolutions: { 'tamsconn-static': 'replace' } }, data, opts);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const doc = built.writes.find((w) => w.op === 'replace')!.doc as TamsConnectionDoc;
    expect(doc.gatewayUrl).toBe('https://tams2.example.com');
    expect(doc).not.toHaveProperty('tokenEnc');
    expect(built.result.needsSecret).toEqual([{ kind: 'tams', id: 'tamsconn-static', fields: ['token'] }]);
  });

  it('resolves the production connection by name (case-insensitive) and restores capture flags', () => {
    const file = buildProductionConfigFile(seedProduction(), seeded());
    const data: PlanData = { ...EMPTY, tams: [{ ...seedTams()[1]!, _id: 'tamsconn-local', name: 'venue tams' }] };
    const built = buildConfigImport({ file }, data, opts);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const prod = built.writes.at(-1)!.doc as ProductionDoc;
    expect(prod.tamsCapture).toEqual({ enabled: true, connectionId: 'tamsconn-local', segmentMs: 500, container: 'mpegts' });
    expect(prod.sources.find((s) => s.mixerInput === 'video_in_3')).toMatchObject({ sourceId: 'Whip', capture: true });
    expect(prod.sources.find((s) => s.mixerInput === 'video_in_0')).not.toHaveProperty('capture');
  });

  it('replace mode overwrites or removes the target production tamsCapture', () => {
    const target: ProductionDoc = { ...seedProduction(), _id: 'prod-target', name: 'Target', status: 'inactive', _rev: '1-x' };
    const data: PlanData = { ...seeded(), productions: [target] };
    const source = { ...seedProduction() };
    delete source.tamsCapture;
    const file = buildProductionConfigFile(source, data);
    const built = buildConfigImport({ file, production: { mode: 'replace', targetId: 'prod-target' } }, data, opts);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const doc = built.writes.at(-1)!.doc as ProductionDoc;
    expect(doc._id).toBe('prod-target');
    expect(doc).not.toHaveProperty('tamsCapture');
  });
});
