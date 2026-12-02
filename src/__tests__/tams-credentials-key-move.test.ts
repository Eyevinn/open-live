/**
 * OL-82 ticket 1 (issue #659, security requirement 3): TAMS tokens moved from
 * `TAMS_CONNECTION_KEY` to the storage-connection key source. OL-81 tokens are
 * dropped, not re-encrypted: one stored under the old key no longer decrypts,
 * and the ACTIVATION path must then fail closed — capture off with a fixed
 * message, never an empty, garbled or ciphertext `api_token` handed to the
 * block builder. CouchDB is mocked.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import type { TamsStorageConnectionDoc } from '../db/types.js';

const OLD_KEY = Buffer.alloc(32, 11).toString('base64');
const NEW_KEY = Buffer.alloc(32, 12).toString('base64');
const TOKEN = 'tams-SENTINEL-659-ol81-token';

const docs = new Map<string, TamsStorageConnectionDoc>();
vi.mock('../db/index.js', () => ({
  getStorageConnectionsDb: () => ({
    get: vi.fn(async (id: string) => {
      const d = docs.get(id);
      if (!d) throw Object.assign(new Error('missing'), { statusCode: 404 });
      return d;
    }),
  }),
  getDb: () => ({ get: vi.fn(), insert: vi.fn() }),
}));

let resolveTamsConnection: typeof import('../lib/tams-credentials.js').resolveTamsConnection;
let encryptPassphrase: typeof import('../lib/srt-passphrase-crypto.js').encryptPassphrase;
let resetKeyCache: typeof import('../lib/srt-passphrase-crypto.js').resetKeyCache;
let encryptTamsToken: typeof import('../lib/tams-connection.js').encryptTamsToken;

beforeAll(async () => {
  ({ resolveTamsConnection } = await import('../lib/tams-credentials.js'));
  ({ encryptPassphrase, resetKeyCache } = await import('../lib/srt-passphrase-crypto.js'));
  ({ encryptTamsToken } = await import('../lib/tams-connection.js'));
});

beforeEach(() => {
  docs.clear();
  resetKeyCache();
  delete process.env['TAMS_CONNECTION_KEY'];
  process.env['STORAGE_CONNECTION_KEY'] = NEW_KEY;
});

function staticDoc(tokenEnc: string): TamsStorageConnectionDoc {
  return {
    _id: 'tamsconn-1', type: 'storage-connection', kind: 'tams', name: 'gw', gatewayUrl: 'https://tams.example.com',
    authMode: 'static', modeOverridden: false, tokenEnc, createdAt: '', updatedAt: '',
  };
}

describe('activation after the key move', () => {
  it('an OL-81 token stored under TAMS_CONNECTION_KEY fails closed (no api token at all)', async () => {
    process.env['TAMS_CONNECTION_KEY'] = OLD_KEY;
    const ol81 = encryptPassphrase(TOKEN, { envVar: 'TAMS_CONNECTION_KEY', allowStoredKeyFallback: true });
    expect(ol81.startsWith('encv1:')).toBe(true);
    docs.set('tamsconn-1', staticDoc(ol81));

    const r = await resolveTamsConnection('tamsconn-1', { productionId: 'prod-1' });
    expect(r).toEqual({
      ok: false,
      reason: 'connection-invalid',
      message: 'Replay capture is off for this broadcast: the TAMS connection token could not be decrypted; set it again.',
    });
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    expect(JSON.stringify(r)).not.toContain('encv1:');
  });

  it('a garbled encv1: value fails closed the same way', async () => {
    docs.set('tamsconn-1', staticDoc('encv1:not-a-real-bundle'));
    const r = await resolveTamsConnection('tamsconn-1', { productionId: 'prod-1' });
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain('apiToken');
  });

  it('a token set again under the storage key resolves to the plaintext bearer', async () => {
    docs.set('tamsconn-1', staticDoc(encryptTamsToken(TOKEN)));
    const r = await resolveTamsConnection('tamsconn-1', { productionId: 'prod-1' });
    expect(r).toMatchObject({ ok: true, connection: { authMode: 'static', apiToken: TOKEN } });
  });
});
