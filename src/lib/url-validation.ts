/**
 * URL validation helpers for security-sensitive inputs.
 *
 * Rules:
 * - httpUrlOnly: allow only http/https schemes with no private-IP targets
 * - graphicUrl:  httpUrlOnly OR safe data: image URIs (no svg, no text/html)
 * - srtUrl:      srt:// scheme (reject private/internal hosts; listener form allowed)
 *                or srt+relay://<id>[@<relay>] (an SRT relay session Strom resolves)
 */

import { checkSrtUriAsGStreamerReads, gstUnescape } from './srt-uri-check.js';
import { isSrtRelayAddress, isValidSrtRelayName, SRT_RELAY_AUTO_ID, SRT_RELAY_EXPLICIT_ID_RE, SRT_RELAY_FORBIDDEN_PARAMS } from './srt-relay.js';

/**
 * Returns true if the given host is an IP literal in a private, loopback,
 * link-local, or internal range that must not be reachable via SSRF.
 *
 * Covered ranges:
 * - IPv4: 10/8, 172.16/12, 192.168/16, 127/8 (loopback), 169.254/16 (link-local),
 *   0.0.0.0
 * - IPv6: ::1 (loopback), fe80::/10 (link-local), fc00::/7 (unique-local)
 * - IPv4-mapped IPv6: ::ffff:a.b.c.d (evaluated as the embedded IPv4 address) —
 *   in BOTH forms the WHATWG URL parser can produce: dotted-decimal
 *   (::ffff:127.0.0.1) and the two-hextet hex form it normalizes bracketed
 *   literals to (`new URL('http://[::ffff:169.254.169.254]/').hostname` is
 *   `[::ffff:a9fe:a9fe]`, not the dotted form) — checking only the former
 *   lets a bracketed IPv4-mapped literal sail straight through.
 *
 * Non-IP hostnames (public DNS names) are NOT flagged here — DNS resolution is out
 * of scope for this synchronous validator; this blocks the direct-IP SSRF vector.
 * The `localhost` hostname (not an IP literal) is handled separately by
 * `BLOCKED_HOSTNAMES` in `httpUrlOnly`.
 *
 * Regression coverage for the #58 bypass set (IPv6 ULA fc00::/7, IPv4-mapped
 * ::ffff: private ranges, 0.0.0.0, and the localhost hostname) lives in
 * `src/__tests__/url-validation.test.ts`.
 */
export function isPrivateHost(hostname: string): boolean {
  // Strip surrounding brackets from IPv6 literals and normalise case.
  const host = hostname.trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) return false;

  // IPv4-mapped IPv6, dotted-decimal form, e.g. ::ffff:127.0.0.1.
  const mappedDotted = host.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (mappedDotted) {
    return isPrivateIPv4(mappedDotted[1]!);
  }

  // IPv4-mapped IPv6, hex-hextet form, e.g. ::ffff:a9fe:a9fe (== 169.254.169.254).
  // This is the form the URL parser actually produces for a bracketed literal.
  const mappedHex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1]!, 16);
    const lo = parseInt(mappedHex[2]!, 16);
    const dotted = [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join('.');
    return isPrivateIPv4(dotted);
  }

  if (host.includes(':')) {
    return isPrivateIPv6(host);
  }

  return isPrivateIPv4(host);
}

/**
 * True if `host` is a dotted-quad IPv4 literal in a private/loopback/link-local range.
 * Returns false for anything that is not a valid IPv4 literal (e.g. DNS names).
 */
function isPrivateIPv4(host: string): boolean {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const octets = m.slice(1, 5).map(Number);
  if (octets.some((n) => n > 255)) return false;
  const [a, b] = octets as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8 ("this host")
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  return false;
}

/**
 * True if `host` is an IPv6 literal in the loopback, link-local (fe80::/10),
 * or unique-local (fc00::/7) ranges. `host` is expected lower-cased and unbracketed.
 */
function isPrivateIPv6(host: string): boolean {
  if (host === '::1') return true; // loopback
  if (host === '::') return true; // unspecified
  const first = host.split(':')[0] ?? '';
  // Unique-local fc00::/7 -> first hextet in fc00..fdff.
  if (/^f[cd][0-9a-f]{0,2}$/.test(first)) return true;
  // Link-local fe80::/10 -> first hextet in fe80..febf.
  if (/^fe[89ab][0-9a-f]$/.test(first)) return true;
  return false;
}

