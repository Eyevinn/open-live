import Fastify from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { timingSafeEqual } from 'crypto';
import { ZodError, toClientIssues } from './lib/zod.js';
import { config, isGuestCallingEnabled } from './config.js';
import { isExposableError } from './lib/config-error.js';
import {
  isGuestEligibleWhipReturnPath,
  looksLikeGuestToken,
  resolveGuestScope,
  type ResolvedGuestScope,
} from './lib/guest-scope.js';
import { isDbConnected } from './db/index.js';
import healthRoutes from './routes/health.js';
import statusRoutes from './routes/status.js';
import productionsRoutes from './routes/productions.js';
import sourcesRoutes from './routes/sources.js';
import pipelineRoutes from './routes/pipeline.js';
import macrosRoutes from './routes/macros.js';
import audioRoutes from './routes/audio.js';
import statsRoutes from './routes/stats.js';
import iceServersRoutes from './routes/ice-servers.js';
import whepProxyRoutes from './routes/whep-proxy.js';
import whipRoutes from './routes/whip.js';
import productionConfigsRoutes from './routes/production-configs.js';
import graphicsRoutes from './routes/graphics.js';
import outputsRoutes from './routes/outputs.js';
import recordingsRoutes from './routes/recordings.js';
import authRoutes from './routes/auth.js';
import gatewaysRoutes from './routes/gateways.js';
import storageConnectionsRoutes from './routes/storage-connections.js';
import tamsStatusRoutes from './routes/tams-status.js';
import intercomConnectionRoutes from './routes/intercom-connection.js';
import clipsRoutes from './routes/clips.js';
import guestsRoutes from './routes/guests.js';
import guestPageRoutes from './routes/guest-page.js';
import returnsRoutes from './routes/returns.js';
import usageRoutes from './routes/usage.js';
import configExportRoutes from './routes/config-export.js';
import configImportRoutes from './routes/config-import.js';
import controllerWs from './ws/controller.js';
import gatewayHeartbeatWs from './ws/gateway-heartbeat.js';

/**
 * Set by the shared-key onRequest gate below when a request on a guest-eligible
 * WHIP/return-picture path (issue #380) authenticates as a scoped guest invite
 * rather than the shared API_KEY. Route handlers (`whip.ts`, `returns.ts`) use
 * its presence to know the caller is guest-scoped — not full-access crew — and
 * apply the extra session-ownership checks that guest callers need (binding
 * `?session=` / `:sessionId` to their own resource) that crew callers do not.
 */
declare module 'fastify' {
  interface FastifyRequest {
    guestScope?: ResolvedGuestScope;
  }
}

// Routes exempt from the DB-availability guard (don't touch the DB).
// /api/v1/auth/token performs a SAT exchange and never touches CouchDB, so it
// must remain available even when the DB is down. It is deliberately NOT added
// to AUTH_EXEMPT_PATHS: it still requires the API key.
const DB_EXEMPT_PATHS = new Set(['/health', '/ready', '/api/v1/status', '/api/v1/server-info', '/api/v1/reconnect', '/api/v1/auth/token']);
// Routes exempt from API key auth (health probes + status used by the UI before auth is set up).
// /api/v1/reconnect is intentionally NOT exempt (#59): it triggers DB/Strom connection attempts
// and returns their reachability, so an unauthenticated caller could leak infrastructure status
// or exhaust connections. It is a mutating POST and the studio calls it via its authenticated
// api client, so requiring the API key here does not break the legitimate caller.
const AUTH_EXEMPT_PATHS = new Set(['/health', '/ready', '/api/v1/status']);

/**
 * Matches the inbound gateway heartbeat WS upgrade path
 * `/ws/gateways/:id/heartbeat` (issue #263, ADR-001). This socket is NOT gated
 * by the shared `API_KEY`: it authenticates with a per-gateway bearer token,
 * verified inside the WS handler (`src/ws/gateway-heartbeat.ts`). It is
 * therefore exempted from the shared-key onRequest gate below so the shared key
 * alone neither grants nor is required for heartbeat access. The per-gateway
 * token does not grant access to any other route.
 */
