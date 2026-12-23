/**
 * Finding B of PR #715 (issue #440): an activation that ends before
 * flow-health tracked its flow must still clear a WHIP source the proxy
 * fast-path marked `connected` while the flow was PLAYING.
 *
 *  - aborted: a deactivate during activation (the untrack finds nothing
 *    tracked, so no `untracked` change fires);
 *  - failed: the activation fails after PLAYING (here the final `active`
 *    doc write fails), and the catch block stops the flow.
 *
 * In both, Strom's buffered `Started` / `flow_stopped` Ended and its
 * `FlowStopped` are discarded unrouted by the relay, so the clear must come
 * from the stop path itself. This drives the REAL activate / deactivate
 * routes, the REAL WHIP ingest relay and the REAL per-source registry; Strom
 * HTTP, the flow generator and CouchDB are mocked.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { buildServer } from '../server.js';

// ---------------------------------------------------------------------------
// Capture broadcasts (relays + routes push through tally.service.broadcast)
// ---------------------------------------------------------------------------

const broadcasts: Array<Record<string, unknown>> = [];
vi.mock('../services/tally.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/tally.service.js')>();
  return {
    ...actual,
    broadcast: (_id: string, msg: unknown) => {
      broadcasts.push(msg as Record<string, unknown>);
    },
  };
});

// ---------------------------------------------------------------------------
// Mock CouchDB — stateful so the 'activating' write and the stromFlowId persist
// are seen by the subsequent get inside runActivationFlow.
// ---------------------------------------------------------------------------

let currentDoc: Record<string, unknown>;
const mockInsert = vi.fn(async (d: Record<string, unknown>) => {
  currentDoc = { ...d };
  return { rev: `rev-${Date.now()}`, ok: true, id: d._id as string };
});
const mockGet = vi.fn(async () => structuredClone(currentDoc));
const mockFindTrusted = vi.fn().mockResolvedValue({ docs: [] });

vi.mock('../db/index.js', () => ({
  getDb: () => ({ get: mockGet, insert: mockInsert, find: mockFindTrusted, findTrusted: mockFindTrusted }),
  getSourcesDb: () => ({ get: mockGet }),
  getOutputsDb: () => ({ get: mockGet }),
  getRecordingsDb: () => ({ get: mockGet }),
  getGuestInvitesDb: () => ({ find: vi.fn(async () => ({ docs: [] })), destroy: vi.fn() }),
  getGuestSessionsDb: () => ({ find: vi.fn(async () => ({ docs: [] })), insert: vi.fn() }),
  connectDb: vi.fn().mockResolvedValue(undefined),
  isDbReady: vi.fn().mockResolvedValue(true),
  isDbConnected: vi.fn().mockReturnValue(true),
}));

// ---------------------------------------------------------------------------
// Mock WS controller (avoids startup side effects). reinitConnectedControllers
// is only reached on the success path, which these tests never take.
// ---------------------------------------------------------------------------

vi.mock('../ws/controller.js', () => ({
  default: async () => {},
  clearAudioState: vi.fn(),
  clearPipState: vi.fn(),
  clearFxState: vi.fn(),
  clearClipStateForProduction: vi.fn(),
  reinitConnectedControllers: vi.fn().mockResolvedValue(undefined),
}));

// ---------------------------------------------------------------------------
// Mock flow-generator
// ---------------------------------------------------------------------------

const mockActivateStromFlow = vi.fn();
const mockDeactivateStromFlow = vi.fn();
vi.mock('../lib/flow-generator.js', () => ({
  activateStromFlow: (...args: unknown[]) => mockActivateStromFlow(...args),
  deactivateStromFlow: (...args: unknown[]) => mockDeactivateStromFlow(...args),
}));

// ---------------------------------------------------------------------------
// Mock StromClient — capture the relay's WS onEvent handlers directly, and
// drive the activation poll via flows.get.
// ---------------------------------------------------------------------------

type FlowEvent = { type: string; data: Record<string, unknown> };
const messageHandlers: Array<(event: FlowEvent) => void> = [];
const mockStromFlowsGet = vi.fn();

vi.mock('../lib/strom.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/strom.js')>();
  class MockStromClient {
    system = { version: vi.fn().mockResolvedValue({}), iceServers: vi.fn().mockResolvedValue({ ice_servers: [] }) };
    flows = {
      get: mockStromFlowsGet,
      start: vi.fn().mockResolvedValue({}),
      stop: vi.fn().mockResolvedValue({}),
      delete: vi.fn().mockResolvedValue({}),
    };
    mixer = { multiviewEndpoint: vi.fn().mockResolvedValue({ endpoint: '/whep/x' }) };
    connectWebSocket(onEvent: (event: FlowEvent) => void): () => void {
      messageHandlers.push(onEvent);
      return () => {
        const i = messageHandlers.indexOf(onEvent);
        if (i >= 0) messageHandlers.splice(i, 1);
      };
    }
  }
  return { ...actual, StromClient: MockStromClient };
});

vi.mock('../lib/strom-token.js', () => ({ getStromToken: vi.fn().mockResolvedValue('test-token') }));

const { getWhipIngestState, setWhipIngestState, clearWhipIngestState } = await import('../services/whip-ingest-state.js');
const { whipIngestRelayIdle } = await import('../services/whip-ingest-relay.js');

const PROD = 'prod-whip715';
const SRC0 = 'src-cam';

function makeProductionDoc(overrides: Record<string, unknown> = {}) {
  return {
    _id: PROD,
    _rev: '1-abc',
    type: 'production',
    name: 'Test Production',
    status: 'inactive',
    sources: [{ sourceId: SRC0, mixerInput: 'video_in_0' }],
    pipeline: { stromConfig: null, status: 'stopped' },
    graphics: [],
    macros: [],
    tally: { pgm: null, pvw: null },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeActivationResult(flowId: string, mixerBlockId: string) {
  return {
    flowId,
    mixerBlockId,
    audioMixerBlockId: undefined,
    loudnessMainBlockId: undefined,
    recorderBlockId: undefined,
    whepOutputEntries: [],
    pgmWhepEndpointId: undefined,
    sourceOffsetBlockIds: {},
    sourceAudioOffsetBlockIds: {},
    clipPlayerBlockIds: {},
    returnBuses: [],
    returnWhepEntries: [],
    previewWhepEntries: [],
    mixerInputMap: {},
    warnings: [],
  };
}

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = async (n = 6) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

const ingestBroadcasts = () => broadcasts.filter((m) => m.type === 'SOURCE_INGEST_STATE').map((m) => [m.sourceId, m.state]);

describe('WHIP ingest state on an activation that ends before its flow is tracked (#440, finding B)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    broadcasts.length = 0;
    clearWhipIngestState();
    currentDoc = makeProductionDoc();
    mockFindTrusted.mockResolvedValue({ docs: [] });
    mockDeactivateStromFlow.mockResolvedValue(undefined);
    mockActivateStromFlow.mockResolvedValue(makeActivationResult('flow-A', 'mixer-A'));
  });

  it('aborted by a deactivate: the proxy-marked source becomes disconnected', async () => {
    // Park the run at the PLAYING poll: Strom serves WHIP, the flow is untracked.
    mockStromFlowsGet.mockReturnValue(new Promise(() => {}));
    const app = await buildServer();
    const res = await app.inject({ method: 'POST', url: `/api/v1/productions/${PROD}/activate` });
    expect(res.statusCode).toBe(200);
    await flush();
    expect(currentDoc.stromFlowId).toBe('flow-A');

    // A publisher's offer went through the WHIP proxy meanwhile.
    setWhipIngestState(SRC0, 'connected');

    const stop = await app.inject({ method: 'POST', url: `/api/v1/productions/${PROD}/deactivate` });
    expect(stop.statusCode).toBe(200);
    await whipIngestRelayIdle();
    expect(getWhipIngestState(SRC0)?.state).toBe('disconnected');
    expect(ingestBroadcasts()).toEqual([[SRC0, 'disconnected']]);
  });

  it('failed after PLAYING: the catch block clears the proxy-marked source', async () => {
    const pollDeferred = makeDeferred<{ flow: Record<string, unknown> }>();
    mockStromFlowsGet.mockReturnValue(pollDeferred.promise);
    const app = await buildServer();
    const res = await app.inject({ method: 'POST', url: `/api/v1/productions/${PROD}/activate` });
    expect(res.statusCode).toBe(200);
    await flush();
    expect(currentDoc.stromFlowId).toBe('flow-A');

    setWhipIngestState(SRC0, 'connected');

    // The flow reaches PLAYING, then the final `active` doc write fails.
    mockInsert.mockImplementation(async (d: Record<string, unknown>) => {
      if (d.status === 'active') throw new Error('couchdb unreachable');
      currentDoc = { ...d };
      return { rev: `rev-${Date.now()}`, ok: true, id: d._id as string };
    });
    pollDeferred.resolve({ flow: { id: 'flow-A', running: true, blocks: [] } });
    await vi.waitFor(() => expect(currentDoc.status).toBe('inactive'));
    await whipIngestRelayIdle();
    expect(mockDeactivateStromFlow).toHaveBeenCalledWith('flow-A', expect.anything());
    expect(getWhipIngestState(SRC0)?.state).toBe('disconnected');
    expect(ingestBroadcasts()).toEqual([[SRC0, 'disconnected']]);
  });
});
