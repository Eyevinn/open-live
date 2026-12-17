/**
 * Runtime "stream not present" for audio-stream selection (issue #591, #545
 * item 3): Strom's `MpegTsSrtAudioMap` (strom#1397, `types/src/events.rs` @
 * fac36ae6) says, per audio output of an SRT input built with
 * `map_audio_by_pid`, whether the feed has a stream for it (`fallback: false`)
 * or the output carries the first stream instead (`fallback: true`).
 *
 * A multi-track source selects streams [0, 2, 3]; the feed carries streams 1-3
 * but not 4, so `audio_out_3` falls back. Covers the shared socket's parsing
 * and replay, the per-production tracker (one report per state, re-evaluated
 * on every re-emit), and the activation route (one warning + one WS ERROR
 * naming the track; nothing at all from a Strom that never sends the event).
 * CouchDB and Strom's REST client are mocked; the activation route, the
 * tracker and the shared socket are real, on a fake socket.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ProductionDoc } from '../db/types.js';
import type { AudioMapInput } from '../lib/audio-map.js';

const productions = new Map<string, ProductionDoc>();
const sourceDocs = new Map<string, Record<string, unknown>>();
let rev = 1;

function notFound(): Error {
  return Object.assign(new Error('not_found'), { statusCode: 404 });
}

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
      return { ok: true, id: doc._id, rev: stored._rev };
    }),
    find: vi.fn(async () => ({ docs: [] })),
    findTrusted: vi.fn(async () => ({ docs: [] })),
  }),
  getOutputsDb: () => ({ get: vi.fn(async () => { throw notFound(); }), find: vi.fn(), insert: vi.fn(), destroy: vi.fn() }),
  getRecordingsDb: () => ({ get: vi.fn(), find: vi.fn(async () => ({ docs: [] })), insert: vi.fn() }),
  getSourcesDb: () => ({
    get: vi.fn(async (id: string) => {
      const doc = sourceDocs.get(id);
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

const mockBroadcast = vi.fn();
vi.mock('../services/tally.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/tally.service.js')>();
  return { ...actual, broadcast: (...args: Parameters<typeof actual.broadcast>) => { mockBroadcast(...args); } };
});

const mockActivateStromFlow = vi.fn();
vi.mock('../lib/flow-generator.js', () => ({
  activateStromFlow: (...args: unknown[]) => mockActivateStromFlow(...args),
  deactivateStromFlow: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../lib/strom-token.js', () => ({ getStromToken: vi.fn().mockResolvedValue('test-token') }));

const mockFlowsGet = vi.fn();
vi.mock('../lib/strom.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/strom.js')>();
  return {
    ...actual,
    StromClient: class {
      flows = { get: mockFlowsGet };
      mixer = { multiviewEndpoint: vi.fn().mockResolvedValue(null) };
    },
  };
});

vi.mock('../services/guest-sweep.js', () => ({ sweepGuestsOnProductionEnd: vi.fn().mockResolvedValue(undefined) }));

const { buildServer } = await import('../server.js');
const { setRecorderSocketFactory, resetRecorderEvents, recorderEventSubscriberCount, subscribeRecorderEvents } =
  await import('../services/strom-recorder-events.js');
const { startAudioMapTracking, stopAudioMapTracking, trackedAudioMapFlow, __resetAudioMapStateForTests } =
  await import('../services/audio-map-state.js');
type Handlers = import('../services/strom-recorder-events.js').RecorderSocketHandlers;
type AudioMapChange = import('../services/audio-map-state.js').AudioMapChange;

const PROD = 'prod-591';
const FLOW = 'flow-591';
const BLOCK = 'b-input-2-abcdefgh';
const NOW = '2026-12-17T10:00:00.000Z';

/** Source selects streams 1, 3 and 4 (k = 0, 2, 3); k = 2 and 3 are linked from audio_out_2 / audio_out_3. */
const INPUT: AudioMapInput = {
  blockId: BLOCK,
  sourceId: 'src-srt',
  mixerInput: 'video_in_2',
  label: 'Stadium (SRT)',
  tracks: [{ index: 2, label: 'English' }, { index: 3, label: 'Commentary' }],
};

/** One output per audio_out_k; the feed has 3 audio streams, so audio_out_3 falls back. */
const ONE_MISSING = [
  { pid: 256, fallback: false },
  { pid: 257, fallback: false },
  { pid: 258, fallback: false },
  { pid: 256, fallback: true },
];
const ALL_PRESENT = [
  { pid: 256, fallback: false },
  { pid: 257, fallback: false },
  { pid: 258, fallback: false },
  { pid: 259, fallback: false },
];

