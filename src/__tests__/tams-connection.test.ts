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
  TAMS_CONNECTION_KEY_SOURCE,
  decryptTamsToken,
  encryptTamsToken,
  inferTamsAuthMode,
  isOscServiceHost,
  toTamsConnectionView,
  validateTamsTarget,
} from '../lib/tams-connection.js';
import { resetKeyCache } from '../lib/srt-passphrase-crypto.js';

const OSC_HOST = 'acme-replay.eyevinn-tams-gateway.auto.prod.osaas.io';
const OSC_HOST_SE = 'olivedev-openreplaytams.eyevinn-tams-gateway.auto.prod-se.osaas.io';

describe('token encryption', () => {
  beforeEach(() => {
    resetKeyCache();
    process.env['TAMS_CONNECTION_KEY'] = Buffer.alloc(32, 5).toString('base64');
  });

  it('uses TAMS_CONNECTION_KEY with the shared stored-key fallback', () => {
    expect(TAMS_CONNECTION_KEY_SOURCE).toEqual({ envVar: 'TAMS_CONNECTION_KEY', allowStoredKeyFallback: true });
  });

  it('round-trips through encv1: and never contains the plaintext', () => {
    const enc = encryptTamsToken('plain-token');
    expect(enc.startsWith('encv1:')).toBe(true);
    expect(enc).not.toContain('plain-token');
    expect(decryptTamsToken(enc)).toBe('plain-token');
  });

  it('a different key cannot decrypt (fail closed)', () => {
    const enc = encryptTamsToken('plain-token');
    resetKeyCache();
    process.env['TAMS_CONNECTION_KEY'] = Buffer.alloc(32, 6).toString('base64');
    expect(() => decryptTamsToken(enc)).toThrow();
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
