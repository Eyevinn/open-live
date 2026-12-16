/**
 * OL-32 deactivate with input recordings (spec iso-input-recording.md §5.4, AC 6):
 *  - Live Recorder path: stop the flow, then sweep every input directory —
 *    leftovers of earlier activations too — and then the program directory, so
 *    the program directory is empty when its sweep tries to delete it;
 *  - the last open part of every input is uploaded and registered with the
 *    input's metadata (from the live session) under `<pid>/<mixerInput>/`;
 *  - the deactivated doc clears inputRecordings, and RECORDING_STATE goes out
 *    with nothing recording before PRODUCTION_DEACTIVATED.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockGet = vi.fn();
const mockInsert = vi.fn();
const mockRecordingInsert = vi.fn();

vi.mock('../db/index.js', () => ({
  getDb: () => ({ get: mockGet, insert: mockInsert, find: vi.fn().mockResolvedValue({ docs: [] }), findTrusted: vi.fn().mockResolvedValue({ docs: [] }) }),
  getOutputsDb: () => ({ get: vi.fn().mockResolvedValue({ _id: 'output-rec', outputType: 'recording' }), insert: vi.fn(), find: vi.fn(), destroy: vi.fn() }),
  getSourcesDb: () => ({ get: vi.fn(), insert: vi.fn(), find: vi.fn().mockResolvedValue({ docs: [] }), destroy: vi.fn() }),
  getRecordingsDb: () => ({ insert: mockRecordingInsert }),
  getRecordingUploadJobsDb: () => ({ insert: vi.fn().mockResolvedValue({ ok: true, rev: '1-j' }), destroy: vi.fn().mockResolvedValue({ ok: true }) }),
  getGuestInvitesDb: () => ({ find: vi.fn().mockResolvedValue({ docs: [] }), get: vi.fn(), destroy: vi.fn() }),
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

const broadcasts: Array<Record<string, unknown>> = [];
vi.mock('../services/tally.service.js', async (orig) => {
  const actual = await orig<typeof import('../services/tally.service.js')>();
  return {
    ...actual,
    broadcast: (_id: string, msg: Record<string, unknown>) => { broadcasts.push(msg); },
  };
});

const calls: string[] = [];
vi.mock('../lib/flow-generator.js', () => ({
  activateStromFlow: vi.fn(),
  deactivateStromFlow: vi.fn(async () => { calls.push('deactivateStromFlow'); }),
}));

const listings: Record<string, Array<{ name: string; path: string; is_directory: boolean }>> = {};
/** Directories whose next listing fails. */
const failNextList = new Set<string>();
const mockDeleteFile = vi.fn();
const mockDeleteDirectory = vi.fn();
vi.mock('../lib/strom.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/strom.js')>();
  class MockStromClient {
    flows = { list: vi.fn(), get: vi.fn(), start: vi.fn(), stop: vi.fn(async () => { calls.push('flows.stop'); return {}; }), delete: vi.fn() };
    recorder = { splitNow: vi.fn(async () => { calls.push('splitNow'); }) };
    media = {
      list: vi.fn(async (dir: string) => {
        calls.push(`list ${dir}`);
        if (failNextList.delete(dir)) throw new Error('Strom 502');
        return { entries: listings[dir] ?? [] };
      }),
      deleteFile: mockDeleteFile,
      deleteDirectory: mockDeleteDirectory,
    };
  }
  return { ...actual, StromClient: MockStromClient };
});

vi.mock('../lib/strom-token.js', () => ({ getStromToken: vi.fn().mockResolvedValue('test-token') }));

import { buildServer } from '../server.js';
import { config } from '../config.js';
import { setRecorderSocketFactory, resetRecorderEvents, type RecorderSocketHandlers } from '../services/strom-recorder-events.js';
import { startLiveRecordingUpload, resetLiveRecordingUploads } from '../services/live-recording-upload.js';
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

const PROD = 'prod-iso';
const PGM_FILE = `${PROD}_20261101_180000_00000.mp4`;
const IN1_FILE = `${PROD}_video_in_1_20261101_180000_00000.mp4`;
const IN3_FILE = `${PROD}_video_in_3_20261031_120000_00004.mp4`; // leftover of an earlier activation

function file(dir: string, name: string) {
  return { name, path: `${dir}/${name}`, is_directory: false };
}

