/**
 * `RecordingDoc.audioTracks` for input recordings (issue #682, OL-92, spec
 * iso-input-recording.md §3.1): a multi-track input's parts list the file's
 * audio tracks and labels as they were at activation; a single-track input's
 * parts and a leftover of an earlier activation carry no `audioTracks`.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('../db/index.js', () => ({
  getGuestSessionsDb: () => ({ find: vi.fn().mockResolvedValue({ docs: [] }) }),
  getGuestInvitesDb: () => ({ get: vi.fn().mockRejectedValue(new Error('missing')) }),
}));

const { inputRecordingFields } = await import('../lib/input-recording-metadata.js');

const span = { startedAt: '2026-12-15T10:00:00.000Z', endedAt: '2026-12-15T10:10:00.000Z' };

describe('inputRecordingFields — audioTracks (#682)', () => {
  it('copies the activation entry\'s tracks onto the part', async () => {
    const audioTracks = [{ index: 0, label: 'Main' }, { index: 1, label: 'Ref, clean' }];
    const fields = await inputRecordingFields('prod-1', 'video_in_0', {
      sourceId: 'src-a', sourceName: 'Cam A', streamType: 'srt', audioTracks,
    }, span);
    expect(fields).toEqual({
      kind: 'input', mixerInput: 'video_in_0', sourceId: 'src-a', sourceName: 'Cam A', streamType: 'srt', audioTracks,
    });
    // A copy: the doc does not alias the production's activation entry.
    expect(fields.audioTracks).not.toBe(audioTracks);
  });

  it('a single-track input keeps the doc shape it had before', async () => {
    const fields = await inputRecordingFields('prod-1', 'video_in_1', {
      sourceId: 'src-b', sourceName: 'Cam B', streamType: 'srt',
    }, span);
    expect(fields).toEqual({ kind: 'input', mixerInput: 'video_in_1', sourceId: 'src-b', sourceName: 'Cam B', streamType: 'srt' });
  });

  it('a leftover of an earlier activation gets no tracks (they are not known)', async () => {
    const fields = await inputRecordingFields('prod-1', 'video_in_0', undefined, span);
    expect(fields).toEqual({ kind: 'input', mixerInput: 'video_in_0' });
  });
});