/**
 * Hostnames that resolve to loopback/link-local/internal addresses but are not
 * themselves IP literals, so `isPrivateHost()` cannot catch them.
 */
export const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata.google.internal', // GCP metadata endpoint
]);

/**
 * Normalises a host for allowlist matching the SAME way `isPrivateHost()` does:
 * trims, strips IPv6 brackets, lowercases, and canonicalises an IPv4-mapped IPv6
 * literal (both `::ffff:a.b.c.d` and the `::ffff:hi:lo` hex-hextet form) to its
 * embedded dotted IPv4 — so `::ffff:192.168.1.5` matches a `192.168.1.0/24`
 * allowlist entry (closing the same mapped-address gap #58 covered).
 */
function canonicalHostForMatch(hostname: string): string {
  const host = hostname.trim().replace(/^\[|\]$/g, '').toLowerCase();
  const mappedDotted = host.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (mappedDotted) return mappedDotted[1]!;
  const mappedHex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1]!, 16);
    const lo = parseInt(mappedHex[2]!, 16);
    return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join('.');
  }
  return host;
}

/** Parses a dotted-quad IPv4 literal to a 32-bit unsigned int, or null if invalid. */
function ipv4ToInt(host: string): number | null {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const octets = m.slice(1, 5).map(Number);
  if (octets.some((n) => n > 255)) return null;
  return ((octets[0]! << 24) | (octets[1]! << 16) | (octets[2]! << 8) | octets[3]!) >>> 0;
}

/**
 * Expands an IPv6 literal (supporting one `::` run and a trailing embedded IPv4)
 * to a 128-bit BigInt, or null if malformed.
 */
function ipv6ToBigInt(host: string): bigint | null {
  let text = host;
  // A trailing embedded IPv4 (e.g. ::ffff:1.2.3.4) → two hextets.
  const v4 = text.match(/(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (v4) {
    const asInt = ipv4ToInt(v4[1]!);
    if (asInt === null) return null;
    const hi = (asInt >>> 16) & 0xffff;
    const lo = asInt & 0xffff;
    text = text.slice(0, v4.index) + hi.toString(16) + ':' + lo.toString(16);
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0]!.split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1]!.split(':') : [];
  const missing = 8 - (head.length + tail.length);
  if (halves.length === 1) {
    if (head.length !== 8) return null;
  } else if (missing < 0) {
    return null;
  }
  const groups = halves.length === 2
    ? [...head, ...Array(missing).fill('0'), ...tail]
    : head;
  if (groups.length !== 8) return null;
  let result = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    result = (result << 16n) | BigInt(parseInt(g, 16));
  }
  return result;
}

/**
 * True iff `hostname` (an IP literal) matches a `TRUSTED_*_HOSTS` allowlist
 * entry — bare IP literal (exact, normalised equality) or CIDR range
 * (`a.b.c.d/len` IPv4 prefix, `x::/len` IPv6 prefix). Non-IP hostnames (public
 * DNS names) NEVER match, consistent with `isPrivateHost()` which only reasons
 * about IP literals. Malformed entries never match (fail-closed).
 *
 * Shared between SSRF allowlists (the storage-connection `TRUSTED_STORAGE_HOSTS`
 * gate today; the SRT `TRUSTED_SRT_HOSTS` gate reuses the same matcher when that
 * spec is implemented) so there is ONE SSRF matching implementation to audit
 * (ADR-009 Decision 2).
 */
