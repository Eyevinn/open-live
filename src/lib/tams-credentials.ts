/**
 * Replay capture to TAMS at activation: connection resolution, the OSC PAT
 * push to Strom and the PAT key bookkeeping (OL-81 ticket 3, issue #647,
 * `docs/specs/tams-capture.md` §4.2, §4.6, ADR-015 D7a, security consult
 * requirements 1-12).
 *
 * Secrets handled here and where they may go:
 *  - `config.oscPat` (the tenant PAT): read at call time, never cached; sent
 *    only in the JSON body of `PUT {STROM_URL}/api/osc/pat/{stromFlowId}`
 *    (`StromClient.osc.setPat`) and in the existing token-exchange header.
 *  - a `static` connection's token: decrypted once per activation by
 *    {@link resolveTamsConnection} and handed straight to the block builder.
 * Neither is logged, stored in CouchDB, put in a warning or returned. Every
 * error text that leaves this module is scrubbed by value first
 * (`secret-scrub.ts`). Logs carry `{ productionId, stromFlowId, attempt,
 * status }` only — never a request body, never a raw error object.
 */

import { config } from '../config.js';
import { getDb, getStorageConnectionsDb } from '../db/index.js';
import { isTamsStorageConnection, type ProductionDoc, type StorageConnectionDoc, type TamsCredentialKey, type TamsCaptureUnavailableReason } from '../db/types.js';
import { StromClientError, type StromClient } from './strom.js';
import { getOscServiceToken } from './strom-token.js';
import { DEFAULT_TAMS_OSC_SERVICE_ID, decryptTamsToken, validateTamsTarget } from './tams-connection.js';
import type { TamsBlockConnection } from './tams-flow.js';
import { scrubbedErrorMessage, truncateText } from './secret-scrub.js';

// ---------------------------------------------------------------------------
// Bounded retry of a transient OSC / Strom refusal (consult req. 9)
// ---------------------------------------------------------------------------

/** At most this many attempts (Lucas's #643 point 4: up to 5, spaced 0.8-2.5 s). */
export const TAMS_RETRY_MAX_ATTEMPTS = 5;
const RETRY_MIN_DELAY_MS = 800;
const RETRY_MAX_DELAY_MS = 2_500;
/**
 * No new attempt starts once this much time has passed since the first one
 * (its backoff included), so a slow upstream bounds the whole retry: each call
 * has its own timeout (Strom PAT calls 5 s, the SAT exchange 10 s).
 */
export const TAMS_RETRY_DEADLINE_MS = 20_000;

type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

