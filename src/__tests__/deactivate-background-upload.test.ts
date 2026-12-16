/**
 * OL-96 (issue #690): deactivate stops Strom first and finishes without waiting
 * for the recording upload, which runs in the background. One test per
 * acceptance criterion:
 *  1. with a part upload running, Strom gets the stop call within 5 s, for
 *     either recorder type;
 *  2. with slow uploads, deactivate returns and the production is `ended` at once;
 *  3. every recording is registered with its start time and duration, and is
 *     deleted from Strom only after its upload and registration succeeded;
 *  4. the API (and the WS) show the upload while it runs, then how many
 *     succeeded and which failed;
 *  5. activating again during the upload loses and early-deletes nothing;
 *  6. a restart during the upload resumes it (and gives up after 3 runs);
 *  7. the idle auto-deactivate behaves the same way.
 *
 * CouchDB is an in-memory map; Strom, its event socket and the object store
 * upload are mocked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';

const PROD = 'prod-bg';
const DIR = `recordings/${PROD}`;
const STEM = `${PROD}_20261216_103000`;
const NEW_STEM = `${PROD}_20261216_110000`;
const name = (i: number, stem = STEM) => `${stem}_${String(i).padStart(5, '0')}.mp4`;
const path = (i: number, stem = STEM) => `${DIR}/${name(i, stem)}`;

function notFound(): Error {
  return Object.assign(new Error('not_found'), { statusCode: 404 });
}

// ---- CouchDB, in memory ----------------------------------------------------
const productions = new Map<string, Record<string, unknown>>();
const recordingDocs = new Map<string, Record<string, unknown>>();
const jobDocs = new Map<string, Record<string, unknown>>();
let rev = 10;
/** Every step that matters, in order: upload start/finish, registration, Strom calls. */
const events: string[] = [];
/** Keys whose next registration fails. */
const failRegistration = new Set<string>();

