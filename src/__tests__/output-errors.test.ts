/**
 * Output error attribution (issue #703, OL-99a; spec
 * docs/specs/output-failure-reporting.md §3-§5, ADR-016).
 *
 * Synthetic Strom `PipelineError` frames on the shared event socket, against a
 * production whose `outputBlocks` map is what the flow generator writes:
 *  - an error from one output's block makes only that output `degraded` in
 *    `GET /outputs` and `PRODUCTION_STATUS`; the production stays `active`;
 *  - the same for the program recording, an input recording and a TAMS flow;
 *  - an `Enc PGM` error is shown on every output it feeds;
 *  - a repeat updates one entry (one broadcast, one write);
 *  - deactivate, idle stop and reactivation clear entries and status;
 *  - an ordinary `PipelineWarning` creates nothing; one with Strom's
 *    `contained` marker (issue #704) gives `state: 'stopped'`;
 *  - no stream key, passphrase or token reaches a response body, a frame,
 *    the doc or a log line — `endedError` included.
 * CouchDB, Strom and the Strom event socket are faked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { WebSocket } from '@fastify/websocket';
import type { OutputBlockRef, OutputDoc, ProductionDoc, StorageConnectionDoc } from '../db/types.js';

vi.hoisted(() => {
  const key = Buffer.alloc(32, 7).toString('base64');
  process.env['RTMP_CREDENTIALS_KEY'] = key;
  process.env['SRT_PASSPHRASE_KEY'] = Buffer.alloc(32, 8).toString('base64');
  process.env['STORAGE_CONNECTION_KEY'] = Buffer.alloc(32, 9).toString('base64');
});

const productions = new Map<string, ProductionDoc>();
const outputs = new Map<string, OutputDoc>();
const sources = new Map<string, Record<string, unknown>>();
const connections = new Map<string, StorageConnectionDoc>();
let rev = 1;
const inserts: ProductionDoc[] = [];

function matches(doc: ProductionDoc, selector: Record<string, unknown>): boolean {
  if (selector['type'] && doc.type !== selector['type']) return false;
  const status = selector['status'];
  if (typeof status === 'string') return doc.status === status;
  if (status && typeof status === 'object' && Array.isArray((status as { $in?: unknown[] }).$in)) {
    return (status as { $in: unknown[] }).$in.includes(doc.status);
  }
  return true;
}

const notFound = () => Object.assign(new Error('missing'), { statusCode: 404 });

vi.mock('../db/index.js', () => ({
  getDb: () => ({
    get: vi.fn(async (id: string) => {
      const doc = productions.get(id);
      if (!doc) throw notFound();
      return structuredClone(doc);
    }),
    insert: vi.fn(async (doc: ProductionDoc) => {
      const stored = JSON.parse(JSON.stringify({ ...doc, _rev: `${++rev}-x` })) as ProductionDoc;
      productions.set(doc._id, stored);
      inserts.push(stored);
      return { ok: true, id: doc._id, rev: stored._rev };
    }),
    find: vi.fn(async () => ({ docs: [...productions.values()].map((d) => structuredClone(d)) })),
    findTrusted: vi.fn(async (q: { selector: Record<string, unknown> }) => ({
      docs: [...productions.values()].filter((d) => matches(d, q.selector)).map((d) => structuredClone(d)),
    })),
  }),
  getOutputsDb: () => ({
    get: vi.fn(async (id: string) => {
      const doc = outputs.get(id);
      if (!doc) throw notFound();
      return structuredClone(doc);
    }),
    find: vi.fn(async () => ({ docs: [...outputs.values()].map((d) => structuredClone(d)) })),
    insert: vi.fn(),
    destroy: vi.fn(),
  }),
  getSourcesDb: () => ({
    get: vi.fn(async (id: string) => {
      const doc = sources.get(id);
      if (!doc) throw notFound();
      return structuredClone(doc);
    }),
  }),
  getStorageConnectionsDb: () => ({
    get: vi.fn(async (id: string) => {
      const doc = connections.get(id);
      if (!doc) throw notFound();
      return structuredClone(doc);
    }),
  }),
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
  reinitConnectedControllers: vi.fn().mockResolvedValue(undefined),
}));

const mockActivateStromFlow = vi.fn();
const mockDeactivateStromFlow = vi.fn();
vi.mock('../lib/flow-generator.js', () => ({
  VIRTUAL_WHEP_OUTPUT_NAME: 'WHEP Output',
  activateStromFlow: (...args: unknown[]) => mockActivateStromFlow(...args),
  deactivateStromFlow: (...args: unknown[]) => mockDeactivateStromFlow(...args),
}));

/** Flow id → whether Strom reports it running. Absent: 404. */
const stromFlows = new Map<string, boolean>();
vi.mock('../lib/strom.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/strom.js')>();
  const flows = {
    get: vi.fn(async (id: string) => {
      if (!stromFlows.has(id)) throw new actual.StromClientError(404, 'not found');
      return { flow: { id, name: id, running: stromFlows.get(id), blocks: [{ id: 'b-input-0-x1' }] } };
    }),
    list: vi.fn(async () => ({ flows: [...stromFlows].map(([id, running]) => ({ id, name: id, running })) })),
    stop: vi.fn(async () => ({})),
    start: vi.fn(),
    delete: vi.fn(),
  };
  class MockStromClient {
    flows = flows;
    media = { list: vi.fn(async () => ({ entries: [] })) };
    recorder = { splitNow: vi.fn() };
    blocks = { list: vi.fn(async () => ({ blocks: [] })) };
    mixer = { multiviewEndpoint: vi.fn(async () => null) };
  }
  return { ...actual, StromClient: MockStromClient };
});

vi.mock('../lib/strom-token.js', () => ({
  getStromToken: vi.fn().mockResolvedValue('test-token'),
}));

import { buildServer } from '../server.js';
import { subscribe, unsubscribe } from '../services/tally.service.js';
import { deactivateProduction } from '../services/idle-watchdog.js';
import { reconcileProductionStatuses } from '../services/reconcile.js';
import {
  trackProductionFlow,
  trackedProductionFlow,
  outputErrorsFor,
  startFlowHealth,
  __resetFlowHealthForTests,
  MAX_ERROR_LENGTH,
  PIPELINE_ERROR_DEBOUNCE_MS,
} from '../services/flow-health.js';
import { setRecorderSocketFactory, resetRecorderEvents, type RecorderSocketHandlers } from '../services/strom-recorder-events.js';
import type { FlowEvent } from '../lib/strom.js';
import { encryptStreamKey } from '../lib/rtmp-credentials-crypto.js';
import { encryptAddressPassphrase } from '../lib/srt-passphrase-crypto.js';
import { encryptTamsToken } from '../lib/tams-connection.js';
import { isDbConnected } from '../db/index.js';