function prod(recorderType: 'liverecorder' | 'recorder' = 'liverecorder') {
  return {
    _id: PROD, _rev: '3-abc', type: 'production', name: 'P', status: 'active',
    sources: [{ sourceId: 'src-srt', mixerInput: 'video_in_1', record: 'transcode' }],
    pipeline: { stromConfig: null, status: 'running' }, graphics: [], macros: [],
    tally: { pgm: null, pvw: null }, stromFlowId: 'flow-iso', recorderBlockId: 'b-out-pgm', recorderType,
    recording: { outputId: 'output-rec', startedAt: '2026-11-01T18:00:00.000Z' },
    ...(recorderType === 'liverecorder'
      ? {
          inputRecordings: [{
            mixerInput: 'video_in_1', sourceId: 'src-srt', sourceName: 'Camera 1', streamType: 'srt',
            recorderBlockId: 'b-inrec-1', outputDir: `recordings/${PROD}/video_in_1`,
          }],
        }
      : {}),
    outputAssignments: [{ outputId: 'output-rec' }],
    createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-11-01T18:00:00.000Z',
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  setSplitBeforeStopMaxMsForTests(0);
  calls.length = 0;
  broadcasts.length = 0;
  failNextList.clear();
  setStorage(STORAGE);
  for (const k of Object.keys(listings)) delete listings[k];
  listings[`recordings/${PROD}`] = [
    { name: 'video_in_3', path: `recordings/${PROD}/video_in_3`, is_directory: true },
    { name: 'video_in_1', path: `recordings/${PROD}/video_in_1`, is_directory: true },
    { name: 'not-an-input', path: `recordings/${PROD}/not-an-input`, is_directory: true },
    file(`recordings/${PROD}`, PGM_FILE),
  ];
  listings[`recordings/${PROD}/video_in_1`] = [file(`recordings/${PROD}/video_in_1`, IN1_FILE)];
  listings[`recordings/${PROD}/video_in_3`] = [file(`recordings/${PROD}/video_in_3`, IN3_FILE)];
  mockInsert.mockResolvedValue({ ok: true, id: PROD, rev: '4-def' });
  mockRecordingInsert.mockResolvedValue({ ok: true });
  mockDeleteFile.mockResolvedValue({});
  mockDeleteDirectory.mockResolvedValue({});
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
  const res = await app.inject({ method: 'POST', url: `/api/v1/productions/${PROD}/deactivate` });
  await waitForRecordingUploadJobs();
  return res.statusCode;
}

/** The production docs written: the ended doc, then the upload outcome. */
const writtenProductions = () => mockInsert.mock.calls.map((c) => c[0] as Record<string, unknown>).filter((d) => d['_id'] === PROD);
/** Reads see the last write, so the background job sees the production ended. */
function serve(doc: Record<string, unknown>): void {
  mockGet.mockImplementation(async () => writtenProductions().at(-1) ?? doc);
}

const registered = () => mockRecordingInsert.mock.calls.map((c) => c[0] as Record<string, unknown>);

describe('deactivate with input recordings (spec §5.4)', () => {
  it('stops the flow, then snapshots every input directory by pad number, then program', async () => {
    serve(prod());
    expect(await deactivate()).toBe(200);
    expect(calls).toEqual([
      'flows.stop',
      `list recordings/${PROD}`,
      `list recordings/${PROD}/video_in_1`,
      `list recordings/${PROD}/video_in_3`,
      `list recordings/${PROD}`,
      'deactivateStromFlow',
      // The background job checks each directory before it uploads (OL-96 #690).
      `list recordings/${PROD}/video_in_1`,
      `list recordings/${PROD}/video_in_3`,
      `list recordings/${PROD}`,
    ]);
    expect(registered().map((d) => d['key'])).toEqual([
      `${PROD}/video_in_1/${IN1_FILE}`,
      `${PROD}/video_in_3/${IN3_FILE}`,
      `${PROD}/${PGM_FILE}`,
    ]);
    // Each input directory is removed by its own sweep, before program's.
    expect(mockDeleteDirectory.mock.calls.map((c) => c[0])).toEqual([
      `recordings/${PROD}/video_in_1`,
      `recordings/${PROD}/video_in_3`,
      `recordings/${PROD}`,
    ]);
  });

  it("uploads the last open part of every input with the input's metadata (AC 6)", async () => {
    let socket: RecorderSocketHandlers | undefined;
    setRecorderSocketFactory(async (h) => { socket = h; return () => {}; });
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    startLiveRecordingUpload(prod() as never, log);
    await vi.waitFor(() => expect(socket).toBeDefined());
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-01T18:00:00.300Z'));
    socket!.onEvent({
      type: 'RecorderFileChanged',
      data: { flow_id: 'flow-iso', block_id: 'b-inrec-1', filename: `recordings/${PROD}/video_in_1/${IN1_FILE}` },
    });
    now.mockRestore();

    mockGet.mockResolvedValue(prod());
    expect(await deactivate()).toBe(200);
    const docs = registered();
    expect(docs.find((d) => d['key'] === `${PROD}/video_in_1/${IN1_FILE}`)).toMatchObject({
      productionId: PROD,
      outputId: 'output-rec',
      kind: 'input',
      mixerInput: 'video_in_1',
      sourceId: 'src-srt',
      sourceName: 'Camera 1',
      streamType: 'srt',
      activationId: 'flow-iso',
      recorderType: 'liverecorder',
      startedAt: '2026-11-01T18:00:00.300Z',
      startedAtSource: 'event',
      partIndex: 0,
    });
    // A leftover only knows its directory.
    const leftover = docs.find((d) => d['key'] === `${PROD}/video_in_3/${IN3_FILE}`)!;
    expect(leftover).toMatchObject({ kind: 'input', mixerInput: 'video_in_3', partIndex: 4 });
    for (const k of ['sourceId', 'sourceName', 'activationId', 'recorderType']) expect(leftover).not.toHaveProperty(k);
    expect(docs.find((d) => d['key'] === `${PROD}/${PGM_FILE}`)).toMatchObject({ kind: 'program' });
  });

  it('sweeps leftover input directories on the builtin.recorder path too, after split-now', async () => {
    serve(prod('recorder'));
    expect(await deactivate()).toBe(200);
    expect(calls.indexOf('splitNow')).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf('splitNow')).toBeLessThan(calls.indexOf('flows.stop'));
    expect(registered().map((d) => d['key'])).toEqual([
      `${PROD}/video_in_1/${IN1_FILE}`,
      `${PROD}/video_in_3/${IN3_FILE}`,
      `${PROD}/${PGM_FILE}`,
    ]);
  });

  it('totals program and input files in lastRecordingUpload and clears inputRecordings', async () => {
    serve(prod());
    await deactivate();
    const [ended, outcome] = writtenProductions();
    expect(ended!['inputRecordings']).toBeUndefined();
    expect(outcome!['lastRecordingUpload']).toMatchObject({ uploaded: 3, failed: [] });
  });

  it('broadcasts RECORDING_STATE with nothing recording before PRODUCTION_DEACTIVATED', async () => {
    mockGet.mockResolvedValue(prod());
    await deactivate();
    const types = broadcasts.map((b) => b['type']);
    expect(broadcasts.find((b) => b['type'] === 'RECORDING_STATE')).toEqual({ type: 'RECORDING_STATE', program: false, inputs: [] });
    expect(types.indexOf('RECORDING_STATE')).toBeLessThan(types.indexOf('PRODUCTION_DEACTIVATED'));
  });

  it('still sweeps the directories this activation recorded when the parent listing fails', async () => {
    mockGet.mockResolvedValue(prod());
    failNextList.add(`recordings/${PROD}`);
    expect(await deactivate()).toBe(200);
    expect(registered().map((d) => d['key'])).toContain(`${PROD}/video_in_1/${IN1_FILE}`);
  });
});

