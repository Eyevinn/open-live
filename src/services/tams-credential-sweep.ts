/**
 * Strom PAT key sweep for TAMS capture on OSC (OL-81 ticket 4, issue #648,
 * `docs/specs/tams-capture.md` §6, ADR-015 D7a [A15]).
 *
 * Every `TAMS_PAT_SWEEP_S` (default 300 s), only while `config.oscPat` is set,
 * for every production with `tamsCredentialKeys`:
 *  - an active key (`retireAt: null`) or a retired one with `retireAt > now`:
 *    `PUT /api/osc/pat/{key}` every round, whether or not `GET /api/osc/pat`
 *    lists it. That covers a Strom restart (PATs are memory only), a push that
 *    failed at activation, and another tenant deleting or overwriting the key
 *    on the shared Strom, whose key store is not tenant-scoped [A15];
 *  - a retired key with `retireAt <= now`: `DELETE /api/osc/pat/{key}` (a 404,
 *    or a key Strom does not list, is already gone), then drop it from the doc.
 *
 * Only keys a production owns are touched; a key Strom lists that no
 * production owns is left alone. At most one Strom call per key per round.
 * Failures are logged with the key only (never the PAT) and retried next round.
 * The PAT is read from `config.oscPat` at call time, never cached.
 *
 * Started from `connectDbAndInit()` (repo-patterns: anything that needs
 * CouchDB at boot), which runs one round at once and then on the interval.
 */

import { config } from '../config.js';
import { getDb } from '../db/index.js';
import type { ProductionDoc } from '../db/types.js';
import { StromClient } from '../lib/strom.js';
import { getStromToken } from '../lib/strom-token.js';
import { failureStatus, dropExpiredTamsKeys } from '../lib/tams-credentials.js';
import { scrubbedErrorMessage, truncateText } from '../lib/secret-scrub.js';

type Log = {
  info: (obj: unknown, msg: string) => void;
  warn: (obj: unknown, msg: string) => void;
  error: (obj: unknown, msg: string) => void;
};

/** Most productions one round reads (a query that names no limit gets `DEFAULT_FIND_LIMIT`). */
export const TAMS_SWEEP_FIND_LIMIT = 10_000;

export interface TamsSweepResult {
  /** False when the round did not run (no PAT, already running, or no DB / Strom). */
  ran: boolean;
  pushed: number;
  deleted: number;
  failed: number;
}

export interface TamsSweepDeps {
  /** The Strom client; default: one built from `config` with a fresh token. */
  strom?: Pick<StromClient, 'osc'>;
  nowMs?: number;
  log?: Log;
}

let running = false;
let timer: ReturnType<typeof setInterval> | null = null;

const consoleLog: Log = {
  info: (obj, msg) => console.info(msg, obj),
  warn: (obj, msg) => console.warn(msg, obj),
  error: (obj, msg) => console.error(msg, obj),
};

async function defaultStrom(): Promise<Pick<StromClient, 'osc'>> {
  return new StromClient({ baseUrl: config.stromUrl, token: await getStromToken(config.stromToken) });
}

/** One sweep round (spec §6). Never throws. */
export async function runTamsCredentialSweep(deps: TamsSweepDeps = {}): Promise<TamsSweepResult> {
  const log = deps.log ?? consoleLog;
  const result: TamsSweepResult = { ran: false, pushed: 0, deleted: 0, failed: 0 };
  if (!config.oscPat || running) return result;
  running = true;
  try {
    let docs: ProductionDoc[];
    try {
      const found = await getDb().findTrusted({
        selector: { type: 'production', tamsCredentialKeys: { $exists: true } },
        limit: TAMS_SWEEP_FIND_LIMIT,
      });
      docs = (found.docs as ProductionDoc[]).filter((d) => (d.tamsCredentialKeys ?? []).length > 0);
    } catch (err) {
      log.warn({ error: truncateText(scrubbedErrorMessage(err), 200) }, '[tams-pat-sweep] could not read productions; retrying next round');
      return result;
    }
    if (docs.length === 0) {
      result.ran = true;
      return result;
    }

    let strom: Pick<StromClient, 'osc'>;
    try {
      strom = deps.strom ?? (await defaultStrom());
    } catch (err) {
      log.warn({ error: truncateText(scrubbedErrorMessage(err), 200) }, '[tams-pat-sweep] no Strom token; retrying next round');
      return result;
    }
    result.ran = true;

    // Step 1: the keys Strom holds. Only used to skip a DELETE of a key that is
    // already gone; every unexpired key is pushed whether listed or not [A15].
    let listed: Set<string> | null = null;
    try {
      listed = new Set((await strom.osc.listPats()).keys);
    } catch (err) {
      log.warn({ status: failureStatus(err) }, '[tams-pat-sweep] GET /api/osc/pat failed; sweeping without it');
    }

    const nowMs = deps.nowMs ?? Date.now();
    for (const doc of docs) {
      const expired: string[] = [];
      for (const key of doc.tamsCredentialKeys ?? []) {
        const retireMs = key.retireAt === null ? null : Date.parse(key.retireAt);
        const live = retireMs === null || !(retireMs <= nowMs);
        try {
          if (live) {
            // Read at call time, never cached (consult req. 2).
            const pat = config.oscPat;
            if (!pat) return result;
            await strom.osc.setPat(key.stromFlowId, pat);
            result.pushed++;
          } else {
            if (listed === null || listed.has(key.stromFlowId)) await strom.osc.deletePat(key.stromFlowId);
            expired.push(key.stromFlowId);
            result.deleted++;
          }
        } catch (err) {
          const status = failureStatus(err);
          if (!live && status === 404) {
            expired.push(key.stromFlowId);
            result.deleted++;
            continue;
          }
          result.failed++;
          log.warn(
            { productionId: doc._id, stromFlowId: key.stromFlowId, status, action: live ? 'push' : 'delete' },
            '[tams-pat-sweep] Strom PAT call failed; retrying next round',
          );
        }
      }
      if (expired.length > 0) {
        try {
          await dropExpiredTamsKeys(doc._id, expired, nowMs);
        } catch (err) {
          log.warn(
            { productionId: doc._id, error: truncateText(scrubbedErrorMessage(err), 200) },
            '[tams-pat-sweep] could not drop expired keys from the production; retrying next round',
          );
        }
      }
    }
    if (result.pushed + result.deleted + result.failed > 0) {
      log.info({ ...result }, '[tams-pat-sweep] round done');
    }
    return result;
  } finally {
    running = false;
  }
}

/**
 * Start the sweep: one round now, then every `TAMS_PAT_SWEEP_S`. Only when
 * `config.oscPat` is set (static-token gateways need no Strom key). Idempotent.
 */
export function startTamsCredentialSweep(log: Log = consoleLog): void {
  if (timer !== null) return;
  if (!config.oscPat) {
    log.info({}, '[tams-pat-sweep] no OSC access token — PAT key sweep not started');
    return;
  }
  const round = (): void => {
    void runTamsCredentialSweep({ log });
  };
  timer = setInterval(round, config.tamsPatSweepS * 1000);
  timer.unref?.();
  round();
}

/** Stop the sweep. Idempotent; for graceful shutdown and tests. */
export function stopTamsCredentialSweep(): void {
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }
}

export function isTamsCredentialSweepRunning(): boolean {
  return timer !== null;
}

/** Tests only. */
export function __resetTamsCredentialSweepForTests(): void {
  stopTamsCredentialSweep();
  running = false;
}