const PROD = 'prod-1';
const FLOW = 'flow-1';

// Secrets that sit in the flow's block properties (spec §5).
const STREAM_KEY = 'yt-SENTINEL-streamkey-7f3a9c';
const RTMP_INGEST = 'rtmp://a.rtmp.youtube.com/live2';
const RTMP_URL = `${RTMP_INGEST}/${STREAM_KEY}`;
const OUT_PASS = 'outSENTINELpass2026';
const SRC_PASS = 'srcSENTINELpass2026';
const TAMS_TOKEN = 'tams-SENTINEL-static-token-55aa';
const SECRETS = [STREAM_KEY, OUT_PASS, SRC_PASS, TAMS_TOKEN];

const OUT_RTMP = 'output-rtmp-aaaa1111';
const OUT_SRT = 'output-srt-bbbb2222';
const OUT_REC = 'output-rec-cccc3333';
const OUT_TAMS = 'output-tams-dddd4444';
const ENC_PGM = '0f1e2d3c4b5a69788796a5b4c3d2e1f0';

const ref = (o: OutputDoc, input?: { mixerInput: string; sourceId: string; sourceName: string }): OutputBlockRef => ({
  outputId: o._id,
  outputType: o.outputType,
  outputName: o.name,
  mixerInput: input?.mixerInput ?? null,
  sourceId: input?.sourceId ?? null,
  sourceName: input?.sourceName ?? null,
});

function outputDocs(): OutputDoc[] {
  const base = { type: 'output' as const, createdAt: '', updatedAt: '' };
  return [
    { ...base, _id: OUT_RTMP, name: 'YouTube', outputType: 'rtmp', rtmp: { platform: 'youtube', ingestUrl: RTMP_INGEST, streamKeyEnc: encryptStreamKey(STREAM_KEY) } },
    { ...base, _id: OUT_SRT, name: 'Venue SRT', outputType: 'mpegtssrt', url: encryptAddressPassphrase(`srt://10.0.0.9:9000?mode=caller&passphrase=${OUT_PASS}`) },
    { ...base, _id: OUT_REC, name: 'Program recording', outputType: 'recording' },
    { ...base, _id: OUT_TAMS, name: 'Replay', outputType: 'tams', connectionId: 'stconn-static' },
  ] as OutputDoc[];
}

/** The map the flow generator writes for this production (spec §4.1). */
function outputBlocks(): Record<string, OutputBlockRef[]> {
  const [rtmp, srt, rec, tams] = outputDocs() as [OutputDoc, OutputDoc, OutputDoc, OutputDoc];
  const inrec = ref(rec, { mixerInput: 'video_in_3', sourceId: 'src-cam1', sourceName: 'Cam 1' });
  return {
    'b-out-aaaa1111-x1': [ref(rtmp)],
    'b-out-bbbb2222-x1': [ref(srt)],
    'b-out-cccc3333-x1': [ref(rec)],
    'b-rec-aenc-cccc3333-x1': [ref(rec)],
    'e-inrec-vq-3-x1': [inrec],
    'b-inrec-venc-3-x1': [inrec],
    'b-inrec-3-x1': [inrec],
    'e-tams-pgm-vq-x1': [ref(tams)],
    'b-tams-pgm-venc-x1': [ref(tams)],
    'b-tams-pgm-x1': [ref(tams)],
    [ENC_PGM]: [ref(rtmp), ref(srt), ref(rec)],
  };
}

function production(over: Partial<ProductionDoc> = {}): ProductionDoc {
  return {
    _id: PROD,
    _rev: '1-x',
    type: 'production',
    name: 'Show',
    status: 'active',
    stromFlowId: FLOW,
    sources: [{ sourceId: 'src-cam1', mixerInput: 'video_in_3' }],
    outputAssignments: [{ outputId: OUT_RTMP }, { outputId: OUT_SRT }, { outputId: OUT_REC }, { outputId: OUT_TAMS }],
    outputBlocks: outputBlocks(),
    tally: { pgm: null, pvw: null },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  } as unknown as ProductionDoc;
}

class FakeWs {
  readonly OPEN = 1;
  readyState = 1;
  sent: string[] = [];
  send(payload: string): void { this.sent.push(payload); }
  messages(): Array<Record<string, unknown>> { return this.sent.map((s) => JSON.parse(s)); }
}

const silentLog = {
  debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => silentLog,
} as unknown as import('fastify').FastifyBaseLogger;

let socket: RecorderSocketHandlers | undefined;
let ws: FakeWs;
let consoleLines: string[];

function emit(event: FlowEvent): void {
  socket!.onEvent(event);
}
function pipelineError(source: string, error: string, flowId = FLOW): void {
  emit({ type: 'PipelineError', data: { flow_id: flowId, source, error } });
}
function statusFrames(): Array<Record<string, unknown>> {
  return ws.messages().filter((m) => m['type'] === 'PRODUCTION_STATUS');
}
function outputStatuses(frame: Record<string, unknown> | undefined): Record<string, string> {
  return Object.fromEntries(((frame?.['outputs'] ?? []) as Array<{ id: string; status: string }>).map((o) => [o.id, o.status]));
}
async function getJson(app: Awaited<ReturnType<typeof buildServer>>, url: string): Promise<{ body: string; json: unknown }> {
  const res = await app.inject({ method: 'GET', url });
  expect(res.statusCode).toBe(200);
  return { body: res.body, json: JSON.parse(res.body) };
}
async function outputsStatus(app: Awaited<ReturnType<typeof buildServer>>): Promise<Record<string, string | undefined>> {
  const { json } = await getJson(app, '/api/v1/outputs');
  return Object.fromEntries((json as Array<{ id: string; status?: string }>).map((o) => [o.id, o.status]));
}