const COMMENTARY_MISSING = 'Stadium (SRT): audio stream 4 (Commentary) is not in the feed, using stream 1.';

let socket: Handlers | undefined;

function audioMap(outputs: unknown, flowId = FLOW, blockId = BLOCK): void {
  socket!.onEvent({ type: 'MpegTsSrtAudioMap', data: { flow_id: flowId, block_id: blockId, outputs } } as never);
}

async function openSocket(): Promise<() => void> {
  // A hold, as activation takes one before flows.start.
  const release = subscribeRecorderEvents({});
  await vi.waitFor(() => expect(socket).toBeDefined());
  return release;
}

beforeEach(() => {
  productions.clear();
  sourceDocs.clear();
  socket = undefined;
  mockBroadcast.mockClear();
  mockActivateStromFlow.mockReset();
  mockFlowsGet.mockReset();
  setRecorderSocketFactory(async (h) => {
    socket = h;
    queueMicrotask(() => h.onOpen());
    return () => {};
  });
});

afterEach(() => {
  __resetAudioMapStateForTests();
  resetRecorderEvents();
  setRecorderSocketFactory(undefined);
});

describe('audio-map tracker (#591)', () => {
  it('reports only the missing track, once per state, across re-emits after caller reconnects', async () => {
    const release = await openSocket();
    const changes: AudioMapChange[] = [];
    startAudioMapTracking(PROD, FLOW, [INPUT], (c) => changes.push(c));

    audioMap(ONE_MISSING);
    expect(changes).toHaveLength(1);
    expect(changes[0]!.cleared).toEqual([]);
    expect(changes[0]!.added).toEqual([{
      type: 'audio-stream-not-applied',
      sourceId: 'src-srt',
      mixerInput: 'video_in_2',
      requestedIndex: 3,
      appliedIndex: 0,
      reason: 'stream-not-present',
      message: COMMENTARY_MISSING,
    }]);

    // Caller reconnects with the same feed: Strom re-sends the same map.
    audioMap(ONE_MISSING);
    expect(changes).toHaveLength(1);

    // Reconnects with all four streams: the warning is withdrawn.
    audioMap(ALL_PRESENT);
    expect(changes).toHaveLength(2);
    expect(changes[1]!.added).toEqual([]);
    expect(changes[1]!.cleared.map((w) => w.requestedIndex)).toEqual([3]);

    // And without the fourth again: reported again.
    audioMap(ONE_MISSING);
    expect(changes).toHaveLength(3);
    expect(changes[2]!.added.map((w) => w.requestedIndex)).toEqual([3]);
    release();
  });

  it('ignores other flows, other blocks, tracks with no outputs entry and malformed frames', async () => {
    const release = await openSocket();
    const changes: AudioMapChange[] = [];
    startAudioMapTracking(PROD, FLOW, [INPUT], (c) => changes.push(c));

    audioMap(ONE_MISSING, 'other-flow');
    audioMap(ONE_MISSING, FLOW, 'b-input-0-other');
    // Shorter than the selected tracks: nothing says audio_out_3 is missing.
    audioMap(ONE_MISSING.slice(0, 3));
    audioMap('not-an-array');
    audioMap([{ pid: 1 }, { pid: 2 }, { pid: 3 }, { pid: 4 }]);
    expect(changes).toEqual([]);
    release();
  });

  it('replays the newest buffered map of the flow, received before tracking started', async () => {
    const release = await openSocket();
    // Sent right after flows.start, before the activation route starts tracking.
    audioMap(ALL_PRESENT);
    audioMap(ONE_MISSING);
    const changes: AudioMapChange[] = [];
    startAudioMapTracking(PROD, FLOW, [INPUT], (c) => changes.push(c));
    expect(changes).toHaveLength(1);
    expect(changes[0]!.added.map((w) => w.message)).toEqual([COMMENTARY_MISSING]);
    release();
  });

  it('stops on stop (and only for the tracked flow), releasing its subscription', async () => {
    const release = await openSocket();
    const changes: AudioMapChange[] = [];
    startAudioMapTracking(PROD, FLOW, [INPUT], (c) => changes.push(c));
    expect(recorderEventSubscriberCount()).toBe(2);
    stopAudioMapTracking(PROD, 'an-older-flow');
    expect(trackedAudioMapFlow(PROD)).toBe(FLOW);
    stopAudioMapTracking(PROD);
    expect(trackedAudioMapFlow(PROD)).toBeUndefined();
    expect(recorderEventSubscriberCount()).toBe(1);
    audioMap(ONE_MISSING);
    expect(changes).toEqual([]);
    release();
  });
});

