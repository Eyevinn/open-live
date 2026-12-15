/**
 * Multi-track audio channel numbering and stable channel keys (issue #681,
 * spec docs/specs/audio-stream-selection.md §9.3-§9.4).
 */
import { describe, it, expect, vi } from 'vitest';

const sourcesGet = vi.hoisted(() => vi.fn());
vi.mock('../db/index.js', () => ({ getSourcesDb: () => ({ get: sourcesGet }) }));

import {
  assignAudioChannels,
  audioChannelLayoutPatch,
  audioTracksError,
  loadAudioChannels,
  remapChannelSettings,
  sourceAudioTracks,
  type AudioTrackSource,
} from '../lib/audio-channels.js';
import type { ProductionSourceAssignment } from '../db/types.js';

const A = (sourceId: string, mixerInput: string): ProductionSourceAssignment => ({ sourceId, mixerInput });

describe('sourceAudioTracks', () => {
  it('resolves audioTracks ?? [audioStreamIndex ?? 0], tracks only for srt/efp', () => {
    expect(sourceAudioTracks({ streamType: 'srt' })).toEqual({ explicit: false, tracks: [{ track: 0 }] });
    expect(sourceAudioTracks({ streamType: 'srt', audioStreamIndex: 2 })).toEqual({ explicit: false, tracks: [{ track: 2 }] });
    expect(sourceAudioTracks({ streamType: 'srt', audioTracks: [0, 2], audioTrackLabels: [' ', 'Eng'] }))
      .toEqual({ explicit: true, tracks: [{ track: 0 }, { track: 2, label: 'Eng' }] });
    expect(sourceAudioTracks({ streamType: 'whip', audioTracks: [0, 1] })).toEqual({ explicit: false, tracks: [{ track: 0 }] });
  });
});

describe('assignAudioChannels with audioTracks', () => {
  it('gives each track its own consecutive channel in track order, then moves later inputs up', () => {
    const src: Record<string, AudioTrackSource> = {
      cam1: { streamType: 'srt', audioTracks: [2, 0], audioTrackLabels: ['Commentary', ''] },
      cam2: { streamType: 'srt' },
    };
    const channels = assignAudioChannels([A('cam2', 'video_in_2'), A('cam1', 'video_in_1')], (id) => src[id]);
    expect(channels.map((c) => [c.channel, c.assignment.mixerInput, c.track, c.trackPosition, c.trackLabel])).toEqual([
      [0, 'video_in_1', 2, 0, 'Commentary'],
      [1, 'video_in_1', 0, 1, 'A1'],
      [2, 'video_in_2', 0, 0, undefined],
    ]);
  });
});

