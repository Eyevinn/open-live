/**
 * Unit tests for the config file module (OL-78a, issue #637): schemas,
 * passphrase stripping, and the I/O and production builders.
 */

import { describe, it, expect } from 'vitest';
import type { S3StorageConnectionDoc } from '../db/types.js';
import {
  CONFIG_FILE_FORMAT,
  CONFIG_SCHEMA_VERSION,
  ConfigFileSchema,
  IO_SECTIONS,
  IoConfigFileSchema,
  ProductionConfigFileSchema,
  buildIoConfigFile,
  buildProductionConfigFile,
  openLiveVersion,
  stripSrtPassphrase,
  type ConfigData,
} from '../lib/config-file.js';
import {
  CIPHERTEXTS,
  FORBIDDEN_KEYS,
  RUNTIME_VALUES,
  SECRETS,
  allKeys,
  seedGateways,
  seedGraphics,
  seedIntercom,
  seedOutputs,
  seedProduction,
  seedSources,
  seedStorage,
} from './fixtures/config-export-seed.js';

const NOW = new Date('2026-11-29T12:00:00.000Z');
const META = { now: NOW, openLiveVersion: '9.9.9' };

function seedData(): ConfigData {
  return {
    sources: seedSources(),
    gateways: seedGateways(),
    storage: seedStorage(),
    intercom: seedIntercom(),
    graphics: seedGraphics(),
    outputs: seedOutputs(),
  };
}

function expectNoSecrets(serialized: string): void {
  for (const secret of [...Object.values(SECRETS), ...Object.values(CIPHERTEXTS)]) {
    expect(serialized).not.toContain(secret);
  }
  expect(serialized).not.toContain('encv1:');
  expect(serialized.toLowerCase()).not.toContain('passphrase=');
}

function expectNoRuntime(file: unknown): void {
  const serialized = JSON.stringify(file);
  for (const value of Object.values(RUNTIME_VALUES)) expect(serialized).not.toContain(value);
  const keys = allKeys(file);
  for (const key of FORBIDDEN_KEYS) expect(keys.has(key), `key "${key}" in file`).toBe(false);
}

describe('stripSrtPassphrase', () => {
  it('removes the passphrase parameter and keeps the others in order', () => {
    expect(stripSrtPassphrase('srt://h:1?latency=200&passphrase=abc&pbkeylen=16')).toEqual({
      address: 'srt://h:1?latency=200&pbkeylen=16',
      passphraseSet: true,
    });
  });

  it('drops the query string when the passphrase was the only parameter', () => {
    expect(stripSrtPassphrase('srt://:9000?passphrase=encv1:xyz')).toEqual({ address: 'srt://:9000', passphraseSet: true });
  });

  it('is case-insensitive on the parameter name and removes every occurrence', () => {
    expect(stripSrtPassphrase('srt://h:1?PassPhrase=a&mode=caller&passphrase=b')).toEqual({
      address: 'srt://h:1?mode=caller',
      passphraseSet: true,
    });
  });

  it('reports passphraseSet false for an empty or missing passphrase', () => {
    expect(stripSrtPassphrase('srt://h:1?passphrase=&mode=caller')).toEqual({ address: 'srt://h:1?mode=caller', passphraseSet: false });
    expect(stripSrtPassphrase('srt://h:1?mode=caller')).toEqual({ address: 'srt://h:1?mode=caller', passphraseSet: false });
    expect(stripSrtPassphrase('srt://h:1')).toEqual({ address: 'srt://h:1', passphraseSet: false });
  });

  it('does not touch a parameter that merely ends in "passphrase"', () => {
    expect(stripSrtPassphrase('srt://h:1?xpassphrase=1').address).toBe('srt://h:1?xpassphrase=1');
  });
});

