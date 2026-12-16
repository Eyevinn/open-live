/**
 * Deactivate order (spec iso-input-recording.md §5.4, OL-96 #690):
 *  - Live Recorder: stop the flow first (the block finalises every open file
 *    inside the stop), snapshot, delete the flow — no split-now;
 *  - builtin.recorder (fallback, and productions activated before OL-32a):
 *    a capped split-now, then the same stop, snapshot and teardown.
 * The upload runs in the background after the flow is gone.
 * Every RecordingDoc carries `kind: 'program'`, and this activation's parts the
 * `recorderType` that wrote them.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockGet = vi.fn();
const mockInsert = vi.fn();
const mockFind = vi.fn();
const mockFindTrusted = vi.fn();
const mockOutputGet = vi.fn();
const mockRecordingInsert = vi.fn();

vi.mock('../db/index.js', () => ({
  getDb: () => ({ get: mockGet, insert: mockInsert, find: mockFind, findTrusted: mockFindTrusted }),
  getOutputsDb: () => ({ get: mockOutputGet, insert: vi.fn(), find: vi.fn(), destroy: vi.fn() }),
  getSourcesDb: () => ({ get: vi.fn(), insert: vi.fn(), find: vi.fn().mockResolvedValue({ docs: [] }), destroy: vi.fn() }),
  getRecordingsDb: () => ({ insert: mockRecordingInsert }),
  getRecordingUploadJobsDb: () => ({ insert: vi.fn().mockResolvedValue({ ok: true, rev: '1-j' }), destroy: vi.fn().mockResolvedValue({ ok: true }), find: vi.fn().mockResolvedValue({ docs: [] }) }),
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

/** Every Strom-facing step, in call order. */
const calls: string[] = [];
const mockDeactivateStromFlow = vi.fn();
vi.mock('../lib/flow-generator.js', () => ({
  activateStromFlow: vi.fn(),
  deactivateStromFlow: (...args: unknown[]) => mockDeactivateStromFlow(...args),
}));

const mockSplitNow = vi.fn();
const mockFlowStop = vi.fn();
const mockMediaList = vi.fn();
vi.mock('../lib/strom.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/strom.js')>();
  class MockStromClient {
    flows = { list: vi.fn(), get: vi.fn(), start: vi.fn(), stop: mockFlowStop, delete: vi.fn() };
    recorder = { splitNow: mockSplitNow };
    media = { list: mockMediaList, deleteFile: vi.fn().mockResolvedValue({}), deleteDirectory: vi.fn().mockResolvedValue({}) };
  }
  return { ...actual, StromClient: MockStromClient };
});

vi.mock('../lib/strom-token.js', () => ({
  getStromToken: vi.fn().mockResolvedValue('test-token'),
}));

import { buildServer } from '../server.js';
import { config } from '../config.js';
import { setRecorderSocketFactory, resetRecorderEvents, type RecorderSocketHandlers } from '../services/strom-recorder-events.js';
import { startLiveRecordingUpload, resetLiveRecordingUploads } from '../services/live-recording-upload.js';
import { deactivateProduction } from '../services/idle-watchdog.js';
import { setSplitBeforeStopMaxMsForTests } from '../routes/productions.js';
import { resetRecordingUploadJobsForTests, waitForRecordingUploadJobs } from '../services/recording-upload-job.js';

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

const FILE = 'prod-lr-1_20261025_100000_00000.mp4';

function prod(recorderType?: 'liverecorder' | 'recorder') {
  return {
    _id: 'prod-lr-1', _rev: '3-abc', type: 'production', name: 'P', status: 'active',
    sources: [], pipeline: { stromConfig: null, status: 'running' }, graphics: [], macros: [],
    tally: { pgm: null, pvw: null }, stromFlowId: 'flow-lr', recorderBlockId: 'b-out-rec-1',
    ...(recorderType ? { recorderType } : {}),
    recording: { outputId: 'output-rec', startedAt: '2026-10-25T10:00:00.000Z' },
    outputAssignments: [{ outputId: 'output-rec', id: 'oa-1' }],
    createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-25T10:00:00.000Z',
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  setSplitBeforeStopMaxMsForTests(0);
  calls.length = 0;
  setStorage(STORAGE);
  mockFind.mockResolvedValue({ docs: [] });
  mockFindTrusted.mockResolvedValue({ docs: [] });
  mockInsert.mockResolvedValue({ ok: true, id: 'prod-lr-1', rev: '4-def' });
  mockOutputGet.mockResolvedValue({ _id: 'output-rec', outputType: 'recording' });
  mockDeactivateStromFlow.mockImplementation(async () => { calls.push('deactivateStromFlow'); });
  mockSplitNow.mockImplementation(async () => { calls.push('splitNow'); });
  mockFlowStop.mockImplementation(async () => { calls.push('flows.stop'); return {}; });
  mockRecordingInsert.mockResolvedValue({ ok: true });
  mockMediaList.mockImplementation(async () => {
    calls.push('media.list');
    return { entries: [{ name: FILE, path: `recordings/prod-lr-1/${FILE}`, is_directory: false }] };
  });
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: { method?: string }) => {
    if (init?.method === 'PUT') return new Response('', { status: 200 });
    return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
  }));
});
afterEach(() => {
  setSplitBeforeStopMaxMsForTests(undefined);
  resetRecordingUploadJobsForTests();
  setStorage({});
  vi.unstubAllGlobals();
  resetLiveRecordingUploads();
  resetRecorderEvents();
  setRecorderSocketFactory(undefined);
});