/**
 * OL-97 (#691): listings shaped exactly like Strom v0.8.4's `GET /api/media`
 * (`MediaFileEntry` in `types/src/api.rs`): `is_directory`, numeric `size`
 * (0 for directories) and `modified` (epoch seconds), `mime_type` only on
 * files. Folders must never be treated as recording files.
 */
describe('deactivate against a real Strom v0.8.4 listing (OL-97)', () => {
  const IN0_FILE = `${PROD}_video_in_0_20261216_104000_00000.mp4`;
  const IN0_FAILING = `${PROD}_video_in_0_20261216_104000_00001.mp4`;
  const root = `recordings/${PROD}`;
  const in0 = `${root}/video_in_0`;

  /** Parsed from JSON so the fixture is the wire format, not a TS object literal. */
  function stromListing(json: string) {
    return (JSON.parse(json) as { entries: Array<{ name: string; path: string; is_directory: boolean }> }).entries;
  }
  const dirEntry = (dir: string, name: string) =>
    `{"name":"${name}","path":"${dir}/${name}","is_directory":true,"size":0,"modified":1765881600}`;
  const fileEntry = (dir: string, name: string) =>
    `{"name":"${name}","path":"${dir}/${name}","is_directory":false,"size":3,"modified":1765881600,"mime_type":"video/mp4"}`;

  /** Strom answers 404 for a directory on the raw file endpoint; one file's download is cut off. */
  function stubStrom(failing?: string) {
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { method?: string }) => {
      if (init?.method === 'PUT') return new Response('', { status: 200 });
      const path = decodeURIComponent(url.split('/api/media/file/')[1] ?? '');
      if (failing && path.endsWith(`/${failing}`)) throw new TypeError('terminated');
      const isDir = Object.values(listings).flat().some((e) => e.path === path && e.is_directory);
      if (isDir) return new Response('not found', { status: 404 });
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    }));
  }

  /** The background job's outcome write (OL-96 #690): the last production doc that carries it. */
  const lastUpload = () =>
    writtenProductions().filter((d) => d['lastRecordingUpload'] !== undefined).at(-1)!['lastRecordingUpload'] as {
      uploaded: number; failed: Array<{ file: string; error: string }>;
    };

  function inputProd() {
    const p = prod() as Record<string, unknown>;
    p['sources'] = [{ sourceId: 'src-srt', mixerInput: 'video_in_0', record: 'transcode' }];
    p['inputRecordings'] = [{
      mixerInput: 'video_in_0', sourceId: 'src-srt', sourceName: 'Camera 0', streamType: 'srt',
      recorderBlockId: 'b-inrec-0', outputDir: in0,
    }];
    return p;
  }

  beforeEach(() => {
    for (const k of Object.keys(listings)) delete listings[k];
    listings[root] = stromListing(`{"current_path":"${root}","parent_path":"recordings","entries":[${dirEntry(root, 'video_in_0')},${fileEntry(root, PGM_FILE)}]}`);
  });

  it('lists only the file that failed, never the input folder', async () => {
    listings[in0] = stromListing(`{"current_path":"${in0}","parent_path":"${root}","entries":[${fileEntry(in0, IN0_FILE)},${fileEntry(in0, IN0_FAILING)}]}`);
    stubStrom(IN0_FAILING);
    serve(inputProd());
    expect(await deactivate()).toBe(200);
    const result = lastUpload();
    expect(result.failed).toEqual([{ file: `${in0}/${IN0_FAILING}`, error: 'terminated' }]);
    expect(result.uploaded).toBe(2);
    // The failed file stays on Strom for the next sweep; the folder is never deleted as a file.
    expect(mockDeleteFile.mock.calls.map((c) => c[0])).not.toContain(`${in0}/${IN0_FAILING}`);
    expect(mockDeleteFile.mock.calls.map((c) => c[0])).not.toContain(in0);
  });

  it("sweeps a leftover input folder when the next run records only program", async () => {
    listings[in0] = stromListing(`{"current_path":"${in0}","parent_path":"${root}","entries":[${fileEntry(in0, IN0_FAILING)}]}`);
    stubStrom();
    const programOnly = prod() as Record<string, unknown>;
    programOnly['sources'] = [{ sourceId: 'src-srt', mixerInput: 'video_in_0' }];
    delete programOnly['inputRecordings'];
    serve(programOnly);
    expect(await deactivate()).toBe(200);
    expect(registered().find((d) => d['key'] === `${PROD}/video_in_0/${IN0_FAILING}`)).toMatchObject({
      kind: 'input', mixerInput: 'video_in_0',
    });
    expect(mockDeleteFile.mock.calls.map((c) => c[0])).toContain(`${in0}/${IN0_FAILING}`);
    expect(mockDeleteDirectory.mock.calls.map((c) => c[0])).toContain(in0);
    expect(lastUpload()).toMatchObject({ uploaded: 2, failed: [] });
  });
});