function isGatewayHeartbeatPath(path: string): boolean {
  return /^\/ws\/gateways\/[^/]+\/heartbeat$/.test(path);
}

/**
 * Matches the token-authed guest-join / guest-session routes
 * (`POST /api/v1/guests/:inviteId/join`, `DELETE /api/v1/guests/:inviteId/session`;
 * epic #208, issue #299). These are called by the guest browser via the invite
 * link and authenticate with a per-invite HMAC bearer token verified INSIDE the
 * handler (`src/routes/guests.ts`), NOT the shared `API_KEY`. They are therefore
 * exempted from the shared-key onRequest gate — mirroring the gateway heartbeat
 * exemption — so the shared key alone neither grants nor is required for guest
 * join. The invite token grants only that guest's WHIP input + session; it does
 * not grant access to any other route. The production-scoped invite-management
 * routes (`/api/v1/productions/:id/guests/...`) are deliberately NOT exempt: they
 * are operator/automation surfaces behind the shared key.
 */
function isGuestTokenAuthedPath(path: string): boolean {
  // join, slot (read-only: does the slot take WHIP), session (leave),
  // session/return (guest return-mode switch, #300), session/mute (guest mic
  // mute toggle, #382), session/status (the guest's own on-air flag, #592),
  // and the guest-scoped WHIP publish + its session
  // PATCH/DELETE, the return-picture WHEP + its teardown (issue #423) and the
  // commentator preview WHEP + its teardown — needed because the OSC ingress
  // gate only passes `^/api/v1/guests` (osaas-app#6143). Each handler verifies
  // the per-invite token itself (whip.ts / returns.ts), exactly like
  // join/session.
  // The talkback WHIP/WHEP proxy (issue #599, guest-talkback spec §3.2) is the
  // POST on `talkback/{whip|whep}` and the DELETE on its UUID-shaped session
  // child only: anything else under `talkback/` (a non-UUID tail, an extra
  // segment) stays behind the shared API_KEY.
  return /^\/api\/v1\/guests\/[^/]+\/(join|slot|session|session\/return|session\/mute|session\/status|whip|returns\/picture\/whep(?:\/[^/]+)?|previews\/[^/]+\/whep(?:\/[^/]+)?|talkback\/(?:whip|whep)(?:\/[0-9a-fA-F-]{36})?)$/.test(path);
}

// Sentinel subprotocols used to carry the API key through the
// Sec-WebSocket-Protocol header on browser WebSocket upgrades (#49). Browsers
// cannot set arbitrary headers on a WS handshake but can offer subprotocols via
// `new WebSocket(url, protocols)`, keeping the key out of the request URL (and
// therefore out of proxy/CDN/DevTools access logs).
//
// The client offers TWO subprotocols:
//   - WS_SUBPROTOCOL_MARKER            ("openlive.bearer") — a plain marker
//   - `${WS_SUBPROTOCOL_KEY_PREFIX}<key>` — carries the actual key
// The server reads the key from the second and echoes back only the plain
// marker, so the secret is never reflected into the handshake *response*
// header (which some proxies also log).
const WS_SUBPROTOCOL_MARKER = 'openlive.bearer';
const WS_SUBPROTOCOL_KEY_PREFIX = 'openlive.bearer.';

// Sentinel subprotocol the OSC platform's ingress gate uses to authenticate a
// WS upgrade on OSC-hosted deployments (issue open-live-studio#144,
// osaas-lib-orchestrator#263) — a generalization of the openlive.bearer scheme
// above so any OSC service can use it. The gate's /authenticate auth_request
// validates the SAT carried in `osc.bearer.<token>` *before* this request ever
// reaches this server, so — unlike WS_SUBPROTOCOL_KEY_PREFIX above — this app
// never extracts or checks the token itself; it only needs to echo the marker
// back in handleProtocols below so the browser doesn't fail the handshake for
// not getting one of its offered subprotocols back (same reason as #49).
const WS_OSC_BEARER_MARKER = 'osc.bearer';