describe('buildIoConfigFile', () => {
  it('writes the envelope and every section, and validates against the schema', () => {
    const file = buildIoConfigFile(seedData(), IO_SECTIONS, META);
    expect(file).toMatchObject({
      format: CONFIG_FILE_FORMAT,
      schemaVersion: CONFIG_SCHEMA_VERSION,
      kind: 'io',
      exportedAt: NOW.toISOString(),
      openLiveVersion: '9.9.9',
      sections: [...IO_SECTIONS],
    });
    for (const section of IO_SECTIONS) expect(Array.isArray(file[section]), section).toBe(true);
    expect(file.sources).toHaveLength(8);
    expect(file.gateways).toHaveLength(1);
    expect(file.storage).toHaveLength(2);
    expect(file.intercom).toHaveLength(1);
    expect(file.graphics).toHaveLength(2);
    expect(file.outputs!.map((o) => o.ref).sort()).toEqual(['output-rtmp', 'output-rtmp-enc', 'output-srt', 'output-whep']);
    expect(file.recordings!.map((o) => o.ref)).toEqual(['output-rec']);
    expect(IoConfigFileSchema.parse(file)).toEqual(file);
    expect(ConfigFileSchema.parse(JSON.parse(JSON.stringify(file)))).toEqual(file);
  });

  it('never writes a secret and sets the matching secretSet / passphraseSet flags', () => {
    const file = buildIoConfigFile(seedData(), IO_SECTIONS, META);
    expectNoSecrets(JSON.stringify(file));

    const src = (ref: string) => file.sources!.find((s) => s.ref === ref)!;
    expect(src('src-srt')).toMatchObject({
      address: 'srt://203.0.113.5:9000?latency=200&pbkeylen=16',
      passphraseSet: true,
    });
    expect(src('src-efp')).toMatchObject({ address: 'srt://:9001', passphraseSet: true });
    expect(src('src-gw')).toMatchObject({ passphraseSet: false });
    expect(src('src-html')).toMatchObject({ auth: { mode: 'header', header: { name: 'Authorization' } }, secretSet: true });
    expect(src('src-html-enc')).toMatchObject({ secretSet: true });
    expect(src('src-html-profile').auth).toEqual({ mode: 'profile' });

    const out = (ref: string) => [...file.outputs!, ...file.recordings!].find((o) => o.ref === ref)!;
    expect(out('output-srt')).toMatchObject({ url: 'srt://:9500?mode=listener', passphraseSet: true });
    expect(out('output-rtmp')).toEqual({
      ref: 'output-rtmp', name: 'YouTube', outputType: 'rtmp',
      rtmp: { platform: 'youtube', ingestUrl: 'rtmp://a.rtmp.youtube.com/live2' }, secretSet: true,
    });
    expect(file.storage!.every((s) => s.secretSet)).toBe(true);
    expect(file.intercom![0]).toEqual({
      ref: 'intercom-connection', url: 'https://intercom.example.com/api/v1', mode: 'direct',
      modeOverridden: true, secretSet: true, whipKeySet: true,
    });
  });

  it('reports secretSet false when no secret is stored', () => {
    const data = seedData();
    (data.storage[0] as S3StorageConnectionDoc).secretKeyEnc = '';
    data.outputs.find((o) => o._id === 'output-rtmp')!.rtmp!.streamKeyEnc = undefined;
    data.sources.find((s) => s._id === 'src-html')!.authHeaderValueEnc = undefined;
    data.intercom = { ...data.intercom!, mode: 'osc', tokenEnc: undefined, whipKeyEnc: undefined };
    const file = buildIoConfigFile(data, IO_SECTIONS, META);
    expect(file.storage!.find((s) => s.ref === data.storage[0]!._id)!.secretSet).toBe(false);
    expect(file.outputs!.find((o) => o.ref === 'output-rtmp')!.secretSet).toBe(false);
    expect(file.sources!.find((s) => s.ref === 'src-html')!.secretSet).toBe(false);
    expect(file.intercom![0]).toMatchObject({ secretSet: false, whipKeySet: false });
  });

  it('leaves out runtime fields', () => {
    expectNoRuntime(buildIoConfigFile(seedData(), IO_SECTIONS, META));
  });

  it('writes a clip source as a clip reference with its storage connection as storageRef', () => {
    const file = buildIoConfigFile(seedData(), IO_SECTIONS, META);
    const clip = file.sources!.find((s) => s.ref === 'src-clip')!;
    expect(clip.address).toBeUndefined();
    expect(clip.clip).toEqual({ type: 's3', bucket: 'clips', key: 'opener.mp4', storageRef: 'stconn-clips' });
    expect(file.recordings![0]!.storageRef).toBe('stconn-rec');
  });

  it('points a gateway-registered source at its gateway and input', () => {
    const file = buildIoConfigFile(seedData(), IO_SECTIONS, META);
    expect(file.sources!.find((s) => s.ref === 'src-gw')).toMatchObject({ gatewayRef: 'gw-venue', gatewayInput: 'in-cam-a' });
    expect(file.gateways).toEqual([{ ref: 'gw-venue', name: 'Venue gateway' }]);
  });

  it('writes only the ticked sections, plus the storage and gateways the exported items point at', () => {
    const file = buildIoConfigFile(seedData(), ['recordings'], META);
    expect(file.sections).toEqual(['recordings']);
    expect(file.recordings!.map((r) => r.ref)).toEqual(['output-rec']);
    expect(file.storage!.map((s) => s.ref)).toEqual(['stconn-rec']);
    expect(file.sources).toBeUndefined();
    expect(file.outputs).toBeUndefined();
    expect(file.gateways).toBeUndefined();
    expect(file.intercom).toBeUndefined();

    const sourcesOnly = buildIoConfigFile(seedData(), ['sources'], META);
    expect(sourcesOnly.gateways!.map((g) => g.ref)).toEqual(['gw-venue']);
    expect(sourcesOnly.storage!.map((s) => s.ref)).toEqual(['stconn-clips']);
    expect(sourcesOnly.recordings).toBeUndefined();
  });

  it('writes an empty intercom section when no connection is stored', () => {
    const data = seedData();
    delete data.intercom;
    expect(buildIoConfigFile(data, ['intercom'], META).intercom).toEqual([]);
  });

  it('keeps a stored clip reference that does not parse as an address (no secret in it)', () => {
    const data = seedData();
    data.sources = [{ ...data.sources.find((s) => s._id === 'src-clip')!, address: 'not-json' }];
    const file = buildIoConfigFile(data, ['sources'], META);
    expect(file.sources![0]).toMatchObject({ address: 'not-json' });
    expect(file.sources![0]!.clip).toBeUndefined();
  });
});