beforeEach(() => {
  productions.clear();
  outputs.clear();
  sources.clear();
  connections.clear();
  inserts.length = 0;
  stromFlows.clear();
  mockDeactivateStromFlow.mockReset().mockResolvedValue(undefined);
  mockActivateStromFlow.mockReset();
  for (const o of outputDocs()) outputs.set(o._id, o);
  sources.set('src-cam1', {
    _id: 'src-cam1', type: 'source', name: 'Cam 1', streamType: 'srt',
    address: encryptAddressPassphrase(`srt://10.0.0.1:9001?mode=caller&passphrase=${SRC_PASS}`),
  });
  connections.set('stconn-static', {
    _id: 'stconn-static', type: 'storage-connection', kind: 'tams', name: 'Static', gatewayUrl: 'https://tams.example.com',
    authMode: 'static', modeOverridden: false, tokenEnc: encryptTamsToken(TAMS_TOKEN), createdAt: '', updatedAt: '',
  } as unknown as StorageConnectionDoc);
  socket = undefined;
  setRecorderSocketFactory(async (h) => {
    socket = h;
    queueMicrotask(() => h.onOpen());
    return () => {};
  });
  ws = new FakeWs();
  subscribe(PROD, ws as unknown as WebSocket);
  consoleLines = [];
  for (const level of ['error', 'warn', 'info', 'log', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      consoleLines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    });
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  unsubscribe(PROD, ws as unknown as WebSocket);
  __resetFlowHealthForTests();
  resetRecorderEvents();
  setRecorderSocketFactory(undefined);
  // No secret in any log line, in any test (spec §5).
  for (const line of consoleLines) for (const secret of SECRETS) expect(line).not.toContain(secret);
});

async function watchActive(over: Partial<ProductionDoc> = {}): Promise<void> {
  productions.set(PROD, production(over));
  stromFlows.set(FLOW, true);
  trackProductionFlow(PROD, FLOW);
  await vi.waitFor(() => expect(socket).toBeDefined());
  await new Promise((r) => setTimeout(r, 10));
}

describe('an output part error degrades only that output; the production keeps running (AC 1, 2)', () => {
  it('two outputs: an error from the RTMP block degrades RTMP only, in GET /outputs and PRODUCTION_STATUS', async () => {
    await watchActive();
    const app = await buildServer();
    pipelineError('b-out-aaaa1111-x1:rtmp2sink', 'Could not write to resource.');

    await vi.waitFor(() => expect(statusFrames()).toHaveLength(1));
    const frame = statusFrames()[0]!;
    expect(frame).toMatchObject({ productionId: PROD, status: 'active' });
    expect(outputStatuses(frame)).toEqual({ [OUT_RTMP]: 'degraded', [OUT_SRT]: 'healthy', [OUT_REC]: 'healthy', [OUT_TAMS]: 'healthy' });
    const errors = frame['outputErrors'] as Array<Record<string, unknown>>;
    expect(errors).toEqual([{
      outputId: OUT_RTMP, outputType: 'rtmp', outputName: 'YouTube',
      mixerInput: null, sourceId: null, sourceName: null,
      state: 'error', firstAt: expect.any(String), lastAt: expect.any(String), count: 1,
      error: 'Could not write to resource.',
    }]);
    expect(errors[0]!['firstAt']).toBe(errors[0]!['lastAt']);

    const status = await outputsStatus(app);
    expect(status[OUT_RTMP]).toBe('degraded');
    expect(status[OUT_SRT]).toBe('healthy');
    expect(status[OUT_REC]).toBe('healthy');
    // A tams output never carries `status` (openapi Output.status).
    expect(status[OUT_TAMS]).toBeUndefined();

    const { json } = await getJson(app, `/api/v1/productions/${PROD}`);
    expect(json).toMatchObject({ status: 'active', outputErrors: [expect.objectContaining({ outputId: OUT_RTMP })] });
    // The block map is internal (spec §3.3).
    expect(json).not.toHaveProperty('outputBlocks');
    const list = await getJson(app, '/api/v1/productions');
    expect(list.body).not.toContain('outputBlocks');
    expect(list.body).not.toContain('b-out-aaaa1111-x1');

    // Persisted on the creation edge (OQ-1); the production stays active and watched.
    await vi.waitFor(() => expect(productions.get(PROD)?.outputErrors).toHaveLength(1));
    expect(productions.get(PROD)?.status).toBe('active');
    expect(ws.messages().filter((m) => m['type'] === 'PRODUCTION_DEACTIVATED')).toHaveLength(0);
    expect(trackedProductionFlow(PROD)).toBe(FLOW);
    expect(mockDeactivateStromFlow).not.toHaveBeenCalled();
  });

  it('the program recording: errors from the recorder and its audio encoder are one entry on the recording output', async () => {
    await watchActive();
    const app = await buildServer();
    pipelineError('b-out-cccc3333-x1:splitmuxsink', 'Error while writing to file.');
    pipelineError('b-rec-aenc-cccc3333-x1:avenc_aac', 'Internal data stream error.');

    await vi.waitFor(() => expect(outputErrorsFor(PROD)[0]?.count).toBe(2));
    expect(outputErrorsFor(PROD)).toEqual([expect.objectContaining({ outputId: OUT_REC, outputType: 'recording', mixerInput: null, count: 2 })]);
    expect(outputStatuses(statusFrames().at(-1))[OUT_REC]).toBe('degraded');
    expect(outputStatuses(statusFrames().at(-1))[OUT_RTMP]).toBe('healthy');
    expect((await outputsStatus(app))[OUT_REC]).toBe('degraded');
    expect((await outputsStatus(app))[OUT_RTMP]).toBe('healthy');
    expect(productions.get(PROD)?.status).toBe('active');
  });

  it('an input recording: the entry names the stored mixer input and source; the recording output is degraded', async () => {
    await watchActive();
    const app = await buildServer();
    pipelineError('b-inrec-3-x1:mp4mux', 'Could not multiplex stream.');

    await vi.waitFor(() => expect(statusFrames()).toHaveLength(1));
    expect(statusFrames()[0]!['outputErrors']).toEqual([expect.objectContaining({
      outputId: OUT_REC, outputType: 'recording', outputName: 'Program recording',
      mixerInput: 'video_in_3', sourceId: 'src-cam1', sourceName: 'Cam 1', state: 'error',
    })]);
    expect(outputStatuses(statusFrames()[0])[OUT_REC]).toBe('degraded');
    expect((await outputsStatus(app))[OUT_REC]).toBe('degraded');
    expect(productions.get(PROD)?.status).toBe('active');
  });

  it('a TAMS program capture: one tams entry; PRODUCTION_STATUS degrades it, GET /outputs still has no status for tams', async () => {
    await watchActive();
    const app = await buildServer();
    pipelineError('b-tams-pgm-x1:tamssink', 'Failed to upload segment.');

    await vi.waitFor(() => expect(statusFrames()).toHaveLength(1));
    expect(statusFrames()[0]!['outputErrors']).toEqual([expect.objectContaining({
      outputId: OUT_TAMS, outputType: 'tams', outputName: 'Replay', mixerInput: null, sourceId: null,
    })]);
    expect(outputStatuses(statusFrames()[0])).toEqual({ [OUT_RTMP]: 'healthy', [OUT_SRT]: 'healthy', [OUT_REC]: 'healthy', [OUT_TAMS]: 'degraded' });
    expect((await outputsStatus(app))[OUT_TAMS]).toBeUndefined();
    expect(productions.get(PROD)?.status).toBe('active');
  });

  it('an Enc PGM error is shown on every output it feeds, in one broadcast (AC 3, OQ-4)', async () => {
    await watchActive();
    const app = await buildServer();
    pipelineError(`${ENC_PGM}:x264enc`, 'Internal data stream error.');

    await vi.waitFor(() => expect(statusFrames()).toHaveLength(1));
    const errors = statusFrames()[0]!['outputErrors'] as Array<{ outputId: string }>;
    expect(errors.map((e) => e.outputId).sort()).toEqual([OUT_REC, OUT_RTMP, OUT_SRT].sort());
    expect(outputStatuses(statusFrames()[0])).toEqual({ [OUT_RTMP]: 'degraded', [OUT_SRT]: 'degraded', [OUT_REC]: 'degraded', [OUT_TAMS]: 'healthy' });
    const status = await outputsStatus(app);
    expect([status[OUT_RTMP], status[OUT_SRT], status[OUT_REC]]).toEqual(['degraded', 'degraded', 'degraded']);
    await new Promise((r) => setTimeout(r, 20));
    expect(productions.get(PROD)?.status).toBe('active');
    expect(statusFrames()).toHaveLength(1);
  });
});

