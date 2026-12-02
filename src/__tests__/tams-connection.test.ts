/**
 * Unit tests for the TAMS-connection helpers (OL-81 ticket 1, issue #645,
 * `docs/specs/tams-capture.md` §3.1, §5): token encryption key source, OSC
 * service-host matching, mode inference, cross-field validation, and the
 * field-by-field view.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import type { TamsConnectionDoc } from '../db/types.js';
import {
  DEFAULT_TAMS_OSC_SERVICE_ID,
  TAMS_CONNECTION_KEY_WARNING,
  TAMS_TOKEN_ENCV1_ERROR,
  TamsConnectionInputError,
  tamsTokenSchema,
  warnIfTamsConnectionKeySet,
  decryptTamsToken,
  encryptTamsToken,
  inferTamsAuthMode,
  isOscServiceHost,
  toTamsConnectionView,
  validateTamsTarget,
} from '../lib/tams-connection.js';
import { encryptPassphrase, resetKeyCache } from '../lib/srt-passphrase-crypto.js';
import { decryptStorageSecret, encryptStorageSecret } from '../lib/storage-connection-crypto.js';

const OSC_HOST = 'acme-replay.eyevinn-tams-gateway.auto.prod.osaas.io';
const OSC_HOST_SE = 'olivedev-openreplaytams.eyevinn-tams-gateway.auto.prod-se.osaas.io';

describe('token encryption (OL-82: storage-connection key source)', () => {
  beforeEach(() => {
    resetKeyCache();
    delete process.env['TAMS_CONNECTION_KEY'];
    process.env['STORAGE_CONNECTION_KEY'] = Buffer.alloc(32, 5).toString('base64');
  });

  it('round-trips through encv1: and never contains the plaintext', () => {
    const enc = encryptTamsToken('plain-token');
    expect(enc.startsWith('encv1:')).toBe(true);
    expect(enc).not.toContain('plain-token');
    expect(decryptTamsToken(enc)).toBe('plain-token');
  });

  it('uses the STORAGE_CONNECTION_KEY source: interchangeable with storage secrets', () => {
    expect(decryptStorageSecret(encryptTamsToken('plain-token'))).toBe('plain-token');
    expect(decryptTamsToken(encryptStorageSecret('plain-token'))).toBe('plain-token');
  });

  it('ignores TAMS_CONNECTION_KEY entirely', () => {
    process.env['TAMS_CONNECTION_KEY'] = Buffer.alloc(32, 9).toString('base64');
    const enc = encryptTamsToken('plain-token');
    resetKeyCache();
    delete process.env['TAMS_CONNECTION_KEY'];
    expect(decryptTamsToken(enc)).toBe('plain-token');
  });

  it('an OL-81 token encrypted under TAMS_CONNECTION_KEY no longer decrypts (fail closed, set it again)', () => {
    // How OL-81 stored it: the TAMS_CONNECTION_KEY key source.
    process.env['TAMS_CONNECTION_KEY'] = Buffer.alloc(32, 9).toString('base64');
    const ol81 = encryptPassphrase('plain-token', { envVar: 'TAMS_CONNECTION_KEY', allowStoredKeyFallback: true });
    expect(ol81.startsWith('encv1:')).toBe(true);
    expect(() => decryptTamsToken(ol81)).toThrow();
  });

  it('refuses to "encrypt" an encv1: value (no ciphertext oracle)', () => {
    const ciphertext = encryptStorageSecret('s3-secret-key');
    expect(() => encryptTamsToken(ciphertext)).toThrow(TamsConnectionInputError);
    expect(() => encryptTamsToken(ciphertext)).toThrow(TAMS_TOKEN_ENCV1_ERROR);
  });
});

describe('tamsTokenSchema', () => {
  it('accepts 1-4096 visible ASCII characters', () => {
    expect(tamsTokenSchema.safeParse('a').success).toBe(true);
    expect(tamsTokenSchema.safeParse('A-z_0.9~!#$%&*+/=?^`{|}').success).toBe(true);
    expect(tamsTokenSchema.safeParse('x'.repeat(4096)).success).toBe(true);
  });

  it('refuses empty, too long, whitespace, control characters and CR/LF', () => {
    for (const bad of ['', 'x'.repeat(4097), 'a b', 'a\tb', 'a\r\nX-Injected: 1', 'a\nb', 'a\u0000b', 'a\u007fb', 'tök']) {
      expect(tamsTokenSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('refuses an encv1: value', () => {
    const r = tamsTokenSchema.safeParse('encv1:AAAA');
    expect(r.success).toBe(false);
    expect(r.error?.issues.map((i) => i.message)).toContain(TAMS_TOKEN_ENCV1_ERROR);
  });
});

describe('warnIfTamsConnectionKeySet', () => {
  it('warns once with the variable names only, never the value', () => {
    const value = 'SENTINEL-old-tams-key-value-0123456789';
    const lines: string[] = [];
    expect(warnIfTamsConnectionKeySet((m) => lines.push(m), { TAMS_CONNECTION_KEY: value })).toBe(true);
    expect(lines).toEqual([TAMS_CONNECTION_KEY_WARNING]);
    expect(lines.join('\n')).not.toContain(value);
    expect(lines[0]).toBe('TAMS_CONNECTION_KEY is no longer read; TAMS tokens use STORAGE_CONNECTION_KEY');
  });

  it('is silent when the variable is not set', () => {
    const lines: string[] = [];
    expect(warnIfTamsConnectionKeySet((m) => lines.push(m), {})).toBe(false);
    expect(lines).toEqual([]);
  });
});

describe('isOscServiceHost / inferTamsAuthMode', () => {
  it('matches <tenant>-<name>.<serviceId>.auto.prod.osaas.io', () => {
    expect(isOscServiceHost(OSC_HOST, DEFAULT_TAMS_OSC_SERVICE_ID)).toBe(true);
    expect(isOscServiceHost(OSC_HOST.toUpperCase(), DEFAULT_TAMS_OSC_SERVICE_ID)).toBe(true);
    expect(isOscServiceHost(OSC_HOST, 'eyevinn-other')).toBe(false);
    expect(isOscServiceHost('acme.eyevinn-tams-gateway.auto.prod.osaas.io', DEFAULT_TAMS_OSC_SERVICE_ID)).toBe(false);
    expect(isOscServiceHost('a.b-c.eyevinn-tams-gateway.auto.prod.osaas.io', DEFAULT_TAMS_OSC_SERVICE_ID)).toBe(false);
    expect(isOscServiceHost('eyevinn-tams-gateway.auto.prod.osaas.io', DEFAULT_TAMS_OSC_SERVICE_ID)).toBe(false);
    expect(isOscServiceHost('acme-x.eyevinn-tams-gateway.auto.prod.osaas.io.evil.com', DEFAULT_TAMS_OSC_SERVICE_ID)).toBe(false);
  });

  it('accepts any OSC region (Strom service_id_of_host rule)', () => {
    expect(isOscServiceHost('acme-tams.eyevinn-tams-gateway.auto.prod-se.osaas.io', DEFAULT_TAMS_OSC_SERVICE_ID)).toBe(true);
    expect(isOscServiceHost(OSC_HOST_SE, DEFAULT_TAMS_OSC_SERVICE_ID)).toBe(true);
    expect(isOscServiceHost(`${OSC_HOST_SE}.`, DEFAULT_TAMS_OSC_SERVICE_ID)).toBe(true);
    expect(isOscServiceHost(OSC_HOST, DEFAULT_TAMS_OSC_SERVICE_ID)).toBe(true);
  });

  it('refuses malformed or foreign hosts in any region', () => {
    const id = DEFAULT_TAMS_OSC_SERVICE_ID;
    // wrong service label
    expect(isOscServiceHost('acme-tams.eyevinn-other.auto.prod-se.osaas.io', id)).toBe(false);
    // service id only as a suffix / prefix of another label
    expect(isOscServiceHost('acme-tams.x-eyevinn-tams-gateway.auto.prod-se.osaas.io', id)).toBe(false);
    expect(isOscServiceHost('acme-tams.eyevinn-tams-gateway-x.auto.prod-se.osaas.io', id)).toBe(false);
    // missing tenant-instance label
    expect(isOscServiceHost('eyevinn-tams-gateway.auto.prod-se.osaas.io', id)).toBe(false);
    expect(isOscServiceHost('acme.eyevinn-tams-gateway.auto.prod-se.osaas.io', id)).toBe(false);
    // empty labels
    expect(isOscServiceHost('a-b.eyevinn-tams-gateway..osaas.io', id)).toBe(false);
    expect(isOscServiceHost('a-b.eyevinn-tams-gateway.auto..prod-se.osaas.io', id)).toBe(false);
    expect(isOscServiceHost('.a-b.eyevinn-tams-gateway.auto.prod-se.osaas.io', id)).toBe(false);
    // nothing between the service label and osaas.io
    expect(isOscServiceHost('a-b.eyevinn-tams-gateway.osaas.io', id)).toBe(false);
    expect(isOscServiceHost('eyevinn-tams-gateway.osaas.io', id)).toBe(false);
    // non-osaas host
    expect(isOscServiceHost('a-b.eyevinn-tams-gateway.auto.prod-se.example.com', id)).toBe(false);
    expect(isOscServiceHost('a-b.eyevinn-tams-gateway.auto.prod-se.osaas.io.evil.com', id)).toBe(false);
    expect(isOscServiceHost('a-b.eyevinn-tams-gateway.auto.prod-se.notosaas.io', id)).toBe(false);
  });

  it('infers osc for any osaas.io host, static otherwise', () => {
    expect(inferTamsAuthMode(OSC_HOST)).toBe('osc');
    expect(inferTamsAuthMode('app.osaas.io')).toBe('osc');
    expect(inferTamsAuthMode('tams.example.com')).toBe('static');
    expect(inferTamsAuthMode('osaas.io.example.com')).toBe('static');
  });
});

describe('validateTamsTarget', () => {
  it('osc: default service id, normalised URL', () => {
    expect(validateTamsTarget({ gatewayUrl: `https://${OSC_HOST}///` }, [])).toEqual({
      gatewayUrl: `https://${OSC_HOST}`,
      authMode: 'osc',
      modeOverridden: false,
      oscServiceId: DEFAULT_TAMS_OSC_SERVICE_ID,
    });
  });

  it('osc: accepts a prod-se regional gateway', () => {
    expect(validateTamsTarget({ gatewayUrl: `https://${OSC_HOST_SE}`, authMode: 'osc' }, [])).toEqual({
      gatewayUrl: `https://${OSC_HOST_SE}`,
      authMode: 'osc',
      modeOverridden: true,
      oscServiceId: DEFAULT_TAMS_OSC_SERVICE_ID,
    });
    expect(validateTamsTarget({ gatewayUrl: `https://${OSC_HOST_SE}` }, [])).toMatchObject({
      authMode: 'osc',
      modeOverridden: false,
    });
  });

  it('static: no service id; explicit mode is overridden', () => {
    expect(validateTamsTarget({ gatewayUrl: 'https://tams.example.com/x/', authMode: 'static' }, [])).toEqual({
      gatewayUrl: 'https://tams.example.com/x',
      authMode: 'static',
      modeOverridden: true,
    });
  });

  it('cross-field refusals', () => {
    expect(() => validateTamsTarget({ gatewayUrl: 'https://tams.example.com', authMode: 'osc' }, [])).toThrow(
      'osc auth needs an https OSC host of service eyevinn-tams-gateway',
    );
    expect(() => validateTamsTarget({ gatewayUrl: `https://${OSC_HOST}`, authMode: 'static' }, [])).toThrow(
      'the OSC gateway only accepts OSC service tokens; use authMode osc',
    );
    expect(() =>
      validateTamsTarget({ gatewayUrl: 'https://tams.example.com', oscServiceId: 'eyevinn-tams-gateway' }, []),
    ).toThrow(/only used with authMode osc/);
    // osc to a trusted private host over http: still refused (not an OSC host).
    expect(() => validateTamsTarget({ gatewayUrl: 'http://10.0.0.1', authMode: 'osc' }, ['10.0.0.0/8'])).toThrow(
      /osc auth needs an https OSC host/,
    );
  });
});

describe('toTamsConnectionView', () => {
  it('is built field by field: tokenEnc and unknown fields never appear', () => {
    const doc = {
      _id: 'tamsconn-1',
      _rev: '3-abc',
      type: 'tams-connection',
      name: 'N',
      gatewayUrl: 'https://tams.example.com',
      authMode: 'static',
      modeOverridden: false,
      tokenEnc: 'encv1:CIPHERTEXT',
      api_token: 'LEAK',
      createdAt: '2026-12-01T09:00:00.000Z',
      updatedAt: '2026-12-01T09:00:00.000Z',
    } as unknown as TamsConnectionDoc;
    const view = toTamsConnectionView(doc);
    expect(view).toEqual({
      id: 'tamsconn-1',
      name: 'N',
      gatewayUrl: 'https://tams.example.com',
      authMode: 'static',
      modeOverridden: false,
      tokenSet: true,
      createdAt: '2026-12-01T09:00:00.000Z',
      updatedAt: '2026-12-01T09:00:00.000Z',
    });
    const text = JSON.stringify(view);
    for (const s of ['tokenEnc', 'CIPHERTEXT', 'api_token', 'LEAK', '_rev']) expect(text).not.toContain(s);
  });
});
