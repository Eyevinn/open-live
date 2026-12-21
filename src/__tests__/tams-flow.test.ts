/**
 * Pure TAMS block helpers (OL-81 ticket 3, issue #647, spec §4.3, §4.5,
 * ADR-015 A8, A12, A14).
 */

import { describe, it, expect } from 'vitest';
import {
  TAMS_TAG,
  buildTamsBlocks,
  parseFramerate,
  selectTamsInputs,
  tamsAudioLabel,
  tamsAudioLabels,
  tamsKeyframeInterval,
  tamsLabel,
  tamsTags,
  type TamsBuildInput,
} from '../lib/tams-flow.js';

describe('tag names (A14)', () => {
  it('have no dot, so a gateway `tag.<name>=` filter works as written', () => {
    expect(Object.values(TAMS_TAG)).toEqual([
      'openlive-production',
      'openlive-role',
      'openlive-source',
      'openlive-input',
      'openlive-segment_ms',
    ]);
    for (const name of Object.values(TAMS_TAG)) expect(name).not.toContain('.');
  });

  it('pgm tags carry no source and no input; iso tags carry both (A12)', () => {
    expect(tamsTags({ productionId: 'prod-1', role: 'pgm', segmentMs: 1000 }))
      .toBe('openlive-production=prod-1, openlive-role=pgm, openlive-segment_ms=1000');
    expect(tamsTags({ productionId: 'prod-1', role: 'iso', sourceId: 'src-9', input: 12, segmentMs: 500 }))
      .toBe('openlive-production=prod-1, openlive-role=iso, openlive-source=src-9, openlive-input=12, openlive-segment_ms=500');
  });

  it('throws on an id that would split differently in Strom (`,` or `=`)', () => {
    expect(() => tamsTags({ productionId: 'prod,1', role: 'pgm', segmentMs: 1000 })).toThrow();
    expect(() => tamsTags({ productionId: 'prod-1', role: 'iso', sourceId: 'a=b', input: 1, segmentMs: 1000 })).toThrow();
  });
});

describe('GOP and label', () => {
  it.each([
    [undefined, 25],
    ['', 25],
    ['25', 25],
    ['30', 30],
    ['30/1', 30],
    ['30000/1001', 30000 / 1001],
    ['nonsense', 25],
    ['0', 25],
  ])('parseFramerate(%s)', (v, fps) => {
    expect(parseFramerate(v)).toBeCloseTo(fps, 6);
  });

  it('keyframe_interval = max(1, round(S × fps / 1000))', () => {
    expect(tamsKeyframeInterval(1000, 30)).toBe(30);
    expect(tamsKeyframeInterval(200, 25)).toBe(5);
    expect(tamsKeyframeInterval(10, 25)).toBe(1);
  });

  it('label keeps commas and is trimmed to 200 chars', () => {
    expect(tamsLabel('Match, day', 'Cam 1')).toBe('Match, day – Cam 1');
    expect(tamsLabel('x'.repeat(300), 'PGM')).toHaveLength(200);
  });
});

describe('selectTamsInputs (OL-82 spec §5.2)', () => {
  const a = (mixerInput: string, sourceId: string) => ({ mixerInput, sourceId });

  it('captures each chosen source on its lowest pad, ordered by numeric stored pad, then caps', () => {
    const res = selectTamsInputs(
      [a('video_in_10', 'src-a'), a('video_in_2', 'src-a'), a('video_in_3', 'src-b'), a('video_in_4', 'src-c'), a('video_in_5', 'src-d')],
      ['src-c', 'src-a', 'src-b'],
      () => true,
      2,
    );
    expect(res.selected.map((s) => s.mixerInput)).toEqual(['video_in_2', 'video_in_3']);
    // A source on two pads is captured once, with no warning (the duplicate-source reason is gone).
    expect(res.warnings).toEqual([
      { type: 'tams-capture-skipped', reason: 'capped', sourceIds: ['src-c'], mixerInputs: ['video_in_4'], message: expect.stringContaining('video_in_4') },
    ]);
  });

  it('the first pad with a post-offset tap captures the source; none with a tap is not-in-flow', () => {
    const res = selectTamsInputs(
      [a('video_in_0', 'src-a'), a('video_in_1', 'src-a'), a('video_in_2', 'src-b'), a('video_in_3', 'src-b')],
      ['src-a', 'src-b'],
      (mi: string) => mi === 'video_in_1',
      4,
    );
    expect(res.selected.map((s) => s.mixerInput)).toEqual(['video_in_1']);
    expect(res.warnings).toEqual([
      expect.objectContaining({ reason: 'not-in-flow', sourceIds: ['src-b'], mixerInputs: ['video_in_2', 'video_in_3'] }),
    ]);
  });

  it('an id on no pad is ignored without a warning; duplicates in the choice count once; 0 = program only', () => {
    expect(selectTamsInputs([a('video_in_0', 'src-a')], ['src-gone', 'src-a', 'src-a'], () => true, 4))
      .toEqual({ selected: [a('video_in_0', 'src-a')], warnings: [] });
    const capped = selectTamsInputs([a('video_in_0', 'src-a')], ['src-a'], () => true, 0);
    expect(capped.selected).toEqual([]);
    expect(capped.warnings).toEqual([expect.objectContaining({ reason: 'capped', sourceIds: ['src-a'] })]);
  });
});