const realSleep: Sleep = (ms, signal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

let sleep: Sleep = realSleep;

/** Test seam: replace the backoff sleep (undefined restores the real one). */
export function __setTamsRetrySleepForTests(fn: Sleep | undefined): void {
  sleep = fn ?? realSleep;
}

function abortError(): Error {
  const e = new Error('aborted');
  e.name = 'AbortError';
  return e;
}

/**
 * HTTP status of a failed Strom / token-exchange call, or 0 for a network
 * error or a timeout (no HTTP answer).
 */
export function failureStatus(err: unknown): number {
  if (err instanceof StromClientError) return err.status;
  const m = /SAT exchange failed: (\d{3})/.exec(err instanceof Error ? err.message : '');
  return m ? Number(m[1]) : 0;
}

/**
 * Retry only what can clear by itself: `403` whose body says `not_entitled`
 * (a fresh OSC entitlement not visible yet), `429`, `5xx`, and a network error
 * or timeout. `401`, any other `403` and other `4xx` fail at once. With no HTTP
 * status, only a real network error or timeout is transient: `StromClient`'s
 * `StromClientError(0, …)`, a `TimeoutError` (`AbortSignal.timeout`) and
 * fetch's `TypeError('fetch failed')`; a parse error or a bug is not.
 */
export function isTransientOscFailure(err: unknown): boolean {
  if (err instanceof Error && (err.name === 'AbortError' || err.name === 'StromOscArgumentError')) return false;
  const status = failureStatus(err);
  if (status === 0) return isNetworkFailure(err);
  if (status === 429 || status >= 500) return true;
  if (status === 403) return /not_entitled/i.test(err instanceof Error ? err.message : '');
  return false;
}

function isNetworkFailure(err: unknown): boolean {
  if (err instanceof StromClientError) return true;
  if (!(err instanceof Error)) return false;
  if (err.name === 'TimeoutError') return true;
  return err instanceof TypeError && err.message === 'fetch failed';
}

/**
 * Run `op` up to {@link TAMS_RETRY_MAX_ATTEMPTS} times while it fails
 * transiently, sleeping 0.8-2.5 s (jittered) in between; stops at once on an
 * abort, and starts no attempt after `deadlineMs` (default
 * {@link TAMS_RETRY_DEADLINE_MS}). Each call is bounded by its own timeout, so
 * the whole retry ends within the deadline plus one call. `log` receives
 * `{ attempt, status }` only.
 */
export async function retryTransient<T>(
  op: () => Promise<T>,
  opts: {
    signal?: AbortSignal;
    deadlineMs?: number;
    log?: (fields: { attempt: number; status: number; willRetry: boolean }) => void;
  } = {},
): Promise<T> {
  const deadline = Date.now() + (opts.deadlineMs ?? TAMS_RETRY_DEADLINE_MS);
  for (let attempt = 1; ; attempt++) {
    if (opts.signal?.aborted) throw abortError();
    try {
      return await op();
    } catch (err) {
      const delay = RETRY_MIN_DELAY_MS + Math.random() * (RETRY_MAX_DELAY_MS - RETRY_MIN_DELAY_MS);
      const willRetry = attempt < TAMS_RETRY_MAX_ATTEMPTS && isTransientOscFailure(err) && !opts.signal?.aborted
        && Date.now() + delay < deadline;
      opts.log?.({ attempt, status: failureStatus(err), willRetry });
      if (!willRetry) throw err;
      await sleep(delay, opts.signal);
    }
  }
}

// ---------------------------------------------------------------------------
// §4.2 — resolve the connection
// ---------------------------------------------------------------------------

export type TamsConnectionResolution =
  | { ok: true; connectionId: string; connection: TamsBlockConnection }
  | { ok: false; reason: TamsCaptureUnavailableReason; message: string };

const OFF = 'Replay capture is off for this broadcast: ';

function unavailable(reason: TamsCaptureUnavailableReason, why: string): TamsConnectionResolution {
  return { ok: false, reason, message: `${OFF}${why}` };
}

/**
 * Spec §4.2 (and consult req. 12), reading the `tams` output's
 * `connectionId` (OL-82 spec §5.1 step 3): the connection exists and is a
 * `kind: 'tams'` storage connection (else `connection-missing`); its gateway still
 * passes `validateTamsTarget` (`osc`: an https host of `oscServiceId`;
 * `static`: never an OSC host; allowlist re-checked); `osc`: `config.oscPat`
 * is set and a SAT for the service can be minted (with the bounded retry);
 * `static`: the token decrypts. Never throws. Messages are fixed texts.
 */
export async function resolveTamsConnection(
  connectionId: string | undefined,
  ctx: { productionId: string; signal?: AbortSignal },
): Promise<TamsConnectionResolution> {
  if (!connectionId) return unavailable('connection-missing', 'no TAMS connection is selected.');
  let stored: StorageConnectionDoc;
  try {
    stored = await getStorageConnectionsDb().get(connectionId);
  } catch (err) {
    const status = (err as { statusCode?: number } | null)?.statusCode;
    return status === 404
      ? unavailable('connection-missing', 'the selected TAMS connection no longer exists.')
      : unavailable('connection-invalid', 'the TAMS connection could not be read.');
  }
  if (!isTamsStorageConnection(stored)) {
    return unavailable('connection-missing', 'the selected storage connection is not a TAMS connection.');
  }
  const doc = stored;

  let target;
  try {
    target = validateTamsTarget({
      gatewayUrl: doc.gatewayUrl,
      authMode: doc.authMode,
      ...(doc.authMode === 'osc' ? { oscServiceId: doc.oscServiceId ?? DEFAULT_TAMS_OSC_SERVICE_ID } : {}),
    });
  } catch (err) {
    // validateTamsTarget's messages are fixed texts about the host (no secret).
    return unavailable('connection-invalid', `the TAMS gateway is not allowed (${truncateText(scrubbedErrorMessage(err), 200)}).`);
  }

  if (target.authMode === 'osc') {
    const serviceId = target.oscServiceId ?? DEFAULT_TAMS_OSC_SERVICE_ID;
    const pat = config.oscPat;
    if (!pat) return unavailable('credential-unavailable', 'the instance OSC access token is not set.');
    try {
      await retryTransient(() => getOscServiceToken(pat, serviceId), {
        signal: ctx.signal,
        log: ({ attempt, status, willRetry }) =>
          console.warn('[tams-capture] OSC service token probe failed', { productionId: ctx.productionId, attempt, status, willRetry }),
      });
    } catch (err) {
      const status = failureStatus(err);
      console.error('[tams-capture] OSC service token unavailable', {
        productionId: ctx.productionId,
        status,
        error: truncateText(scrubbedErrorMessage(err, [pat]), 200),
      });
      return unavailable(
        'credential-unavailable',
        status > 0
          ? `the OSC token service refused a ${serviceId} service token (HTTP ${status}).`
          : 'the OSC token service could not be reached.',
      );
    }
    return { ok: true, connectionId, connection: { authMode: 'osc', gatewayUrl: target.gatewayUrl, oscServiceId: serviceId } };
  }

  if (!doc.tokenEnc) {
    return { ok: true, connectionId, connection: { authMode: 'static', gatewayUrl: target.gatewayUrl } };
  }
  try {
    const apiToken = decryptTamsToken(doc.tokenEnc);
    return { ok: true, connectionId, connection: { authMode: 'static', gatewayUrl: target.gatewayUrl, apiToken } };
  } catch {
    // No ciphertext, no decryption detail.
    return unavailable('connection-invalid', 'the TAMS connection token could not be decrypted; set it again.');
  }
}

// ---------------------------------------------------------------------------
// tamsCredentialKeys bookkeeping (spec §4.6, §5.1; consult req. 6-8)
// ---------------------------------------------------------------------------

const MAX_DB_WRITE_RETRIES = 3;

function isConflict(err: unknown): boolean {
  return (err as { statusCode?: number } | null)?.statusCode === 409;
}

/** Read-modify-write the production's `tamsCredentialKeys` with retry-on-409. */
async function mutateCredentialKeys(
  productionId: string,
  mutate: (keys: TamsCredentialKey[]) => TamsCredentialKey[] | null,
): Promise<void> {
  for (let attempt = 0; attempt < MAX_DB_WRITE_RETRIES; attempt++) {
    try {
      const doc = (await getDb().get(productionId)) as ProductionDoc;
      const next = mutate([...(doc.tamsCredentialKeys ?? [])]);
      if (next === null) return;
      await getDb().insert({
        ...doc,
        tamsCredentialKeys: next.length > 0 ? next : undefined,
        updatedAt: new Date().toISOString(),
      });
      return;
    } catch (err) {
      if (isConflict(err) && attempt < MAX_DB_WRITE_RETRIES - 1) continue;
      throw err;
    }
  }
}

/** Record `{ stromFlowId, retireAt: null }` (idempotent). Written BEFORE the PAT is pushed (consult req. 6). */
export async function recordActiveTamsKey(productionId: string, stromFlowId: string): Promise<void> {
  await mutateCredentialKeys(productionId, (keys) => {
    const existing = keys.find((k) => k.stromFlowId === stromFlowId);
    if (existing && existing.retireAt === null) return null;
    return [...keys.filter((k) => k.stromFlowId !== stromFlowId), { stromFlowId, retireAt: null }];
  });
}

export type TamsPatPushResult = 'pushed' | 'pending';

/**
 * Spec §4.6 step 1: after `flows.create`, before `flows.start`. Records the key
 * first, then `PUT /api/osc/pat/{stromFlowId}` with `{ pat: config.oscPat }`
 * under the bounded retry. `pending` when the push did not land: the key stays
 * recorded so the sweep (#648) keeps trying, and the blocks stay (Strom parks
 * segments until a PAT arrives). If the key cannot be recorded the PAT is not
 * pushed at all (an untracked key could never be cleaned up). Never throws.
 */
export async function pushTamsPat(
  strom: Pick<StromClient, 'osc'>,
  productionId: string,
  stromFlowId: string,
  signal?: AbortSignal,
): Promise<{ result: TamsPatPushResult; keyRecorded: boolean }> {
  try {
    await recordActiveTamsKey(productionId, stromFlowId);
  } catch (err) {
    console.error('[tams-capture] could not record the PAT key; not pushing the PAT', {
      productionId,
      stromFlowId,
      error: truncateText(scrubbedErrorMessage(err), 200),
    });
    return { result: 'pending', keyRecorded: false };
  }
  try {
    await retryTransient(
      () => {
        // Read at call time, never cached (consult req. 2).
        const pat = config.oscPat;
        if (!pat) throw Object.assign(new Error('the instance OSC access token is not set'), { name: 'StromOscArgumentError' });
        return strom.osc.setPat(stromFlowId, pat);
      },
      {
        signal,
        log: ({ attempt, status, willRetry }) =>
          console.warn('[tams-capture] PAT push to Strom failed', { productionId, stromFlowId, attempt, status, willRetry }),
      },
    );
    console.info('[tams-capture] PAT pushed to Strom', { productionId, stromFlowId });
    return { result: 'pushed', keyRecorded: true };
  } catch (err) {
    console.error('[tams-capture] PAT push to Strom failed; capture parks until the key sweep pushes it', {
      productionId,
      stromFlowId,
      status: failureStatus(err),
      error: truncateText(scrubbedErrorMessage(err), 200),
    });
    return { result: 'pending', keyRecorded: true };
  }
}

/**
 * The flow this key names is gone (start failure, the §4.6 fallback, an
 * aborted or failed activation): `DELETE /api/osc/pat/{stromFlowId}` and drop
 * the key from the doc. If the DELETE fails, the key is kept with
 * `retireAt = now` so the sweep removes it (consult req. 7). Never throws.
 */
export async function discardTamsKey(
  strom: Pick<StromClient, 'osc'>,
  productionId: string,
  stromFlowId: string,
): Promise<void> {
  let deleted = false;
  try {
    await strom.osc.deletePat(stromFlowId);
    deleted = true;
  } catch (err) {
    // A 404 means Strom holds no such key: nothing left to delete.
    deleted = failureStatus(err) === 404;
    if (!deleted) {
      console.warn('[tams-capture] PAT key delete on Strom failed; left for the key sweep', {
        productionId,
        stromFlowId,
        status: failureStatus(err),
      });
    }
  }
  const now = new Date().toISOString();
  try {
    await mutateCredentialKeys(productionId, (keys) => {
      if (deleted) {
        if (!keys.some((k) => k.stromFlowId === stromFlowId)) return null;
        return keys.filter((k) => k.stromFlowId !== stromFlowId);
      }
      return [...keys.filter((k) => k.stromFlowId !== stromFlowId), { stromFlowId, retireAt: now }];
    });
  } catch (err) {
    console.error('[tams-capture] could not update the PAT keys of the production', {
      productionId,
      stromFlowId,
      error: truncateText(scrubbedErrorMessage(err), 200),
    });
  }
}

// ---------------------------------------------------------------------------
// Deactivate, production delete and the key sweep (spec §4.6, §6; #648)
// ---------------------------------------------------------------------------

/**
 * Deactivate (both stop paths, spec §4.6): every active key (`retireAt: null`)
 * gets `retireAt = now + TAMS_PAT_RETAIN_S`, so the PAT stays on Strom while
 * parked segments drain and the sweep deletes it afterwards. Retired keys keep
 * their time. Pure; `undefined` when there are no keys.
 */
export function retireActiveTamsKeys(
  keys: readonly TamsCredentialKey[] | undefined,
  nowMs: number = Date.now(),
  retainS: number = config.tamsPatRetainS,
): TamsCredentialKey[] | undefined {
  if (!keys || keys.length === 0) return undefined;
  const retireAt = new Date(nowMs + retainS * 1000).toISOString();
  return keys.map((k) => (k.retireAt === null ? { stromFlowId: k.stromFlowId, retireAt } : k));
}

/**
 * Production delete (spec §6 step 3): `DELETE /api/osc/pat/{key}` for every
 * key the production owns, before the doc is removed. A 404 counts as done.
 * Never throws; a failure is logged with the key only (Strom holds PATs in
 * memory, so a key left behind is gone at its next restart). Returns the keys
 * that could not be deleted.
 */
export async function deleteAllTamsKeys(
  strom: Pick<StromClient, 'osc'>,
  productionId: string,
  keys: readonly TamsCredentialKey[] | undefined,
): Promise<string[]> {
  const failed: string[] = [];
  for (const { stromFlowId } of keys ?? []) {
    try {
      await strom.osc.deletePat(stromFlowId);
    } catch (err) {
      const status = failureStatus(err);
      if (status === 404) continue;
      failed.push(stromFlowId);
      console.warn('[tams-capture] PAT key delete on Strom failed at production delete', { productionId, stromFlowId, status });
    }
  }
  return failed;
}

/**
 * Key sweep (spec §6): drop the keys in `stromFlowIds` whose Strom PAT was
 * deleted. Re-checked on the fresh doc: only a key that is still retired with
 * `retireAt <= now` is dropped, so a concurrent change wins.
 */
export async function dropExpiredTamsKeys(
  productionId: string,
  stromFlowIds: readonly string[],
  nowMs: number = Date.now(),
): Promise<void> {
  const ids = new Set(stromFlowIds);
  await mutateCredentialKeys(productionId, (keys) => {
    const next = keys.filter((k) => !(ids.has(k.stromFlowId) && k.retireAt !== null && Date.parse(k.retireAt) <= nowMs));
    return next.length === keys.length ? null : next;
  });
}
