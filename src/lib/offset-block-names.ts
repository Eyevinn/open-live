/**
 * Re-resolving the time_offset block ids of a running flow by block name
 * (`routes/productions.ts` activation): Strom may assign server-generated ids
 * that differ from the template ids stored at activation, so the flow
 * generator gives every offset block a name keyed by the STORED pad index.
 *
 * Pure: no I/O.
 *
 * - `Offset V{N}` → video offset of `video_in_{N}`;
 * - `Offset A{N}` → first audio track's offset of `video_in_{N}`;
 * - `Offset A{N}.{p}` → audio track p (>= 1) of `video_in_{N}` (issue #681);
 * - `TAMS Offset A{N}[.{p}]` → TAMS passthrough track p (0 without suffix) of
 *   `video_in_{N}` (OL-105 spec §6, ADR-015 A20). The `TAMS ` prefix keeps the
 *   anchored `^Offset A…` patterns from matching them.
 */

export interface OffsetBlockLike {
  id?: string | null;
  name?: string | null;
  block_definition_id?: string;
}

export interface ResolvedOffsetBlockIds {
  video: Record<string, string>;
  audio: Record<string, string>;
  /** Track order (position 1, 2, …). */
  audioTracks: Record<string, string[]>;
  /** Track order (position 0, 1, …). */
  audioTams: Record<string, string[]>;
}

function byPosition(entries: Array<{ mixerInput: string; position: number; id: string }>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const e of [...entries].sort((x, y) => x.position - y.position)) (out[e.mixerInput] ??= []).push(e.id);
  return out;
}

export function resolveOffsetBlockIdsByName(blocks: readonly OffsetBlockLike[]): ResolvedOffsetBlockIds {
  const video: Record<string, string> = {};
  const audio: Record<string, string> = {};
  const tracks: Array<{ mixerInput: string; position: number; id: string }> = [];
  const tams: Array<{ mixerInput: string; position: number; id: string }> = [];
  for (const b of blocks) {
    if (b.block_definition_id !== 'builtin.time_offset' || !b.id) continue;
    const name = b.name ?? '';
    const videoMatch = /^Offset V(\d+)$/.exec(name);
    if (videoMatch) {
      video[`video_in_${videoMatch[1]}`] = b.id;
      continue;
    }
    const audioMatch = /^Offset A(\d+)$/.exec(name);
    if (audioMatch) {
      audio[`video_in_${audioMatch[1]}`] = b.id;
      continue;
    }
    const trackMatch = /^Offset A(\d+)\.(\d+)$/.exec(name);
    if (trackMatch) {
      tracks.push({ mixerInput: `video_in_${trackMatch[1]}`, position: parseInt(trackMatch[2]!, 10), id: b.id });
      continue;
    }
    const tamsMatch = /^TAMS Offset A(\d+)(?:\.(\d+))?$/.exec(name);
    if (tamsMatch) {
      tams.push({
        mixerInput: `video_in_${tamsMatch[1]}`,
        position: tamsMatch[2] !== undefined ? parseInt(tamsMatch[2], 10) : 0,
        id: b.id,
      });
    }
  }
  return { video, audio, audioTracks: byPosition(tracks), audioTams: byPosition(tams) };
}