vi.mock('../db/index.js', () => ({
  getDb: () => ({
    get: vi.fn(async (id: string) => {
      const doc = productions.get(id);
      if (!doc) throw notFound();
      return structuredClone(doc);
    }),
    insert: vi.fn(async (doc: Record<string, unknown>) => {
      const stored = { ...structuredClone(doc), _rev: `${++rev}-p` };
      productions.set(doc['_id'] as string, stored);
      return { ok: true, id: doc['_id'], rev: stored['_rev'] };
    }),
    find: vi.fn(async (q: { selector?: { type?: string } }) => ({
      docs: q.selector?.type === 'production' ? [...productions.values()].map((d) => structuredClone(d)) : [],
    })),
    findTrusted: vi.fn(async () => ({ docs: [] })),
  }),
  getOutputsDb: () => ({ get: vi.fn(async () => { throw notFound(); }), find: vi.fn(), insert: vi.fn(), destroy: vi.fn() }),
  getSourcesDb: () => ({ get: vi.fn(async () => { throw notFound(); }), find: vi.fn(async () => ({ docs: [] })) }),
  getRecordingsDb: () => ({
    get: vi.fn(async (id: string) => {
      const doc = recordingDocs.get(id);
      if (!doc) throw notFound();
      return doc;
    }),
    insert: vi.fn(async (doc: Record<string, unknown>) => {
      const key = doc['key'] as string;
      if (failRegistration.delete(key)) throw new Error('couchdb 503');
      const existing = recordingDocs.get(doc['_id'] as string);
      if (existing && existing['_rev'] !== doc['_rev']) throw Object.assign(new Error('conflict'), { statusCode: 409 });
      recordingDocs.set(doc['_id'] as string, { ...doc, _rev: `${++rev}-r` });
      events.push(`register ${key}`);
      return { ok: true };
    }),
  }),
  getRecordingUploadJobsDb: () => ({
    insert: vi.fn(async (doc: Record<string, unknown>) => {
      const stored = { ...structuredClone(doc), _rev: `${++rev}-j` };
      jobDocs.set(doc['_id'] as string, stored);
      return { ok: true, rev: stored['_rev'] };
    }),
    destroy: vi.fn(async (id: string) => {
      jobDocs.delete(id);
      return { ok: true };
    }),
    find: vi.fn(async () => ({ docs: [...jobDocs.values()].map((d) => structuredClone(d)) })),
  }),
  getGuestInvitesDb: () => ({ find: vi.fn(async () => ({ docs: [] })), get: vi.fn(), destroy: vi.fn() }),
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
  reinitConnectedControllers: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../services/guest-sweep.js', () => ({ sweepGuestsOnProductionEnd: vi.fn().mockResolvedValue(undefined) }));

const broadcasts: Array<Record<string, unknown>> = [];
vi.mock('../services/tally.service.js', async (orig) => {
  const actual = await orig<typeof import('../services/tally.service.js')>();
  return { ...actual, broadcast: (_id: string, msg: Record<string, unknown>) => { broadcasts.push(msg); } };
});

// ---- Strom -----------------------------------------------------------------
/** Files on Strom's media volume. */
let stromFiles: Array<{ name: string; path: string; is_directory: boolean; size: number }> = [];
let flowStopAt: number | undefined;
vi.mock('../lib/strom.js', async (orig) => {
  const actual = await orig<typeof import('../lib/strom.js')>();
  class MockStromClient {
    flows = {
      stop: vi.fn(async () => {
        flowStopAt ??= Date.now();
        events.push('flows.stop');
        return {};
      }),
    };
    recorder = { splitNow: vi.fn(async () => { events.push('splitNow'); }) };
    media = {
      list: vi.fn(async (dir: string) => ({
        entries: stromFiles.filter((f) => f.path.slice(0, f.path.lastIndexOf('/')) === dir).map((f) => ({ ...f })),
      })),
      deleteFile: vi.fn(async (p: string) => {
        events.push(`delete ${p}`);
        stromFiles = stromFiles.filter((f) => f.path !== p);
        return {};
      }),
      deleteDirectory: vi.fn(async (d: string) => {
        events.push(`rmdir ${d}`);
        return {};
      }),
    };
  }
  return { ...actual, StromClient: MockStromClient };
});
vi.mock('../lib/strom-token.js', () => ({ getStromToken: vi.fn().mockResolvedValue('tok') }));
vi.mock('../lib/flow-generator.js', () => ({
  activateStromFlow: vi.fn(),
  deactivateStromFlow: vi.fn(async () => { events.push('flow.delete'); }),
}));

// ---- Object store ----------------------------------------------------------
const target = { endpoint: 'silo.local', useSsl: true, region: 'us-east-1', accessKey: 'a', secretKey: 's', bucket: 'vod' };
vi.mock('../lib/recording-upload-target.js', () => ({
  resolveRecordingUploadTarget: vi.fn(async () => ({ target })),
}));
/** Uploads held until released, by Strom path. */
const gates = new Map<string, Promise<void>>();
/** Paths whose upload fails. */
const failUpload = new Set<string>();
const mockUploadFile = vi.fn();
vi.mock('../lib/recording-uploader.js', async (orig) => {
  const actual = await orig<typeof import('../lib/recording-uploader.js')>();
  return { ...actual, uploadRecordingFile: (...args: unknown[]) => mockUploadFile(...args) };
});

const { buildServer } = await import('../server.js');
const { config: realConfig } = await import('../config.js');
const { setRecorderSocketFactory, resetRecorderEvents } = await import('../services/strom-recorder-events.js');
const live = await import('../services/live-recording-upload.js');
const jobs = await import('../services/recording-upload-job.js');
const { resetRecordingFileClaimsForTests } = await import('../services/recording-file-claims.js');
const { deactivateProduction } = await import('../services/idle-watchdog.js');
const { setSplitBeforeStopMaxMsForTests } = await import('../routes/productions.js');
type RecorderSocketHandlers = import('../services/strom-recorder-events.js').RecorderSocketHandlers;

const config = realConfig as { recordingSegmentSecs: number };
const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as FastifyBaseLogger;

function prod(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    _id: PROD, _rev: '3-abc', type: 'production', name: 'Show', status: 'active',
    sources: [], pipeline: { stromConfig: null, status: 'running' }, graphics: [], macros: [],
    tally: { pgm: null, pvw: null }, stromFlowId: 'flow-1', recorderBlockId: 'rec-1', recorderType: 'liverecorder',
    recording: { outputId: 'out-rec', startedAt: '2026-12-16T10:30:00.000Z' },
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-16T10:30:00.000Z',
    ...over,
  };
}

function putOnStrom(...paths: string[]): void {
  for (const p of paths) stromFiles.push({ name: p.slice(p.lastIndexOf('/') + 1), path: p, is_directory: false, size: 1000 });
}

/** Holds the upload of `p` until the returned function is called. */
function hold(p: string): () => void {
  let release!: () => void;
  gates.set(p, new Promise<void>((resolve) => { release = resolve; }));
  return () => release();
}

let socket: RecorderSocketHandlers | undefined;
let segmentSecs: number;

function fileChanged(file: string, flowId = 'flow-1', blockId = 'rec-1'): void {
  socket!.onEvent({ type: 'RecorderFileChanged', data: { flow_id: flowId, block_id: blockId, filename: file } });
}

async function startLive(doc: Record<string, unknown>): Promise<void> {
  live.startLiveRecordingUpload(doc as never, log);
  await vi.waitFor(() => expect(socket).toBeDefined());
}

async function deactivate(app: Awaited<ReturnType<typeof buildServer>>) {
  return app.inject({ method: 'POST', url: `/api/v1/productions/${PROD}/deactivate` });
}

const registered = (key: string) => events.filter((e) => e === `register ${PROD}/${key}`).length;
const idx = (e: string) => events.indexOf(e);

beforeEach(() => {
  productions.clear();
  recordingDocs.clear();
  jobDocs.clear();
  events.length = 0;
  broadcasts.length = 0;
  gates.clear();
  failUpload.clear();
  failRegistration.clear();
  stromFiles = [];
  flowStopAt = undefined;
  socket = undefined;
  segmentSecs = config.recordingSegmentSecs;
  config.recordingSegmentSecs = 60;
  live.setPartStableMsForTests(0);
  setRecorderSocketFactory(async (h) => {
    socket = h;
    return () => {};
  });
  mockUploadFile.mockReset();
  mockUploadFile.mockImplementation(async (_args: unknown, e: { name: string; path: string }) => {
    events.push(`upload ${e.path}`);
    await gates.get(e.path);
    if (failUpload.has(e.path)) throw new Error('S3 PutObject failed: 500 InternalError');
    events.push(`uploaded ${e.path}`);
    const size = stromFiles.find((f) => f.path === e.path)?.size ?? 1000;
    return { key: `${PROD}/${e.name}`, sizeBytes: size, stromPath: e.path, durationMs: 60_000 };
  });
});

afterEach(() => {
  for (const release of [...gates.keys()]) gates.delete(release);
  jobs.resetRecordingUploadJobsForTests();
  resetRecordingFileClaimsForTests();
  live.resetLiveRecordingUploads();
  resetRecorderEvents();
  setRecorderSocketFactory(undefined);
  live.setPartStableMsForTests(undefined);
  setSplitBeforeStopMaxMsForTests(undefined);
  config.recordingSegmentSecs = segmentSecs;
});

describe('AC 1: Strom gets the stop call within 5 s while a part upload runs', () => {
  it.each(['liverecorder', 'recorder'] as const)('%s', async (recorderType) => {
    const doc = prod({ recorderType });
    productions.set(PROD, doc);
    putOnStrom(path(0), path(1));
    const release = hold(path(0));
    await startLive(doc);
    // Part 1 opened, so part 0 is closed: the live pass starts uploading it and stalls.
    fileChanged(path(1));
    await vi.waitFor(() => expect(events).toContain(`upload ${path(0)}`));

    const app = await buildServer();
    const t0 = Date.now();
    const res = await deactivate(app);
    expect(res.statusCode).toBe(200);
    // The builtin recorder's split wait is capped at 2 s; the Live Recorder needs none.
    expect(flowStopAt).toBeDefined();
    expect(flowStopAt! - t0).toBeLessThan(5000);
    expect(idx('flows.stop')).toBeLessThan(idx('flow.delete'));
    // The stalled part is still uploading: the stop did not wait for it.
    expect(events).not.toContain(`uploaded ${path(0)}`);

    release();
    await jobs.waitForRecordingUploadJobs();
    // Part 0 by the live pass, part 1 by the background job: each once.
    expect(registered(name(0))).toBe(1);
    expect(registered(name(1))).toBe(1);
    expect(stromFiles).toEqual([]);
  }, 10_000);
});

describe('builtin.recorder split before the stop', () => {
  it('stops as soon as the listing shows the next part, so the split-off part is complete', async () => {
    productions.set(PROD, prod({ recorderType: 'recorder' }));
    putOnStrom(path(0));
    const app = await buildServer();
    const t0 = Date.now();
    const pending = deactivate(app);
    await vi.waitFor(() => expect(events).toContain('splitNow'), { interval: 5 });
    // The split opens part 1 (the recorder closes part 0 at the next keyframe).
    putOnStrom(path(1));
    expect((await pending).statusCode).toBe(200);
    expect(flowStopAt! - t0).toBeLessThan(1500);
    expect(idx('splitNow')).toBeLessThan(idx('flows.stop'));
    await jobs.waitForRecordingUploadJobs();
    expect(registered(name(0))).toBe(1);
    expect(registered(name(1))).toBe(1);
  });
});

describe('AC 2: with slow uploads, deactivate returns and the production is ended at once', () => {
  it('answers with status ended while every upload is still held', async () => {
    productions.set(PROD, prod());
    putOnStrom(path(0), path(1));
    const releases = [hold(path(0)), hold(path(1))];

    const app = await buildServer();
    const t0 = Date.now();
    const res = await deactivate(app);
    expect(Date.now() - t0).toBeLessThan(15_000);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: PROD, status: 'ended' });
    expect(productions.get(PROD)).toMatchObject({ status: 'ended', endedReason: 'deactivated' });
    expect(productions.get(PROD)!['stromFlowId']).toBeUndefined();
    // Nothing uploaded yet, and the ended doc carries no outcome.
    expect(events.filter((e) => e.startsWith('uploaded'))).toEqual([]);
    expect(productions.get(PROD)!['lastRecordingUpload']).toBeUndefined();

    for (const release of releases) release();
    await jobs.waitForRecordingUploadJobs();
    expect(productions.get(PROD)!['lastRecordingUpload']).toMatchObject({ uploaded: 2, failed: [], bucket: 'vod' });
  });
});

