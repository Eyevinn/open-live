/**
 * Pattern scrub of URL secrets in upstream error texts (issue #703, spec
 * docs/specs/output-failure-reporting.md §5 layer 2): SRT `passphrase=` /
 * `streamid=` values, the path and query of RTMP(S) URLs (the stream key) and
 * URL userinfo, with no secret value known in advance.
 */
import { describe, it, expect } from 'vitest';
import { scrubUrlSecrets, SCRUBBED } from '../lib/secret-scrub.js';
import { scrubPipelineError, MAX_ERROR_LENGTH } from '../services/flow-health.js';

// Characters the validators accept inside a secret (#705 review): an SRT query
// value may hold ' ( ) ! * ~ raw (url-validation.ts); a stream key rejects only
// whitespace and control characters (validateStreamKey).
const NASTY_PASS = "Qx7'Rk(9v)Wm!Lp*~";
const NASTY_KEY = `Zq9(Xw)K'p"Vt7m-3`;
// An '@' (and an '@' followed by '/') is valid in a stream key, and in a
// passphrase once a '%40' is decoded: the userinfo rule must never read it as
// the end of a userinfo (#705 review).
const AT_KEYS = ['kz_ab@cdefgh123', 'usr@hostkey1234', 'Kq7@/Wm9@Zp/x4Rt', '@leadKey99', 'tailKey77@'];
const AT_PASS = 'Pa@ss/W0rd@(9x)!';

/** No substring of 4 or more characters of `secret` is left in `text`, not just the whole value. */
function expectNoFragment(text: string, secret: string): void {
  for (let i = 0; i + 4 <= secret.length; i++) expect(text, `fragment ${secret.slice(i, i + 4)}`).not.toContain(secret.slice(i, i + 4));
}

describe('scrubUrlSecrets', () => {
  it('keeps the RTMP scheme and host, redacts path and query (the stream key)', () => {
    // The path runs to the next whitespace: a closing bracket is redacted too (a stream key may hold one).
    expect(scrubUrlSecrets('Could not write to resource. (rtmp://a.rtmp.youtube.com/live2/abcd-efgh-ijkl) next'))
      .toBe(`Could not write to resource. (rtmp://a.rtmp.youtube.com/${SCRUBBED} next`);
    expect(scrubUrlSecrets('rtmps://live-api-s.facebook.com:443/rtmp/FB-123?s_bl=1&a=xyz end'))
      .toBe(`rtmps://live-api-s.facebook.com:443/${SCRUBBED} end`);
    expect(scrubUrlSecrets('RTMP://Host.Example/app/key')).toBe(`RTMP://Host.Example/${SCRUBBED}`);
  });

  it('a bare RTMP host has nothing to redact', () => {
    expect(scrubUrlSecrets('connecting to rtmp://ingest.example.com failed')).toBe('connecting to rtmp://ingest.example.com failed');
  });

  it('redacts passphrase= and streamid= values up to the next parameter', () => {
    expect(scrubUrlSecrets('srt://10.0.0.1:9000?mode=caller&passphrase=s3cret(pass)word&latency=200'))
      .toBe(`srt://10.0.0.1:9000?mode=caller&passphrase=${SCRUBBED}&latency=200`);
    expect(scrubUrlSecrets('srt://h:1?streamid=#!::r=live/x,m=publish&passphrase=abc'))
      .toBe(`srt://h:1?streamid=${SCRUBBED}&passphrase=${SCRUBBED}`);
    expect(scrubUrlSecrets('Passphrase=XyZ in text')).toBe(`Passphrase=${SCRUBBED} in text`);
  });

  it('redacts URL userinfo, also with a slash or bracket in the password', () => {
    expect(scrubUrlSecrets('https://user:pa/ss(1)@host.example.com/x')).toBe(`https://${SCRUBBED}@host.example.com/x`);
    expect(scrubUrlSecrets('rtmp://user:pw@ingest.example.com/app/key'))
      .toBe(`rtmp://${SCRUBBED}@ingest.example.com/${SCRUBBED}`);
    // An '@' in the userinfo itself: up to the last '@' before the host.
    expect(scrubUrlSecrets('rtmp://us@er:p@ss@ingest.example.com/app/key'))
      .toBe(`rtmp://${SCRUBBED}@ingest.example.com/${SCRUBBED}`);
  });

  it('a stream key holding an @ (also before a /) keeps the host and leaves no fragment', () => {
    for (const key of AT_KEYS) {
      for (const raw of [
        `could not open rtmp://a.rtmp.youtube.com/live2/${key}: Connection refused`,
        `location="rtmp://a.rtmp.youtube.com/live2/${key}"`,
        `Could not write to resource. (rtmps://live-api-s.facebook.com:443/rtmp/${key})`,
        `rtmp://user:pw@ingest.example.com/app/${key} next`,
      ]) {
        const out = scrubUrlSecrets(raw);
        expect(out, raw).toMatch(/rtmps?:\/\/(\[REDACTED\]@)?[a-z.-]+(:443)?\/\[REDACTED\]/);
        expect(out, raw).not.toContain('pw');
        expectNoFragment(out, key);
      }
    }
    expect(scrubUrlSecrets('could not open rtmp://a.rtmp.youtube.com/live2/live_ab@cdefgh123: refused'))
      .toBe(`could not open rtmp://a.rtmp.youtube.com/${SCRUBBED} refused`);
  });

  it('a passphrase or streamid holding an @ is removed whole, with no fragment left', () => {
    for (const raw of [
      `srt://1.2.3.4:9000?mode=caller&passphrase=${AT_PASS}&latency=200`,
      `'srt://1.2.3.4:9000?passphrase=${AT_PASS}' failed`,
      `srt://h:1?streamid=#!::u=${AT_PASS},r=live&passphrase=${AT_PASS}`,
    ]) {
      const out = scrubUrlSecrets(raw);
      expect(out, raw).toContain('srt://');
      expect(out, raw).toContain(`=${SCRUBBED}`);
      expectNoFragment(out, AT_PASS);
    }
    expect(scrubUrlSecrets(`srt://1.2.3.4:9000?mode=caller&passphrase=${AT_PASS}&latency=200`))
      .toBe(`srt://1.2.3.4:9000?mode=caller&passphrase=${SCRUBBED}&latency=200`);
  });

  it('a passphrase with quotes and brackets is removed whole, with no fragment left', () => {
    const out = scrubUrlSecrets(`could not open 'srt://1.2.3.4:9000?mode=caller&passphrase=${NASTY_PASS}&latency=200'`);
    expect(out).toBe(`could not open 'srt://1.2.3.4:9000?mode=caller&passphrase=${SCRUBBED}&latency=200'`);
    expectNoFragment(out, NASTY_PASS);
    const last = scrubUrlSecrets(`srt://1.2.3.4:9000?passphrase=${NASTY_PASS}' failed`);
    expect(last).toBe(`srt://1.2.3.4:9000?passphrase=${SCRUBBED} failed`);
  });

  it('a stream key with quotes and brackets is removed whole, with no fragment left', () => {
    for (const raw of [
      `rtmp2sink: could not open rtmp://a.rtmp.youtube.com/live2/${NASTY_KEY}: Connection refused`,
      `Could not write to resource. (rtmp://a.rtmp.youtube.com/live2/${NASTY_KEY})`,
      `location="rtmps://live-api-s.facebook.com:443/rtmp/${NASTY_KEY}"`,
    ]) {
      const out = scrubUrlSecrets(raw);
      expect(out).toMatch(/rtmps?:\/\/[a-z.-]+(:443)?\/\[REDACTED\]/);
      expectNoFragment(out, NASTY_KEY);
    }
  });

  it('leaves text without URL secrets alone', () => {
    const text = 'Internal data stream error. (gstbasesrc.c:3132): streaming stopped, reason not-negotiated (-4)';
    expect(scrubUrlSecrets(text)).toBe(text);
  });
});

