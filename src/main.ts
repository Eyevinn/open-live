import { config, objectStorageMissingVars } from './config.js';
import { startIdleWatchdog } from './services/idle-watchdog.js';
import { startFlowHealth } from './services/flow-health.js';
import { startWhipIngestRelay, stopWhipIngestRelay } from './services/whip-ingest-relay.js';
import { startGpuUsageSweep, stopGpuUsageSweep } from './services/gpu-usage.js';
import { stopTamsCredentialSweep } from './services/tams-credential-sweep.js';
import { startPortReservation, stopPortReservation, deriveOwnerId } from './services/port-reservation.js';
import { sourceChecks } from './services/source-check.js';
import { StromClient } from './lib/strom.js';
import { getStromToken } from './lib/strom-token.js';
import { warmStromCapabilities } from './services/strom-capabilities.js';
import { connectDbAndInit, startDbConnectRetry, stopDbConnectRetry } from './lib/post-connect-init.js';
import { buildServer } from './server.js';
import { isFatalStartupError } from './lib/fatal-startup-error.js';
import { warnIfTamsConnectionKeySet } from './lib/tams-connection.js';
import { warnIfRemovedStorageBitrateEnvSet } from './lib/storage-encode-bitrate.js';

async function main() {
  // API_KEY is required in production. Without it every route is unauthenticated,
  // allowing any client that can reach port 3000 to create, modify, and delete
  // productions. Omitting API_KEY is intentional only when TRUST_EXTERNAL_AUTH
  // acknowledges that another layer (e.g. OSC's reverse proxy) handles auth
  // instead. NODE_ENV is deliberately NOT used as that signal: it reflects the
  // deployment tier, not the auth architecture, and OSC-hosted deployments
  // always run with NODE_ENV=production regardless of whether they sit behind
  // that reverse proxy — so NODE_ENV alone can't distinguish "no auth wall" from
  // "auth handled externally".
  if (!config.apiKey) {
    if (process.env['NODE_ENV'] === 'production' && !config.trustExternalAuth) {
      throw new Error(
        'API_KEY must be set in production deployments. ' +
        'Without it all API routes are unauthenticated. ' +
        'Set API_KEY to a strong random secret, or set TRUST_EXTERNAL_AUTH=true ' +
        'if this deployment intentionally relies on an external auth layer ' +
        '(e.g. the OSC reverse proxy).'
      );
    } else {
      console.warn(
        '[security] API_KEY is not set — all /api/v1 routes are unauthenticated. ' +
        'Set API_KEY before deploying to production.'
      );
    }
  }

  // PUBLIC_BASE_URL is required in production to prevent X-Forwarded-Host injection.
  // Without it, the activation endpoint derives the public WHIP URL from the raw
  // X-Forwarded-Host header, which an attacker can forge to redirect camera streams
  // to an attacker-controlled server (CVE category: host-header injection).
  if (!config.publicBaseUrl) {
    if (process.env['NODE_ENV'] === 'production') {
      throw new Error(
        'PUBLIC_BASE_URL must be set in production deployments. ' +
        'Without it the activation endpoint derives WHIP endpoint URLs from the ' +
        'X-Forwarded-Host request header, enabling host-header injection attacks.'
      );
    } else {
      console.warn(
        '[security] PUBLIC_BASE_URL is not set. WHIP endpoint URLs will be derived ' +
        'from request headers (X-Forwarded-Host / Host). Set PUBLIC_BASE_URL to the ' +
        'externally reachable URL of this service before deploying to production.'
      );
    }
  }

  // Credential storage (issue #349): the crypto modules fail closed in
  // production (ADR-003 Decision 4) — with no encryption key set, any request
  // that would store an HTML-source header credential or an SRT passphrase is
  // refused with a 503 config error rather than stored in plaintext. Warn once
  // at startup so operators learn about the misconfiguration before a user hits
  // it, instead of only discovering it from a failed save. HTML_AUTH_KEY falls
  // back to SRT_PASSPHRASE_KEY, so either one satisfies both crypto paths.
  if (
    process.env['NODE_ENV'] === 'production' &&
    !process.env['HTML_AUTH_KEY'] &&
    !process.env['SRT_PASSPHRASE_KEY']
  ) {
    console.warn(
      '[credential-storage] Neither HTML_AUTH_KEY nor SRT_PASSPHRASE_KEY is set. ' +
      'Storing HTML-source header credentials or SRT passphrases will fail closed ' +
      'with a 503 (credentials are never stored in plaintext). Set HTML_AUTH_KEY ' +
      '(or SRT_PASSPHRASE_KEY) to a 32-byte base64/hex key to enable credential storage.'
    );
  }

  // OL-82 (docs/specs/tams-storage-output.md §9.1): TAMS tokens moved to the
  // storage-connection key source. Warn once if the removed variable is still
  // set; the message names the variables only, never a value.
  warnIfTamsConnectionKeySet((msg) => console.warn(`[tams] ${msg}`));

  // OL-93 (issue #683): one storage encode bitrate rule replaced
  // RECORDING_INPUT_VIDEO_BITRATE_KBPS and TAMS_VIDEO_BITRATE_KBPS. One warning
  // per variable still set; the instance starts normally.
  warnIfRemovedStorageBitrateEnvSet((msg) => console.warn(`[storage-encode] ${msg}`));

  // A partial MinIO config is treated as no object storage: recordings stay on
  // Strom and are never uploaded. Warn so a typo'd or forgotten var is visible.
  const missingStorageVars = objectStorageMissingVars();
  if (missingStorageVars.length > 0) {
    console.warn(
      `[recording] Object storage is partially configured (missing ${missingStorageVars.join(', ')}). ` +
      'Recordings will stay on Strom and will not be uploaded. Set all of MINIO_ENDPOINT, ' +
      'MINIO_ACCESS_KEY, MINIO_SECRET_KEY and MINIO_BUCKET to upload, or unset them all.'
    );
  }

  const app = await buildServer();

  // Post-connect init (key bootstraps, migrations, reconcile, upload resume)
  // lives in one idempotent helper shared with /api/v1/reconnect (issue #581).
  // If CouchDB is unreachable at startup, keep serving and retry in the
  // background so the instance recovers without a restart.
  // A FatalStartupError (a bad setting such as an invalid COUCHDB_NAME with no
  // `open-live` data to fall back to, OL-49) is not retried: the process exits.
  const exitOnFatal = (): void => {
    setTimeout(() => process.exit(1), 5000).unref();
    process.exit(1);
  };
  try {
    await connectDbAndInit(app.log);
  } catch (err: any) {
    if (isFatalStartupError(err)) {
      app.log.fatal('[db] %s', err.message);
      exitOnFatal();
    }
    app.log.error('[db] Failed to connect to CouchDB — continuing without database, retrying in background (status: %s)', err?.statusCode ?? err?.message ?? 'unknown');
    startDbConnectRetry(app.log, exitOnFatal);
  }

  startIdleWatchdog(app.log);
  // End a production whose Strom flow stops on an error (issue #697).
  startFlowHealth(app.log);
  // Per-source WHIP ingest state from Strom's WHIP session events (issue #440).
  startWhipIngestRelay(app.log);
  // Shared-GPU usage settle sweep (issue #500). No-op unless metering is enabled
  // (`isGpuMeteringEnabled()`: explicit GPU_POOL, or the platform default for a
  // managed shared-Strom instance, issues #537/#547, always on), so self-hosted / BYO-Strom
  // deployments are unchanged. Reconcile has already run
  // above, so a production found still live after a restart has kept its
  // activatedAt and the first sweep accrues the hours elapsed across the downtime
  // from the recorded start, not from zero.
  // It also sets the accrual floor (issue #535) from the persisted metering
  // `enabledAt` marker before the server listens, so nothing from before
  // metering was enabled on this instance is ever reported.
  await startGpuUsageSweep(app.log);
  startPortReservation(app.log);
  // Ask Strom about its capabilities (SRT modes, relays) now, so no request has to wait for it.
  warmStromCapabilities();
  // Source checks (issue #738, spec source-check.md §2.7 layer 4): no check of
  // this process can be running yet, so delete every check flow this instance
  // left on Strom. Not awaited; Strom unreachable = skipped.
  void (async () => {
    const token = await getStromToken(config.stromToken).catch(() => undefined);
    const strom = new StromClient({ baseUrl: config.stromUrl, token: token ?? undefined });
    await sourceChecks.sweep(strom, deriveOwnerId(config), app.log, { all: true });
  })().catch((err: unknown) => app.log.warn({ err }, 'source check startup sweep failed'));
  await app.listen({ port: config.port, host: '0.0.0.0' });

  // Graceful shutdown: release the Strom port lease so the range is free for
  // the next instance, then close the server. Force-exit if it stalls.
  const onSignal = (signal: NodeJS.Signals): void => {
    app.log.info({ signal }, 'Shutting down');
    setTimeout(() => process.exit(1), 5000).unref();
    void (async () => {
      stopGpuUsageSweep();
      stopWhipIngestRelay();
      stopTamsCredentialSweep();
      stopDbConnectRetry();
      // Abort running source checks and give their flow deletes up to 3 s.
      await sourceChecks.shutdown(3000);
      await stopPortReservation(app.log);
      await app.close();
      process.exit(0);
    })();
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
}

const shutdown = (err: unknown, origin: string): void => {
  console.error({ err, origin }, 'Fatal error — shutting down');
  // Force-exit if graceful shutdown stalls
  setTimeout(() => process.exit(1), 5000).unref();
  process.exit(1);
};

process.on('uncaughtException', (err, origin) => shutdown(err, origin));
process.on('unhandledRejection', (reason) => shutdown(reason, 'unhandledRejection'));

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