describe('AC 3: recordings are registered with start and duration, and deleted only after upload and registration', () => {
  it('uploads, registers, then deletes each file; a file that failed either step stays on Strom', async () => {
    // One file per activation (open times only): the background job uploads all three.
    config.recordingSegmentSecs = 0;
    const doc = prod();
    productions.set(PROD, doc);
    putOnStrom(path(0), path(1), path(2), path(3));
    await startLive(doc);
    const opened = ['2026-12-16T10:30:00.200Z', '2026-12-16T10:31:00.200Z', '2026-12-16T10:32:00.200Z', '2026-12-16T10:33:00.200Z'];
    for (const [i, at] of opened.entries()) {
      const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(at));
      fileChanged(path(i));
      now.mockRestore();
    }
    failUpload.add(path(2));
    failRegistration.add(`${PROD}/${name(3)}`);

    const app = await buildServer();
    expect((await deactivate(app)).statusCode).toBe(200);
    await jobs.waitForRecordingUploadJobs();

    for (const i of [0, 1]) {
      const doc = [...recordingDocs.values()].find((d) => d['key'] === `${PROD}/${name(i)}`)!;
      expect(doc).toMatchObject({
        kind: 'program', activationId: 'flow-1', recorderType: 'liverecorder', partIndex: i,
        startedAt: opened[i], durationMs: 60_000,
        // Part 0 from its open event; Live Recorder chains part 1 from it (#575).
        startedAtSource: i === 0 ? 'event' : 'chained',
      });
      expect(doc['endedAt']).toBe(new Date(Date.parse(opened[i]!) + 60_000).toISOString());
      // Strom's copy goes only after the upload and the registration.
      expect(idx(`uploaded ${path(i)}`)).toBeLessThan(idx(`register ${PROD}/${name(i)}`));
      expect(idx(`register ${PROD}/${name(i)}`)).toBeLessThan(idx(`delete ${path(i)}`));
    }
    // Failed upload, and uploaded-but-unregistered: both stay on Strom.
    expect(events).not.toContain(`delete ${path(2)}`);
    expect(events).not.toContain(`delete ${path(3)}`);
    expect(stromFiles.map((f) => f.path)).toEqual([path(2), path(3)]);
    expect(events.some((e) => e.startsWith('rmdir'))).toBe(false);
    expect(productions.get(PROD)!['lastRecordingUpload']).toMatchObject({
      uploaded: 2,
      failed: [{ file: path(2) }, { file: path(3) }],
    });
  });
});

