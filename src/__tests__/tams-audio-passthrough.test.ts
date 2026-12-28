/**
 * OL-105 (issue #732, spec `docs/specs/ol-105-tams-audio-passthrough.md`,
 * ADR-015 A20): record camera sound to TAMS as it arrives. The pure parts:
 * the Strom capability check (§4.1), the passthrough rows of
 * `buildTamsBlocks` (§5.1, §5.2), the name-based re-resolution of the TAMS
 * offset blocks (§6, §11.1.11) and `TAMS_AUDIO_PASSTHROUGH` (§7.1, §11.1.12).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { buildTamsBlocks, type TamsBuildInput } from '../lib/tams-flow.js';
import { stromPassesTamsAudio } from '../lib/tams-capture.js';
import { resolveOffsetBlockIdsByName } from '../lib/offset-block-names.js';
import type { BlockDefinition } from '../lib/strom.js';

const srtDef = (...names: string[]) =>
  ({ id: 'builtin.mpegtssrt_input', exposed_properties: names.map((name) => ({ name })) }) as unknown as BlockDefinition;

describe('stromPassesTamsAudio (spec §4.1)', () => {
  it('needs both encoded_audio_outputs and encoded_audio_codec on builtin.mpegtssrt_input', () => {
    expect(stromPassesTamsAudio([srtDef('srt_uri', 'encoded_audio_outputs', 'encoded_audio_codec')])).toBe(true);
    // Strom e96fdbc4 (#1956 only): no AAC guarantee, keep encoding.
    expect(stromPassesTamsAudio([srtDef('srt_uri', 'encoded_audio_outputs')])).toBe(false);
    expect(stromPassesTamsAudio([srtDef('srt_uri', 'encoded_audio_codec')])).toBe(false);
    expect(stromPassesTamsAudio([srtDef('srt_uri', 'map_audio_by_pid')])).toBe(false);
  });

  it('the properties on another block do not count; an unreadable list answers false', () => {
    const other = { id: 'builtin.efpsrt_input', exposed_properties: [{ name: 'encoded_audio_outputs' }, { name: 'encoded_audio_codec' }] } as unknown as BlockDefinition;
    expect(stromPassesTamsAudio([other])).toBe(false);
    expect(stromPassesTamsAudio([])).toBe(false);
    expect(stromPassesTamsAudio(null)).toBe(false);
  });
});

describe('buildTamsBlocks with encodedAudio (spec §5.2)', () => {
  const base: TamsBuildInput = {
    productionId: 'prod-1',
    productionName: 'Show',
    endpointSuffix: 'ab12',
    segmentMs: 1000,
    retentionS: 0,
    videoBitrateKbps: 4000,
    connection: { authMode: 'osc', gatewayUrl: 'https://t-g.eyevinn-tams-gateway.auto.prod.osaas.io', oscServiceId: 'eyevinn-tams-gateway' },
    program: null,
    inputs: [],
    position: { x: 0, y: 0, rowHeight: 100 },
  };
  const fourTracks = {
    mixerInput: 'video_in_2', sourceId: 'src-2', padIndex: 2, name: 'Cam 2', videoPad: 'off-2:out',
    audioPad: 'aoff-2:out',
    audioTracks: [
      { pad: 'aoff-2:out', stream: 0, label: 'Main' },
      { pad: 'aoff-2-t1:out', stream: 2, label: 'Ref' },
      { pad: 'aoff-2-t2:out', stream: 3, label: 'FX, wide' },
      { pad: 'aoff-2-t3:out', stream: 5 },
    ],
  };

  it('four tracks: one TAMS offset + leaky queue per track from audio_enc_out_<k>, no audio encoder (§11.1.2)', () => {
    const encoded = buildTamsBlocks({
      ...base,
      inputs: [{ ...fourTracks, encodedAudio: { blockId: 'b-input-2-ab12', streams: [0, 2, 3, 5] } }],
    });
    const today = buildTamsBlocks({ ...base, inputs: [fourTracks] });

    expect(encoded.blocks.some((b) => b['block_definition_id'] === 'builtin.audioenc')).toBe(false);
    const offsets = encoded.blocks.filter((b) => b['block_definition_id'] === 'builtin.time_offset');
    expect(offsets.map((b) => [b['id'], b['name'], b['properties']])).toEqual([
      ['b-tams-aoff-2-ab12', 'TAMS Offset A2', { offset_ms: 0.0 }],
      ['b-tams-aoff-2-t1-ab12', 'TAMS Offset A2.1', { offset_ms: 0.0 }],
      ['b-tams-aoff-2-t2-ab12', 'TAMS Offset A2.2', { offset_ms: 0.0 }],
      ['b-tams-aoff-2-t3-ab12', 'TAMS Offset A2.3', { offset_ms: 0.0 }],
    ]);
    // Offset before the queue; queue ids kept from the encoded path.
    const audioLinks = encoded.links.filter((l) => !l.from.includes('venc') && !l.to.includes('vq') && !l.from.includes('vq'));
    expect(audioLinks).toEqual([
      { from: 'b-input-2-ab12:audio_enc_out_0', to: 'b-tams-aoff-2-ab12:in' },
      { from: 'b-tams-aoff-2-ab12:out', to: 'e-tams-aq-2-ab12:sink' },
      { from: 'e-tams-aq-2-ab12:src', to: 'b-tams-2-ab12:audio_in_0' },
      { from: 'b-input-2-ab12:audio_enc_out_2', to: 'b-tams-aoff-2-t1-ab12:in' },
      { from: 'b-tams-aoff-2-t1-ab12:out', to: 'e-tams-aq-2-t1-ab12:sink' },
      { from: 'e-tams-aq-2-t1-ab12:src', to: 'b-tams-2-ab12:audio_in_1' },
      { from: 'b-input-2-ab12:audio_enc_out_3', to: 'b-tams-aoff-2-t2-ab12:in' },
      { from: 'b-tams-aoff-2-t2-ab12:out', to: 'e-tams-aq-2-t2-ab12:sink' },
      { from: 'e-tams-aq-2-t2-ab12:src', to: 'b-tams-2-ab12:audio_in_2' },
      { from: 'b-input-2-ab12:audio_enc_out_5', to: 'b-tams-aoff-2-t3-ab12:in' },
      { from: 'b-tams-aoff-2-t3-ab12:out', to: 'e-tams-aq-2-t3-ab12:sink' },
      { from: 'e-tams-aq-2-t3-ab12:src', to: 'b-tams-2-ab12:audio_in_3' },
    ]);
    // Nothing reads the post-offset decoded pads any more.
    expect(encoded.links.some((l) => l.from.startsWith('aoff-2'))).toBe(false);
    // Same queues (leaky, as today) and the same TAMS Output as today.
    expect(encoded.elements).toEqual(today.elements);
    const out = (p: typeof encoded) => p.blocks.find((b) => b['block_definition_id'] === 'builtin.tams_output');
    expect(out(encoded)).toEqual(out(today));
    expect(out(encoded)!['properties']).toMatchObject({ num_audio_tracks: 4, audio_labels: 'Main,Ref,FX wide,A6' });
    // Input properties travel with the parts (D4); offsets by mixerInput, track order (D2).
    expect(encoded.inputProperties).toEqual({ 'b-input-2-ab12': { encoded_audio_outputs: true, encoded_audio_codec: 'aac' } });
    expect(encoded.audioOffsetBlockIds).toEqual({
      video_in_2: ['b-tams-aoff-2-ab12', 'b-tams-aoff-2-t1-ab12', 'b-tams-aoff-2-t2-ab12', 'b-tams-aoff-2-t3-ab12'],
    });
    expect(today.inputProperties).toEqual({});
    expect(today.audioOffsetBlockIds).toEqual({});
  });

  it('flowIds lists the offset and queue ids and the output, no aenc (§11.1.9, ADR-016)', () => {
    const parts = buildTamsBlocks({
      ...base,
      inputs: [{ ...fourTracks, audioTracks: fourTracks.audioTracks.slice(0, 2), encodedAudio: { blockId: 'b-input-2-ab12', streams: [0, 2] } }],
    });
    expect(parts.flowIds).toEqual([[
      'e-tams-vq-2-ab12', 'b-tams-venc-2-ab12',
      'b-tams-aoff-2-ab12', 'e-tams-aq-2-ab12',
      'b-tams-aoff-2-t1-ab12', 'e-tams-aq-2-t1-ab12',
      'b-tams-2-ab12',
    ]]);
    expect(parts.flowIds.flat().some((id) => id.includes('aenc'))).toBe(false);
  });

  it('a clamped track (k = 0) links audio_enc_out_0 (§11.1.3)', () => {
    const parts = buildTamsBlocks({
      ...base,
      inputs: [{ ...fourTracks, audioTracks: fourTracks.audioTracks.slice(0, 2), encodedAudio: { blockId: 'b-input-2-ab12', streams: [0, 0] } }],
    });
    expect(parts.links).toEqual(expect.arrayContaining([
      { from: 'b-input-2-ab12:audio_enc_out_0', to: 'b-tams-aoff-2-ab12:in' },
      { from: 'b-input-2-ab12:audio_enc_out_0', to: 'b-tams-aoff-2-t1-ab12:in' },
    ]));
  });

  it('single track: one offset block, audio_labels SRC (§11.1.4)', () => {
    const parts = buildTamsBlocks({
      ...base,
      inputs: [{
        mixerInput: 'video_in_1', sourceId: 'src-1', padIndex: 1, name: 'Cam', videoPad: 'off-1:out', audioPad: 'aoff-1:out',
        encodedAudio: { blockId: 'b-input-1-ab12', streams: [0] },
      }],
    });
    expect(parts.blocks.filter((b) => b['block_definition_id'] === 'builtin.time_offset').map((b) => b['name'])).toEqual(['TAMS Offset A1']);
    expect(parts.blocks.find((b) => b['id'] === 'b-tams-1-ab12')!['properties']).toMatchObject({ num_audio_tracks: 1, audio_labels: 'SRC' });
    expect(parts.links).toEqual(expect.arrayContaining([
      { from: 'b-input-1-ab12:audio_enc_out_0', to: 'b-tams-aoff-1-ab12:in' },
      { from: 'e-tams-aq-1-ab12:src', to: 'b-tams-1-ab12:audio_in_0' },
    ]));
    expect(parts.audioOffsetBlockIds).toEqual({ video_in_1: ['b-tams-aoff-1-ab12'] });
  });

  it('an input without an audio branch is built as today, with no input properties (§11.1.6, A8)', () => {
    const noAudio = { mixerInput: 'video_in_1', sourceId: 'src-1', padIndex: 1, name: 'Cam', videoPad: 'off-1:out', audioPad: null };
    const parts = buildTamsBlocks({ ...base, inputs: [{ ...noAudio, encodedAudio: { blockId: 'b-input-1-ab12', streams: [0] } }] });
    expect(parts).toEqual(buildTamsBlocks({ ...base, inputs: [noAudio] }));
    expect(parts.blocks.find((b) => b['id'] === 'b-tams-1-ab12')!['properties']).toMatchObject({ num_audio_tracks: 0 });
    expect(parts.inputProperties).toEqual({});
  });

  it('program is never a passthrough flow (§3 D3)', () => {
    const parts = buildTamsBlocks({ ...base, program: { videoPad: 'vm:pgm_out', audioPad: 'mix:main_out' } });
    expect(parts.blocks.some((b) => b['block_definition_id'] === 'builtin.audioenc')).toBe(true);
    expect(parts.inputProperties).toEqual({});
  });
});

describe('resolveOffsetBlockIdsByName (spec §6, §11.1.11)', () => {
  const off = (id: string, name: string) => ({ id, name, block_definition_id: 'builtin.time_offset' });

  it('TAMS Offset A3, A3.2, A3.1 → video_in_3 in track order; Offset A3 stays the source audio offset', () => {
    const r = resolveOffsetBlockIdsByName([
      off('srv-v3', 'Offset V3'),
      off('srv-a3', 'Offset A3'),
      off('srv-a3-1', 'Offset A3.1'),
      off('srv-t0', 'TAMS Offset A3'),
      off('srv-t2', 'TAMS Offset A3.2'),
      off('srv-t1', 'TAMS Offset A3.1'),
      { id: 'srv-x', name: 'TAMS Offset A3.3', block_definition_id: 'builtin.videoenc' },
    ]);
    expect(r.audioTams).toEqual({ video_in_3: ['srv-t0', 'srv-t1', 'srv-t2'] });
    expect(r.audio).toEqual({ video_in_3: 'srv-a3' });
    expect(r.audioTracks).toEqual({ video_in_3: ['srv-a3-1'] });
    expect(r.video).toEqual({ video_in_3: 'srv-v3' });
  });

  it('a flow with no TAMS offsets resolves an empty map; names with a prefix or suffix do not match', () => {
    const r = resolveOffsetBlockIdsByName([off('a', 'Offset A1'), off('b', 'XTAMS Offset A1'), off('c', 'TAMS Offset A1 '), { id: null, name: 'TAMS Offset A1', block_definition_id: 'builtin.time_offset' }]);
    expect(r.audioTams).toEqual({});
    expect(r.audio).toEqual({ video_in_1: 'a' });
  });
});

describe('TAMS_AUDIO_PASSTHROUGH (spec §7.1, §11.1.12)', () => {
  async function loadConfig() {
    vi.resetModules();
    return (await import('../config.js')).config;
  }
  beforeEach(() => {
    process.env['COUCHDB_URL'] = 'http://localhost:5984/db';
    delete process.env['TAMS_AUDIO_PASSTHROUGH'];
  });
  afterEach(() => {
    delete process.env['TAMS_AUDIO_PASSTHROUGH'];
  });

  it('unset or empty → auto; off → off; case and spaces ignored', async () => {
    expect((await loadConfig()).tamsAudioPassthrough).toBe('auto');
    process.env['TAMS_AUDIO_PASSTHROUGH'] = '';
    expect((await loadConfig()).tamsAudioPassthrough).toBe('auto');
    process.env['TAMS_AUDIO_PASSTHROUGH'] = 'off';
    expect((await loadConfig()).tamsAudioPassthrough).toBe('off');
    process.env['TAMS_AUDIO_PASSTHROUGH'] = ' OFF ';
    expect((await loadConfig()).tamsAudioPassthrough).toBe('off');
    process.env['TAMS_AUDIO_PASSTHROUGH'] = 'auto';
    expect((await loadConfig()).tamsAudioPassthrough).toBe('auto');
  });

  it('any other value fails startup with a FatalStartupError naming the variable', async () => {
    process.env['TAMS_AUDIO_PASSTHROUGH'] = 'xyz';
    const err = await loadConfig().then(() => undefined, (e: unknown) => e);
    expect((err as Error | undefined)?.name).toBe('FatalStartupError');
    expect((err as Error).message).toContain('TAMS_AUDIO_PASSTHROUGH');
  });
});