describe('repeats, non-output blocks and warnings', () => {
  it('a repeated error from the same part is one entry: count and lastAt move, one broadcast, one write (AC 4)', async () => {
    await watchActive();
    pipelineError('b-out-bbbb2222-x1:srtsink', 'Could not write to resource (1).');
    await vi.waitFor(() => expect(statusFrames()).toHaveLength(1));
    await vi.waitFor(() => expect(inserts).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 5));
    pipelineError('b-out-bbbb2222-x1:srtsink', 'Could not write to resource (2).');
    pipelineError('b-out-bbbb2222-x1:srtsink', 'Could not write to resource (3).');

    await vi.waitFor(() => expect(outputErrorsFor(PROD)[0]?.count).toBe(3));
    const [entry] = outputErrorsFor(PROD);
    expect(outputErrorsFor(PROD)).toHaveLength(1);
    expect(entry!.error).toBe('Could not write to resource (3).');
    expect(entry!.lastAt > entry!.firstAt).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(statusFrames()).toHaveLength(1);
    // Persisted on the creation edge only (OQ-1).
    expect(inserts).toHaveLength(1);
    expect(productions.get(PROD)?.outputErrors?.[0]?.count).toBe(1);
  });

  it('an error from a block that is not an output part (mixer side branch, guest return) creates nothing', async () => {
    await watchActive();
    pipelineError('b-return-3-x1:whepserversink', 'Could not write to resource.');
    pipelineError('b-clip-2-x1:appsrc_video', 'not-negotiated');
    pipelineError('b-input-0-x1:srtsrc', 'Could not read from resource.');
    await new Promise((r) => setTimeout(r, 30));

    expect(outputErrorsFor(PROD)).toEqual([]);
    expect(statusFrames()).toHaveLength(0);
    expect(inserts).toHaveLength(0);
  });

  it('an ordinary PipelineWarning produces no entry (AC 6, D6)', async () => {
    await watchActive();
    emit({ type: 'PipelineWarning', data: { flow_id: FLOW, source: 'b-out-aaaa1111-x1:rtmp2sink', warning: 'Can\'t record audio fast enough' } });
    await new Promise((r) => setTimeout(r, 30));

    expect(outputErrorsFor(PROD)).toEqual([]);
    expect(statusFrames()).toHaveLength(0);
    expect(inserts).toHaveLength(0);
  });

  it('no entry once the production is ending on a fatal mixer error', async () => {
    await watchActive({ mixerBlockId: 'b-mixer-1' } as Partial<ProductionDoc>);
    pipelineError('b-mixer-1:queue', 'Internal data stream error.');
    pipelineError('b-out-aaaa1111-x1:rtmp2sink', 'Could not write to resource.');
    await new Promise((r) => setTimeout(r, 30));

    expect(outputErrorsFor(PROD)).toEqual([]);
    expect(statusFrames()).toHaveLength(0);
  });

  it('a run activated before the block map existed gets no attribution (OQ-8)', async () => {
    await watchActive({ outputBlocks: undefined });
    pipelineError('b-out-aaaa1111-x1:rtmp2sink', 'Could not write to resource.');
    await new Promise((r) => setTimeout(r, 30));

    expect(outputErrorsFor(PROD)).toEqual([]);
    expect(statusFrames()).toHaveLength(0);
    expect(consoleLines.some((l) => l.includes('No output block map for this run'))).toBe(true);
  });
});

