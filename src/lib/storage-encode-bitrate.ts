/**
 * One bitrate rule for every re-encode of a feed for storage (OL-93, issue
 * #683): each recorded input (S3 ISO recording) and every TAMS capture encode,
 * program and inputs. Program streams and the S3 program recording are not
 * covered: they follow the production's `bitrate` through `Enc PGM`.
 *
 * The rule is sized from the production's program picture (`pgm_resolution`,
 * `pgm_framerate`). open-live does not know an input's own size, so v1 sizes
 * every input from program too (issue #683 decision 2).
 *
 * Pure: no I/O, no config. Tune the numbers in {@link STORAGE_ENCODE_BASE_KBPS}.
 */

import { parseFramerate } from './tams-flow.js';

/** Floor and ceiling of the rule's result, in kbit/s. */
export const STORAGE_ENCODE_BITRATE_KBPS_MIN = 500;
export const STORAGE_ENCODE_BITRATE_KBPS_MAX = 50_000;

/** Height used when `pgm_resolution` is absent or cannot be parsed (the `1280x720` default). */
export const STORAGE_ENCODE_DEFAULT_HEIGHT = 720;

/**
 * Base bitrate at 30 fps by program height, ascending by `maxHeight`; the first
 * row whose `maxHeight` is at least the height applies.
 */
export const STORAGE_ENCODE_BASE_KBPS: ReadonlyArray<{ maxHeight: number; kbps: number }> = [
  { maxHeight: 720, kbps: 4000 },
  { maxHeight: 1080, kbps: 8000 },
  { maxHeight: 1440, kbps: 12_000 },
  { maxHeight: Number.POSITIVE_INFINITY, kbps: 20_000 },
];

/** Program height from a `WxH` string; {@link STORAGE_ENCODE_DEFAULT_HEIGHT} when absent or unparsable. */
export function programHeight(pgmResolution: string | undefined): number {
  if (typeof pgmResolution !== 'string') return STORAGE_ENCODE_DEFAULT_HEIGHT;
  const m = /^\s*(\d+)\s*[xX]\s*(\d+)\s*$/.exec(pgmResolution);
  if (!m) return STORAGE_ENCODE_DEFAULT_HEIGHT;
  const h = Number(m[2]);
  return Number.isFinite(h) && h > 0 ? h : STORAGE_ENCODE_DEFAULT_HEIGHT;
}

/**
 * The storage encode bitrate in kbit/s:
 * `round(base(H) × max(1, fps / 30) / 100) × 100`, clamped to 500-50 000.
 * `fps` comes from {@link parseFramerate} (25 when unset or unparsable).
 *
 * 720p30 → 4000, 1080p50 → 13 300, 2160p60 → 40 000; `30000/1001` gives the base rate.
 */
export function storageEncodeBitrateKbps(pgmResolution: string | undefined, pgmFramerate?: string): number {
  const h = programHeight(pgmResolution);
  const base = STORAGE_ENCODE_BASE_KBPS.find((row) => h <= row.maxHeight)!.kbps;
  const fps = parseFramerate(pgmFramerate);
  const kbps = Math.round((base * Math.max(1, fps / 30)) / 100) * 100;
  return Math.min(STORAGE_ENCODE_BITRATE_KBPS_MAX, Math.max(STORAGE_ENCODE_BITRATE_KBPS_MIN, kbps));
}

/**
 * Environment variables the rule replaced (OL-93). They are no longer read; an
 * instance that still sets one starts normally and logs one warning per
 * variable (names only, never a value).
 */
export const REMOVED_STORAGE_BITRATE_ENV_VARS = ['RECORDING_INPUT_VIDEO_BITRATE_KBPS', 'TAMS_VIDEO_BITRATE_KBPS'] as const;

/** Warn once per removed variable that is set. Returns the names warned about. */
export function warnIfRemovedStorageBitrateEnvSet(
  warn: (msg: string) => void,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const set = REMOVED_STORAGE_BITRATE_ENV_VARS.filter((name) => env[name] !== undefined && env[name] !== '');
  for (const name of set) {
    warn(
      `${name} is no longer used and is ignored: input recordings and TAMS capture are encoded at a bitrate ` +
        'derived from the production\'s program resolution and frame rate (OL-93). Unset it.',
    );
  }
  return set;
}
