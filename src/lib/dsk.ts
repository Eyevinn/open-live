import { z } from './zod.js';

/**
 * The most downstream keyer inputs Strom's vision mixer offers (`num_dsk_inputs`
 * 0–4, pads `dsk_in_0` … `dsk_in_3`). Older Strom releases may cap it at 2.
 */
export const MAX_DSK_INPUTS = 4;

/** A DSK pad name the mixer has: `dsk_in_0` … `dsk_in_{MAX_DSK_INPUTS - 1}`, no padding. */
export const DSK_INPUT_PATTERN = /^dsk_in_([0-3])$/;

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
