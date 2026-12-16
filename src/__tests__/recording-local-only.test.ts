/**
 * Recording without object storage.
 *
 * Strom's recorder writes segments to its own media path; object storage only
 * adds the post-deactivate upload. So:
 *   - a `recording` output can be created with no MinIO vars set,
 *   - deactivate with no object storage tears down without an upload (the
 *     builtin recorder's open part is still split off, so it is whole on Strom),
 *   - deactivate with object storage uploads, in the background (OL-96 #690),
 *   - a partial MinIO config is reported (startup warns) and does not upload.
 *
 * Config is read at import time, so the tests flip the exported `config`
 * object's MinIO fields directly. CouchDB, Strom, and the uploader are mocked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockGet = vi.fn();
const mockInsert = vi.fn();
const mockFind = vi.fn();
const mockFindTrusted = vi.fn();
const mockOutputGet = vi.fn();
const mockOutputInsert = vi.fn();
const mockOutputFind = vi.fn();
const mockRecordingInsert = vi.fn();

vi.mock('../db/index.js', () => ({
  getDb: () => ({ get: mockGet, insert: mockInsert, find: mockFind, findTrusted: mockFindTrusted }),
  getOutputsDb: () => ({ get: mockOutputGet, insert: mockOutputInsert, find: mockOutputFind, destroy: vi.fn() }),
  getSourcesDb: () => ({ get: vi.fn(), insert: vi.fn(), find: vi.fn().mockResolvedValue({ docs: [] }), destroy: vi.fn() }),
  getRecordingsDb: () => ({ insert: mockRecordingInsert }),
  getRecordingUploadJobsDb: () => ({ insert: vi.fn().mockResolvedValue({ ok: true, rev: '1-j' }), destroy: vi.fn().mockResolvedValue({ ok: true }) }),
  getGuestInvitesDb: () => ({ find: vi.fn().mockResolvedValue({ docs: [] }), destroy: vi.fn() }),
  getGuestSessionsDb: () => ({ find: vi.fn().mockResolvedValue({ docs: [] }), insert: vi.fn() }),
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

const mockSplitNow = vi.fn();
const mockMediaList = vi.fn();
vi.mock('../lib/strom.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/strom.js')>();
  class MockStromClient {
    flows = { list: vi.fn(), get: vi.fn(), start: vi.fn(), stop: vi.fn(), delete: vi.fn() };
    recorder = { splitNow: mockSplitNow };
    media = { list: mockMediaList, deleteFile: vi.fn().mockResolvedValue({}), deleteDirectory: vi.fn().mockResolvedValue({}) };
  }
  return { ...actual, StromClient: MockStromClient };
});

vi.mock('../lib/strom-token.js', () => ({
  getStromToken: vi.fn().mockResolvedValue('test-token'),
}));

const mockUploadFile = vi.fn();
vi.mock('../lib/recording-uploader.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/recording-uploader.js')>();
  return { ...actual, uploadRecordingFile: (...args: unknown[]) => mockUploadFile(...args) };
});

import { buildServer } from '../server.js';
import { setSplitBeforeStopMaxMsForTests } from '../routes/productions.js';
import { resetRecordingUploadJobsForTests, waitForRecordingUploadJobs } from '../services/recording-upload-job.js';
import { config, isObjectStorageConfigured, objectStorageMissingVars } from '../config.js';

const STORAGE = {
  minioEndpoint: 'http://minio.local:9000',
  minioAccessKey: 'AKIAEXAMPLE',
  minioSecretKey: 'secretexamplekey',
  minioBucket: 'openlive-vod',
} as const;

function setStorage(values: Partial<Record<keyof typeof STORAGE, string | undefined>>): void {
  for (const key of Object.keys(STORAGE) as Array<keyof typeof STORAGE>) {
    (config as Record<string, unknown>)[key] = values[key];
  }
}

function makeRecordingProduction() {
  return {
    _id: 'prod-rec-1',
    _rev: '3-abc',
    type: 'production',
    name: 'Recorded Production',
    status: 'active',
    sources: [],
    pipeline: { stromConfig: null, status: 'running' },
    graphics: [],
    macros: [],
    tally: { pgm: null, pvw: null },
    stromFlowId: 'flow-rec',
    recorderBlockId: 'recorder-1',
    outputAssignments: [{ outputId: 'output-rec', id: 'oa-1' }],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  setStorage({});
  mockFind.mockResolvedValue({ docs: [] });
  mockFindTrusted.mockResolvedValue({ docs: [] });
  mockOutputFind.mockResolvedValue({ docs: [] });
  mockOutputInsert.mockResolvedValue({ ok: true, id: 'x', rev: '1-x' });
  mockInsert.mockResolvedValue({ ok: true, id: 'prod-rec-1', rev: '4-def' });
  mockDeactivateStromFlow.mockResolvedValue(undefined);
  mockSplitNow.mockResolvedValue(undefined);
  mockMediaList.mockImplementation(async (dir: string) => ({
    entries: dir === 'recordings/prod-rec-1'
      ? [{ name: 'seg_00001.mp4', path: 'recordings/prod-rec-1/seg_00001.mp4', is_directory: false }]
      : [],
  }));
  mockUploadFile.mockImplementation(async (args: { target: { bucket: string } }, entry: { name: string; path: string }) => ({
    key: `prod-rec-1/${entry.name}`, sizeBytes: 1024, stromPath: entry.path, bucket: args.target.bucket,
  }));
  setSplitBeforeStopMaxMsForTests(0);
});

afterEach(() => {
  setSplitBeforeStopMaxMsForTests(undefined);
  resetRecordingUploadJobsForTests();
  (config as Record<string, unknown>)['recordingLocalOnly'] = false;
  setStorage({});
});

describe('object storage config', () => {
  it('is not configured and reports nothing missing when no MinIO var is set', () => {
    expect(isObjectStorageConfigured()).toBe(false);
    expect(objectStorageMissingVars()).toEqual([]);
  });

  it('is configured when all four MinIO vars are set', () => {
    setStorage(STORAGE);
    expect(isObjectStorageConfigured()).toBe(true);
    expect(objectStorageMissingVars()).toEqual([]);
  });

  it('reports the missing vars of a partial config, which is not configured', () => {
    setStorage({ minioEndpoint: STORAGE.minioEndpoint, minioBucket: STORAGE.minioBucket });
    expect(isObjectStorageConfigured()).toBe(false);
    expect(objectStorageMissingVars()).toEqual(['MINIO_ACCESS_KEY', 'MINIO_SECRET_KEY']);
  });
});

describe('POST /api/v1/outputs — recording without object storage', () => {
  it('creates a recording output when no MinIO var is set and RECORDING_LOCAL_ONLY is on', async () => {
    (config as Record<string, unknown>)['recordingLocalOnly'] = true;
    const app = await buildServer();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/outputs',
      payload: { name: 'Disk recording', outputType: 'recording' },
    });
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.body).outputType).toBe('recording');
    expect(mockOutputInsert).toHaveBeenCalledOnce();
  });
});

describe('POST /api/v1/productions/:id/deactivate — recorder teardown', () => {
  it('skips the upload and still tears down when object storage is not configured', async () => {
    mockGet.mockResolvedValue(makeRecordingProduction());

    const app = await buildServer();
    const res = await app.inject({ method: 'POST', url: '/api/v1/productions/prod-rec-1/deactivate' });
    await waitForRecordingUploadJobs();

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).status).toBe('ended');
    // The open part is still split off before the stop, so it is whole on Strom (OL-96 #690).
    expect(mockSplitNow).toHaveBeenCalledWith('flow-rec', 'recorder-1');
    expect(mockUploadFile).not.toHaveBeenCalled();
    expect(mockInsert.mock.calls[0][0].lastRecordingUpload).toMatchObject({ reason: 'no-storage-target', uploaded: 0 });
    expect(mockRecordingInsert).not.toHaveBeenCalled();
    expect(mockDeactivateStromFlow).toHaveBeenCalledWith('flow-rec', expect.anything());
    expect(mockInsert.mock.calls[0][0].recorderBlockId).toBeUndefined();
  });

  it('skips upload when object storage is only partially configured', async () => {
    setStorage({ minioEndpoint: STORAGE.minioEndpoint, minioBucket: STORAGE.minioBucket });
    mockGet.mockResolvedValue(makeRecordingProduction());

    const app = await buildServer();
    const res = await app.inject({ method: 'POST', url: '/api/v1/productions/prod-rec-1/deactivate' });

    await waitForRecordingUploadJobs();
    expect(res.statusCode).toBe(200);
    expect(mockUploadFile).not.toHaveBeenCalled();
    expect(mockDeactivateStromFlow).toHaveBeenCalledOnce();
  });

  it('finalises, uploads, and persists a RecordingDoc when object storage is configured', async () => {
    setStorage(STORAGE);
    mockGet.mockResolvedValue(makeRecordingProduction());
    mockOutputGet.mockResolvedValue({ _id: 'output-rec', outputType: 'recording' });

    const app = await buildServer();
    const res = await app.inject({ method: 'POST', url: '/api/v1/productions/prod-rec-1/deactivate' });
    await waitForRecordingUploadJobs();

    expect(res.statusCode).toBe(200);
    expect(mockSplitNow).toHaveBeenCalledWith('flow-rec', 'recorder-1');
    expect(mockUploadFile).toHaveBeenCalledOnce();
    const [uploadArgs, entry] = mockUploadFile.mock.calls[0] as [{ target: { bucket: string } }, { path: string }];
    expect(entry.path).toBe('recordings/prod-rec-1/seg_00001.mp4');
    expect(uploadArgs.target.bucket).toBe('openlive-vod');
    expect(mockRecordingInsert).toHaveBeenCalledOnce();
    expect(mockRecordingInsert.mock.calls[0][0]).toMatchObject({
      productionId: 'prod-rec-1',
      outputId: 'output-rec',
      bucket: 'openlive-vod',
      key: 'prod-rec-1/seg_00001.mp4',
    });
    expect(mockDeactivateStromFlow).toHaveBeenCalledOnce();
  });
});