describe('contained failures are reported as stopped (issue #704, D6)', () => {
  function containedWarning(blockId: string, warning: string, part?: string, flowId = FLOW): void {
    emit({
      type: 'PipelineWarning',
      data: { flow_id: flowId, source: `${blockId}:guard_0`, warning, contained: { block_id: blockId, ...(part ? { part } : {}) } },
    });
  }

  it('a contained output failure creates a stopped entry: REST, PRODUCTION_STATUS and the doc; the production keeps running', async () => {
    await watchActive();
    const app = await buildServer();
    containedWarning('b-out-aaaa1111-x1', 'Output branch failed and was cut off.');

    await vi.waitFor(() => expect(statusFrames()).toHaveLength(1));
    const frame = statusFrames()[0]!;
    expect(frame).toMatchObject({ productionId: PROD, status: 'active' });
    expect(outputStatuses(frame)).toEqual({ [OUT_RTMP]: 'degraded', [OUT_SRT]: 'healthy', [OUT_REC]: 'healthy', [OUT_TAMS]: 'healthy' });
    expect(frame['outputErrors']).toEqual([{
      outputId: OUT_RTMP, outputType: 'rtmp', outputName: 'YouTube',
      mixerInput: null, sourceId: null, sourceName: null,
      state: 'stopped', firstAt: expect.any(String), lastAt: expect.any(String), count: 1,
      error: 'Output branch failed and was cut off.',
    }]);

    const { json } = await getJson(app, `/api/v1/productions/${PROD}`);
    expect(json).toMatchObject({ status: 'active', outputErrors: [expect.objectContaining({ outputId: OUT_RTMP, state: 'stopped' })] });
    expect((await outputsStatus(app))[OUT_RTMP]).toBe('degraded');
    await vi.waitFor(() => expect(productions.get(PROD)?.outputErrors).toEqual([expect.objectContaining({ outputId: OUT_RTMP, state: 'stopped' })]));
    expect(productions.get(PROD)?.status).toBe('active');
    expect(ws.messages().filter((m) => m['type'] === 'PRODUCTION_DEACTIVATED')).toHaveLength(0);
    expect(trackedProductionFlow(PROD)).toBe(FLOW);
    expect(mockDeactivateStromFlow).not.toHaveBeenCalled();
  });

  it('an input recording branch: the stopped entry names the mixer input and source', async () => {
    await watchActive();
    containedWarning('b-inrec-3-x1', 'Recorder branch cut off.');

    await vi.waitFor(() => expect(outputErrorsFor(PROD)).toHaveLength(1));
    expect(outputErrorsFor(PROD)).toEqual([expect.objectContaining({
      outputId: OUT_REC, mixerInput: 'video_in_3', sourceId: 'src-cam1', sourceName: 'Cam 1', state: 'stopped',
    })]);
  });

  it('upgrades an error entry to stopped (persisted and broadcast), and a later PipelineError does not revert it', async () => {
    await watchActive();
    pipelineError('b-out-bbbb2222-x1:srtsink', 'Could not write to resource.');
    await vi.waitFor(() => expect(statusFrames()).toHaveLength(1));
    await vi.waitFor(() => expect(inserts).toHaveLength(1));
    const firstAt = outputErrorsFor(PROD)[0]!.firstAt;
    expect(outputErrorsFor(PROD)[0]!.state).toBe('error');
    await new Promise((r) => setTimeout(r, 5));

    containedWarning('b-out-bbbb2222-x1', 'SRT branch cut off.');
    await vi.waitFor(() => expect(statusFrames()).toHaveLength(2));
    expect(statusFrames()[1]!['outputErrors']).toEqual([expect.objectContaining({
      outputId: OUT_SRT, state: 'stopped', count: 2, firstAt, error: 'SRT branch cut off.',
    })]);
    await vi.waitFor(() => expect(inserts).toHaveLength(2));
    expect(productions.get(PROD)?.outputErrors).toEqual([expect.objectContaining({ outputId: OUT_SRT, state: 'stopped', firstAt })]);

    pipelineError('b-out-bbbb2222-x1:srtsink', 'Could not write to resource (again).');
    containedWarning('b-out-bbbb2222-x1', 'SRT branch cut off (again).');
    await vi.waitFor(() => expect(outputErrorsFor(PROD)[0]?.count).toBe(4));
    await new Promise((r) => setTimeout(r, 20));
    expect(outputErrorsFor(PROD)).toEqual([expect.objectContaining({ outputId: OUT_SRT, state: 'stopped' })]);
    // Repeats after the upgrade: memory only, no broadcast, no write.
    expect(statusFrames()).toHaveLength(2);
    expect(inserts).toHaveLength(2);
    expect(productions.get(PROD)?.outputErrors?.[0]?.state).toBe('stopped');
  });

  it('a helper shared by several outputs marks every output it feeds stopped, in one broadcast', async () => {
    await watchActive();
    containedWarning(ENC_PGM, 'Encoder branch cut off.');

    await vi.waitFor(() => expect(statusFrames()).toHaveLength(1));
    const errors = statusFrames()[0]!['outputErrors'] as Array<{ outputId: string; state: string }>;
    expect(errors.map((e) => e.outputId).sort()).toEqual([OUT_REC, OUT_RTMP, OUT_SRT].sort());
    expect(errors.every((e) => e.state === 'stopped')).toBe(true);
  });

  it('an ordinary PipelineWarning (no contained, or contained: null) still gives nothing', async () => {
    await watchActive();
    emit({ type: 'PipelineWarning', data: { flow_id: FLOW, source: 'b-out-aaaa1111-x1:rtmp2sink', warning: 'Can\'t record audio fast enough' } });
    emit({ type: 'PipelineWarning', data: { flow_id: FLOW, source: 'b-out-aaaa1111-x1:rtmp2sink', warning: 'late', contained: null } });
    await new Promise((r) => setTimeout(r, 30));

    expect(outputErrorsFor(PROD)).toEqual([]);
    expect(statusFrames()).toHaveLength(0);
    expect(inserts).toHaveLength(0);
  });

  it('a contained failure of the mixer block (its input guard) neither ends the production nor creates an entry', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await watchActive({ mixerBlockId: 'b-mixer-1' } as Partial<ProductionDoc>);
    containedWarning('b-mixer-1', 'Mixer input 2 failed and was cut off.', 'input');
    await vi.advanceTimersByTimeAsync(PIPELINE_ERROR_DEBOUNCE_MS + 1000);

    expect(outputErrorsFor(PROD)).toEqual([]);
    expect(statusFrames()).toHaveLength(0);
    expect(productions.get(PROD)?.status).toBe('active');
    expect(ws.messages().filter((m) => m['type'] === 'PRODUCTION_DEACTIVATED')).toHaveLength(0);
    expect(trackedProductionFlow(PROD)).toBe(FLOW);
    expect(mockDeactivateStromFlow).not.toHaveBeenCalled();
  });

  it('a contained warning for another flow is ignored', async () => {
    await watchActive();
    containedWarning('b-out-aaaa1111-x1', 'cut off', undefined, 'flow-other');
    await new Promise((r) => setTimeout(r, 30));
    expect(outputErrorsFor(PROD)).toEqual([]);
  });

  it('the warning text is scrubbed: no secret in the entry, GET bodies, frames or the doc', async () => {
    await watchActive();
    const app = await buildServer();
    const noisy = `Could not write to resource. (${RTMP_URL}) passphrase ${OUT_PASS} token ${TAMS_TOKEN} https://admin:hunter2secret@gateway.example.com/x`;
    containedWarning('b-out-aaaa1111-x1', noisy);

    await vi.waitFor(() => expect(productions.get(PROD)?.outputErrors).toHaveLength(1));
    const [entry] = outputErrorsFor(PROD);
    expect(entry!.state).toBe('stopped');
    expect(entry!.error).toContain('rtmp://a.rtmp.youtube.com/[REDACTED]');
    for (const text of [
      entry!.error,
      (await getJson(app, `/api/v1/productions/${PROD}`)).body,
      (await getJson(app, '/api/v1/outputs')).body,
      ws.sent.join('\n'),
      JSON.stringify(productions.get(PROD)),
    ]) {
      for (const s of [...SECRETS, 'hunter2secret', RTMP_URL]) expect(text).not.toContain(s);
    }
  });

  it('a stopped entry is seeded back as stopped after an open-live restart', async () => {
    const persisted = {
      outputId: OUT_RTMP, outputType: 'rtmp', outputName: 'YouTube', mixerInput: null, sourceId: null, sourceName: null,
      state: 'stopped', firstAt: '2026-12-19T14:32:05.120Z', lastAt: '2026-12-19T14:32:05.120Z', count: 1, error: 'cut off',
    };
    productions.set(PROD, production({ outputErrors: [persisted] } as Partial<ProductionDoc>));
    stromFlows.set(FLOW, true);

    startFlowHealth(silentLog);

    await vi.waitFor(() => expect(outputErrorsFor(PROD)).toEqual([persisted]));
  });
});

