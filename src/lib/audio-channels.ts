import type { ProductionDoc, ProductionSourceAssignment, SourceDoc } from '../db/types.js';
import { getSourcesDb } from '../db/index.js';
import { isDocNotFoundError } from './db-errors.js';

/** Source IDs that stand for built-in inputs and have no document in the sources DB. */
export const VIRTUAL_SOURCES: Record<string, Pick<SourceDoc, 'streamType' | 'address' | 'name'>> = {
  'Whip': { streamType: 'whip', address: '', name: 'WHIP Input' },
  '__test1__': { streamType: 'test1', address: '', name: 'Test - Pinwheel' },
  '__test2__': { streamType: 'test2', address: '', name: 'Test - Colors' },
};

/**
 * Most audio tracks one source can bring into a production (issue #681): the
 * same bound as the highest applicable stream index (`MAX_APPLIED_AUDIO_STREAM_INDEX`
 * = 7 in flow-generator.ts, indexes 0..7).
 */
export const MAX_AUDIO_TRACKS = 8;

/** The source fields that decide how many audio channels a source takes. */
export type AudioTrackSource = Pick<SourceDoc, 'streamType'>
  & Partial<Pick<SourceDoc, 'audioStreamIndex' | 'audioTracks' | 'audioTrackLabels'>>;

/** One audio track a source brings into the mixer. */
export interface SourceAudioTrack {
  /** 0-based audio elementary-stream index (the `audioStreamIndex` numbering). */
  track: number;
  /** Operator label from `audioTrackLabels`, when set and non-empty. */
  label?: string;
}

/**
 * The audio tracks a source brings into a production, in strip order (issue
 * #681). `explicit` is true when the source sets `audioTracks`: only then do
 * its strips carry a track label, so a source without `audioTracks` builds
 * exactly the flow it built before. Only srt/efp sources can select streams;
 * every other type is one track, stream 0.
 */
export function sourceAudioTracks(source: AudioTrackSource): { tracks: SourceAudioTrack[]; explicit: boolean } {
  const selectable = source.streamType === 'srt' || source.streamType === 'efp';
  if (selectable && Array.isArray(source.audioTracks) && source.audioTracks.length > 0) {
    return {
      explicit: true,
      tracks: source.audioTracks.map((track, i) => {
        const label = source.audioTrackLabels?.[i]?.trim();
        return label ? { track, label } : { track };
      }),
    };
  }
  return { explicit: false, tracks: [{ track: selectable ? source.audioStreamIndex ?? 0 : 0 }] };
}

/** Longest accepted `audioTrackLabels` entry. */
export const MAX_AUDIO_TRACK_LABEL_LENGTH = 64;

/**
 * Save-time check of a source's effective `audioTracks` / `audioTrackLabels`
 * (issue #681, decision 3). Returns the 400 message, or null when valid.
 * `audioTracks` is only valid on srt/efp sources (the `audioStreamIndex` rule),
 * an efp source takes one track (ADR-010 Decision 3), indexes are distinct and
 * there are at most {@link MAX_AUDIO_TRACKS}; labels, when given, match the
 * track list one to one.
 */
export function audioTracksError(
  streamType: SourceDoc['streamType'],
  audioTracks: readonly number[] | undefined,
  audioTrackLabels: readonly string[] | undefined,
): string | null {
  if (audioTracks === undefined) {
    return audioTrackLabels !== undefined ? 'audioTrackLabels requires audioTracks' : null;
  }
  if (streamType !== 'srt' && streamType !== 'efp') return 'audioTracks is only valid for srt/efp sources';
  if (audioTracks.length === 0) return 'audioTracks must list at least one audio stream';
  if (audioTracks.length > MAX_AUDIO_TRACKS) return `audioTracks can list at most ${MAX_AUDIO_TRACKS} audio streams`;
  if (audioTracks.some((t) => !Number.isInteger(t) || t < 0)) return 'audioTracks entries must be 0-based audio stream indexes';
  if (new Set(audioTracks).size !== audioTracks.length) return 'audioTracks must not list an audio stream twice';
  if (streamType === 'efp' && audioTracks.length > 1) return 'EFP sources carry one audio track; multi-track audio is only supported for srt sources';
  if (audioTrackLabels !== undefined) {
    if (audioTrackLabels.length !== audioTracks.length) return 'audioTrackLabels must have one entry per audioTracks entry';
    if (audioTrackLabels.some((l) => l.length > MAX_AUDIO_TRACK_LABEL_LENGTH)) {
      return `audioTrackLabels entries can be at most ${MAX_AUDIO_TRACK_LABEL_LENGTH} characters`;
    }
  }
  return null;
}

/** Strip label of a track: the operator label, else `A<index + 1>`. */
export function audioTrackLabel(track: SourceAudioTrack): string {
  return track.label ?? `A${track.track + 1}`;
}