export function isTrustedHost(hostname: string, trusted: readonly string[]): boolean {
  const host = canonicalHostForMatch(hostname);
  const hostV4 = ipv4ToInt(host);
  const hostV6 = hostV4 === null ? ipv6ToBigInt(host) : null;
  // Only IP-literal hosts are ever matched — a public DNS name is never a
  // "trusted private host" (consistent with `isPrivateHost()`, which only
  // reasons about IP literals).
  if (hostV4 === null && hostV6 === null) return false;
  for (const rawEntry of trusted) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    const slash = entry.indexOf('/');
    if (slash === -1) {
      // Bare literal: exact normalised equality.
      if (canonicalHostForMatch(entry) === host) return true;
      continue;
    }
    const base = entry.slice(0, slash).replace(/^\[|\]$/g, '');
    const len = Number(entry.slice(slash + 1));
    if (!Number.isInteger(len) || len < 0) continue;
    if (base.includes(':')) {
      // IPv6 CIDR.
      if (hostV6 === null || len > 128) continue;
      const baseInt = ipv6ToBigInt(base);
      if (baseInt === null) continue;
      const shift = BigInt(128 - len);
      if ((hostV6 >> shift) === (baseInt >> shift)) return true;
    } else {
      // IPv4 CIDR.
      if (hostV4 === null || len > 32) continue;
      const baseInt = ipv4ToInt(base);
      if (baseInt === null) continue;
      // `>>> 0` keeps it unsigned; a /0 mask is the whole space.
      const mask = len === 0 ? 0 : (0xffffffff << (32 - len)) >>> 0;
      if ((hostV4 & mask) >>> 0 === (baseInt & mask) >>> 0) return true;
    }
  }
  return false;
}

/**
 * Validates an operator-supplied storage-connection endpoint against SSRF
 * (ADR-009 Decision 2, spec §5). Normalises the endpoint to `host[:port]`
 * exactly as `minioTargetFromConfig()` does (strips an http/https scheme and
 * trailing slashes), then rejects a host that `isPrivateHost()` flags UNLESS it
 * matches `trustedStorageHosts` (bare IP literal or CIDR). Also rejects the
 * well-known internal hostnames `isPrivateHost` cannot catch (`localhost`,
 * `metadata.google.internal`). Returns the normalised `host[:port]` on success.
 *
 * Default (empty allowlist): every private/loopback/link-local endpoint is
 * rejected — the safe cloud/OSC posture. DNS-name endpoints are NOT resolved
 * synchronously (same limitation as `httpUrlOnly`/`isPrivateHost`); this blocks
 * the direct-IP-literal vector.
 */
export function storageEndpointHost(
  endpoint: string,
  trustedStorageHosts: readonly string[] = [],
): string {
  let normalised = endpoint.trim();
  const schemeMatch = /^(https?):\/\/(.+)$/i.exec(normalised);
  if (schemeMatch) normalised = schemeMatch[2]!;
  normalised = normalised.replace(/\/+$/, '');
  if (!normalised) throw new Error('Storage endpoint must not be empty');
  // Split host[:port], supporting a bracketed IPv6 literal.
  let host: string;
  const bracketed = normalised.match(/^\[([^\]]*)\](?::\d+)?$/);
  if (bracketed) {
    host = bracketed[1]!;
  } else {
    host = normalised.replace(/:\d+$/, '');
  }
  if (isPrivateHost(host) && !isTrustedHost(host, trustedStorageHosts)) {
    throw new Error(
      'endpoint resolves to a private/loopback/link-local address; ' +
        'add its host or CIDR to TRUSTED_STORAGE_HOSTS to allow it',
    );
  }
  if (BLOCKED_HOSTNAMES.has(host.toLowerCase())) {
    throw new Error(
      'endpoint resolves to a private/loopback/link-local address; ' +
        'add its host or CIDR to TRUSTED_STORAGE_HOSTS to allow it',
    );
  }
  return normalised;
}

/**
 * SSRF gate for an operator-supplied TAMS gateway URL (OL-81, spec
 * `docs/specs/tams-capture.md` §5.2, ADR-015 D7, ADR-009 D2). open-live sends a
 * Bearer to it (`/test`) and Strom writes media to it, so:
 *
 * - it must parse as an absolute `http:`/`https:` URL (special scheme, so
 *   `new URL()` is safe here — repo-patterns "`new URL()` on non-special
 *   schemes");
 * - user info (`user:pass@`) is refused;
 * - a host `isPrivateHost()` flags (private/loopback/link-local IP literal) or a
 *   well-known internal name (`localhost`, cloud metadata) is refused unless the
 *   host matches `TRUSTED_TAMS_HOSTS` with the shared `isTrustedHost()` matcher;
 * - `http:` is accepted only for a trusted host — every public gateway is HTTPS.
 *
 * DNS names are not resolved (same limitation as the storage gate). Returns the
 * lower-cased hostname (IPv6 brackets stripped). Throws an `Error` whose message
 * is safe to return in a 400 and never contains the URL itself.
 */
