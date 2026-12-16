/**
 * The live part upload's listener follows the production lifecycle (issue
 * #556, same rule as #426): deactivate and production delete stop it before
 * their own teardown. Deactivate does not wait for a running pass (OL-96
 * #690); its background upload does, before its own sweep, and stamps the
 * stopped session's activationId and each part's partIndex on the
 * RecordingDocs it writes.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockGet = vi.fn();
const mockInsert = vi.fn();
const mockDestroy = vi.fn();
const mockRecInsert = vi.fn();

vi.mock('../db/index.js', () => ({
  getDb: () => ({ get: mockGet, insert: mockInsert, destroy: mockDestroy, find: vi.fn(), findTrusted: vi.fn() }),
  getOutputsDb: () => ({ get: vi.fn(), find: vi.fn(), insert: vi.fn(), destroy: vi.fn() }),
  getRecordingsDb: () => ({ get: vi.fn(), find: vi.fn(), insert: mockRecInsert }),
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

vi.mock('../lib/strom-token.js', () => ({ getStromToken: vi.fn().mockResolvedValue('test-token') }));

const listing = vi.fn();
vi.mock('../lib/strom.js', () => ({
  StromClient: class {
    recorder = { splitNow: vi.fn().mockResolvedValue(undefined) };
    flows = { stop: vi.fn(async () => { order.push('flow-stop'); }) };
    media = {
      list: (...args: unknown[]) => listing(...args),
      deleteFile: vi.fn().mockResolvedValue({}),
      deleteDirectory: vi.fn().mockResolvedValue({}),
    };
  },
  StromClientError: class extends Error {},
}));

vi.mock('../config.js', async (orig) => {
  const actual = await orig<typeof import('../config.js')>();
  return { ...actual, isObjectStorageConfigured: () => true };
});

const mockUploadFile = vi.fn();
vi.mock('../lib/recording-uploader.js', async (orig) => {
  const actual = await orig<typeof import('../lib/recording-uploader.js')>();
  return {
    ...actual,
    minioTargetFromConfig: () => ({
      endpoint: 'minio.local:9000', useSsl: false, region: 'us-east-1', accessKey: 'AK', secretKey: 's', bucket: 'vod',
    }),
    uploadRecordingFile: (...args: unknown[]) => mockUploadFile(...args),
  };
});

vi.mock('../services/guest-sweep.js', () => ({ sweepGuestsOnProductionEnd: vi.fn() }));

vi.mock('../services/gpu-usage.js', async (orig) => {
  const actual = await orig<typeof import('../services/gpu-usage.js')>();
  return { ...actual, preserveGpuUsageOnDelete: vi.fn() };
});

const order: string[] = [];
const mockStopLive = vi.fn();
const mockStopLiveNow = vi.fn();
vi.mock('../services/live-recording-upload.js', async (orig) => {
  const actual = await orig<typeof import('../services/live-recording-upload.js')>();
  return {
    ...actual,
    startLiveRecordingUpload: vi.fn(),
    stopLiveRecordingUpload: (...args: unknown[]) => mockStopLive(...args),
    stopLiveRecordingUploadNow: (...args: unknown[]) => mockStopLiveNow(...args),
  };
});

import { buildServer } from '../server.js';
import { resetRecordingUploadJobsForTests, waitForRecordingUploadJobs } from '../services/recording-upload-job.js';

const STEM = 'prod-test-1_20261022_080000';

function makeProductionDoc() {
  return {
    _id: 'prod-test-1',
    _rev: '7-abc',
    type: 'production',
    name: 'Test Production',
    status: 'active',
    stromFlowId: 'flow-abc',
    recorderBlockId: 'rec-block-1',
    recording: { outputId: 'out-rec', startedAt: '2026-10-22T08:00:00.000Z' },
    sources: [],
    pipeline: { stromConfig: null, status: 'stopped' },
    graphics: [],
    macros: [],
    tally: { pgm: null, pvw: null },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  order.length = 0;
  mockGet.mockResolvedValue(makeProductionDoc());
  mockInsert.mockResolvedValue({ ok: true, rev: '8-def' });
  mockRecInsert.mockResolvedValue({ ok: true });
  mockDestroy.mockResolvedValue({ ok: true });
  mockDeactivateStromFlow.mockImplementation(async () => { order.push('flow-teardown'); });
  mockStopLive.mockImplementation(async () => {
    order.push('stop-live');
    return { activationId: 'flow-abc', stem: STEM };
  });
  const session = { activationId: 'flow-abc', stem: STEM, openedAt: new Map(), known: new Map() };
  settleLive = () => {};
  const settled = new Promise((resolve) => { settleLive = () => resolve(session); });
  mockStopLiveNow.mockImplementation(() => {
    order.push('stop-live');
    return { session, settled };
  });
  const files = [`${STEM}_00004.mp4`, 'prod-test-1_20261021_200000_00002.mp4'];
  listing.mockImplementation(async (dir: string) => ({
    entries: dir === 'recordings/prod-test-1'
      ? files.map((name) => ({ name, path: `recordings/prod-test-1/${name}`, is_directory: false, size: 10 }))
      : [],
  }));
  mockUploadFile.mockImplementation(async (_args: unknown, entry: { name: string; path: string }) => {
    order.push('upload');
    return { key: `prod-test-1/${entry.name}`, sizeBytes: 10, stromPath: entry.path };
  });
});
afterEach(() => resetRecordingUploadJobsForTests());

let settleLive: () => void = () => {};

describe('live part upload lifecycle (#556)', () => {
  it('deactivate signals the listener to stop, stops the flow without waiting for its pass, and the upload waits for it', async () => {
    const app = await buildServer();
    const res = await app.inject({ method: 'POST', url: '/api/v1/productions/prod-test-1/deactivate' });
    expect(res.statusCode).toBe(200);
    expect(mockStopLiveNow).toHaveBeenCalledWith('prod-test-1');
    // The running live pass has not finished: nothing is uploaded yet (#556).
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(order).toEqual(['stop-live', 'flow-stop', 'flow-teardown']);
    settleLive();
    await waitForRecordingUploadJobs();
    expect(order).toEqual(['stop-live', 'flow-stop', 'flow-teardown', 'upload', 'upload']);
  });

  it('the background upload stamps activationId on this session\'s parts and partIndex on all', async () => {
    const app = await buildServer();
    await app.inject({ method: 'POST', url: '/api/v1/productions/prod-test-1/deactivate' });
    settleLive();
    await waitForRecordingUploadJobs();
    const docs = mockRecInsert.mock.calls.map((c) => c[0] as Record<string, unknown>);
    expect(docs).toHaveLength(2);
    // Parts are uploaded in session order: the earlier session's leftover first.
    expect(docs[1]).toMatchObject({ activationId: 'flow-abc', partIndex: 4 });
    expect(docs[0]).toMatchObject({ partIndex: 2 });
    expect(docs[0]!['activationId']).toBeUndefined();
  });

  it('production delete stops the listener before the flow teardown', async () => {
    const app = await buildServer();
    const res = await app.inject({ method: 'DELETE', url: '/api/v1/productions/prod-test-1' });
    expect(res.statusCode).toBe(204);
    expect(mockStopLive).toHaveBeenCalledWith('prod-test-1');
    expect(order).toEqual(['stop-live', 'flow-teardown']);
  });
});