describe('buildTamsBlocks', () => {
  const base: TamsBuildInput = {
    productionId: 'prod-1',
    productionName: 'Show',
    endpointSuffix: 'sfx',
    segmentMs: 1000,
    retentionS: 0,
    videoBitrateKbps: 4000,
    connection: { authMode: 'osc', gatewayUrl: 'https://t-g.eyevinn-tams-gateway.auto.prod.osaas.io', oscServiceId: 'eyevinn-tams-gateway' },
    program: null,
    inputs: [{ mixerInput: 'video_in_1', sourceId: 'src-1', padIndex: 1, name: 'Cam', videoPad: 'off-1:out', audioPad: null }],
    position: { x: 0, y: 0, rowHeight: 100 },
  };

  it('always writes MPEG-TS and encodes program and every input at the given bitrate (OL-93)', () => {
    const parts = buildTamsBlocks({
      ...base,
      videoBitrateKbps: 13_300,
      program: { videoPad: 'mix:pgm_out', audioPad: null },
    });
    const outs = parts.blocks.filter((b) => b['block_definition_id'] === 'builtin.tams_output');
    expect(outs).toHaveLength(2);
    for (const o of outs) expect((o['properties'] as Record<string, unknown>)['container']).toBe('mpegts');
    const vencs = parts.blocks.filter((b) => b['block_definition_id'] === 'builtin.videoenc');
    expect(vencs.map((v) => v['id'])).toEqual(['b-tams-pgm-venc-sfx', 'b-tams-venc-1-sfx']);
    for (const v of vencs) expect((v['properties'] as Record<string, unknown>)['bitrate']).toBe(13_300);
  });

  it('flowIds lists every id built for each flow, index-aligned with flows (issue #703)', () => {
    const parts = buildTamsBlocks({
      ...base,
      program: { videoPad: 'mix:pgm_out', audioPad: 'amix:main_out' },
      inputs: [
        { ...base.inputs[0]!, audioPad: 'aoff-1:out', audioTracks: [{ pad: 'aoff-1:out', stream: 0 }, { pad: 'aoff-1-t1:out', stream: 1 }] },
        { mixerInput: 'video_in_2', sourceId: 'src-2', padIndex: 2, name: 'Cam 2', videoPad: 'off-2:out', audioPad: null },
      ],
    });
    expect(parts.flowIds).toHaveLength(parts.flows.length);
    expect(parts.flowIds[0]).toEqual(['e-tams-pgm-vq-sfx', 'b-tams-pgm-venc-sfx', 'e-tams-pgm-aq-sfx', 'b-tams-pgm-aenc-sfx', 'b-tams-pgm-sfx']);
    expect(parts.flowIds[1]).toEqual(['e-tams-vq-1-sfx', 'b-tams-venc-1-sfx', 'e-tams-aq-1-sfx', 'b-tams-aenc-1-sfx', 'e-tams-aq-1-t1-sfx', 'b-tams-aenc-1-t1-sfx', 'b-tams-1-sfx']);
    expect(parts.flowIds[2]).toEqual(['e-tams-vq-2-sfx', 'b-tams-venc-2-sfx', 'b-tams-2-sfx']);
    // Every block and element built is in exactly one flow's list.
    const built = [...parts.blocks, ...parts.elements].map((x) => x['id']).sort();
    expect(parts.flowIds.flat().sort()).toEqual(built);
    parts.flows.forEach((f, i) => expect(parts.flowIds[i]).toContain(f.blockId));
  });

  it('an input without audio writes video only (A8): no audio queue, encoder or label', () => {
    const parts = buildTamsBlocks(base);
    const out = parts.blocks.find((b) => b['id'] === 'b-tams-1-sfx')!;
    expect(out['properties']).toMatchObject({ num_video_tracks: 1, num_audio_tracks: 0 });
    expect(out['properties']).not.toHaveProperty('audio_labels');
    expect(parts.blocks.some((b) => b['block_definition_id'] === 'builtin.audioenc')).toBe(false);
    expect(parts.elements.map((e) => e['id'])).toEqual(['e-tams-vq-1-sfx']);
  });

  it('osc never writes api_token; static writes it only when a token is set', () => {
    expect(JSON.stringify(buildTamsBlocks(base))).not.toContain('api_token');
    const noToken = buildTamsBlocks({ ...base, connection: { authMode: 'static', gatewayUrl: 'https://tams.example.com' } });
    expect(JSON.stringify(noToken)).not.toContain('api_token');
    expect(JSON.stringify(noToken)).not.toContain('osc_service_id');
    const withToken = buildTamsBlocks({ ...base, connection: { authMode: 'static', gatewayUrl: 'https://tams.example.com', apiToken: 'tok-1234' } });
    const out = withToken.blocks.find((b) => b['block_definition_id'] === 'builtin.tams_output')!;
    expect((out['properties'] as Record<string, unknown>)['api_token']).toBe('tok-1234');
  });

  it('a multi-track input gets one queue + AAC encoder per track and its labels without commas (#682)', () => {
    const parts = buildTamsBlocks({
      ...base,
      inputs: [{
        ...base.inputs[0]!,
        audioPad: 'aoff-1:out',
        audioTracks: [
          { pad: 'aoff-1:out', stream: 0, label: 'Main' },
          { pad: 'aoff-1-t1:out', stream: 1, label: 'Ref, clean' },
        ],
      }],
    });
    const out = parts.blocks.find((b) => b['id'] === 'b-tams-1-sfx')!;
    expect(out['properties']).toMatchObject({ num_video_tracks: 1, num_audio_tracks: 2, audio_labels: 'Main,Ref clean' });
    expect(parts.blocks.filter((b) => b['block_definition_id'] === 'builtin.audioenc').map((b) => [b['id'], b['name']])).toEqual([
      ['b-tams-aenc-1-sfx', 'TAMS video_in_1 audio'],
      ['b-tams-aenc-1-t1-sfx', 'TAMS video_in_1 audio 2'],
    ]);
    expect(parts.links).toEqual(expect.arrayContaining([
      { from: 'aoff-1:out', to: 'e-tams-aq-1-sfx:sink' },
      { from: 'e-tams-aq-1-sfx:src', to: 'b-tams-aenc-1-sfx:audio_in' },
      { from: 'b-tams-aenc-1-sfx:encoded_out', to: 'b-tams-1-sfx:audio_in_0' },
      { from: 'aoff-1-t1:out', to: 'e-tams-aq-1-t1-sfx:sink' },
      { from: 'e-tams-aq-1-t1-sfx:src', to: 'b-tams-aenc-1-t1-sfx:audio_in' },
      { from: 'b-tams-aenc-1-t1-sfx:encoded_out', to: 'b-tams-1-sfx:audio_in_1' },
    ]));
    expect(parts.elements.map((e) => e['id'])).toEqual(['e-tams-vq-1-sfx', 'e-tams-aq-1-sfx', 'e-tams-aq-1-t1-sfx']);
  });

  it('a multi-track input with duplicate or reserved labels gets unique, non-reserved audio_labels (#682)', () => {
    const parts = buildTamsBlocks({
      ...base,
      inputs: [{
        ...base.inputs[0]!,
        audioPad: 'aoff-1:out',
        audioTracks: [
          { pad: 'aoff-1:out', stream: 0, label: 'Commentary' },
          { pad: 'aoff-1-t1:out', stream: 1, label: 'Commentary' },
          { pad: 'aoff-1-t2:out', stream: 2, label: 'video' },
        ],
      }],
    });
    const out = parts.blocks.find((b) => b['id'] === 'b-tams-1-sfx')!;
    expect(out['properties']).toMatchObject({ num_audio_tracks: 3, audio_labels: 'Commentary,Commentary (2),A3' });
  });

  it('an input with one audio track builds exactly as before, with or without a one-entry track list (#682)', () => {
    const single = { ...base, inputs: [{ ...base.inputs[0]!, audioPad: 'aoff-1:out' }] };
    const before = buildTamsBlocks(single);
    const out = before.blocks.find((b) => b['id'] === 'b-tams-1-sfx')!;
    expect(out['properties']).toMatchObject({ num_audio_tracks: 1, audio_labels: 'SRC' });
    expect(before.links).toContainEqual({ from: 'b-tams-aenc-1-sfx:encoded_out', to: 'b-tams-1-sfx:audio_in_0' });
    const withList = buildTamsBlocks({
      ...single,
      inputs: [{ ...single.inputs[0]!, audioTracks: [{ pad: 'aoff-1:out', stream: 0, label: 'Commentary, EN' }] }],
    });
    expect(withList).toEqual(before);
  });

  it('program without an audio mixer writes video only', () => {
    const parts = buildTamsBlocks({ ...base, inputs: [], program: { videoPad: 'vm:pgm_out', audioPad: null } });
    const out = parts.blocks.find((b) => b['id'] === 'b-tams-pgm-sfx')!;
    expect(out['properties']).toMatchObject({ num_audio_tracks: 0, tams_key: 'prod-1/pgm' });
    expect(parts.flows).toEqual([{ role: 'pgm', sourceId: null, mixerInput: null, tamsKey: 'prod-1/pgm', label: 'Show – PGM', blockId: 'b-tams-pgm-sfx' }]);
  });
});