describe('AC 4: the API shows the upload while it runs, then its outcome', () => {
  it('GET and the WS report progress, then how many succeeded and which failed', async () => {
    productions.set(PROD, prod());
    putOnStrom(path(0), path(1));
    const release = hold(path(0));
    failUpload.add(path(1));

    const app = await buildServer();
    await deactivate(app);
    await vi.waitFor(() => expect(events).toContain(`upload ${path(0)}`));

    const during = (await app.inject({ method: 'GET', url: `/api/v1/productions/${PROD}` })).json();
    expect(during.status).toBe('ended');
    expect(during.recordingUpload).toMatchObject({ state: 'uploading', activationId: 'flow-1', total: 2, uploaded: 0, failed: 0 });
    expect(Date.parse(during.recordingUpload.startedAt)).not.toBeNaN();
    const list = (await app.inject({ method: 'GET', url: '/api/v1/productions' })).json();
    expect(list.find((p: { id?: string; _id?: string }) => (p._id ?? p.id) === PROD)?.recordingUpload).toMatchObject({ state: 'uploading', total: 2 });
    expect(broadcasts.find((b) => b['type'] === 'RECORDING_UPLOAD')).toMatchObject({ state: 'uploading', total: 2 });

    release();
    await jobs.waitForRecordingUploadJobs();
    const after = (await app.inject({ method: 'GET', url: `/api/v1/productions/${PROD}` })).json();
    expect(after.recordingUpload).toBeUndefined();
    expect(after.lastRecordingUpload).toMatchObject({ uploaded: 1, failed: [{ file: path(1), error: expect.stringContaining('500') }] });
    expect(broadcasts.filter((b) => b['type'] === 'RECORDING_UPLOAD').at(-1)).toMatchObject({
      state: 'finished',
      lastRecordingUpload: { uploaded: 1, failed: [{ file: path(1) }] },
    });
  });
});