/**
 * Selects which client-offered WS subprotocol (if any) this server echoes
 * back in the handshake response. The browser WebSocket API fails the
 * connection if the client offered subprotocols and the server's response
 * doesn't echo one of them (#49), so any recognized bearer marker — whether
 * this app's own openlive.bearer (self-hosted API_KEY, checked separately in
 * the onRequest hook below) or the platform's osc.bearer (validated upstream
 * by the OSC gate) — must be selected here for the handshake to succeed.
 */
export function selectWsSubprotocol(protocols: Set<string>): string | false {
  if (protocols.has(WS_SUBPROTOCOL_MARKER)) return WS_SUBPROTOCOL_MARKER;
  if (protocols.has(WS_OSC_BEARER_MARKER)) return WS_OSC_BEARER_MARKER;
  return false;
}

/**
 * Extracts the API key from a Sec-WebSocket-Protocol header value, if present.
 * The header is a comma-separated list of client-offered subprotocols; we look
 * for the `openlive.bearer.<key>` sentinel and return the `<key>` portion.
 * Returns undefined when the header is absent or carries no bearer subprotocol.
 */
function extractSubprotocolKey(header: string | string[] | undefined): string | undefined {
  if (!header) return undefined;
  const values = Array.isArray(header) ? header : header.split(',');
  for (const raw of values) {
    const proto = raw.trim();
    if (proto.startsWith(WS_SUBPROTOCOL_KEY_PREFIX)) {
      return proto.slice(WS_SUBPROTOCOL_KEY_PREFIX.length);
    }
  }
  return undefined;
}

// How a request presented its API key, for forensic audit logging (#51). This
// mirrors the two transports the auth hook accepts: the `Authorization: Bearer`
// header (REST / non-browser clients) and the `openlive.bearer.<key>`
// Sec-WebSocket-Protocol subprotocol (browser WS clients, #49). 'none' means no
// credential was presented on the request.
type AuthMethod = 'bearer' | 'ws-subprotocol' | 'none';

/**
 * Masks an API key for audit logging so a suspected-compromise investigation
 * can correlate which key was used WITHOUT ever persisting the secret itself.
 * Only a short suffix survives: `key_***<last4>`. Keys too short to safely
 * reveal a suffix (<8 chars) are fully masked as `key_***`.
 */
function maskCredential(key: string): string {
  if (key.length < 8) return 'key_***';
  return `key_***${key.slice(-4)}`;
}

/**
 * Derives the authentication context for an audit entry from the request
 * headers, truthfully reflecting how THIS server authenticates (#51):
 *   - `Authorization: Bearer <key>`            -> 'bearer'
 *   - `openlive.bearer.<key>` WS subprotocol   -> 'ws-subprotocol'
 *   - neither present                          -> 'none'
 * `maskedCred` is only set when a credential was actually presented, and never
 * contains the raw key — only the `maskCredential` suffix form.
 */
function deriveAuthContext(
  authorization: string | undefined,
  subprotocol: string | string[] | undefined
): { authMethod: AuthMethod; maskedCred?: string } {
  const bearerKey = authorization?.startsWith('Bearer ') ? authorization.slice(7) : undefined;
  if (bearerKey) {
    return { authMethod: 'bearer', maskedCred: maskCredential(bearerKey) };
  }
  const subprotocolKey = extractSubprotocolKey(subprotocol);
  if (subprotocolKey) {
    return { authMethod: 'ws-subprotocol', maskedCred: maskCredential(subprotocolKey) };
  }
  return { authMethod: 'none' };
}

/** Test seam: `logStream` receives the server's log lines (the key-never-leaks test, issue #599). */
export interface BuildServerOptions {
  logStream?: { write(line: string): void };
}