export interface AudioChannel<S> {
  /** 0-based: the flow wires it to audio mixer `input_{channel + 1}` and the API calls it `ch{channel + 1}`. */
  channel: number;
  assignment: ProductionSourceAssignment;
  source: S;
  /** 0-based audio stream index this channel carries (0 for sources that cannot select one). */
  track: number;
  /** 0-based position of this track in the source's track list; 0 is the source's first (primary) track. */
  trackPosition: number;
  /**
   * Track part of the strip label (`audioTrackLabels` entry or `A<track + 1>`),
   * only for a source that sets `audioTracks`; the strip is then labelled
   * `<source name> · <trackLabel>`. Undefined otherwise.
   */
  trackLabel?: string;
}

/** Strip label of a channel: `<name> · <trackLabel>` for an explicit track, else the name. */
export function audioChannelLabel(name: string, channel: Pick<AudioChannel<unknown>, 'trackLabel'>): string {
  return channel.trackLabel ? `${name} · ${channel.trackLabel}` : name;
}

/** Numeric suffix of a `video_in_N` pad id, or null when the id is not a pad. */
export function mixerInputPadIndex(mixerInput: string): number | null {
  const m = /video_in_(\d+)$/.exec(mixerInput);
  return m ? parseInt(m[1], 10) : null;
}

/**
 * Numbers the audio mixer channels for a production's source assignments. The
 * flow generator wires channels with this numbering and everything that
 * addresses a channel by number must use it too.
 *
 * Assignments are ordered by the NUMERIC pad index of their `mixerInput`, the
 * same ordering the video side uses to compact mixer pads (see `mixerInputMap`
 * in `flow-generator.ts`). A lexical `localeCompare` sort put `video_in_15`
 * before `video_in_2` and `video_in_10` before `video_in_2`, so for a
 * production with a guest (allocated from the top of the range down) or 10+
 * sources the audio channel order no longer followed the picture (issue #487).
 * Each assignment on a `video_in_N` pad whose source resolves takes the next
 * channel, or the next consecutive channels, one per audio track, in track
 * order, for a source with several `audioTracks` (issue #681). Stream type
 * never skips a channel: every type carries audio, test patterns included
 * (they get a silent branch).
 */
export function assignAudioChannels<S extends AudioTrackSource>(
  assignments: readonly ProductionSourceAssignment[],
  resolve: (sourceId: string) => S | undefined,
): AudioChannel<S>[] {
  const sorted = [...assignments]
    .filter((a) => mixerInputPadIndex(a.mixerInput) !== null)
    .sort((a, b) => mixerInputPadIndex(a.mixerInput)! - mixerInputPadIndex(b.mixerInput)!);
  const channels: AudioChannel<S>[] = [];
  for (const assignment of sorted) {
    const source = resolve(assignment.sourceId);
    if (!source) continue;
    const { tracks, explicit } = sourceAudioTracks(source);
    tracks.forEach((t, trackPosition) => {
      channels.push({
        channel: channels.length,
        assignment,
        source,
        track: t.track,
        trackPosition,
        ...(explicit ? { trackLabel: audioTrackLabel(t) } : {}),
      });
    });
  }
  return channels;
}

/** Layout key of a channel: `<mixerInput>:<track>` (issue #681). */
export function audioChannelKey(channel: Pick<AudioChannel<unknown>, 'assignment' | 'track'>): string {
  return `${channel.assignment.mixerInput}:${channel.track}`;
}

/** Persisted per-channel aux pre/post key in `ProductionDoc.values`. */
const AUX_PRE_VALUE_KEY = /^ch(\d+)_aux(\d+)_pre$/;
/** Per-channel element id in `ProductionDoc.audioProcessing`. */
const CHANNEL_ELEMENT_ID = /^ch(\d+)$/;

/**
 * Remaps a production's persisted per-channel settings from one channel layout
 * to another (issue #681, decision 1), so they follow their `<mixerInput>:<track>`
 * key instead of the channel number. Channel N (1-based) of `from` moves to the
 * channel of the same key in `to`; a channel whose key is not in `to` (input or
 * track removed) and any `chN` setting outside `from` lose their per-channel
 * settings. Everything that is not per-channel (`aux1_pre`, `main`, …) is kept.
 * Pure; returns new objects.
 */
export function remapChannelSettings(
  from: readonly string[],
  to: readonly string[],
  values: ProductionDoc['values'],
  audioProcessing: ProductionDoc['audioProcessing'],
): { values: ProductionDoc['values']; audioProcessing: ProductionDoc['audioProcessing'] } {
  const newChannelByKey = new Map(to.map((key, i) => [key, i + 1]));
  const target = (oldChannel: number): number | undefined => {
    const key = from[oldChannel - 1];
    return key === undefined ? undefined : newChannelByKey.get(key);
  };
  let nextValues = values;
  if (values) {
    nextValues = {};
    for (const [key, value] of Object.entries(values)) {
      const m = AUX_PRE_VALUE_KEY.exec(key);
      if (!m) {
        nextValues[key] = value;
        continue;
      }
      const ch = target(parseInt(m[1], 10));
      if (ch !== undefined) nextValues[`ch${ch}_aux${m[2]}_pre`] = value;
    }
  }
  let nextProcessing = audioProcessing;
  if (audioProcessing) {
    nextProcessing = {};
    for (const [elementId, stages] of Object.entries(audioProcessing)) {
      const m = CHANNEL_ELEMENT_ID.exec(elementId);
      if (!m) {
        nextProcessing[elementId] = stages;
        continue;
      }
      const ch = target(parseInt(m[1], 10));
      if (ch !== undefined) nextProcessing[`ch${ch}`] = stages;
    }
  }
  return { values: nextValues, audioProcessing: nextProcessing };
}

