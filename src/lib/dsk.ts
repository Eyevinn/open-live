import { z } from './zod.js';

/**
 * The most downstream keyer inputs Strom's vision mixer offers (`num_dsk_inputs`
 * 0–4, pads `dsk_in_0` … `dsk_in_3`). Older Strom releases may cap it at 2.
 */
export const MAX_DSK_INPUTS = 4;

/**
 * A DSK pad name the mixer has: `dsk_in_0` … `dsk_in_{MAX_DSK_INPUTS - 1}`, no padding.
 * Built from MAX_DSK_INPUTS so the two cannot drift apart.
 */
export const DSK_INPUT_PATTERN = new RegExp(
  `^dsk_in_(${Array.from({ length: MAX_DSK_INPUTS }, (_, i) => i).join('|')})$`
);

/**
 * Any pad name the API accepted before issue #764 (`dsk_in_<digits>`, so it may be
 * out of range or zero-padded). Only for matching assignments already stored —
 * e.g. the DELETE route — never for a value that is sent to Strom.
 */
export const LEGACY_DSK_INPUT_PATTERN = /^dsk_in_\d+$/;

/** A stored `dskInput` as DELETE accepts it: the legacy shape, still no `:` (issue #61). */
export const storedDskInputSchema = z
  .string()
  .max(20)
  .regex(LEGACY_DSK_INPUT_PATTERN, 'dskInput must match dsk_in_N format');

/**
 * `dskInput` as the REST API and config import accept it (issues #61, #764). It is
 * forwarded verbatim into a Strom flow link `to` field by flow-generator.ts
 * (`${mixerBlockId}:${dskInput}`), so only a pad the mixer actually has may pass:
 * anything else either corrupts the flow topology or links to a missing pad.
 */
export const dskInputSchema = z
  .string()
  .regex(DSK_INPUT_PATTERN, `dskInput must be one of dsk_in_0 … dsk_in_${MAX_DSK_INPUTS - 1}`);

/** The DSK index of a valid pad name, or `null` when the mixer has no such pad. */
export function dskInputIndex(dskInput: string): number | null {
  const match = DSK_INPUT_PATTERN.exec(dskInput);
  return match ? parseInt(match[1]!, 10) : null;
}

/**
 * The assignments activation actually links, in order: a pad the mixer has, and
 * only the first assignment of each pad (the same rule as flow-generator.ts).
 * Assignments stored before issue #764 may break either rule.
 */
export function effectiveDskAssignments<T extends { dskInput: string }>(assignments: readonly T[]): T[] {
  const used = new Set<number>();
  return assignments.filter((a) => {
    const index = dskInputIndex(a.dskInput);
    if (index === null || used.has(index)) return false;
    used.add(index);
    return true;
  });
}