describe('AC 5: activating again during the upload loses nothing and deletes nothing early', () => {
  it("the new activation's live upload skips the job's files, and the job leaves the new files and directory alone", async () => {
    productions.set(PROD, prod());
    putOnStrom(path(0), path(1));
    const releases = [hold(path(0)), hold(path(1))];

    const app = await buildServer();
    await deactivate(app);
    await vi.waitFor(() => expect(events).toContain(`upload ${path(0)}`));

    // Reactivated: a new flow records new session files into the same directory.
    const next = prod({ stromFlowId: 'flow-2', recorderBlockId: 'rec-2', _rev: '9-x' });
    productions.set(PROD, next);
    putOnStrom(path(0, NEW_STEM), path(1, NEW_STEM));
    await startLive(next);
    fileChanged(path(1, NEW_STEM), 'flow-2', 'rec-2');
    await live.waitForLiveRecordingPass(PROD);

    // The live pass took the new closed part only — never the job's (held) files.
    expect(events.filter((e) => e === `upload ${path(0)}`)).toHaveLength(1);
    expect(events).not.toContain(`upload ${path(1)}`);
    expect(registered(name(0, NEW_STEM))).toBe(1);
    expect(events).not.toContain(`delete ${path(0)}`);

    for (const release of releases) release();
    await jobs.waitForRecordingUploadJobs();
    for (const i of [0, 1]) {
      expect(registered(name(i))).toBe(1);
      expect(idx(`register ${PROD}/${name(i)}`)).toBeLessThan(idx(`delete ${path(i)}`));
    }
    // The new open part is untouched, and the directory stays (the production is live).
    expect(stromFiles.map((f) => f.path)).toEqual([path(1, NEW_STEM)]);
    expect(events.some((e) => e.startsWith('rmdir'))).toBe(false);
    // The outcome is recorded without disturbing the new activation.
    expect(productions.get(PROD)).toMatchObject({ status: 'active', stromFlowId: 'flow-2', lastRecordingUpload: { uploaded: 2 } });
  });
});

