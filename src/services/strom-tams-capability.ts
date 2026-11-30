/**
 * Whether the shared Strom can capture to TAMS (OL-81, `docs/specs/tams-capture.md`
 * §3.2 `capability`, §4.1): its block list has `builtin.tams_output` with both
 * `segment_duration_ms` and `tams_key` (`stromHasTamsCapture`). This is the
 * hint Studio shows before activation; activation itself re-reads the block
 * list (ticket 3), so a stale answer here never changes what is built.
 *
 * Cached like `strom-capabilities.ts` (stale-while-revalidate): fresh for
 * 60 s, a stale answer is served at once while one background request
 * refreshes it, and only a lookup with nothing cached waits (at most
 * FIRST_WAIT_MS, then `unknown`). A failed read keeps the last definite answer
 * and is retried after 5 s; with no earlier answer it reads `unknown`.
 * Never throws.
 */

import { StromClient } from '../lib/strom.js';
import { getStromToken } from '../lib/strom-token.js';
import { config } from '../config.js';
import { stromHasTamsCapture } from '../lib/tams-capture.js';

export type TamsCapabilityState = 'ok' | 'missing' | 'unknown';

export interface TamsCapability {
  state: TamsCapabilityState;
  /** Why capture is not possible (`missing`) or not known (`unknown`); null for `ok`. */
  reason: string | null;
}

const TTL_MS = 60_000;
const ERROR_TTL_MS = 5_000;
const FIRST_WAIT_MS = 3_000;

export const TAMS_CAPABILITY_MISSING_REASON =
  'This Strom has no TAMS Output with segment_duration_ms and tams_key (needs a Strom release after v0.8.4).';
const UNKNOWN_REASON = "Strom's block list could not be read.";

const UNKNOWN: TamsCapability = { state: 'unknown', reason: UNKNOWN_REASON };

let cached: { value: TamsCapability; expiresAt: number } | null = null;
let inflight: Promise<TamsCapability> | null = null;

/** Test-only: forget the cached answer. */
export function resetTamsCapabilityCache(): void {
  cached = null;
  inflight = null;
}

async function lookup(): Promise<TamsCapability> {
  let value: TamsCapability;
  let ttl = TTL_MS;
  try {
    const token = await getStromToken(config.stromToken).catch(() => undefined);
    const strom = new StromClient({ baseUrl: config.stromUrl, token: token ?? undefined });
    const { blocks } = await strom.blocks.list();
    value = stromHasTamsCapture(Array.isArray(blocks) ? blocks : null)
      ? { state: 'ok', reason: null }
      : { state: 'missing', reason: TAMS_CAPABILITY_MISSING_REASON };
  } catch {
    value = cached && cached.value.state !== 'unknown' ? cached.value : UNKNOWN;
    ttl = ERROR_TTL_MS;
  }
  cached = { value, expiresAt: Date.now() + ttl };
  return value;
}

function refresh(): Promise<TamsCapability> {
  inflight ??= lookup().finally(() => {
    inflight = null;
  });
  return inflight;
}

/** The TAMS capture capability of the shared Strom. Never throws; never waits when an answer is cached. */
export function getTamsCapability(): Promise<TamsCapability> {
  if (cached) {
    if (Date.now() >= cached.expiresAt) void refresh();
    return Promise.resolve(cached.value);
  }
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<TamsCapability>((resolve) => {
    timer = setTimeout(() => resolve(UNKNOWN), FIRST_WAIT_MS);
    timer.unref?.();
  });
  return Promise.race([refresh(), timeout]).finally(() => clearTimeout(timer));
}