export function tamsGatewayHost(url: string, trustedTamsHosts: readonly string[] = []): string {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    throw new Error('gatewayUrl is not a valid absolute URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('gatewayUrl must use https');
  }
  if (parsed.username || parsed.password) {
    throw new Error('gatewayUrl must not contain user info');
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) throw new Error('gatewayUrl must have a host');
  const trusted = isTrustedHost(host, trustedTamsHosts);
  if ((isPrivateHost(host) || BLOCKED_HOSTNAMES.has(host)) && !trusted) {
    throw new Error(
      'gatewayUrl points at a private/loopback/link-local address; ' +
        'add its IP or CIDR to TRUSTED_TAMS_HOSTS to allow it',
    );
  }
  if (parsed.protocol === 'http:' && !trusted) {
    throw new Error('gatewayUrl must use https (http is only allowed for a host in TRUSTED_TAMS_HOSTS)');
  }
  return host;
}

/**
 * Throws if the URL is not a safe http/https URL.
 * Rejects private/loopback/link-local/internal IP literals (via `isPrivateHost`,
 * which also catches IPv4-mapped IPv6 such as ::ffff:169.254.169.254 — the AWS
 * IMDS bypass an IPv4-only regex would miss) and well-known SSRF hostnames.
 */
export function httpUrlOnly(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid URL: ${url}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Disallowed URL scheme "${parsed.protocol}" — only http/https allowed`);
  }
  if (!parsed.hostname) {
    throw new Error('URL must have a hostname');
  }
  // Strip surrounding brackets from IPv6 literals (e.g. [::1] → ::1)
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isPrivateHost(hostname)) {
    throw new Error(`URL hostname "${hostname}" is in a private/reserved IP range — SSRF blocked`);
  }
  if (BLOCKED_HOSTNAMES.has(hostname.toLowerCase())) {
    throw new Error(`URL hostname "${hostname}" is not allowed — SSRF blocked`);
  }
}

/**
 * Returns the effective TCP port for a URL, resolving protocol defaults when the
 * port is omitted (443 for https, 80 for http).
 *
 * Security note: a bare `url.port` is the empty string when no explicit port is
 * given, so comparing `a.port !== b.port` short-circuits to "equal" whenever
 * EITHER side omits its port — letting an attacker target an arbitrary port on
 * the Strom host (SSRF + Bearer-token exfiltration). Always compare via this
 * helper so a missing port is normalised to the protocol default first.
 */
export function effectivePort(u: URL): string {
  if (u.port) return u.port;
  return u.protocol === 'https:' ? '443' : '80';
}

/**
 * Throws unless `targetUrl` is same-origin with `baseUrl` for proxying to Strom:
 * same http/https scheme, identical hostname, and identical *canonical* port.
 * Prevents SSRF and Strom Bearer-token exfiltration to attacker-chosen
 * hosts/ports. `label` customises the error messages (e.g. "Target URL",
 * "Session URL").
 */
export function assertSameStromOrigin(targetUrl: string, baseUrl: string, label = 'Target URL'): void {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    throw new Error(`Invalid ${label.toLowerCase()}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${label} must use http or https`);
  }
  const strom = new URL(baseUrl);
  if (parsed.hostname !== strom.hostname) {
    throw new Error(`${label} host does not match configured Strom host`);
  }
  if (effectivePort(parsed) !== effectivePort(strom)) {
    throw new Error(`${label} port does not match configured Strom port`);
  }
}

export const ALLOWED_DATA_MIME = /^data:image\/(png|jpeg|gif|webp)[;,]/i;
const BLOCKED_SCHEMES = /^(file|javascript|ftp|gopher|chrome|about|data:application):/i;

/**
 * Throws if the value is not a safe graphic URL.
 * Accepts: http/https URLs or data:image/(png|jpeg|gif|webp) base64 URIs.
 * Rejects: data:text/html (JS execution risk in CEF), file://, javascript:, data:application/*, etc.
 * HTML overlay sources must be served from a trusted https:// URL, not inline data URIs.
 */
export function graphicUrl(url: string): void {
  if (BLOCKED_SCHEMES.test(url)) {
    throw new Error(`Disallowed URL scheme in graphic URL`);
  }
  if (url.startsWith('data:')) {
    if (!ALLOWED_DATA_MIME.test(url)) {
      throw new Error('Only data:image/(png|jpeg|gif|webp) URIs are allowed for graphics; HTML overlays must use an https:// URL');
    }
    return;
  }
  // Otherwise must be a safe http/https URL with no private IP
  httpUrlOnly(url);
}

// Strict allowlist: srt://<host>:<port>[?params] or srt://:<port>[?params] (bind all interfaces)
// Host: alphanumeric, dots, hyphens, or IPv6 bracketed address
// Port: 1–5 digits
// Query: alphanumeric and safe URL chars only — no control characters, no double
// quote, no backslash, no space, no angle brackets. ! * ' ( ) ~ are allowed:
// encodeURIComponent leaves them unescaped (RFC 3986 unreserved/sub-delims), so
// a passphrase that contains them arrives as written from the studio, gateways
// and Companion; GStreamer and Strom pass them through unchanged. The address
// only ever travels as JSON (to CouchDB and Strom), never into a shell or HTML.
const SRT_QUERY_CHARS = "A-Za-z0-9._\\-=&%+!*'()~";
const SRT_URL_RE = new RegExp(`^srt:\\/\\/(([A-Za-z0-9.\\-]|\\[[0-9a-fA-F:]+\\])*:\\d{1,5})(\\?[${SRT_QUERY_CHARS}]+)?$`);

// SRT (libsrt) requires the stream-encryption passphrase to be 10–80 bytes.
// Enforcing this at the API boundary turns a generic GStreamer "Pipeline state
// change failed" 500 at activation into a clear 400 at create/patch (issue #261).
// Measured in decoded UTF-8 bytes. A new address also gets the full GStreamer
// check in srt-uri-check.ts; a stored one only this check.
const SRT_PASSPHRASE_MIN = 10;
const SRT_PASSPHRASE_MAX = 80;

/** Matches the passphrase param in an SRT URI query string (case-insensitive). */
const SRT_PASSPHRASE_RE = /[?&]passphrase=([^&]*)/i;

// srt+relay://<id>[@<relay>][?params]: same query charset as SRT_URL_RE. The
// id and relay name are checked separately (SRT_RELAY_EXPLICIT_ID_RE,
// isValidSrtRelayName) so their errors can be specific.
// The scheme is case-insensitive, as in parseSrtRelayAddress() and in Strom.
const SRT_RELAY_URL_RE = new RegExp(`^srt\\+relay:\\/\\/([^?#]*)(\\?[${SRT_QUERY_CHARS}]+)?$`, 'i');

/**
 * Throws if the value is not a valid SRT URL.
 *
 * The hostless listener form (`srt://:PORT`, binds all interfaces) is allowed.
 * URLs whose host is a private/loopback/link-local/internal IP are rejected to
 * prevent SSRF from the GStreamer pipeline to internal services.
 *
 * A relay address (`srt+relay://<id>[@<relay>][?params]`, see `lib/srt-relay.ts`)
 * is accepted too, including `srt+relay://auto` (server generates the id). The
 * relay name is 1–32 characters of `a-z 0-9 -`, as Strom requires. It has
 * no host, so there is nothing to SSRF-check; its query follows the same
 * charset and passphrase rules, but `mode`, `streamid`, `localaddress` and
 * `localport` are rejected: Strom always calls the relay with the id as its
 * streamid, so those would either conflict or mean nothing.
 *
 * `opts.newValue`: the address is being written (create, or a PATCH that sends
 * it), so it is also checked the way GStreamer reads it
 * (`checkSrtUriAsGStreamerReads`): a key or mode in the wrong case, a key given
 * twice, a bad escape, a raw `#`, a passphrase outside 10–80 bytes or a bad
 * pbkeylen is refused. A stored address (a PATCH that does not send one) is
 * held only to the older, lenient rules, so existing documents keep working.
 */
export function srtUrl(url: string, opts: { newValue?: boolean } = {}): void {
  if (url.length > 512) {
    throw new Error('SRT URL too long');
  }
  // Reject control characters before regex (covers CR, LF, tab, NUL, etc.)
  if (/[\x00-\x1f\x7f]/.test(url)) {
    throw new Error('Control characters not allowed in SRT URL');
  }
  if (isSrtRelayAddress(url)) {
    srtRelayUrl(url, opts);
    return;
  }
  if (!SRT_URL_RE.test(url)) {
    throw new Error('Invalid SRT URL format — expected srt://host:port or srt://:port with safe query params');
  }

  // Extract the authority (host[:port]) from srt://<authority>[/path][?query].
  // The listener form `srt://:6000` has an empty host and is allowed as-is; the
  // WHATWG URL parser rejects the equivalent `http://:6000`, so parse manually.
  const authority = url.slice('srt://'.length).split(/[/?#]/, 1)[0] ?? '';

  let hostname = '';
  const bracketed = authority.match(/^\[([^\]]*)\](?::\d+)?$/); // IPv6 literal, e.g. [::1]:9000
  if (bracketed) {
    hostname = bracketed[1]!;
  } else {
    // Host is everything up to the final ":port" (if any).
    hostname = authority.replace(/:\d+$/, '');
  }

  if (hostname && isPrivateHost(hostname)) {
    throw new Error('SRT URL must not target private, loopback, or link-local addresses');
  }

  checkSrtParams(url, opts);
}

/** The passphrase and GStreamer checks shared by plain and relay addresses. */
function checkSrtParams(url: string, opts: { newValue?: boolean }): void {
  if (opts.newValue) checkSrtUriAsGStreamerReads(url);
  else checkSrtPassphrase(url);
}

/**
 * Enforce the SRT passphrase length at the edge. An absent or empty passphrase
 * means "no encryption" and is allowed (mirrors the crypto helpers, which skip
 * an empty value); only a present, non-empty value is range-checked.
 */
function checkSrtPassphrase(url: string): void {
  const passphraseMatch = url.match(SRT_PASSPHRASE_RE);
  if (passphraseMatch) {
    const raw = passphraseMatch[1] ?? '';
    if (raw.length === 0) return;
    // Measured as libsrt sees it: decoded UTF-8 bytes, so `%20` counts as one.
    // A stored address that passed the older rule (length as written) still
    // passes, so no existing document is blocked by this change.
    const decoded = gstUnescape(raw);
    const bytes = decoded === null ? raw.length : Buffer.byteLength(decoded, 'utf8');
    const inRange = (n: number) => n >= SRT_PASSPHRASE_MIN && n <= SRT_PASSPHRASE_MAX;
    if (!inRange(bytes) && !inRange(raw.length)) {
      throw new Error(
        `SRT passphrase must be ${SRT_PASSPHRASE_MIN}–${SRT_PASSPHRASE_MAX} bytes ` +
          `(got ${bytes}); other lengths are silently rejected by SRT at activation`,
      );
    }
  }
}

/** The relay branch of `srtUrl()`. */
function srtRelayUrl(url: string, opts: { newValue?: boolean }): void {
  const m = SRT_RELAY_URL_RE.exec(url);
  if (!m) {
    throw new Error('Invalid SRT relay address format — expected srt+relay://<id>[@<relay>] with safe query params');
  }
  const authority = m[1] ?? '';
  const at = authority.indexOf('@');
  const id = at === -1 ? authority : authority.slice(0, at);
  if (at !== -1 && !isValidSrtRelayName(authority.slice(at + 1))) {
    throw new Error('Invalid SRT relay name after "@" — use 1–32 characters of a–z, 0–9 or "-" (or leave it out for the default relay)');
  }
  if (id !== SRT_RELAY_AUTO_ID && !SRT_RELAY_EXPLICIT_ID_RE.test(id)) {
    throw new Error(
      'Invalid SRT relay id — use 16–64 characters of A–Z, a–z, 0–9, "_" or "-" (anyone who guesses the id ' +
        'can connect to the public relay port, so short ids are refused), or "auto" to have one generated',
    );
  }
  const params = new URLSearchParams((m[2] ?? '').slice(1));
  for (const key of params.keys()) {
    if (SRT_RELAY_FORBIDDEN_PARAMS.has(key.toLowerCase())) {
      throw new Error(`"${key}" is not allowed on an SRT relay address; Strom sets it when it calls the relay`);
    }
  }
  checkSrtParams(url, opts);
}