describe('AC 6: a restart during the upload does not lose a recording', () => {
  it('resumes the persisted job: files already done count, the rest are uploaded', async () => {
    productions.set(PROD, prod());
    putOnStrom(path(0), path(1));
    // Part 1's upload never ends in this process: open-live "dies" during it.
    hold(path(1));

    const app = await buildServer();
    await deactivate(app);
    await vi.waitFor(() => {
      const job = [...jobDocs.values()][0] as { progress: { done: string[] } } | undefined;
      expect(job?.progress.done).toEqual([path(0)]);
    });
    expect(events).toContain(`upload ${path(1)}`);

    // Restart: in-memory state is gone; the job doc is in CouchDB.
    jobs.resetRecordingUploadJobsForTests();
    resetRecordingFileClaimsForTests();
    gates.clear();
    await jobs.resumeRecordingUploadJobs(log);
    await jobs.waitForRecordingUploadJobs();

    expect(registered(name(0))).toBe(1);
    expect(registered(name(1))).toBe(1);
    expect(stromFiles).toEqual([]);
    expect(jobDocs.size).toBe(0);
    expect(productions.get(PROD)!['lastRecordingUpload']).toMatchObject({ uploaded: 2, failed: [] });
  });

  it('gives up after 3 runs and records the remaining files as failed; they stay on Strom', async () => {
    productions.set(PROD, prod({ status: 'ended', stromFlowId: undefined }));
    putOnStrom(path(0));
    jobDocs.set(`recupload:${PROD}:flow-1`, {
      _id: `recupload:${PROD}:flow-1`, _rev: '5-j', type: 'recording-upload-job',
      productionId: PROD, activationId: 'flow-1', recorderType: 'liverecorder', outputId: 'out-rec',
      productionUpdatedAt: '2026-12-16T10:30:00.000Z',
      dirs: [{ outputDir: DIR, files: [{ path: path(0), name: name(0), size: 1000 }] }],
      progress: { uploaded: 0, done: [], failed: [] },
      attempts: jobs.RECORDING_UPLOAD_JOB_MAX_ATTEMPTS,
      createdAt: '2026-12-16T10:45:00.000Z', updatedAt: '2026-12-16T10:45:00.000Z',
    });
    await jobs.resumeRecordingUploadJobs(log);
    await jobs.waitForRecordingUploadJobs();
    expect(mockUploadFile).not.toHaveBeenCalled();
    expect(stromFiles.map((f) => f.path)).toEqual([path(0)]);
    expect(jobDocs.size).toBe(0);
    expect(productions.get(PROD)!['lastRecordingUpload']).toMatchObject({
      uploaded: 0, reason: 'upload-error', failed: [{ file: path(0) }],
    });
  });
});

describe('AC 7: the idle auto-deactivate behaves the same way', () => {
  it('stops the flow, ends the production without waiting, and uploads in the background', async () => {
    setSplitBeforeStopMaxMsForTests(0);
    productions.set(PROD, prod({ recorderType: 'recorder' }));
    putOnStrom(path(0));
    const release = hold(path(0));

    await deactivateProduction(PROD, log);
    expect(events).toContain('flows.stop');
    expect(idx('splitNow')).toBeLessThan(idx('flows.stop'));
    expect(productions.get(PROD)).toMatchObject({ status: 'ended', endedReason: 'idle', autoDeactivated: true });
    expect(events).not.toContain(`uploaded ${path(0)}`);

    release();
    await jobs.waitForRecordingUploadJobs();
    expect(registered(name(0))).toBe(1);
    expect(idx(`register ${PROD}/${name(0)}`)).toBeLessThan(idx(`delete ${path(0)}`));
    expect(productions.get(PROD)!['lastRecordingUpload']).toMatchObject({ uploaded: 1, failed: [] });
  });
});
