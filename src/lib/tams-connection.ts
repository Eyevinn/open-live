/**
 * TAMS gateway connections (OL-81 ticket 1, `docs/specs/tams-capture.md` §3.1,
 * §5.1, §5.2, ADR-015 D7/D7a). Follows the ADR-009 connection pattern
 * (`storage-connection*.ts`) and the intercom connection's `osc` / non-`osc`
 * auth split (`intercom-connection.ts`, ADR-013).
 *
 * Secrets: a `static` connection's optional token is encrypted at rest as
 * `encv1:` AES-256-GCM with the STORAGE-CONNECTION key source (OL-82,
 * `docs/specs/tams-storage-output.md` §9.1): `STORAGE_CONNECTION_KEY`, else the
 * shared backend-generated stored credential key, so OSC instances need no key.
 * `TAMS_CONNECTION_KEY` is no longer read (startup warning only). Same gotcha
 * as storage connections (repo-patterns): a deployment that sets
 * `SRT_PASSPHRASE_KEY` but not `STORAGE_CONNECTION_KEY` has no key for TAMS
 * tokens and fails closed in production. An `osc` connection holds no secret:
 * the instance's own OSC PAT (`config.oscPat`) is exchanged for a SAT of
 * `oscServiceId` when needed.
 *
 * NEVER log or return a decrypted token, the PAT or a SAT from this module.
 */

import { config } from '../config.js';
import { z } from 'zod';
import type { TamsConnectionDoc, TamsStorageConnectionDoc } from '../db/types.js';
import { isEncrypted } from './srt-passphrase-crypto.js';
import { encryptStorageSecret, decryptStorageSecret } from './storage-connection-crypto.js';
import { tamsGatewayHost } from './url-validation.js';
import { isOscHost } from './intercom-connection.js';
import { getOscServiceToken } from './strom-token.js';

export type TamsAuthMode = 'osc' | 'static';

/** OSC service id of the Eyevinn TAMS Gateway — the default for `osc` connections. */
export const DEFAULT_TAMS_OSC_SERVICE_ID = 'eyevinn-tams-gateway';

/** Timeout of the `/test` probe's `GET <gatewayUrl>/service` (spec §3.1). */
export const TAMS_TEST_TIMEOUT_MS = 5_000;

/** Thrown for unusable operator input. The message is safe to return in a 400. */
export class TamsConnectionInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TamsConnectionInputError';
  }
}

// ---------------------------------------------------------------------------
// Secrets at rest (shared credential-encryption key family, ADR-009 D1)
// ---------------------------------------------------------------------------

/** The env var OL-81 read for the token key; removed by OL-82 (startup warning only). */
export const REMOVED_TAMS_KEY_ENV_VAR = 'TAMS_CONNECTION_KEY';

/** The startup warning text. Names the variables only, never a value. */
export const TAMS_CONNECTION_KEY_WARNING =
  'TAMS_CONNECTION_KEY is no longer read; TAMS tokens use STORAGE_CONNECTION_KEY';

/**
 * Warn once (at startup) when the removed `TAMS_CONNECTION_KEY` is still set.
 * Returns whether it warned. The value is never read into the message.
 */
export function warnIfTamsConnectionKeySet(
  warn: (msg: string) => void,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!env[REMOVED_TAMS_KEY_ENV_VAR]) return false;
  warn(TAMS_CONNECTION_KEY_WARNING);
  return true;
}

/**
 * Validation of a write-only static token (OL-82 ticket 1, security
 * requirements 1 and 12): 1-4096 visible ASCII characters (it ends up in an
 * `Authorization` header, so no whitespace, control characters or CR/LF), and
 * never a value starting with `encv1:` — `encryptPassphrase` would store such a
 * value unchanged and the probe would decrypt it with the storage key and send
 * the plaintext to a caller-chosen gateway (a ciphertext oracle across the
 * shared key family).
 */
export const TAMS_TOKEN_ENCV1_ERROR = 'token must not start with "encv1:"';
export const tamsTokenSchema = z
  .string()
  .min(1)
  .max(4096)
  .regex(/^[\x21-\x7e]+$/, 'token must be visible ASCII characters only (no whitespace or control characters)')
  .refine((v) => !isEncrypted(v), TAMS_TOKEN_ENCV1_ERROR);

/**
 * Encrypt a static gateway token into an `encv1:` bundle with the
 * storage-connection key source. Refuses an `encv1:` input (see
 * {@link tamsTokenSchema}) as a last line of defence. In production with no
 * key configured this throws a `ConfigurationError` (503), so nothing is written.
 */
export function encryptTamsToken(plaintext: string): string {
  if (isEncrypted(plaintext)) throw new TamsConnectionInputError(TAMS_TOKEN_ENCV1_ERROR);
  return encryptStorageSecret(plaintext);
}

/** Decrypt an `encv1:` gateway token with the storage-connection key source (fail-closed). */
export function decryptTamsToken(value: string): string {
  return decryptStorageSecret(value);
}

// ---------------------------------------------------------------------------
// URL normalisation, mode inference, host checks
// ---------------------------------------------------------------------------