export async function buildServer(opts: BuildServerOptions = {}) {
  const fastify = Fastify({
    logger: {
      level: config.logLevel,
      ...(opts.logStream ? { stream: opts.logStream } : {}),
      // Defence-in-depth: strip credentials from any log object regardless of
      // call site, in case a raw flow/source/error escapes explicit redaction.
      // Field names mirror the sensitive keys in src/lib/log-redact.ts.
      // `address` is redacted because a token-in-URL authenticated HTML source
      // (Design D — ADR-003 / issue #315) carries an access token inside the
      // source `address`. `url` is intentionally NOT a global path here (it
      // would clobber every `req.url` in logs); the token-bearing cefsrc `url`
      // property is handled by safeFlowProjection + redactSensitive instead.
      redact: {
        paths: [
          'srt_uri',
          'passphrase',
          'streamid',
          'token',
          'secret',
          'signingSecret',
          'encryptionSecret',
          'secretKey',
          'secretKeyEnc',
          'address',
          // Talkback proxy's intercom-manager WHIP/WHEP Bearer (issue #599),
          // next to the other intercom credential (INTERCOM_MANAGER_TOKEN is
          // covered by the `token` paths).
          'INTERCOM_WHIP_AUTH_KEY',
          'intercomWhipAuthKey',
          '*.INTERCOM_WHIP_AUTH_KEY',
          '*.intercomWhipAuthKey',
          // Runtime intercom connection (issue #617): the stored ciphertext
          // fields, the write-only request fields and the resolved Bearer
          // source. Redact paths match exact keys, so each is named.
          'tokenEnc',
          'whipKeyEnc',
          'whipKey',
          'apiKey',
          'credential',
          '*.tokenEnc',
          '*.whipKeyEnc',
          '*.whipKey',
          '*.apiKey',
          '*.credential',
          // TAMS connections (OL-81, issue #645): the stored ciphertext is
          // `tokenEnc` (above); the write-only request field is `token` (the
          // `token` paths) and the Strom block property carrying a static
          // gateway token is `api_token`.
          'api_token',
          '*.api_token',
          '*.properties.api_token',
          // The OSC PAT pushed to Strom per flow (OL-81 #647, ADR-015 D7a):
          // the `PUT /api/osc/pat/{key}` body field and the config key.
          'pat',
          '*.pat',
          'oscPat',
          '*.oscPat',
          '*.srt_uri',
          '*.passphrase',
          '*.streamid',
          '*.token',
          '*.secret',
          '*.signingSecret',
          '*.encryptionSecret',
          '*.secretKey',
          '*.secretKeyEnc',
          '*.address',
          'req.headers.authorization',
          'headers.authorization',
          // osc-mode talkback with a WHIP key sends the intercom-manager SAT in
          // the `eyevinn-intercom-manager.sat` cookie (issue #766).
          'req.headers.cookie',
          'headers.cookie',
          'headers.Cookie',
          'sat',
          '*.sat',
        ],
        censor: '[REDACTED]',
      },
    },
    disableRequestLogging: true,
    // Prevent memory exhaustion via oversized request bodies (1 MB limit)
    bodyLimit: 1_048_576,
    // Trust the X-Forwarded-For header from the ingress proxy so that req.ip
    // resolves to the real client IP rather than the proxy's address.
    // Without this, the header is treated as user-controlled input, allowing
    // spoofed IPs to bypass rate limiting.
    trustProxy: true,
  });

  // CORS must be registered before Helmet so its onRequest hook runs first
  // and Access-Control-Allow-Origin is set before Helmet's hooks fire.
  //
  // When CORS_ORIGIN is unset we do NOT fall back to a permissive wildcard:
  // an unconfigured deployment must not silently allow cross-origin reads.
  // Instead we disable cross-origin access (origin: false) and warn loudly.
  // An explicit '*' still opts in to wildcard; a comma-separated list is
  // parsed into an allow-list.
  let corsOrigins: boolean | string[];
  if (config.corsOrigin === undefined) {
    fastify.log.warn(
      '[security] CORS_ORIGIN is not set — cross-origin requests are disabled. ' +
      'Set CORS_ORIGIN to your browser client origin (e.g. http://localhost:5173) ' +
      'or a comma-separated list of origins to enable CORS.'
    );
    corsOrigins = false;
  } else if (config.corsOrigin === '*') {
    corsOrigins = true;
  } else {
    corsOrigins = config.corsOrigin.split(',').map((o) => o.trim()).filter(Boolean);
  }
  await fastify.register(cors, {
    origin: corsOrigins,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    // Studio runs on a different origin, and browsers hide response headers
    // that are not CORS-safelisted unless they are exposed. Studio reads
    // Location from the talkback 201 to DELETE the session later, and
    // Retry-After from a 503 to back off.
    exposedHeaders: ['Location', 'Retry-After', 'ETag'],
    // The studio calls POST /api/v1/auth/token with `credentials: 'include'`
    // to ride the OSC proxy/same-origin session (open-live-studio's sat.ts).
    // With this false, @fastify/cors omits Access-Control-Allow-Credentials
    // entirely, which the browser reports as an empty header value and fails
    // the preflight for any credentialed request — independent of the origin
    // allow-list above. @fastify/cors reflects the specific request origin
    // (not a literal '*') when `origin: true`, so this is safe to combine
    // with the wildcard opt-in.
    credentials: true,
    maxAge: 86400,
    strictPreflight: true,
  });

  await fastify.register(helmet, {
    contentSecurityPolicy: {
      directives: { defaultSrc: ["'none'"], connectSrc: ["'self'"] },
    },
    // same-origin: this is a private JSON API, not a public CDN. cross-origin
    // reads are already selectively permitted via CORS preflight; a global
    // cross-origin CRP would additionally expose responses to no-cors fetches.
    crossOriginResourcePolicy: { policy: 'same-origin' },
    strictTransportSecurity: {
      maxAge: 31536000,
      includeSubDomains: true,
      preload: true,
    },
  });

  // Rate limiting — 200 requests per minute per IP on API routes; tight per-route limits on activate/WHIP/WHEP
  await fastify.register(rateLimit, {
    global: true,
    max: 200,
    timeWindow: '1 minute',
    // Skip health/ready probes — they are high-frequency and come from the cluster
    allowList: (req: { url: string }) => req.url === '/health' || req.url === '/ready',
    skipOnError: false,
    keyGenerator: (req: { ip: string }) => req.ip,
    errorResponseBuilder: (_req, context) => ({
      error: 'Too many requests',
      statusCode: 429,
      retryAfter: context.after,
    }),
  });

  await fastify.register(swagger, {
    openapi: {
      info: { title: 'Open Live API', version: '1.0.0', description: 'REST API for the Open Live broadcast production platform.' },
      components: {
        securitySchemes: {
          bearerAuth: { type: 'http', scheme: 'bearer' },
        },
      },
      security: [{ bearerAuth: [] }],
    },
  });

  await fastify.register(swaggerUi, {
    routePrefix: '/documentation',
    uiConfig: { docExpansion: 'list', deepLinking: true },
  });

  // The browser WebSocket API rejects the handshake unless the server echoes
  // one of the client-offered subprotocols back in Sec-WebSocket-Protocol. When
  // a client authenticates by offering the `openlive.bearer.<key>` subprotocol
  // (#49) or the platform's `osc.bearer.<sat>` subprotocol (open-live-studio#144),
  // we must select it so the connection is not torn down by the browser.
  await fastify.register(websocket, {
    options: {
      handleProtocols: selectWsSubprotocol,
    },
  });

  // Add basic JSON body parsing (built-in to Fastify)
  fastify.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    try {
      done(null, body ? JSON.parse(body as string) : {});
    } catch (e) {
      done(e instanceof Error ? e : new Error(String(e)), undefined);
    }
  });

  // Optional API key authentication — enabled when API_KEY env var is set.
  // Exempt: health/ready probes and the read-only status endpoint.
  //
  // How to pass the key:
  //   - REST / non-browser WS clients: `Authorization: Bearer <API_KEY>`.
  //   - Browser WebSocket clients: the JS `WebSocket` API cannot set custom
  //     headers, so the key travels in the `Sec-WebSocket-Protocol` request
  //     header (populated from the `new WebSocket(url, protocols)` subprotocol
  //     list) using the sentinel subprotocol `openlive.bearer.<API_KEY>`.
  //
  // The key is NEVER accepted via the `?key=` query string (#49): reverse
  // proxies, CDNs, and browser DevTools log the full request URL, so a static,
  // non-expiring key placed there leaks into access logs as permanent creds.
  // Both the Authorization header and Sec-WebSocket-Protocol header are already
  // redacted / omitted from request logging.
  if (config.apiKey) {
    // Captured here, outside the closure: TS narrows `config.apiKey` from
    // `string | undefined` to `string` at this `if`, but that narrowing does
    // not carry into the callback passed to addHook below (a new, separate
    // function scope), so `config.apiKey` inside it is still `string | undefined`.
    const apiKey = config.apiKey;
    fastify.addHook('onRequest', async (req, reply) => {
      const path = req.url.split('?')[0]!;
      if (AUTH_EXEMPT_PATHS.has(path)) return;
      // The gateway heartbeat WS authenticates with a per-gateway token inside
      // the handler (ADR-001), not the shared API key — so it must bypass this
      // shared-key gate. The `?key=` query string is still never accepted.
      if (isGatewayHeartbeatPath(path)) return;
      // The guest join/session routes authenticate with a per-invite HMAC token
      // inside the handler (issue #299), not the shared API key — so they must
      // bypass this shared-key gate. The invite token is scoped to that guest.
      if (isGuestTokenAuthedPath(path)) return;
      // Guard the REST API, the WebSocket controller, and the Swagger UI /
      // OpenAPI spec routes. The /ws/ prefix must be listed explicitly:
      // without it, /ws/productions/:id/controller bypasses auth entirely and
      // accepts live production commands unauthenticated. The /documentation
      // prefix must also be listed: Swagger UI and its specs
      // (/documentation, /documentation/json, /documentation/yaml) sit outside
      // /api/v1 and would otherwise expose the full API blueprint — route
      // signatures, schemas, and the bearer-auth config — unauthenticated even
      // when API_KEY is set.
      //
      // /metrics (issue #500) is a TOP-LEVEL path (the Prometheus convention),
      // so it must be listed explicitly here too: keeping it out of
      // AUTH_EXEMPT_PATHS is necessary but NOT sufficient — without this prefix
      // it would fall through the return below and be served anonymously,
      // leaking per-tenant GPU usage. It carries no guest-token exemption; the
      // shared key is the only credential it accepts.
      if (
        !req.url.startsWith('/api/v1') &&
        !req.url.startsWith('/ws/') &&
        !req.url.startsWith('/documentation') &&
        !req.url.startsWith('/metrics')
      ) {
        return;
      }

      const authHeader = req.headers['authorization'];
      const keyFromHeader = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined;
      // Browsers can't set the Authorization header on a WebSocket upgrade, but
      // they can set Sec-WebSocket-Protocol via `new WebSocket(url, protocols)`.
      // We carry the key there as the sentinel subprotocol
      // `openlive.bearer.<API_KEY>` instead of the (proxy-logged) ?key= query
      // string. The header is a comma-separated list of offered subprotocols.
      const keyFromSubprotocol = extractSubprotocolKey(req.headers['sec-websocket-protocol']);
      const provided = keyFromHeader ?? keyFromSubprotocol;

      const a = Buffer.from(provided ?? '');
      const b = Buffer.from(apiKey);
      const isApiKey = a.length === b.length && timingSafeEqual(a, b);
      if (isApiKey) return; // crew / OSC upstream — full access, any mixerInput, unchanged.

      // Guest invite token on the two guest-eligible WHIP/return-picture route
      // families (issue #380). This branch is mutually exclusive with the
      // API_KEY branch above and must never fall through to shared-key
      // semantics: it either fully authorizes the request (scoped to the
      // guest's own production + mixerInput) or replies 401/403 itself. A
      // caller that is neither a valid API_KEY nor an eligible guest token
      // still falls through to the default 401 below — this predicate must
      // never be widened to routes beyond the two families in guest-scope.ts.
      if (
        isGuestCallingEnabled() &&
        provided &&
        looksLikeGuestToken(provided) &&
        isGuestEligibleWhipReturnPath(path)
      ) {
        // Routing resolves before onRequest fires (Fastify life cycle), so
        // req.params is already populated here.
        const params = req.params as { id?: string; mixerInput?: string };
        const productionId = params.id;
        const mixerInput = params.mixerInput;
        if (!productionId || !mixerInput) {
          return reply.status(401).send({ error: 'Unauthorized', statusCode: 401 });
        }
        const scope = await resolveGuestScope(provided, productionId, mixerInput);
        if (!scope.ok) {
          return reply.status(scope.status).send({ error: scope.error, statusCode: scope.status });
        }
        req.guestScope = scope;
        return;
      }

      return reply.status(401).send({ error: 'Unauthorized', statusCode: 401 });
    });
  }

  // Audit log — structured entry for every mutating API call (POST/PUT/PATCH/DELETE)
  fastify.addHook('onResponse', async (req, reply) => {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return;
    if (!req.url.startsWith('/api/v1')) return;
    const ip = req.ip ?? '';
    // Record which credential authenticated the request (#51) so a suspected
    // key compromise can be traced. maskedCred only ever carries a masked
    // suffix — the raw key is never logged.
    const { authMethod, maskedCred } = deriveAuthContext(
      req.headers['authorization'],
      req.headers['sec-websocket-protocol']
    );
    fastify.log.info({
      audit: true,
      method: req.method,
      url: req.url.split('?')[0],
      status: reply.statusCode,
      ip,
      authMethod,
      ...(maskedCred ? { maskedCred } : {}),
    }, 'audit');
  });

  // Reject DB-dependent routes when database is unavailable
  fastify.addHook('onRequest', async (req, reply) => {
    const path = req.url.split('?')[0]!;
    if (!isDbConnected() && req.url.startsWith('/api/v1') && !DB_EXEMPT_PATHS.has(path)) {
      reply.status(503).send({ error: 'Database unavailable — please check your CouchDB is running' });
    }
  });

  // Error handler — never leak internal details (stack traces, DB errors, Strom internals) on 5xx
  fastify.setErrorHandler((error: Error & { statusCode?: number }, _req, reply) => {
    if (error instanceof ZodError) {
      // Issues keep their zod 3 client shape (src/lib/zod.ts, issue #722).
      return reply.status(400).send({ error: 'Validation error', issues: toClientIssues(error.issues), statusCode: 400 });
    }
    const statusCode = error.statusCode ?? 500;
    fastify.log.error(error);
    // For 4xx we expose the message (it's validation/not-found feedback for the caller).
    // For 5xx we return a generic message to avoid leaking internals — except an
    // error that explicitly opts in via `expose: true` (e.g. ConfigurationError,
    // #349), whose message is a deliberately safe operator-facing config hint
    // (names the missing env var, never a secret or stack trace).
    const clientMessage =
      statusCode < 500 || isExposableError(error) ? error.message : 'An internal error occurred';
    reply.status(statusCode).send({ error: clientMessage, statusCode });
  });

  await fastify.register(healthRoutes);
  await fastify.register(statusRoutes);
  await fastify.register(productionsRoutes);
  await fastify.register(sourcesRoutes);
  await fastify.register(pipelineRoutes);
  await fastify.register(macrosRoutes);
  await fastify.register(audioRoutes);
  await fastify.register(statsRoutes);
  await fastify.register(iceServersRoutes);
  await fastify.register(whepProxyRoutes);
  await fastify.register(whipRoutes);
  await fastify.register(productionConfigsRoutes);
  await fastify.register(graphicsRoutes);
  await fastify.register(outputsRoutes);
  await fastify.register(recordingsRoutes);
  await fastify.register(authRoutes);
  await fastify.register(gatewaysRoutes);
  await fastify.register(storageConnectionsRoutes);
  await fastify.register(intercomConnectionRoutes);
  await fastify.register(tamsStatusRoutes);
  await fastify.register(clipsRoutes);
  await fastify.register(guestsRoutes);
  await fastify.register(guestPageRoutes);
  await fastify.register(returnsRoutes);
  await fastify.register(usageRoutes);
  await fastify.register(configExportRoutes);
  await fastify.register(configImportRoutes);
  await fastify.register(controllerWs);
  await fastify.register(gatewayHeartbeatWs);

  return fastify;
}