/**
 * The production-doc patch that records this build's channel layout and, when
 * a layout was stored before and differs, moves the per-channel settings with
 * it in the same write (issue #681). `null` when the stored layout already
 * matches. With no stored layout the layout is only recorded: nothing is
 * remapped, so settings stay exactly where they were after an upgrade.
 */
export function audioChannelLayoutPatch(
  doc: Pick<ProductionDoc, 'audioChannelLayout' | 'values' | 'audioProcessing'>,
  channels: readonly Pick<AudioChannel<unknown>, 'assignment' | 'track'>[],
): Pick<ProductionDoc, 'audioChannelLayout' | 'values' | 'audioProcessing'> | null {
  const layout = channels.map(audioChannelKey);
  const stored = doc.audioChannelLayout;
  if (stored && stored.length === layout.length && stored.every((key, i) => key === layout[i])) return null;
  if (!stored) return { audioChannelLayout: layout };
  return { audioChannelLayout: layout, ...remapChannelSettings(stored, layout, doc.values, doc.audioProcessing) };
}

/**
 * The 1-based channel renumbering caused by switching the audio channel sort
 * from lexical (`localeCompare`) to numeric pad order (issue #487). Returns a
 * map from OLD channel number → NEW channel number, computed from the SAME
 * resolvable `video_in_N` assignments `assignAudioChannels` would number (the
 * resolvable set does not depend on the sort, only the order does). Channels
 * whose number is unchanged are omitted, so the map is empty for any production
 * whose lexical and numeric orders already agree (every pad index < 10 with no
 * gaps-that-reorder). The map is a bijection over the channels that move, so it
 * can be applied to persisted per-channel keys without collisions.
 *
 * Used once to migrate persisted `ch{N}_aux{M}_pre` settings so a production's
 * per-channel pre/post choices follow their source into the new numbering
 * instead of silently landing on a different channel.
 */
export function audioChannelRenumberMap<S>(
  assignments: readonly ProductionSourceAssignment[],
  resolve: (sourceId: string) => S | undefined,
): Map<number, number> {
  const resolvable = assignments.filter(
    (a) => mixerInputPadIndex(a.mixerInput) !== null && resolve(a.sourceId) !== undefined,
  );
  const lexical = [...resolvable].sort((a, b) => a.mixerInput.localeCompare(b.mixerInput));
  const numeric = [...resolvable].sort(
    (a, b) => mixerInputPadIndex(a.mixerInput)! - mixerInputPadIndex(b.mixerInput)!,
  );
  const newChannelByInput = new Map<string, number>();
  numeric.forEach((a, i) => newChannelByInput.set(a.mixerInput, i + 1));
  const remap = new Map<number, number>();
  lexical.forEach((a, i) => {
    const oldChannel = i + 1;
    const newChannel = newChannelByInput.get(a.mixerInput)!;
    if (oldChannel !== newChannel) remap.set(oldChannel, newChannel);
  });
  return remap;
}

/**
 * Looks up each assigned source (virtual or in the sources DB), then numbers the channels.
 * A source that cannot be read gets no channel. With `strict`, only a missing
 * source (404) is skipped and any other lookup failure (timeout, 5xx) is
 * rethrown, for callers that must not mistake an unreachable source for a
 * removed one (the persisted layout remap, issue #681 review W1).
 */
export async function loadAudioChannels(
  assignments: readonly ProductionSourceAssignment[],
  opts: { strict?: boolean } = {},
): Promise<AudioChannel<AudioTrackSource & Pick<SourceDoc, 'name'>>[]> {
  const sourcesDb = getSourcesDb();
  const resolved = new Map<string, AudioTrackSource & Pick<SourceDoc, 'name'>>();
  for (const { sourceId } of assignments) {
    if (resolved.has(sourceId)) continue;
    const virtual = VIRTUAL_SOURCES[sourceId];
    if (virtual) {
      resolved.set(sourceId, virtual);
      continue;
    }
    try {
      resolved.set(sourceId, await sourcesDb.get(sourceId));
    } catch (err) {
      // Missing source: no audio channel.
      if (opts.strict && !isDocNotFoundError(err)) throw err;
    }
  }
  return assignAudioChannels(assignments, (id) => resolved.get(id));
}
