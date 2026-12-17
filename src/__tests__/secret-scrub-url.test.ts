/**
 * Pattern scrub of URL secrets in upstream error texts (issue #703, spec
 * docs/specs/output-failure-reporting.md §5 layer 2): SRT `passphrase=` /
 * `streamid=` values, the path and query of RTMP(S) URLs (the stream key) and
 * URL userinfo, with no secret value known in advance.
 */
import { describe, it, expect } from 'vitest';
import { scrubUrlSecrets, SCRUBBED } from '../lib/secret-scrub.js';
import { scrubPipelineError, MAX_ERROR_LENGTH } from '../services/flow-health.js';

describe('scrubUrlSecrets', () => {
  it('keeps the RTMP scheme and host, redacts path and query (the stream key)', () => {
    expect(scrubUrlSecrets('Could not write to resource. (rtmp://a.rtmp.youtube.com/live2/abcd-efgh-ijkl)'))
      .toBe(`Could not write to resource. (rtmp://a.rtmp.youtube.com/${SCRUBBED})`);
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