describe('buildProductionConfigFile', () => {
  const build = () => buildProductionConfigFile(seedProduction(), seedData(), META);

  it('keeps values.multiview_layout and never writes the runtime multiview grid (OL-121)', () => {
    const prod = {
      ...seedProduction(),
      values: { ...seedProduction().values, multiview_layout: 'large' },
      multiviewGrid: { layout: 'large' as const, rows: 1, cols: 2, inputs: 2, pips: 0, order: 'inputs-then-pips' as const, tiles: [] },
    };
    const file = buildProductionConfigFile(prod, seedData(), META);
    expect(file.production.values?.['multiview_layout']).toBe('large');
    expect(ProductionConfigFileSchema.parse(file)).toEqual(file);
    const keys = allKeys(file);
    expect(keys.has('multiviewGrid')).toBe(false);
    expect(keys.has('tiles')).toBe(false);
  });

  it('writes the production envelope and validates against the schema', () => {
    const file = build();
    expect(file).toMatchObject({ format: CONFIG_FILE_FORMAT, schemaVersion: CONFIG_SCHEMA_VERSION, kind: 'production' });
    expect(ProductionConfigFileSchema.parse(file)).toEqual(file);
    expect(ConfigFileSchema.parse(JSON.parse(JSON.stringify(file)))).toEqual(file);
  });

  it('holds the production settings with ids turned into refs', () => {
    const { production } = build();
    expect(production.ref).toBe('prod-show');
    expect(production.name).toBe('Evening show');
    expect(production.values).toEqual({ pgm_resolution: '1920x1080', pgm_framerate: '50', clock: 'ntp' });
    expect(production.sources).toEqual([
      { sourceRef: 'src-srt', mixerInput: 'video_in_0', record: 'transcode' },
      { sourceRef: 'src-clip', mixerInput: 'video_in_1', commentatorPreview: true },
      { sourceRef: 'src-gw', mixerInput: 'video_in_2', returnFeed: { synced: 'program-minus' } },
      { builtinSource: 'Whip', mixerInput: 'video_in_3' },
    ]);
    expect(production.graphicAssignments).toEqual([{ graphicRef: 'gfx-score', dskInput: 'dsk_in_0' }]);
    expect(production.graphics).toEqual([{ ref: 'ovl-lower', name: 'Lower third', template: 'lower-third', params: { title: 'Host' } }]);
    expect(production.outputAssignments).toEqual([{ outputRef: 'output-srt' }, { outputRef: 'output-rtmp' }, { outputRef: 'output-rec' }]);
    expect(production.pipConfigs).toEqual(seedProduction().pipConfigs);
    expect(production.audioProcessing).toEqual(seedProduction().audioProcessing);
    expect(production.macros).toEqual([
      {
        ref: 'macro-open', slot: 0, label: 'Open', color: '#3B82F6',
        actions: [
          { type: 'CUT', sourceRef: 'src-srt' },
          { type: 'GRAPHIC_ON', overlayRef: 'ovl-lower' },
          { type: 'TRANSITION', sourceRef: 'src-efp', transitionType: 'mix', durationMs: 500 },
          { type: 'GRAPHIC_OFF' },
          { type: 'CUT', builtinSource: '__test1__' },
          { type: 'DSK_TOGGLE', layer: 0, visible: true },
        ],
      },
    ]);
  });

  it('resolves every source, graphic, output, storage and macro overlay reference to a ref in the file', () => {
    const file = build();
    const { production, dependencies } = file;
    const refs = (items: Array<{ ref: string }>) => new Set(items.map((i) => i.ref));
    const sourceRefs = refs(dependencies.sources);
    const graphicRefs = refs(dependencies.graphics);
    const outputRefs = refs([...dependencies.outputs, ...dependencies.recordings]);
    const storageRefs = refs(dependencies.storage);
    const gatewayRefs = refs(dependencies.gateways);
    const overlayRefs = refs(production.graphics);

    for (const a of production.sources) if (a.sourceRef) expect(sourceRefs.has(a.sourceRef), a.sourceRef).toBe(true);
    for (const g of production.graphicAssignments) expect(graphicRefs.has(g.graphicRef)).toBe(true);
    for (const o of production.outputAssignments) expect(outputRefs.has(o.outputRef)).toBe(true);
    for (const m of production.macros) {
      for (const a of m.actions) {
        if (a.sourceRef) expect(sourceRefs.has(a.sourceRef), a.sourceRef).toBe(true);
        if (a.overlayRef) expect(overlayRefs.has(a.overlayRef)).toBe(true);
      }
    }
    for (const s of dependencies.sources) {
      if (s.clip?.type === 's3' && s.clip.storageRef) expect(storageRefs.has(s.clip.storageRef)).toBe(true);
      if (s.gatewayRef) expect(gatewayRefs.has(s.gatewayRef)).toBe(true);
    }
    for (const o of dependencies.recordings) if (o.storageRef) expect(storageRefs.has(o.storageRef)).toBe(true);
    // Something was actually checked on every axis.
    expect(storageRefs).toEqual(new Set(['stconn-clips', 'stconn-rec']));
    expect(gatewayRefs).toEqual(new Set(['gw-venue']));
  });

  it('copies exactly the I/O the production uses into dependencies', () => {
    const { dependencies } = build();
    // src-efp is used only by a macro; unassigned sources stay out.
    expect(dependencies.sources.map((s) => s.ref).sort()).toEqual(['src-clip', 'src-efp', 'src-gw', 'src-srt']);
    expect(dependencies.graphics.map((g) => g.ref)).toEqual(['gfx-score']);
    expect(dependencies.outputs.map((o) => o.ref).sort()).toEqual(['output-rtmp', 'output-srt']);
    expect(dependencies.recordings.map((o) => o.ref)).toEqual(['output-rec']);
  });

  it('never writes a secret or a runtime field', () => {
    const file = build();
    expectNoSecrets(JSON.stringify(file));
    expectNoRuntime(file);
    expect(file.dependencies.sources.find((s) => s.ref === 'src-srt')!.passphraseSet).toBe(true);
    expect(file.dependencies.outputs.find((o) => o.ref === 'output-rtmp')!.secretSet).toBe(true);
  });

  it('handles a fresh production with nothing assigned', () => {
    const file = buildProductionConfigFile(
      { ...seedProduction(), sources: [], graphicAssignments: undefined, outputAssignments: undefined, pipConfigs: undefined, graphics: [], macros: [], audioProcessing: undefined, values: undefined },
      seedData(),
      META,
    );
    expect(ProductionConfigFileSchema.parse(file)).toEqual(file);
    expect(file.dependencies).toEqual({ sources: [], gateways: [], storage: [], graphics: [], outputs: [], recordings: [] });
  });
});