describe('stops and reactivation clear the entries and the status (AC 5)', () => {
  it('an explicit deactivate clears them: PRODUCTION_STATUS has outputErrors [], the doc and GET responses none', async () => {
    await watchActive();
    const app = await buildServer();
    pipelineError('b-out-aaaa1111-x1:rtmp2sink', 'Could not write to resource.');
    await vi.waitFor(() => expect(productions.get(PROD)?.outputErrors).toHaveLength(1));

    const res = await app.inject({ method: 'POST', url: `/api/v1/productions/${PROD}/deactivate` });
    expect(res.statusCode).toBe(200);

    const last = statusFrames().at(-1)!;
    expect(last).toMatchObject({ status: 'ended', outputErrors: [] });
    expect(Object.values(outputStatuses(last))).toEqual(['down', 'down', 'down', 'down']);
    const stored = productions.get(PROD)!;
    expect(stored.outputErrors).toBeUndefined();
    expect(stored.outputBlocks).toBeUndefined();
    expect(outputErrorsFor(PROD)).toEqual([]);
    expect((await outputsStatus(app))[OUT_RTMP]).toBe('down');
    expect((await getJson(app, `/api/v1/productions/${PROD}`)).json).not.toHaveProperty('outputErrors');
  });

  it('an idle auto-deactivate clears them too', async () => {
    await watchActive();
    pipelineError('b-out-aaaa1111-x1:rtmp2sink', 'Could not write to resource.');
    await vi.waitFor(() => expect(productions.get(PROD)?.outputErrors).toHaveLength(1));

    await deactivateProduction(PROD, silentLog);

    expect(statusFrames().at(-1)).toMatchObject({ status: 'ended', outputErrors: [] });
    expect(productions.get(PROD)?.outputErrors).toBeUndefined();
    expect(productions.get(PROD)?.outputBlocks).toBeUndefined();
    expect(outputErrorsFor(PROD)).toEqual([]);
  });

  it('reactivation clears them: the new run writes its own block map and no errors; old-flow errors are ignored', async () => {
    await watchActive();
    const app = await buildServer();
    pipelineError('b-out-aaaa1111-x1:rtmp2sink', 'Could not write to resource.');
    await vi.waitFor(() => expect(productions.get(PROD)?.outputErrors).toHaveLength(1));
    await app.inject({ method: 'POST', url: `/api/v1/productions/${PROD}/deactivate` });
    // A stale copy left on the doc (as by a crash) must not survive the next activation either.
    productions.set(PROD, { ...productions.get(PROD)!, outputErrors: [outputErrorsFor(PROD)[0] ?? { outputId: OUT_RTMP } as never] });

    const newBlocks = { 'b-out-aaaa1111-x2': [outputBlocks()['b-out-aaaa1111-x1']![0]!] };
    mockActivateStromFlow.mockResolvedValue({
      flowId: 'flow-2', mixerBlockId: null, audioMixerBlockId: null, loudnessMainBlockId: null,
      inputRecorders: [], warnings: [], sourceOffsetBlockIds: {}, sourceAudioOffsetBlockIds: {}, clipPlayerBlockIds: {},
      returnBuses: [], returnWhepEntries: [], previewWhepEntries: [], mixerInputMap: {}, outputBlocks: newBlocks,
    });
    stromFlows.set('flow-2', true);
    const res = await app.inject({ method: 'POST', url: `/api/v1/productions/${PROD}/activate` });
    expect(res.statusCode).toBeLessThan(300);

    await vi.waitFor(() => expect(productions.get(PROD)?.status).toBe('active'), { timeout: 3000 });
    const stored = productions.get(PROD)!;
    expect(stored.stromFlowId).toBe('flow-2');
    expect(stored.outputBlocks).toEqual(newBlocks);
    expect(stored.outputErrors).toBeUndefined();
    expect(trackedProductionFlow(PROD)).toBe('flow-2');
    expect(outputErrorsFor(PROD)).toEqual([]);
    expect(statusFrames().at(-1)).toMatchObject({ status: 'active', outputErrors: [] });
    expect((await outputsStatus(app))[OUT_RTMP]).toBe('healthy');

    // An error from the old flow is not this run's.
    pipelineError('b-out-aaaa1111-x1:rtmp2sink', 'late error', FLOW);
    await new Promise((r) => setTimeout(r, 30));
    expect(outputErrorsFor(PROD)).toEqual([]);
  });

  it('the startup reconcile finding the flow gone clears the stored map and entries', async () => {
    productions.set(PROD, production({ outputErrors: [{ outputId: OUT_RTMP }] } as unknown as Partial<ProductionDoc>));

    await reconcileProductionStatuses(silentLog);

    expect(productions.get(PROD)).toMatchObject({ status: 'ended', endedReason: 'flow-lost' });
    expect(productions.get(PROD)?.outputBlocks).toBeUndefined();
    expect(productions.get(PROD)?.outputErrors).toBeUndefined();
  });

  it('re-tracking on a new flow id drops the in-memory entries', async () => {
    await watchActive();
    pipelineError('b-out-aaaa1111-x1:rtmp2sink', 'Could not write to resource.');
    await vi.waitFor(() => expect(outputErrorsFor(PROD)).toHaveLength(1));

    trackProductionFlow(PROD, 'flow-2');
    expect(outputErrorsFor(PROD)).toEqual([]);
  });

  it('after an open-live restart the persisted entries are seeded back (spec §4.2)', async () => {
    const persisted = {
      outputId: OUT_RTMP, outputType: 'rtmp', outputName: 'YouTube', mixerInput: null, sourceId: null, sourceName: null,
      state: 'error', firstAt: '2026-12-17T14:32:05.120Z', lastAt: '2026-12-17T14:32:05.120Z', count: 1, error: 'Could not write to resource.',
    };
    productions.set(PROD, production({ outputErrors: [persisted] } as Partial<ProductionDoc>));
    stromFlows.set(FLOW, true);

    startFlowHealth(silentLog);

    await vi.waitFor(() => expect(outputErrorsFor(PROD)).toEqual([persisted]));
    const app = await buildServer();
    expect((await outputsStatus(app))[OUT_RTMP]).toBe('degraded');
  });
  it('a persisted entry with a missing or unknown outputType is skipped, not seeded as undefined', async () => {
    const good = {
      outputId: OUT_RTMP, outputType: 'rtmp', outputName: 'YouTube', mixerInput: null, sourceId: null, sourceName: null,
      state: 'error', firstAt: '2026-12-17T14:32:05.120Z', lastAt: '2026-12-17T14:32:05.120Z', count: 1, error: 'Could not write to resource.',
    };
    const missing = { ...good, outputId: OUT_SRT, outputType: undefined };
    const unknown = { ...good, outputId: OUT_REC, outputType: 'carrier-pigeon' };
    productions.set(PROD, production({ outputErrors: [missing, good, unknown] } as unknown as Partial<ProductionDoc>));
    stromFlows.set(FLOW, true);

    startFlowHealth(silentLog);

    await vi.waitFor(() => expect(outputErrorsFor(PROD)).toEqual([good]));
  });
});