async function deactivate(): Promise<number> {
  const app = await buildServer();
  const res = await app.inject({ method: 'POST', url: '/api/v1/productions/prod-lr-1/deactivate' });
  await waitForRecordingUploadJobs();
  return res.statusCode;
}

describe('deactivate — Live Recorder path (OL-32a, spec §5.4)', () => {
  it('stops the flow before the snapshot and never calls split-now', async () => {
    mockGet.mockResolvedValue(prod('liverecorder'));
    expect(await deactivate()).toBe(200);
    expect(mockSplitNow).not.toHaveBeenCalled();
    expect(mockFlowStop).toHaveBeenCalledWith('flow-lr');
    // Input directories (OL-32), then the program snapshot, then the flow
    // goes; the background job re-lists the directory before it uploads.
    expect(calls).toEqual(['flows.stop', 'media.list', 'media.list', 'deactivateStromFlow', 'media.list']);
  });

  it('registers a leftover part (no live session) as program, from its file-name stamp', async () => {
    mockGet.mockResolvedValue(prod('liverecorder'));
    await deactivate();
    const doc = mockRecordingInsert.mock.calls[0]![0] as Record<string, unknown>;
    expect(doc).toMatchObject({
      key: `prod-lr-1/${FILE}`,
      kind: 'program',
      startedAt: '2026-10-25T10:00:00.000Z',
      startedAtSource: 'filename',
    });
    // Not known to be this activation's, so not known to be Live Recorder's.
    expect(doc['activationId']).toBeUndefined();
    expect(doc['recorderType']).toBeUndefined();
  });

  it("takes this activation's last part start from the live session's open time, even with RECORDING_SEGMENT_SECS=0", async () => {
    const segmentSecs = config.recordingSegmentSecs;
    (config as { recordingSegmentSecs: number }).recordingSegmentSecs = 0;
    try {
      let socket: RecorderSocketHandlers | undefined;
      setRecorderSocketFactory(async (h) => { socket = h; return () => {}; });
      const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      startLiveRecordingUpload(prod('liverecorder'), log);
      await vi.waitFor(() => expect(socket).toBeDefined());
      const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-25T10:00:00.420Z'));
      socket!.onEvent({
        type: 'RecorderFileChanged',
        data: { flow_id: 'flow-lr', block_id: 'b-out-rec-1', filename: `recordings/prod-lr-1/${FILE}` },
      });
      now.mockRestore();

      mockGet.mockResolvedValue(prod('liverecorder'));
      expect(await deactivate()).toBe(200);
      expect(mockRecordingInsert).toHaveBeenCalledWith(expect.objectContaining({
        key: `prod-lr-1/${FILE}`,
        kind: 'program',
        recorderType: 'liverecorder',
        activationId: 'flow-lr',
        startedAt: '2026-10-25T10:00:00.420Z',
        startedAtSource: 'event',
      }));
      expect(mockSplitNow).not.toHaveBeenCalled();
    } finally {
      (config as { recordingSegmentSecs: number }).recordingSegmentSecs = segmentSecs;
    }
  });

  it('still uploads when the pre-upload stop fails', async () => {
    mockGet.mockResolvedValue(prod('liverecorder'));
    mockFlowStop.mockRejectedValueOnce(new Error('Strom 502'));
    expect(await deactivate()).toBe(200);
    expect(mockRecordingInsert).toHaveBeenCalledTimes(1);
    expect(mockSplitNow).not.toHaveBeenCalled();
  });
});

describe('deactivate — builtin.recorder path (OL-32a, OL-96 #690)', () => {
  it.each([
    ['recorder', 'recorder' as const],
    ['absent (activated before OL-32a)', undefined],
  ])('recorderType %s: split-now, then stop, snapshot and teardown; upload after', async (_label, type) => {
    mockGet.mockResolvedValue(prod(type));
    expect(await deactivate()).toBe(200);
    expect(mockSplitNow).toHaveBeenCalledWith('flow-lr', 'b-out-rec-1');
    expect(mockFlowStop).toHaveBeenCalledWith('flow-lr');
    // The newest part before the split, the split, the stop, then as on the Live Recorder path.
    expect(calls).toEqual(['media.list', 'splitNow', 'flows.stop', 'media.list', 'media.list', 'deactivateStromFlow', 'media.list']);
    expect(mockRecordingInsert).toHaveBeenCalledWith(expect.objectContaining({ kind: 'program' }));
  });

  it('clears recorderType on the deactivated doc', async () => {
    mockGet.mockResolvedValue(prod('liverecorder'));
    await deactivate();
    const written = mockInsert.mock.calls.map((c) => c[0] as Record<string, unknown>).find((d) => d['_id'] === 'prod-lr-1');
    expect(written).toBeDefined();
    expect(written!['recorderType']).toBeUndefined();
    expect(written!['recorderBlockId']).toBeUndefined();
  });
});

