/**
 * Scrub secrets from free text BY VALUE (OL-81 ticket 3, issue #647,
 * security-engineer consult req. 3).
 *
 * Key-based redaction (`log-redact.ts`, the Fastify `redact` paths) only helps
 * when a secret sits under a known key. An upstream error text (a Strom error
 * body, an OSC token-service body) can echo a secret anywhere in a string; this
 * replaces every occurrence of each known secret value with `[REDACTED]`.
 *
 * No imports on purpose: `strom.ts` and `strom-token.ts` are low-level clients.
 * `config.ts` registers where the instance secrets come from
 * ({@link setScrubSecretSource}) as a getter, so a value changed at runtime (or
 * by a test) is picked up on the next call. Callers add per-call secrets (a
 * decrypted static TAMS token, the PAT just sent) through `extra`.
 */

export const SCRUBBED = '[REDACTED]';

/** Shorter values are not scrubbed: a 1-3 char "secret" would shred every message. */
const MIN_SECRET_LENGTH = 4;

let secretSource: () => ReadonlyArray<string | undefined | null> = () => [];

/** Register the instance-wide secrets (called once by `config.ts`). */
export function setScrubSecretSource(source: () => ReadonlyArray<string | undefined | null>): void {
  secretSource = source;
}

/** `msg` with every occurrence of a known secret (instance-wide + `extra`) replaced by `[REDACTED]`. */
export function scrubSecrets(msg: string, extra: ReadonlyArray<string | undefined | null> = []): string {
  let out = msg;
  let instance: ReadonlyArray<string | undefined | null> = [];
  try {
    instance = secretSource();
  } catch {
    instance = [];
  }
  // Longest first, so a secret that contains another is replaced whole.
  const secrets = [...instance, ...extra]
    .filter((s): s is string => typeof s === 'string' && s.length >= MIN_SECRET_LENGTH)
    .sort((a, b) => b.length - a.length);
  for (const s of secrets) {
    if (out.includes(s)) out = out.split(s).join(SCRUBBED);
  }
  return out;
}

/** Cut `msg` to at most `max` characters (an ellipsis marks the cut). */
export function truncateText(msg: string, max = 200): string {
  return msg.length <= max ? msg : `${msg.slice(0, Math.max(0, max - 1))}…`;
}

/** The message of any thrown value, scrubbed (and NOT the raw error: its `cause` is uncontrolled). */
export function scrubbedErrorMessage(err: unknown, extra: ReadonlyArray<string | undefined | null> = []): string {
  const msg = err instanceof Error ? err.message : String(err);
  return scrubSecrets(msg, extra);
}

/**
 * Scrub secrets from free text BY PATTERN (issue #701, spec
 * output-failure-reporting.md §5, layer 2): defence in depth for upstream
 * error texts (a Strom PipelineError quoting a sink's URI) when the secret
 * value itself is not known. Replaces
 *  - URL userinfo (`scheme://user:pass@host`) with `[REDACTED]@`;
 *  - `passphrase=<value>` and `streamid=<value>` with `<name>=[REDACTED]`;
 *  - the path and query of every `rtmp://` / `rtmps://` URL with
 *    `/[REDACTED]`, keeping scheme and host (the stream key is in the path).
 *
 * A value ends only at a character its validator rejects raw, never at one it
 * accepts: an SRT query value may hold `!*'()~` (`url-validation.ts`), so a
 * `passphrase=`/`streamid=` value runs to the next `&`, whitespace, `"`, `<`
 * or `>`; a stream key rejects only whitespace and control characters
 * (`validateStreamKey`), so an RTMP path runs to the next whitespace or control
 * character. This over-redacts a closing quote or bracket after the URL rather
 * than leave the tail of a secret in the text (#705 review). This is the only
 * protection when the production's secret values cannot be loaded
 * (`flow-health` `loadFlowBlocks` failed), so it must not depend on them.
 * Plain string/RegExp work, no parsing library on untrusted input.
 */
export function scrubUrlSecrets(msg: string): string {
  return msg
    // Userinfo may itself hold '/' or brackets: over-redact rather than leave half a password.
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s@"'<>]+@/gi, `$1${SCRUBBED}@`)
    // Up to the next parameter or whitespace: never cut short at a quote or bracket the value may hold.
    .replace(/\b(passphrase|streamid)=[^&\s"<>]*/gi, (_m, name: string) => `${name}=${SCRUBBED}`)
    // A stream key ends only at whitespace or a control character.
    .replace(/\b(rtmps?:\/\/[^\s/?#"'<>()]+)[/?#][^\s\x00-\x1f\x7f]*/gi, `$1/${SCRUBBED}`);
}
