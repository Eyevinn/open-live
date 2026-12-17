/**
 * Runtime "stream not present" check for audio-stream selection (issue #591,
 * spec docs/specs/audio-stream-selection.md §5.4 / §9.5, ADR-010 Decision 4).
 *
 * An SRT input built with `map_audio_by_pid` links `audio_out_<k>` for each
 * selected track k. Whether the feed really carries a k-th audio stream is only
 * known once the caller connects: Strom then sends `MpegTsSrtAudioMap`
 * (strom#1397), whose `outputs[k].fallback` is true when `audio_out_<k>` has no
 * stream of its own and carries the first stream instead. Each such track is
 * reported as an `audio-stream-not-applied` warning with reason
 * `stream-not-present`, one per track.
 */
import type { ActivationWarning } from '../db/types.js';

/** One applied track (k > 0) of an input built with `map_audio_by_pid`. */
export interface AudioMapTrack {
  /** 0-based audio stream index k: the track is linked from `audio_out_<k>`. */
  index: number;
  /** Operator label (`audioTrackLabels` entry), when set. */
  label?: string;
}

/**
 * An SRT input the activation built with `map_audio_by_pid`, and the tracks
 * whose presence `MpegTsSrtAudioMap` can confirm or deny.
 */
export interface AudioMapInput {
  /** The `builtin.mpegtssrt_input` block id in the flow (`block_id` on the event). */
  blockId: string;
  sourceId: string;
  /** Stored assignment key (e.g. 'video_in_3'). */
  mixerInput: string;
  /** Input label used in warning text, e.g. `Camera 1 (SRT)`. */
  label: string;
  /** Applied tracks with k > 0, in track order. Track 0 always has a stream to carry. */
  tracks: AudioMapTrack[];
}

/** One `outputs` entry of a `MpegTsSrtAudioMap` event. */
export interface AudioOutputMapping {
  pid: number | null;
  fallback: boolean;
}

/** The runtime warning for track `track` of `input`, whose stream the feed does not carry. */
export function streamNotPresentWarning(input: AudioMapInput, track: AudioMapTrack): Extract<ActivationWarning, { type: 'audio-stream-not-applied' }> {
  // Same wording as the build-time warnings (flow-generator.ts), 1-based.
  const name = `audio stream ${track.index + 1}${track.label ? ` (${track.label})` : ''}`;
  return {
    type: 'audio-stream-not-applied',
    sourceId: input.sourceId,
    mixerInput: input.mixerInput,
    requestedIndex: track.index,
    appliedIndex: 0,
    reason: 'stream-not-present',
    message: `${input.label}: ${name} is not in the feed, using stream 1.`,
  };
}

/**
 * The tracks of `input` that `outputs` reports as falling back to the first
 * stream. A track with no `outputs` entry is not reported: nothing says it is
 * missing.
 */
export function fallbackTracks(input: AudioMapInput, outputs: readonly AudioOutputMapping[]): AudioMapTrack[] {
  return input.tracks.filter((t) => outputs[t.index]?.fallback === true);
}

/** Whether `w` is the runtime warning for track `index` of `mixerInput`. */
export function isStreamNotPresentWarning(w: ActivationWarning, mixerInput: string, index: number): boolean {
  return w.type === 'audio-stream-not-applied'
    && w.reason === 'stream-not-present'
    && w.mixerInput === mixerInput
    && w.requestedIndex === index;
}
