/**
 * `cleanupOl81TamsDocs` runs in the post-connect once-steps after
 * `reconcileProductionStatuses` and before `resumeTamsCaptureTracking`
 * (OL-82 ticket 4, issue #662, `docs/specs/tams-storage-output.md` §4.2).
 */
import { describe, it, expect, vi } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';

const order = vi.hoisted(() => [] as string[]);
const step = (name: string) => vi.fn(async () => { order.push(name); });

vi.mock('../db/index.js', () => ({ connectDb: vi.fn(async () => {}), isDbConnected: () => true }));
vi.mock('../lib/guest-signing-key.js', () => ({ ensureGuestSigningKey: vi.fn(async () => {}) }));
vi.mock('../lib/credential-encryption-key.js', () => ({ ensureCredentialEncryptionKey: vi.fn(async () => {}) }));
vi.mock('../lib/rtmp-credential-key.js', () => ({ ensureRtmpCredentialKey: vi.fn(async () => {}) }));
vi.mock('../db/seed.js', () => ({ cleanLegacyFixtures: step('fixtures') }));
vi.mock('../services/migrate-audio-channel-order.js', () => ({ migrateAudioChannelOrder: step('migrate-audio') }));
vi.mock('../services/migrate-recording-kind.js', () => ({ migrateRecordingKind: step('migrate-recording') }));
vi.mock('../services/reconcile.js', () => ({ reconcileProductionStatuses: step('reconcile') }));
vi.mock('../services/live-recording-upload.js', () => ({ resumeLiveRecordingUploads: step('resume-uploads') }));
vi.mock('../services/cleanup-ol81-tams.js', () => ({ cleanupOl81TamsDocs: step('cleanup-ol81') }));
vi.mock('../services/tams-capture-state.js', () => ({ resumeTamsCaptureTracking: step('resume-tams') }));
vi.mock('../services/tams-credential-sweep.js', () => ({ startTamsCredentialSweep: vi.fn(() => { order.push('sweep'); }) }));

const { connectDbAndInit, __resetPostConnectInitForTests } = await import('../lib/post-connect-init.js');

describe('post-connect once-steps', () => {
  it('runs the OL-81 clean-up after reconcile and before the TAMS resume', async () => {
    __resetPostConnectInitForTests();
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() } as unknown as FastifyBaseLogger;
    await connectDbAndInit(log);
    const at = (n: string) => order.indexOf(n);
    expect(at('cleanup-ol81')).toBeGreaterThan(at('reconcile'));
    expect(at('cleanup-ol81')).toBeLessThan(at('resume-tams'));
    expect(order.filter((n) => n === 'cleanup-ol81')).toHaveLength(1);
  });
});