describe('tamsAudioLabel (#682)', () => {
  it('removes every comma (audio_labels splits on them) and trims', () => {
    expect(tamsAudioLabel('Ref, clean', 0)).toBe('Ref clean');
    expect(tamsAudioLabel(' a,b,c ', 0)).toBe('abc');
    expect(tamsAudioLabel('Commentary', 0)).toBe('Commentary');
  });

  it('removes C0/C1 control characters before trimming, as Strom (Rust str::trim) strips U+0085', () => {
    expect(tamsAudioLabel('Main\u0085', 0)).toBe('Main');
    expect(tamsAudioLabel('\u0000Ref\u001f \u007fclean\u009f', 0)).toBe('Ref clean');
    expect(tamsAudioLabel('\u0085\t\u0085', 4)).toBe('A5');
  });

  it('falls back to A<stream + 1> when there is no label or nothing is left', () => {
    expect(tamsAudioLabel(',, ,', 2)).toBe('A3');
    expect(tamsAudioLabel('', 1)).toBe('A2');
    expect(tamsAudioLabel(undefined, 9)).toBe('A10');
  });
});

describe('tamsAudioLabels: unique, non-reserved audio_labels entries (#682)', () => {
  it('keeps distinct labels as they are, empty ones as A<stream + 1>', () => {
    expect(tamsAudioLabels([{ stream: 0, label: 'Main' }, { stream: 2 }, { stream: 3, label: 'Ref, clean' }]))
      .toEqual(['Main', 'A3', 'Ref clean']);
  });

  it('suffixes a duplicate label', () => {
    expect(tamsAudioLabels([
      { stream: 0, label: 'Commentary' },
      { stream: 1, label: 'Commentary' },
      { stream: 2, label: 'commentary' },
    ])).toEqual(['Commentary', 'Commentary (2)', 'commentary (3)']);
  });

  it('suffixes labels that only collide once commas are stripped', () => {
    expect(tamsAudioLabels([{ stream: 0, label: 'A,B' }, { stream: 1, label: 'AB' }])).toEqual(['AB', 'AB (2)']);
  });

  it('suffixes an empty-label fallback that collides with an explicit label', () => {
    expect(tamsAudioLabels([{ stream: 0, label: 'A2' }, { stream: 1, label: '' }])).toEqual(['A2', 'A2 (2)']);
    expect(tamsAudioLabels([{ stream: 1 }, { stream: 3, label: 'A2' }])).toEqual(['A2', 'A2 (2)']);
  });

  it('rewrites the labels Strom reserves (video, audio-<digits>) to A<stream + 1>', () => {
    expect(tamsAudioLabels([
      { stream: 0, label: 'video' },
      { stream: 1, label: 'audio-3' },
      { stream: 2, label: ' Video ' },
      { stream: 3, label: 'audio-x' },
    ])).toEqual(['A1', 'A2', 'A3', 'audio-x']);
    expect(tamsAudioLabels([{ stream: 0, label: 'A2' }, { stream: 1, label: 'video' }])).toEqual(['A2', 'A2 (2)']);
  });

  it('checks reserved and duplicate labels after removing control characters (U+0085, which Strom trims)', () => {
    expect(tamsAudioLabels([{ stream: 0, label: 'video\u0085' }, { stream: 1, label: 'Main' }])).toEqual(['A1', 'Main']);
    expect(tamsAudioLabels([{ stream: 0, label: 'Commentary' }, { stream: 1, label: 'Commentary\u0085' }]))
      .toEqual(['Commentary', 'Commentary (2)']);
  });

  it('every built audio_labels list is accepted by Strom: unique and non-reserved', () => {
    const labels = tamsAudioLabels([
      { stream: 0, label: 'A,B' }, { stream: 1, label: 'AB' }, { stream: 2, label: '' },
      { stream: 3, label: 'A3' }, { stream: 4, label: 'video' }, { stream: 5, label: 'audio-1' },
    ]);
    expect(new Set(labels.map((l) => l.toLowerCase())).size).toBe(labels.length);
    for (const l of labels) {
      expect(l).not.toMatch(/,/);
      expect(l).not.toMatch(/^(video|audio-\d+)$/i);
    }
  });
});