// Issue #596: the idle auto-deactivate uploads the recording the same way as
// the explicit deactivate, before the flow teardown, and records the outcome.
describe('idle auto-deactivate uploads the recording (issue #596)', () => {
  const silentLog = {
    debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(),
  } as unknown as import('fastify').FastifyBaseLogger;

  function writtenProduction(n = 1): Array<Record<string, unknown>> {
    const docs = mockInsert.mock.calls.map((c) => c[0] as Record<string, unknown>).filter((d) => d['_id'] === 'prod-lr-1');
    expect(docs).toHaveLength(n);
    return docs;
  }
  /** The production as the stop wrote it: what the background job reads back. */
  function endedDoc(): Record<string, unknown> {
    return mockInsert.mock.calls.map((c) => c[0] as Record<string, unknown>).filter((d) => d['_id'] === 'prod-lr-1')[0]!;
  }

  it.each([
    ['recorder', 'recorder' as const],
    ['absent (activated before OL-32a)', undefined],
  ])('builtin.recorder (recorderType %s): split-now, stop, teardown, then upload; lastRecordingUpload written', async (_label, type) => {
    mockGet.mockImplementation(async () => (mockInsert.mock.calls.length > 0 ? endedDoc() : prod(type)));
    await deactivateProduction('prod-lr-1', silentLog);
    await waitForRecordingUploadJobs();
    expect(mockSplitNow).toHaveBeenCalledWith('flow-lr', 'b-out-rec-1');
    expect(calls).toEqual(['media.list', 'splitNow', 'flows.stop', 'media.list', 'media.list', 'deactivateStromFlow', 'media.list']);
    expect(mockRecordingInsert).toHaveBeenCalledWith(expect.objectContaining({ key: `prod-lr-1/${FILE}`, kind: 'program' }));
    const [ended, outcome] = writtenProduction(2);
    expect(ended).toMatchObject({ status: 'ended', endedReason: 'idle', autoDeactivated: true });
    expect(ended!['stromFlowId']).toBeUndefined();
    expect(ended!['lastRecordingUpload']).toBeUndefined();
    expect(outcome!['lastRecordingUpload']).toMatchObject({ outputId: 'output-rec', bucket: 'openlive-vod', uploaded: 1, failed: [] });
  });

  it('Live Recorder: stops the flow before the snapshot and never calls split-now', async () => {
    mockGet.mockImplementation(async () => (mockInsert.mock.calls.length > 0 ? endedDoc() : prod('liverecorder')));
    await deactivateProduction('prod-lr-1', silentLog);
    await waitForRecordingUploadJobs();
    expect(mockSplitNow).not.toHaveBeenCalled();
    expect(mockFlowStop).toHaveBeenCalledWith('flow-lr');
    expect(calls).toEqual(['flows.stop', 'media.list', 'media.list', 'deactivateStromFlow', 'media.list']);
    expect(writtenProduction(2)[1]!['lastRecordingUpload']).toMatchObject({ uploaded: 1, failed: [] });
  });

  it('ends the production before the upload starts (OL-96 #690)', async () => {
    mockGet.mockImplementation(async () => (mockInsert.mock.calls.length > 0 ? endedDoc() : prod('recorder')));
    const fetchMock = vi.fn(async (_url: string, init?: { method?: string }) => {
      expect(mockInsert).toHaveBeenCalled();
      if (init?.method === 'PUT') return new Response('', { status: 200 });
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    await deactivateProduction('prod-lr-1', silentLog);
    await waitForRecordingUploadJobs();
    expect(fetchMock).toHaveBeenCalled();
    expect(mockRecordingInsert).toHaveBeenCalledTimes(1);
  });

  it('without a recorder block: no split-now, no upload, no lastRecordingUpload', async () => {
    const { recorderBlockId: _omit, ...noRecorder } = prod('recorder');
    mockGet.mockResolvedValue(noRecorder);
    await deactivateProduction('prod-lr-1', silentLog);
    expect(mockSplitNow).not.toHaveBeenCalled();
    expect(mockFlowStop).not.toHaveBeenCalled();
    expect(mockMediaList).not.toHaveBeenCalled();
    expect(mockRecordingInsert).not.toHaveBeenCalled();
    expect(calls).toEqual(['deactivateStromFlow']);
    expect(writtenProduction()[0]!['lastRecordingUpload']).toBeUndefined();
  });
});