describe('scrubPipelineError', () => {
  it('applies the by-value list and the patterns, then the 500-character cut', () => {
    const out = scrubPipelineError(`${'y'.repeat(600)} rtmp://h/app/key KNOWNSECRET`, ['KNOWNSECRET']);
    expect(out.length).toBeLessThanOrEqual(MAX_ERROR_LENGTH);
    expect(scrubPipelineError('rtmp://h/app/key and KNOWNSECRET', ['KNOWNSECRET'])).toBe(`rtmp://h/${SCRUBBED} and ${SCRUBBED}`);
  });
});

describe('scrubPipelineError with secrets that hold quotes and brackets (#705 review)', () => {
  const raws = [
    `rtmp2sink: could not open rtmp://a.rtmp.youtube.com/live2/${NASTY_KEY}: Connection refused`,
    `Could not write to resource. (rtmp://a.rtmp.youtube.com/live2/${NASTY_KEY}) key ${NASTY_KEY} again`,
    `srtsink: 'srt://1.2.3.4:9000?mode=caller&passphrase=${NASTY_PASS}&latency=200' and passphrase ${NASTY_PASS} alone`,
    `srt://1.2.3.4:9000?passphrase=${NASTY_PASS}`,
  ];

  it('by value first, then by pattern: no fragment of either secret survives, and the RTMP host stays', () => {
    for (const raw of raws) {
      const out = scrubPipelineError(raw, [NASTY_KEY, NASTY_PASS]);
      expectNoFragment(out, NASTY_KEY);
      expectNoFragment(out, NASTY_PASS);
      if (raw.includes('rtmp://')) expect(out).toContain(`rtmp://a.rtmp.youtube.com/${SCRUBBED}`);
    }
  });

  it('the pattern layer alone (secret values not loaded) still leaves no fragment inside a URL', () => {
    for (const raw of raws.filter((r) => !r.includes(' alone') && !r.includes(' again'))) {
      const out = scrubPipelineError(raw);
      expectNoFragment(out, NASTY_KEY);
      expectNoFragment(out, NASTY_PASS);
    }
  });

  it('the pattern layer alone leaves no fragment of a stream key or passphrase holding an @', () => {
    for (const key of AT_KEYS) {
      const out = scrubPipelineError(`rtmp2sink: could not open rtmp://a.rtmp.youtube.com/live2/${key}: Connection refused srt://1.2.3.4:9000?passphrase=${AT_PASS}&latency=200`);
      expect(out).toContain(`rtmp://a.rtmp.youtube.com/${SCRUBBED}`);
      expectNoFragment(out, key);
      expectNoFragment(out, AT_PASS);
    }
  });
});
