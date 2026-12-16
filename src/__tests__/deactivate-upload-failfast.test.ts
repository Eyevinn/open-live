/**
 * Deactivate teardown must not be held hostage by the VOD upload sweep (#465).
 *
 * When object storage rejects our credentials, the upload stops at the first
 * rejection rather than grinding through — and re-failing — every segment.
 * Since OL-96 (#690) the upload runs in the background after the production
 * has ended; this pins that the deactivate still runs the Strom flow teardown
 * and the guest sweep, returns 200, and that the background upload aborts on
 * the first auth error with `reason: 'auth-error'`. CouchDB, Strom and the
 * uploader are mocked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockGet = vi.fn();
const mockInsert = vi.fn();

vi.mock('../db/index.js', () => ({
  getDb: () => ({ get: mockGet, insert: mockInsert, find: vi.fn(), findTrusted: vi.fn() }),
  getOutputsDb: () => ({ get: vi.fn(), find: vi.fn(), insert: vi.fn(), destroy: vi.fn() }),
  getRecordingsDb: () => ({ get: vi.fn(), find: vi.fn(), insert: vi.fn() }),
  getRecordingUploadJobsDb: () => ({ insert: vi.fn().mockResolvedValue({ ok: true, rev: '1-j' }), destroy: vi.fn().mockResolvedValue({ ok: true }) }),
  getSourcesDb: () => ({ get: mockGet }),
  getGuestInvitesDb: () => ({ find: vi.fn(async () => ({ docs: [] })), destroy: vi.fn() }),
  getGuestSessionsDb: () => ({ find: vi.fn(async () => ({ docs: [] })), insert: vi.fn() }),
  connectDb: vi.fn().mockResolvedValue(undefined),
  isDbReady: vi.fn().mockResolvedValue(true),
  isDbConnected: vi.fn().mockReturnValue(true),
}));

vi.mock('../ws/controller.js', () => ({
  default: async () => {},
  clearAudioState: vi.fn(),
  clearPipState: vi.fn(),
  clearFxState: vi.fn(),
  clearClipStateForProduction: vi.fn(),
}));

const mockDeactivateStromFlow = vi.fn();
vi.mock('../lib/flow-generator.js', () => ({
  activateStromFlow: vi.fn(),
  deactivateStromFlow: (...args: unknown[]) => mockDeactivateStromFlow(...args),
}));

vi.mock('../lib/strom-token.js', () => ({
  getStromToken: vi.fn().mockResolvedValue('test-token'),
}));

// Avoid a real StromClient (and the recorder.splitNow network call).
const SEGMENTS = ['seg_00001.mp4', 'seg_00002.mp4', 'seg_00003.mp4'];
vi.mock('../lib/strom.js', () => ({
  StromClient: class {
    recorder = { splitNow: vi.fn().mockResolvedValue(undefined) };
    flows = { stop: vi.fn().mockResolvedValue({}) };
    media = {
      list: vi.fn(async (dir: string) => ({
        entries: dir === 'recordings/prod-test-1'
          ? SEGMENTS.map((name) => ({ name, path: `recordings/prod-test-1/${name}`, is_directory: false }))
          : [],
      })),
      deleteFile: vi.fn().mockResolvedValue({}),
      deleteDirectory: vi.fn().mockResolvedValue({}),
    };
  },
  StromClientError: class extends Error {},
}));

// Recording is enabled; everything else in config is left real.
vi.mock('../config.js', async (orig) => {
  const actual = await orig<typeof import('../config.js')>();
  return { ...actual, isObjectStorageConfigured: () => true };
});

// The store rejects the key (a 401/403 or an S3 InvalidAccessKeyId /
// AccessDenied / SignatureDoesNotMatch): every file upload throws S3AuthError.
const mockUploadFile = vi.fn();
vi.mock('../lib/recording-uploader.js', async (orig) => {
  const actual = await orig<typeof import('../lib/recording-uploader.js')>();
  return {
    ...actual,
    minioTargetFromConfig: () => ({
      endpoint: 'minio.local:9000',
      useSsl: false,
      region: 'us-east-1',
      accessKey: 'AKIAEXAMPLE',
      secretKey: 'secret',
      bucket: 'vod',
    }),
    uploadRecordingFile: (...args: unknown[]) => mockUploadFile(...args),
  };
});

const mockSweepGuests = vi.fn();
vi.mock('../services/guest-sweep.js', () => ({
  sweepGuestsOnProductionEnd: (...args: unknown[]) => mockSweepGuests(...args),
}));

import { buildServer } from '../server.js';
import { S3AuthError } from '../lib/recording-uploader.js';
import { setSplitBeforeStopMaxMsForTests } from '../routes/productions.js';
import { resetRecordingUploadJobsForTests, waitForRecordingUploadJobs } from '../services/recording-upload-job.js';

function makeProductionDoc(overrides: Record<string, unknown> = {}) {
  return {
    _id: 'prod-test-1',
    _rev: '115-abc',
    type: 'production',
    name: 'Test Production',
    status: 'active',
    stromFlowId: 'flow-abc',
    recorderBlockId: 'rec-block-1',
    sources: [],
    pipeline: { stromConfig: null, status: 'stopped' },
    graphics: [],
    macros: [],
    tally: { pgm: null, pvw: null },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

const url = '/api/v1/productions/prod-test-1/deactivate';

beforeEach(() => {
  vi.clearAllMocks();
  mockGet.mockReset();
  mockInsert.mockReset();
  mockDeactivateStromFlow.mockReset();
  mockSweepGuests.mockReset();
  mockUploadFile.mockReset();
  setSplitBeforeStopMaxMsForTests(0);
});
afterEach(() => {
  setSplitBeforeStopMaxMsForTests(undefined);
  resetRecordingUploadJobsForTests();
});

describe('deactivate with an auth-aborted upload sweep (#465)', () => {
  it('still tears down the Strom flow and sweeps guests, and returns 200', async () => {
    mockGet.mockResolvedValue(makeProductionDoc());
    mockInsert.mockResolvedValue({ ok: true, id: 'prod-test-1', rev: '116-def' });
    mockDeactivateStromFlow.mockResolvedValue(undefined);
    mockSweepGuests.mockResolvedValue(undefined);
    mockUploadFile.mockRejectedValue(new S3AuthError('AccessDenied', 'S3 PutObject failed: 403 AccessDenied'));

    const app = await buildServer();
    const res = await app.inject({ method: 'POST', url });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ id: 'prod-test-1', status: 'ended' });
    // The upload did not hold up teardown.
    expect(mockDeactivateStromFlow).toHaveBeenCalledTimes(1);
    expect(mockSweepGuests).toHaveBeenCalledTimes(1);

    // The background upload stopped at the first rejection.
    await waitForRecordingUploadJobs();
    expect(mockUploadFile).toHaveBeenCalledTimes(1);
    const outcome = mockInsert.mock.calls.map((c) => c[0] as Record<string, unknown>).at(-1)!;
    expect(outcome['lastRecordingUpload']).toMatchObject({
      reason: 'auth-error',
      uploaded: 0,
      failed: [{ file: 'recordings/prod-test-1/seg_00001.mp4', error: 'S3 PutObject failed: 403 AccessDenied' }],
    });
  });
});