/**
 * Normalise and SSRF-gate a gateway URL (spec §3.1 `gatewayUrl`, §5.2):
 * absolute http(s), no user info, no query, no fragment, trailing `/` removed,
 * host allowed by `tamsGatewayHost()` against `TRUSTED_TAMS_HOSTS`.
 *
 * @throws {TamsConnectionInputError}
 */
export function normalizeTamsGatewayUrl(
  raw: string,
  trusted: readonly string[] = config.trustedTamsHosts,
): { gatewayUrl: string; hostname: string; https: boolean } {
  let hostname: string;
  try {
    hostname = tamsGatewayHost(raw, trusted);
  } catch (err) {
    throw new TamsConnectionInputError(err instanceof Error ? err.message : 'gatewayUrl is not allowed');
  }
  const parsed = new URL(raw.trim());
  if (parsed.search || parsed.hash || raw.includes('?') || raw.includes('#')) {
    throw new TamsConnectionInputError('gatewayUrl must not contain a query string or fragment');
  }
  const path = parsed.pathname.replace(/\/+$/, '');
  return { gatewayUrl: `${parsed.origin}${path}`, hostname, https: parsed.protocol === 'https:' };
}

/**
 * True when `hostname` is an instance host of the OSC service `serviceId`:
 * `<tenant>-<name>.<serviceId>.<…>.osaas.io` with at least one label between
 * `<serviceId>` and `osaas.io` (`auto.prod`, `auto.prod-se`, …), in any OSC
 * region. Mirrors Strom's `service_id_of_host` (`backend/src/osc/mod.rs`):
 * strip `.osaas.io` and read the service type from the second DNS label.
 * Empty labels are refused.
 */
export function isOscServiceHost(hostname: string, serviceId: string): boolean {
  if (!/^[a-z0-9-]{1,64}$/.test(serviceId)) return false;
  const host = hostname.toLowerCase().replace(/\.$/, '');
  const labels = host.split('.');
  // tenant-instance, serviceId, ≥1 region label, osaas, io
  if (labels.length < 5) return false;
  if (labels.some((l) => l === '')) return false;
  if (labels[labels.length - 2] !== 'osaas' || labels[labels.length - 1] !== 'io') return false;
  if (!/^[a-z0-9]+-[a-z0-9-]+$/.test(labels[0]!)) return false;
  return labels[1] === serviceId;
}

/** Auth mode inferred from the gateway host: an OSC host (`*.osaas.io`) → `osc`, else `static`. */
export function inferTamsAuthMode(hostname: string): TamsAuthMode {
  return isOscHost(hostname) ? 'osc' : 'static';
}

export interface TamsTarget {
  gatewayUrl: string;
  authMode: TamsAuthMode;
  modeOverridden: boolean;
  /** `osc` only. */
  oscServiceId?: string;
}

/**
 * Validate the gateway URL + auth mode + service id together (spec §3.1
 * cross-field rules), shared by create and patch.
 *
 * - `authMode` omitted: inferred from the host (`modeOverridden: false`).
 * - `osc`: the host must be an https OSC host of `oscServiceId` (default
 *   `eyevinn-tams-gateway`), else Strom would refuse the build.
 * - `static`: refused for any OSC host — the OSC gateway only takes SATs.
 *
 * @throws {TamsConnectionInputError}
 */
export function validateTamsTarget(
  input: { gatewayUrl: string; authMode?: TamsAuthMode; oscServiceId?: string },
  trusted: readonly string[] = config.trustedTamsHosts,
): TamsTarget {
  const n = normalizeTamsGatewayUrl(input.gatewayUrl, trusted);
  const authMode = input.authMode ?? inferTamsAuthMode(n.hostname);
  const modeOverridden = input.authMode !== undefined;
  if (authMode === 'osc') {
    const oscServiceId = input.oscServiceId ?? DEFAULT_TAMS_OSC_SERVICE_ID;
    if (!n.https || !isOscServiceHost(n.hostname, oscServiceId)) {
      throw new TamsConnectionInputError(`osc auth needs an https OSC host of service ${oscServiceId}`);
    }
    return { gatewayUrl: n.gatewayUrl, authMode, modeOverridden, oscServiceId };
  }
  if (input.oscServiceId !== undefined) {
    throw new TamsConnectionInputError('oscServiceId is only used with authMode osc');
  }
  if (isOscHost(n.hostname)) {
    throw new TamsConnectionInputError('the OSC gateway only accepts OSC service tokens; use authMode osc');
  }
  return { gatewayUrl: n.gatewayUrl, authMode, modeOverridden };
}

// ---------------------------------------------------------------------------
// Resource view (spec §3.1) — built field by field, NEVER a spread of the doc
// ---------------------------------------------------------------------------

export interface TamsConnectionView {
  id: string;
  name: string;
  gatewayUrl: string;
  authMode: TamsAuthMode;
  modeOverridden: boolean;
  oscServiceId?: string;
  tokenSet: boolean;
  createdAt: string;
  updatedAt: string;
}

/**
 * The public view of a connection. Field by field on purpose (repo-patterns
 * "`toApi()` spreads the whole doc"): `tokenEnc` and any future secret-bearing
 * field can never leak through it.
 */
