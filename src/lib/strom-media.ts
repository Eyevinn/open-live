import type { MediaEntry } from './strom.js';

/**
 * Whether a Strom media listing entry is a directory (OL-97, #691). Use this
 * instead of reading the flag directly: Strom sends `is_directory`
 * (`MediaFileEntry`, types/src/api.rs), and a wrong field name silently makes
 * every folder look like a file. Kept out of `strom.ts` so tests that mock the
 * Strom client module still get the real classification.
 */
export function isMediaDir(entry: Pick<MediaEntry, 'is_directory' | 'is_dir'>): boolean {
  return entry.is_directory === true || entry.is_dir === true;
}