describe('stable channel keys (audioChannelLayout)', () => {
  const assignments = [A('cam1', 'video_in_1'), A('cam2', 'video_in_2')];
  const before: Record<string, AudioTrackSource> = { cam1: { streamType: 'srt' }, cam2: { streamType: 'srt' } };
  const after: Record<string, AudioTrackSource> = { cam1: { streamType: 'srt', audioTracks: [0, 1] }, cam2: { streamType: 'srt' } };

  it('adding a track to the first source keeps every setting of the second source on its channel', () => {
    const doc = {
      audioChannelLayout: assignAudioChannels(assignments, (id) => before[id]).map((c) => `${c.assignment.mixerInput}:${c.track}`),
      values: { aux1_pre: true, ch1_aux1_pre: false, ch2_aux1_pre: true, ch2_aux2_pre: false, pgm_resolution: '1920x1080' },
      audioProcessing: { ch1: { gain: { gain: 3 } }, ch2: { gain: { gain: -6 }, hpf: { enabled: true } }, main: { limiter: { enabled: true } } },
    };
    expect(doc.audioChannelLayout).toEqual(['video_in_1:0', 'video_in_2:0']);
    const patch = audioChannelLayoutPatch(doc as never, assignAudioChannels(assignments, (id) => after[id]));
    expect(patch).toEqual({
      audioChannelLayout: ['video_in_1:0', 'video_in_1:1', 'video_in_2:0'],
      values: { aux1_pre: true, ch1_aux1_pre: false, ch3_aux1_pre: true, ch3_aux2_pre: false, pgm_resolution: '1920x1080' },
      audioProcessing: { ch1: { gain: { gain: 3 } }, ch3: { gain: { gain: -6 }, hpf: { enabled: true } }, main: { limiter: { enabled: true } } },
    });
  });

  it('with no stored layout only records the layout (settings unchanged after upgrade)', () => {
    const doc = { values: { ch2_aux1_pre: true }, audioProcessing: { ch2: { gain: { gain: 1 } } } };
    expect(audioChannelLayoutPatch(doc as never, assignAudioChannels(assignments, (id) => after[id])))
      .toEqual({ audioChannelLayout: ['video_in_1:0', 'video_in_1:1', 'video_in_2:0'] });
  });

  it('returns null when the layout is unchanged', () => {
    const channels = assignAudioChannels(assignments, (id) => before[id]);
    expect(audioChannelLayoutPatch({ audioChannelLayout: ['video_in_1:0', 'video_in_2:0'] }, channels)).toBeNull();
  });

  it('drops the settings of a removed channel and never collides', () => {
    const r = remapChannelSettings(
      ['video_in_1:0', 'video_in_1:1', 'video_in_2:0'],
      ['video_in_1:0', 'video_in_2:0'],
      { ch1_aux1_pre: false, ch2_aux1_pre: true, ch3_aux1_pre: false, ch9_aux1_pre: true },
      { ch2: { gain: { gain: 9 } }, ch3: { gain: { gain: -3 } } },
    );
    expect(r.values).toEqual({ ch1_aux1_pre: false, ch2_aux1_pre: false });
    expect(r.audioProcessing).toEqual({ ch2: { gain: { gain: -3 } } });
  });
});

describe('audioTracksError', () => {
  it('accepts a valid srt track list with labels', () => {
    expect(audioTracksError('srt', [0, 2], ['Prog', 'Commentary'])).toBeNull();
    expect(audioTracksError('efp', [1], undefined)).toBeNull();
    expect(audioTracksError('srt', undefined, undefined)).toBeNull();
  });

  it('rejects non-srt types, efp multi-track, duplicates, too many tracks and label mismatches', () => {
    for (const t of ['whip', 'html', 'clip', 'test1'] as const) expect(audioTracksError(t, [0, 1], undefined)).toMatch(/only valid/);
    expect(audioTracksError('efp', [0, 1], undefined)).toMatch(/EFP/);
    expect(audioTracksError('srt', [1, 1], undefined)).toMatch(/twice/);
    expect(audioTracksError('srt', [0, 1, 2, 3, 4, 5, 6, 7, 8], undefined)).toMatch(/at most 8/);
    expect(audioTracksError('srt', [], undefined)).toMatch(/at least one/);
    expect(audioTracksError('srt', [0, 1], ['only one'])).toMatch(/one entry per/);
    expect(audioTracksError('srt', undefined, ['x'])).toMatch(/requires audioTracks/);
  });
});

describe('loadAudioChannels lookup failures (#681 review W1)', () => {
  const assignments = [A('cam1', 'video_in_1'), A('cam2', 'video_in_2')];
  const fail = (statusCode: number) => async (id: string) => {
    if (id === 'cam1') throw Object.assign(new Error('x'), { statusCode });
    return { streamType: 'srt', name: id };
  };

  it('skips a missing (404) source in both modes', async () => {
    sourcesGet.mockImplementation(fail(404));
    expect((await loadAudioChannels(assignments)).map((c) => c.assignment.sourceId)).toEqual(['cam2']);
    expect((await loadAudioChannels(assignments, { strict: true })).map((c) => c.assignment.sourceId)).toEqual(['cam2']);
  });

  it('rethrows any other lookup failure in strict mode, and skips it otherwise', async () => {
    sourcesGet.mockImplementation(fail(503));
    await expect(loadAudioChannels(assignments, { strict: true })).rejects.toThrow('x');
    expect((await loadAudioChannels(assignments)).map((c) => c.assignment.sourceId)).toEqual(['cam2']);
  });
});