describe('secret removal (AC 7, spec §5)', () => {
  const noisyError = [
    `Could not write to resource. (${RTMP_URL})`,
    `key=${STREAM_KEY}`,
    `srt://10.0.0.9:9000?mode=caller&passphrase=${OUT_PASS}&latency=200`,
    `input passphrase ${SRC_PASS}`,
    `api_token ${TAMS_TOKEN}`,
    'https://admin:hunter2secret@gateway.example.com/flows',
  ].join(' ');

  function expectNoSecret(text: string): void {
    for (const s of [...SECRETS, 'hunter2secret', RTMP_URL]) expect(text).not.toContain(s);
  }

  it('no stream key, passphrase, token or userinfo in the entry, GET bodies, frames or the doc', async () => {
    await watchActive();
    const app = await buildServer();
    pipelineError('b-out-aaaa1111-x1:rtmp2sink', noisyError);

    await vi.waitFor(() => expect(productions.get(PROD)?.outputErrors).toHaveLength(1));
    const [entry] = outputErrorsFor(PROD);
    expect(entry!.error).toContain('rtmp://a.rtmp.youtube.com/[REDACTED]');
    expect(entry!.error).toContain('passphrase=[REDACTED]');
    expect(entry!.error).toContain('https://[REDACTED]@gateway.example.com');
    expect(entry!.error.length).toBeLessThanOrEqual(MAX_ERROR_LENGTH);
    expectNoSecret(entry!.error);
    expectNoSecret((await getJson(app, `/api/v1/productions/${PROD}`)).body);
    expectNoSecret((await getJson(app, '/api/v1/productions')).body);
    expectNoSecret((await getJson(app, '/api/v1/outputs')).body);
    expectNoSecret(ws.sent.join('\n'));
    expectNoSecret(JSON.stringify(productions.get(PROD)));
  });

  it('a secret is scrubbed before the 500-character cut, never left half in the text', async () => {
    await watchActive();
    // The stream key straddles character 500.
    const raw = `${'x'.repeat(MAX_ERROR_LENGTH - 10)} ${STREAM_KEY} trailing`;
    pipelineError('b-out-aaaa1111-x1:rtmp2sink', raw);

    await vi.waitFor(() => expect(outputErrorsFor(PROD)).toHaveLength(1));
    const text = outputErrorsFor(PROD)[0]!.error;
    expect(text.length).toBeLessThanOrEqual(MAX_ERROR_LENGTH);
    expect(text).not.toContain(STREAM_KEY.slice(0, 8));
  });

  it('endedError carries no secret either, in the doc, GET /productions/:id and PRODUCTION_DEACTIVATED', async () => {
    await watchActive();
    const app = await buildServer();
    pipelineError('b-srt-0:srtsrc', noisyError);
    stromFlows.set(FLOW, false);
    emit({ type: 'FlowStopped', data: { flow_id: FLOW } });

    await vi.waitFor(() => expect(productions.get(PROD)?.status).toBe('ended'));
    const stored = productions.get(PROD)!;
    expect(stored.endedReason).toBe('flow-error');
    expect(stored.endedError).toContain('rtmp://a.rtmp.youtube.com/[REDACTED]');
    expectNoSecret(stored.endedError!);
    expectNoSecret((await getJson(app, `/api/v1/productions/${PROD}`)).body);
    const deactivated = ws.messages().filter((m) => m['type'] === 'PRODUCTION_DEACTIVATED');
    expect(deactivated).toHaveLength(1);
    expectNoSecret(JSON.stringify(deactivated));
  });

  describe('secrets that hold quotes and brackets (#705 review)', () => {
    // Characters the validators accept: ' ( ) ! * ~ in an SRT query value, anything but whitespace/control in a stream key.
    const NASTY_KEY = `Zq9(Xw)K'p"Vt7m-3`;
    const NASTY_OUT_PASS = "Qx7'Rk(9v)Wm!Lp*~";
    const NASTY_SRC_PASS = "Jm4(Tz'8)Hc~Ys!n";
    const nastyError = [
      `rtmp2sink: could not open rtmp://a.rtmp.youtube.com/live2/${NASTY_KEY}: Connection refused`,
      `(${RTMP_INGEST}/${NASTY_KEY})`,
      `'srt://10.0.0.9:9000?mode=caller&passphrase=${NASTY_OUT_PASS}&latency=200'`,
      `srt://10.0.0.1:9001?passphrase=${NASTY_SRC_PASS}`,
      `key ${NASTY_KEY} pass ${NASTY_OUT_PASS}`,
    ].join(' ');

    /** No substring of 4 or more characters of any nasty secret is left, not just the whole value. */
    function expectNoFragment(text: string): void {
      for (const secret of [NASTY_KEY, NASTY_OUT_PASS, NASTY_SRC_PASS]) {
        for (let i = 0; i + 4 <= secret.length; i++) expect(text, `fragment ${secret.slice(i, i + 4)}`).not.toContain(secret.slice(i, i + 4));
      }
    }

    function useNastySecrets(): void {
      const [rtmp, srt] = outputDocs() as [OutputDoc, OutputDoc];
      outputs.set(OUT_RTMP, { ...rtmp, rtmp: { ...rtmp.rtmp!, streamKeyEnc: encryptStreamKey(NASTY_KEY) } } as OutputDoc);
      outputs.set(OUT_SRT, { ...srt, url: encryptAddressPassphrase(`srt://10.0.0.9:9000?mode=caller&passphrase=${NASTY_OUT_PASS}`) } as OutputDoc);
      sources.set('src-cam1', { ...sources.get('src-cam1')!, address: encryptAddressPassphrase(`srt://10.0.0.1:9001?mode=caller&passphrase=${NASTY_SRC_PASS}`) });
    }

    it('no fragment in the outputErrors entry, GET bodies, frames or the doc; the RTMP host stays', async () => {
      useNastySecrets();
      await watchActive();
      const app = await buildServer();
      pipelineError('b-out-aaaa1111-x1:rtmp2sink', nastyError);

      await vi.waitFor(() => expect(productions.get(PROD)?.outputErrors).toHaveLength(1));
      const [entry] = outputErrorsFor(PROD);
      expect(entry!.error).toContain('rtmp://a.rtmp.youtube.com/[REDACTED]');
      expect(entry!.error).toContain('passphrase=[REDACTED]');
      expectNoFragment(entry!.error);
      expectNoFragment((await getJson(app, `/api/v1/productions/${PROD}`)).body);
      expectNoFragment((await getJson(app, '/api/v1/outputs')).body);
      expectNoFragment(ws.sent.join('\n'));
      expectNoFragment(JSON.stringify(productions.get(PROD)));
      expectNoFragment(consoleLines.join('\n'));
    });

    it('no fragment in endedError (lastError of an input error), in the doc, GET and PRODUCTION_DEACTIVATED', async () => {
      useNastySecrets();
      await watchActive();
      const app = await buildServer();
      pipelineError('b-srt-0:srtsrc', nastyError);
      stromFlows.set(FLOW, false);
      emit({ type: 'FlowStopped', data: { flow_id: FLOW } });

      await vi.waitFor(() => expect(productions.get(PROD)?.status).toBe('ended'));
      const stored = productions.get(PROD)!;
      expect(stored.endedError).toContain('rtmp://a.rtmp.youtube.com/[REDACTED]');
      expectNoFragment(stored.endedError!);
      expectNoFragment((await getJson(app, `/api/v1/productions/${PROD}`)).body);
      expectNoFragment(JSON.stringify(ws.messages().filter((m) => m['type'] === 'PRODUCTION_DEACTIVATED')));
    });

    // An '@' is valid in a stream key (also before a '/'), and in a passphrase
    // once a '%40' is decoded: the pattern layer must not take it for the end of
    // a URL userinfo (#705 review).
    const AT_KEY = 'Kq7@/Wm9@Zp-x4Rt';
    const AT_PASS = 'Pa@ss/W0rd@(9x)!';
    const atError = [
      `rtmp2sink: could not open ${RTMP_INGEST}/${AT_KEY}: Connection refused`,
      `location="${RTMP_INGEST}/kz_ab@cdefgh123"`,
      `srt://10.0.0.9:9000?mode=caller&passphrase=${AT_PASS}&latency=200`,
    ].join(' ');

    it('when the secret values cannot be loaded (DB not connected), the pattern layer alone leaves no fragment inside a URL, also of a key or passphrase holding an @', async () => {
      useNastySecrets();
      await watchActive();
      const urlsOnly = `${nastyError.split(' key ')[0]!} ${atError}`;
      // Neither the secrets nor the blocks load: only the pattern layer applies.
      vi.mocked(isDbConnected).mockReturnValue(false);
      try {
        pipelineError('b-out-aaaa1111-x1:rtmp2sink', urlsOnly);
        await new Promise((r) => setTimeout(r, 20));
      } finally {
        vi.mocked(isDbConnected).mockReturnValue(true);
      }

      stromFlows.set(FLOW, false);
      emit({ type: 'FlowStopped', data: { flow_id: FLOW } });
      await vi.waitFor(() => expect(productions.get(PROD)?.status).toBe('ended'));
      const endedError = productions.get(PROD)!.endedError ?? '';
      expectNoFragment(endedError);
      for (const secret of [AT_KEY, 'kz_ab@cdefgh123', AT_PASS]) {
        for (let i = 0; i + 4 <= secret.length; i++) expect(endedError, `fragment ${secret.slice(i, i + 4)}`).not.toContain(secret.slice(i, i + 4));
      }
      expect(endedError).toContain('rtmp://a.rtmp.youtube.com/[REDACTED]');
      expect(endedError).not.toContain('rtmp://[REDACTED]@');
    });

    it('a Strom read failure does not drop the by-value layer: a secret outside a URL is removed from endedError too', async () => {
      useNastySecrets();
      // flows.get fails (the blocks cannot be loaded); the secrets come from the DB alone.
      stromFlows.delete(FLOW);
      productions.set(PROD, production());
      trackProductionFlow(PROD, FLOW);
      await vi.waitFor(() => expect(socket).toBeDefined());
      await new Promise((r) => setTimeout(r, 10));
      pipelineError('b-out-aaaa1111-x1:rtmp2sink', nastyError);
      await new Promise((r) => setTimeout(r, 20));
      // The blocks did not load, so nothing is attributed to an output.
      expect(outputErrorsFor(PROD)).toHaveLength(0);

      stromFlows.set(FLOW, false);
      emit({ type: 'FlowStopped', data: { flow_id: FLOW } });
      await vi.waitFor(() => expect(productions.get(PROD)?.status).toBe('ended'));
      const endedError = productions.get(PROD)!.endedError ?? '';
      // nastyError ends with `key <KEY> pass <PASS>`: only the by-value layer can remove these.
      expectNoFragment(endedError);
      expect(endedError).toContain(`key ${'[REDACTED]'} pass ${'[REDACTED]'}`);
      expect(endedError).toContain('rtmp://a.rtmp.youtube.com/[REDACTED]');
    });
  });

  it('a secret the production does not know is still removed by pattern', async () => {
    await watchActive();
    pipelineError('b-out-aaaa1111-x1:rtmp2sink', 'rtmps://live.example.com:443/app/UNKNOWNkey123 srt://h:1?streamid=#!::r=UNKNOWNsid&passphrase=UNKNOWNpass');

    await vi.waitFor(() => expect(outputErrorsFor(PROD)).toHaveLength(1));
    const text = outputErrorsFor(PROD)[0]!.error;
    expect(text).toContain('rtmps://live.example.com:443/[REDACTED]');
    for (const s of ['UNKNOWNkey123', 'UNKNOWNsid', 'UNKNOWNpass']) expect(text).not.toContain(s);
  });
});