describe('openLiveVersion', () => {
  it('reads the server version from package.json', () => {
    expect(openLiveVersion()).toMatch(/^\d+\.\d+\.\d+/);
  });
});

describe('ConfigFileSchema', () => {
  it('rejects a file with another format', () => {
    const file = { ...buildIoConfigFile(seedData(), ['graphics'], META), format: 'something-else' };
    expect(ConfigFileSchema.safeParse(file).success).toBe(false);
  });

  describe('production graphicAssignments dskInput (issue #764)', () => {
    const withAssignments = (graphicAssignments: Array<{ graphicRef: string; dskInput: string }>) => {
      const file = JSON.parse(JSON.stringify(buildProductionConfigFile(seedProduction(), seedData(), META)));
      file.production.graphicAssignments = graphicAssignments;
      return ConfigFileSchema.safeParse(file);
    };

    it('accepts every pad the mixer has (dsk_in_0 … dsk_in_3)', () => {
      const result = withAssignments(['dsk_in_0', 'dsk_in_1', 'dsk_in_2', 'dsk_in_3'].map((dskInput) => ({ graphicRef: 'gfx-score', dskInput })));
      expect(result.success).toBe(true);
    });

    it.each(['dsk_in_4', 'dsk_in_01', 'xdsk_in_1', 'dsk_in_0:x'])('rejects a pad the mixer does not have (%s)', (dskInput) => {
      const result = withAssignments([{ graphicRef: 'gfx-score', dskInput }]);
      expect(result.success).toBe(false);
      expect(result.error!.issues[0]!.path).toEqual(['production', 'graphicAssignments', 0, 'dskInput']);
    });

    it('rejects a pad assigned twice and names it', () => {
      const result = withAssignments([
        { graphicRef: 'gfx-score', dskInput: 'dsk_in_1' },
        { graphicRef: 'gfx-gone', dskInput: 'dsk_in_1' },
      ]);
      expect(result.success).toBe(false);
      expect(result.error!.issues).toHaveLength(1);
      expect(result.error!.issues[0]!.path).toEqual(['production', 'graphicAssignments', 1, 'dskInput']);
      expect(result.error!.issues[0]!.message).toContain('dsk_in_1');
    });
  });

  it('rejects an unknown section name', () => {
    const file = { ...buildIoConfigFile(seedData(), ['graphics'], META), sections: ['graphics', 'bogus'] };
    expect(ConfigFileSchema.safeParse(file).success).toBe(false);
  });
});