export function toTamsConnectionView(doc: TamsConnectionDoc): TamsConnectionView {
  return {
    id: doc._id,
    name: doc.name,
    gatewayUrl: doc.gatewayUrl,
    authMode: doc.authMode,
    modeOverridden: doc.modeOverridden === true,
    ...(doc.authMode === 'osc' ? { oscServiceId: doc.oscServiceId ?? DEFAULT_TAMS_OSC_SERVICE_ID } : {}),
    tokenSet: !!doc.tokenEnc,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

// ---------------------------------------------------------------------------
// Test probe (spec §3.1 `POST /api/v1/tams-connections/:id/test`)
// ---------------------------------------------------------------------------

export type TamsTestStage = 'credential' | 'connect' | 'auth' | 'response';

export type TamsTestResult =
  | { ok: true; stage: 'done'; latencyMs: number; gateway: { eventStreamMechanisms: string[] } }
  | { ok: false; stage: TamsTestStage; error: string };

function fail(stage: TamsTestStage, error: string): TamsTestResult {
  return { ok: false, stage, error };
}

/** `event_stream_mechanisms` entries are objects (`{ name, docs }`) in the TAMS spec; accept bare strings too. */
function eventStreamMechanisms(body: unknown): string[] {
  const raw = (body as { event_stream_mechanisms?: unknown } | null)?.event_stream_mechanisms;
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const m of raw) {
    if (typeof m === 'string') out.push(m);
    else if (m && typeof m === 'object' && typeof (m as { name?: unknown }).name === 'string') {
      out.push((m as { name: string }).name);
    }
  }
  return out;
}

/**
 * Check that open-live can authenticate to and reach the gateway:
 *   1. credential — `osc`: mint a SAT for `oscServiceId` from `config.oscPat`
 *      (10 s timeout in `getOscServiceToken`); `static`: decrypt the token (none
 *      set = no `Authorization`);
 *   2. `GET <gatewayUrl>/service` with the bearer, 5 s timeout, redirects NOT
 *      followed (a redirect must never carry the bearer to another host).
 * The host is re-checked against `TRUSTED_TAMS_HOSTS` first (the allowlist may
 * have changed since the connection was saved). Never throws; error texts are
 * fixed strings, never an upstream body, the token, the PAT or the SAT.
 */
export async function testTamsConnection(
  doc: Pick<TamsConnectionDoc | TamsStorageConnectionDoc, 'gatewayUrl' | 'authMode' | 'oscServiceId' | 'tokenEnc'>,
): Promise<TamsTestResult> {
  try {
    normalizeTamsGatewayUrl(doc.gatewayUrl);
  } catch (err) {
    return fail('connect', err instanceof Error ? err.message : 'gatewayUrl is not allowed');
  }

  let bearer: string | undefined;
  if (doc.authMode === 'osc') {
    const pat = config.oscPat;
    if (!pat) {
      return fail(
        'credential',
        'osc auth needs the instance OSC access token (OscAccessToken / OSC_PAT), which is not set on this instance',
      );
    }
    const serviceId = doc.oscServiceId ?? DEFAULT_TAMS_OSC_SERVICE_ID;
    try {
      bearer = await getOscServiceToken(pat, serviceId);
    } catch (err) {
      const m = /SAT exchange failed: (\d{3})/.exec(err instanceof Error ? err.message : '');
      return fail(
        'credential',
        m
          ? `The OSC token service refused to mint a ${serviceId} service access token (HTTP ${m[1]})`
          : 'The OSC token service could not be reached',
      );
    }
  } else if (doc.tokenEnc) {
    try {
      bearer = decryptTamsToken(doc.tokenEnc);
    } catch {
      return fail(
        'credential',
        'The stored token could not be decrypted (has the credential-encryption key changed?); set it again',
      );
    }
  }

  const started = Date.now();
  let res: Response;
  try {
    res = await fetch(`${doc.gatewayUrl}/service`, {
      method: 'GET',
      headers: { accept: 'application/json', ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
      redirect: 'manual',
      signal: AbortSignal.timeout(TAMS_TEST_TIMEOUT_MS),
    });
  } catch {
    return fail('connect', 'The TAMS gateway could not be reached (DNS, connection or timeout)');
  }
  const latencyMs = Date.now() - started;
  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel().catch(() => undefined);
    return fail(
      'auth',
      doc.authMode === 'osc'
        ? `The TAMS gateway rejected the OSC service access token (HTTP ${res.status}); is the gateway in the same OSC workspace as this instance?`
        : `The TAMS gateway rejected the token (HTTP ${res.status})`,
    );
  }
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => undefined);
    return fail('response', `The gateway answered with a redirect (HTTP ${res.status}); redirects are not followed`);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    return fail('response', `GET /service answered HTTP ${res.status}; is this a TAMS gateway URL?`);
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return fail('response', 'GET /service did not return JSON; is this a TAMS gateway URL?');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return fail('response', 'GET /service did not return a TAMS service description');
  }
  return { ok: true, stage: 'done', latencyMs, gateway: { eventStreamMechanisms: eventStreamMechanisms(body) } };
}