describe('activation reports a selected stream the feed does not carry (#591)', () => {
  function seed(): void {
    sourceDocs.set('src-srt', {
      _id: 'src-srt', type: 'source', name: 'Stadium', streamType: 'srt', address: 'srt://192.0.2.1:9000?mode=caller',
      audioTracks: [0, 2, 3], audioTrackLabels: ['Main', 'English', 'Commentary'], createdAt: NOW, updatedAt: NOW,
    });
    productions.set(PROD, {
      _id: PROD, _rev: '1-x', type: 'production', name: 'Match', status: 'inactive',
      sources: [{ sourceId: 'src-srt', mixerInput: 'video_in_2' }],
      tally: { pgm: null, pvw: null }, createdAt: NOW, updatedAt: NOW,
    } as unknown as ProductionDoc);
    mockFlowsGet.mockResolvedValue({ flow: { id: FLOW, running: true, blocks: [] } });
  }

  function activationResult() {
    return {
      flowId: FLOW, mixerBlockId: null, audioMixerBlockId: null, loudnessMainBlockId: null,
      inputRecorders: [], warnings: [], sourceOffsetBlockIds: {}, sourceAudioOffsetBlockIds: {}, clipPlayerBlockIds: {},
      returnBuses: [], returnWhepEntries: [], previewWhepEntries: [], mixerInputMap: {},
      audioMapInputs: [INPUT],
    };
  }

  const errorFrames = () => mockBroadcast.mock.calls
    .filter(([id, msg]) => id === PROD && (msg as { type: string }).type === 'ERROR')
    .map(([, msg]) => (msg as { error: string }).error);
  const notPresent = () => (productions.get(PROD)?.activationWarnings ?? [])
    .filter((w) => w.type === 'audio-stream-not-applied' && w.reason === 'stream-not-present');

  it('one warning and one WS ERROR for the missing track, not for the present ones, and none again on a re-emit', async () => {
    seed();
    mockActivateStromFlow.mockImplementation(async () => {
      // flows.start: the caller connects and Strom maps the audio outputs.
      expect(socket).toBeDefined();
      audioMap(ONE_MISSING);
      return activationResult();
    });

    const app = await buildServer();
    await app.inject({ method: 'POST', url: `/api/v1/productions/${PROD}/activate` });
    await vi.waitFor(() => expect(productions.get(PROD)?.status).toBe('active'), { timeout: 3000 });
    await vi.waitFor(() => expect(notPresent()).toHaveLength(1));

    expect(notPresent()[0]).toMatchObject({ mixerInput: 'video_in_2', requestedIndex: 3, message: COMMENTARY_MISSING });
    expect(errorFrames()).toEqual([COMMENTARY_MISSING]);
    expect(trackedAudioMapFlow(PROD)).toBe(FLOW);

    // A caller reconnect with the same feed re-sends the map: nothing new.
    audioMap(ONE_MISSING);
    await new Promise((r) => setTimeout(r, 20));
    expect(notPresent()).toHaveLength(1);
    expect(errorFrames()).toEqual([COMMENTARY_MISSING]);

    // The feed gains its fourth stream: the warning goes from the doc.
    audioMap(ALL_PRESENT);
    await vi.waitFor(() => expect(notPresent()).toHaveLength(0));
    expect(errorFrames()).toEqual([COMMENTARY_MISSING]);

    // Deactivate stops listening.
    await app.inject({ method: 'POST', url: `/api/v1/productions/${PROD}/deactivate` });
    await vi.waitFor(() => expect(trackedAudioMapFlow(PROD)).toBeUndefined());
    await app.close();
  });

  it('a Strom that never sends MpegTsSrtAudioMap changes nothing: no warning, no ERROR', async () => {
    seed();
    mockActivateStromFlow.mockResolvedValue(activationResult());

    const app = await buildServer();
    await app.inject({ method: 'POST', url: `/api/v1/productions/${PROD}/activate` });
    await vi.waitFor(() => expect(productions.get(PROD)?.status).toBe('active'), { timeout: 3000 });
    await new Promise((r) => setTimeout(r, 20));

    expect(productions.get(PROD)?.activationWarnings).toBeUndefined();
    expect(errorFrames()).toEqual([]);
    await app.close();
  });
});
