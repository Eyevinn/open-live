/**
 * Route tests for `audioStreamIndex` on POST/PATCH /api/v1/sources and
 * GET /api/v1/sources/:id/audio-streams (issues #515/#631, ADR-006 Decisions 1-3).
 * CouchDB, Strom, and the WS controller are mocked.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { GatewayDoc, SourceDoc } from '../db/types.js';

const { padCapsMock } = vi.hoisted(() => ({ padCapsMock: vi.fn() }));

const TEST_API_KEY = 'test-secret-key';
process.env['API_KEY'] = TEST_API_KEY;

// ---- Mock CouchDB ----
const gatewaysStore = new Map<string, GatewayDoc>();
const sourcesStore = new Map<string, SourceDoc>();

const gatewaysDb = {
  get: vi.fn(async (id: string) => {
    const doc = gatewaysStore.get(id);
    if (!doc) throw Object.assign(new Error('not_found'), { statusCode: 404 });
    return doc;
  }),
  insert: vi.fn(),
  destroy: vi.fn(),
  find: vi.fn(async () => ({ docs: Array.from(gatewaysStore.values()) })),
};

const sourcesDb = {
  get: vi.fn(async (id: string) => {
    const doc = sourcesStore.get(id);
    if (!doc) throw Object.assign(new Error('not_found'), { statusCode: 404 });
    return doc;
  }),
  insert: vi.fn(async (doc: SourceDoc) => {
    sourcesStore.set(doc._id, { ...doc, _rev: '2-x' });
    return { ok: true, id: doc._id, rev: '2-x' };
  }),
  destroy: vi.fn(async (id: string) => {
    sourcesStore.delete(id);
    return { ok: true };
  }),
  find: vi.fn(async () => ({ docs: Array.from(sourcesStore.values()) })),
  findTrusted: vi.fn(async () => ({ docs: [] })),
};

const prodDb = {
  get: vi.fn(),
  insert: vi.fn(),
  find: vi.fn(),
  findTrusted: vi.fn(async (): Promise<{ docs: unknown[] }> => ({ docs: [] })),
};

vi.mock('../db/index.js', () => ({
  getDb: () => prodDb,
  getSourcesDb: () => sourcesDb,
  getGatewaysDb: () => gatewaysDb,
  getOutputsDb: () => ({ get: vi.fn(), insert: vi.fn(), find: vi.fn(), destroy: vi.fn() }),
  connectDb: vi.fn().mockResolvedValue(undefined),
  isDbReady: vi.fn().mockResolvedValue(true),
  isDbConnected: vi.fn().mockReturnValue(true),
}));

vi.mock('../ws/controller.js', () => ({
  default: async () => {},
  clearAudioState: vi.fn(),
  clearPipState: vi.fn(),
  clearFxState: vi.fn(),
}));

vi.mock('../lib/flow-generator.js', () => ({
  activateStromFlow: vi.fn(),
  deactivateStromFlow: vi.fn(),
}));

vi.mock('../lib/strom.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/strom.js')>();
  class MockStromClient {
    system = { version: vi.fn(), iceServers: vi.fn() };
    flows = { get: vi.fn(), start: vi.fn(), stop: vi.fn(), delete: vi.fn(), padCaps: padCapsMock };
    mixer = { multiviewEndpoint: vi.fn() };
    ports = { pool: vi.fn(), reservations: { create: vi.fn(), renew: vi.fn(), release: vi.fn(), list: vi.fn(), get: vi.fn(), assign: vi.fn(), unassign: vi.fn() } };
  }
  return { ...actual, StromClient: MockStromClient };
});

vi.mock('../lib/strom-token.js', () => ({
  getStromToken: vi.fn().mockResolvedValue('test-token'),
}));

// Port-lease service: a listener source needs a lease + free-port check. Keep it
// permissive so the SRT create path (which our tests use) succeeds deterministically.
vi.mock('../services/port-reservation.js', () => ({
  getPortReservation: () => ({ start: 9000, end: 9100 }),
}));

vi.mock('../services/listener-ports.js', () => ({
  usedSrtBindings: vi.fn().mockResolvedValue({ ports: [], relayIds: [] }),
  srtClashAfterWrite: vi.fn().mockReturnValue(undefined),
  resolveSrtAddress: vi.fn((address: string) => ({ ok: true, address, port: 9000, relayId: null, assigned: false })),
}));

const AUTH = { authorization: `Bearer ${TEST_API_KEY}` };

let app: FastifyInstance;

beforeAll(async () => {
  const { buildServer } = await import('../server.js');
  app = await buildServer();
});

beforeEach(() => {
  sourcesStore.clear();
  prodDb.findTrusted.mockReset();
  prodDb.findTrusted.mockResolvedValue({ docs: [] });
  padCapsMock.mockReset();
});

function seed(streamType: SourceDoc['streamType'] = 'srt', audioStreamIndex?: number): void {
  sourcesStore.set('src-1', {
    _id: 'src-1', _rev: '1-a', type: 'source', name: 'cam1',
    address: streamType === 'srt' ? 'srt://host:9000' : 'https://example.com/page',
    streamType, status: 'inactive',
    ...(audioStreamIndex !== undefined ? { audioStreamIndex } : {}),
    createdAt: 'x', updatedAt: 'x',
  });
}

describe('audioStreamIndex on POST /api/v1/sources', () => {
  it('persists and returns it for an SRT source', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/sources', headers: AUTH,
      payload: { name: 'cam1', address: 'srt://host:9000', streamType: 'srt', audioStreamIndex: 2 } });
    expect(res.statusCode).toBe(201);
    expect(res.json().audioStreamIndex).toBe(2);
    expect(sourcesStore.get(res.json().id)!.audioStreamIndex).toBe(2);
  });

  it('leaves it absent when not supplied', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/sources', headers: AUTH,
      payload: { name: 'cam1', address: 'srt://host:9000', streamType: 'srt' } });
    expect(res.statusCode).toBe(201);
    expect(res.json().audioStreamIndex).toBeUndefined();
  });

  it('rejects it on a non-SRT/EFP source with 400', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/sources', headers: AUTH,
      payload: { name: 'page', address: 'https://example.com/page', streamType: 'html', audioStreamIndex: 1 } });
    expect(res.statusCode).toBe(400);
    expect(sourcesStore.size).toBe(0);
  });

  it('rejects negative and non-integer values with 400', async () => {
    for (const v of [-1, 1.5]) {
      const res = await app.inject({ method: 'POST', url: '/api/v1/sources', headers: AUTH,
        payload: { name: 'cam1', address: 'srt://host:9000', streamType: 'srt', audioStreamIndex: v } });
      expect(res.statusCode).toBe(400);
    }
  });
});

describe('audioStreamIndex on PATCH /api/v1/sources/:id', () => {
  it('sets and round-trips it on an SRT source', async () => {
    seed();
    const res = await app.inject({ method: 'PATCH', url: '/api/v1/sources/src-1', headers: AUTH,
      payload: { audioStreamIndex: 1 } });
    expect(res.statusCode).toBe(200);
    expect(res.json().audioStreamIndex).toBe(1);
    expect(sourcesStore.get('src-1')!.audioStreamIndex).toBe(1);
  });

  it('rejects it on a non-SRT/EFP source with 400', async () => {
    seed('html');
    const res = await app.inject({ method: 'PATCH', url: '/api/v1/sources/src-1', headers: AUTH,
      payload: { audioStreamIndex: 1 } });
    expect(res.statusCode).toBe(400);
    expect(sourcesStore.get('src-1')!.audioStreamIndex).toBeUndefined();
  });
});

// An active production with src-1 on video_in_2: its input block is
// `b-input-2-abcdef12` (`b-input-<padIndex>-<first 8 of the id sans prod->`).
const PROD = { _id: 'prod-abcdef1234', sources: [{ sourceId: 'src-1', mixerInput: 'video_in_2' }], stromFlowId: 'flow-1' };
const DECODEBIN = 'b-input-2-abcdef12:decodebin';
const RAW_AUDIO = (ch: number) =>
  `audio/x-raw, format=(string)F32LE, layout=(string)interleaved, rate=(int)48000, channels=(int)${ch}, channel-mask=(bitmask)0x0000000000000003`;
const RAW_VIDEO = 'video/x-raw, format=(string)I420, width=(int)1920, height=(int)1080, framerate=(fraction)50/1';

async function getStreams() {
  const res = await app.inject({ method: 'GET', url: '/api/v1/sources/src-1/audio-streams', headers: AUTH });
  expect(res.statusCode).toBe(200);
  return res.json();
}

describe('GET /api/v1/sources/:id/audio-streams', () => {
  it('returns no-live-flow with selectedIndex defaulting to 0 when the source is in no active production', async () => {
    seed();
    expect(await getStreams()).toEqual({ selectedIndex: 0, discovery: 'unavailable', reason: 'no-live-flow', streams: null });
    expect(padCapsMock).not.toHaveBeenCalled();
  });

  it('returns no-live-flow when the active production has no Strom flow yet', async () => {
    seed();
    prodDb.findTrusted.mockResolvedValue({ docs: [{ ...PROD, stromFlowId: undefined }] });
    expect(await getStreams()).toMatchObject({ discovery: 'unavailable', reason: 'no-live-flow', streams: null });
    expect(padCapsMock).not.toHaveBeenCalled();
  });

  it('returns no-signal when Strom answers 404 for the flow', async () => {
    seed();
    prodDb.findTrusted.mockResolvedValue({ docs: [PROD] });
    const { StromClientError } = await import('../lib/strom.js');
    padCapsMock.mockRejectedValue(new StromClientError(404, 'Flow not running'));
    expect(await getStreams()).toEqual({ selectedIndex: 0, discovery: 'unavailable', reason: 'no-signal', streams: null });
    expect(padCapsMock).toHaveBeenCalledWith('flow-1', 5000);
  });

  it('returns no-signal when the decodebin has no negotiated audio pad', async () => {
    seed();
    prodDb.findTrusted.mockResolvedValue({ docs: [PROD] });
    padCapsMock.mockResolvedValue({
      [DECODEBIN]: [
        { pad: 'sink', direction: 'sink', caps: 'video/mpegts, systemstream=(boolean)true, packetsize=(int)188' },
        { pad: 'src_0', direction: 'src', caps: RAW_VIDEO },
        { pad: 'src_1', direction: 'src', caps: 'NOT NEGOTIATED' },
      ],
    });
    expect(await getStreams()).toMatchObject({ discovery: 'unavailable', reason: 'no-signal', streams: null });
  });

  it('returns strom-unreachable when Strom cannot be reached', async () => {
    seed();
    prodDb.findTrusted.mockResolvedValue({ docs: [PROD] });
    const { StromClientError } = await import('../lib/strom.js');
    padCapsMock.mockRejectedValue(new StromClientError(0, 'Strom unreachable: fetch failed'));
    expect(await getStreams()).toMatchObject({ discovery: 'unavailable', reason: 'strom-unreachable', streams: null });
  });

  it('lists two audio streams in src_N order with their channel counts', async () => {
    seed('srt', 1);
    prodDb.findTrusted.mockResolvedValue({ docs: [PROD] });
    padCapsMock.mockResolvedValue({
      'b-input-2-abcdef12:srtsrc': [{ pad: 'src', direction: 'src', caps: 'video/mpegts' }],
      // Pad order in Strom's list is not guaranteed; src_10 must sort after src_2.
      [DECODEBIN]: [
        { pad: 'src_10', direction: 'src', caps: RAW_AUDIO(6) },
        { pad: 'sink', direction: 'sink', caps: 'video/mpegts, systemstream=(boolean)true' },
        { pad: 'src_0', direction: 'src', caps: RAW_VIDEO },
        { pad: 'src_2', direction: 'src', caps: RAW_AUDIO(2) },
      ],
      // Another input's decodebin must not leak in.
      'b-input-3-abcdef12:decodebin': [{ pad: 'src_1', direction: 'src', caps: RAW_AUDIO(1) }],
    });
    expect(await getStreams()).toEqual({
      selectedIndex: 1,
      discovery: 'available',
      streams: [{ index: 0, channels: 2 }, { index: 1, channels: 6 }],
    });
  });

  it('returns stream-type-unsupported for an EFP source without asking Strom', async () => {
    seed('efp');
    prodDb.findTrusted.mockResolvedValue({ docs: [PROD] });
    expect(await getStreams()).toEqual({ selectedIndex: 0, discovery: 'unavailable', reason: 'stream-type-unsupported', streams: null });
    expect(padCapsMock).not.toHaveBeenCalled();
  });

  it('reports the persisted selectedIndex', async () => {
    seed('srt', 3);
    const res = await app.inject({ method: 'GET', url: '/api/v1/sources/src-1/audio-streams', headers: AUTH });
    expect(res.json().selectedIndex).toBe(3);
  });

  it('returns 404 for an unknown source', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/sources/nope/audio-streams', headers: AUTH });
    expect(res.statusCode).toBe(404);
  });
});

describe('audioTracks / audioTrackLabels on POST and PATCH /api/v1/sources (#681)', () => {
  it('persists audioTracks with labels and sets audioStreamIndex to the first track', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/sources', headers: AUTH,
      payload: { name: 'cam1', address: 'srt://host:9000', streamType: 'srt', audioTracks: [2, 0], audioTrackLabels: ['Commentary', 'Programme'] } });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ audioTracks: [2, 0], audioTrackLabels: ['Commentary', 'Programme'], audioStreamIndex: 2 });
    expect(sourcesStore.get(res.json().id)!.audioStreamIndex).toBe(2);
  });

  it('returns 400 for more than one track on a WHIP, HTML or clip source, and on EFP', async () => {
    for (const [streamType, address] of [['whip', ''], ['html', 'https://example.com/page'], ['efp', 'srt://host:9000']] as const) {
      const res = await app.inject({ method: 'POST', url: '/api/v1/sources', headers: AUTH,
        payload: { name: 'x', address, streamType, audioTracks: [0, 1] } });
      expect(res.statusCode).toBe(400);
    }
    seed('html');
    const res = await app.inject({ method: 'PATCH', url: '/api/v1/sources/src-1', headers: AUTH, payload: { audioTracks: [0, 1] } });
    expect(res.statusCode).toBe(400);
    expect(sourcesStore.get('src-1')!.audioTracks).toBeUndefined();
  });

  it('returns 400 for both fields in one request, duplicate indexes, or a label list of the wrong length', async () => {
    seed();
    for (const payload of [
      { audioStreamIndex: 1, audioTracks: [0, 1] },
      { audioTracks: [1, 1] },
      { audioTracks: [0, 1], audioTrackLabels: ['one'] },
      { audioTrackLabels: ['no tracks stored'] },
    ]) {
      const res = await app.inject({ method: 'PATCH', url: '/api/v1/sources/src-1', headers: AUTH, payload });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect(sourcesStore.get('src-1')!.audioTracks).toBeUndefined();
  });

  it('PATCH audioTracks sets audioStreamIndex and drops stale labels; audioStreamIndex alone clears the tracks', async () => {
    seed();
    let res = await app.inject({ method: 'PATCH', url: '/api/v1/sources/src-1', headers: AUTH,
      payload: { audioTracks: [0, 3], audioTrackLabels: ['A', 'B'] } });
    expect(res.statusCode).toBe(200);
    expect(sourcesStore.get('src-1')).toMatchObject({ audioTracks: [0, 3], audioTrackLabels: ['A', 'B'], audioStreamIndex: 0 });

    res = await app.inject({ method: 'PATCH', url: '/api/v1/sources/src-1', headers: AUTH, payload: { audioTrackLabels: ['Prog', 'Comm'] } });
    expect(res.statusCode).toBe(200);
    expect(sourcesStore.get('src-1')!.audioTrackLabels).toEqual(['Prog', 'Comm']);

    res = await app.inject({ method: 'PATCH', url: '/api/v1/sources/src-1', headers: AUTH, payload: { audioTracks: [1, 2] } });
    expect(res.statusCode).toBe(200);
    expect(sourcesStore.get('src-1')).toMatchObject({ audioTracks: [1, 2], audioStreamIndex: 1 });
    expect(sourcesStore.get('src-1')!.audioTrackLabels).toBeUndefined();

    res = await app.inject({ method: 'PATCH', url: '/api/v1/sources/src-1', headers: AUTH, payload: { audioStreamIndex: 2 } });
    expect(res.statusCode).toBe(200);
    const stored = sourcesStore.get('src-1')!;
    expect(stored.audioStreamIndex).toBe(2);
    expect(stored.audioTracks).toBeUndefined();
    expect(stored.audioTrackLabels).toBeUndefined();
  });
});

describe('track-list changes while the source is on air (#681 review C1)', () => {
  const onAir = () => prodDb.findTrusted.mockResolvedValue({ docs: [{ _id: 'prod-1', name: 'Show' }] });
  const seedTracks = (audioTracks: number[], streamType: SourceDoc['streamType'] = 'srt') => {
    seed(streamType);
    Object.assign(sourcesStore.get('src-1')!, { audioTracks, audioStreamIndex: audioTracks[0] });
  };
  const patch = (payload: Record<string, unknown>) =>
    app.inject({ method: 'PATCH', url: '/api/v1/sources/src-1', headers: AUTH, payload });

  it('returns 409 for audioTracks that change the track list, and stores nothing', async () => {
    seed();
    onAir();
    const res = await patch({ audioTracks: [0, 1] });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/active production "Show"/);
    expect(sourcesStore.get('src-1')!.audioTracks).toBeUndefined();
  });

  it('returns 409 for an audioStreamIndex that clears a stored multi-track list', async () => {
    seedTracks([0, 2]);
    onAir();
    expect((await patch({ audioStreamIndex: 0 })).statusCode).toBe(409);
    expect(sourcesStore.get('src-1')!.audioTracks).toEqual([0, 2]);
  });

  it('returns 409 for a streamType change that drops a stored track list', async () => {
    seedTracks([2]);
    onAir();
    expect((await patch({ streamType: 'whip' })).statusCode).toBe(409);
    expect(sourcesStore.get('src-1')).toMatchObject({ streamType: 'srt', audioTracks: [2] });
  });

  it('allows labels-only, an unchanged list, a single-stream audioStreamIndex and a rename while on air', async () => {
    seedTracks([0, 2]);
    onAir();
    expect((await patch({ audioTrackLabels: ['Prog', 'Comm'] })).statusCode).toBe(200);
    expect((await patch({ audioTracks: [0, 2] })).statusCode).toBe(200);
    expect((await patch({ name: 'renamed' })).statusCode).toBe(200);
    seed('srt', 1);
    expect((await patch({ audioStreamIndex: 2 })).statusCode).toBe(200);
    expect(sourcesStore.get('src-1')!.audioStreamIndex).toBe(2);
  });

  it('allows a track-list change when the source is in no active production', async () => {
    seedTracks([0, 2]);
    expect((await patch({ audioTracks: [0, 1, 2] })).statusCode).toBe(200);
    expect(sourcesStore.get('src-1')!.audioTracks).toEqual([0, 1, 2]);
  });
});

describe('streamType change away from srt/efp (#681 review nit)', () => {
  it('clears audioTracks and audioTrackLabels', async () => {
    seed();
    Object.assign(sourcesStore.get('src-1')!, { audioTracks: [1], audioTrackLabels: ['Eng'], audioStreamIndex: 1 });
    const res = await app.inject({ method: 'PATCH', url: '/api/v1/sources/src-1', headers: AUTH,
      payload: { streamType: 'whip', address: '' } });
    expect(res.statusCode).toBe(200);
    const stored = sourcesStore.get('src-1')!;
    expect(stored.streamType).toBe('whip');
    expect(stored.audioTracks).toBeUndefined();
    expect(stored.audioTrackLabels).toBeUndefined();
  });

  it('keeps them on a change between srt and efp', async () => {
    seed();
    Object.assign(sourcesStore.get('src-1')!, { audioTracks: [1], audioTrackLabels: ['Eng'], audioStreamIndex: 1 });
    const res = await app.inject({ method: 'PATCH', url: '/api/v1/sources/src-1', headers: AUTH, payload: { streamType: 'efp' } });
    expect(res.statusCode).toBe(200);
    expect(sourcesStore.get('src-1')).toMatchObject({ streamType: 'efp', audioTracks: [1], audioTrackLabels: ['Eng'] });
  });
});

describe('saved audio streams (#736, OL-120 step 1)', () => {
  const EIGHT = Array.from({ length: 8 }, (_, i) => ({ pad: `src_${i + 1}`, direction: 'src', caps: RAW_AUDIO(2) }));
  const EIGHT_STREAMS = Array.from({ length: 8 }, (_, index) => ({ index, channels: 2 }));
  const goLive = () => {
    prodDb.findTrusted.mockResolvedValue({ docs: [PROD] });
    padCapsMock.mockResolvedValue({ [DECODEBIN]: [{ pad: 'src_0', direction: 'src', caps: RAW_VIDEO }, ...EIGHT] });
  };
  const stop = () => {
    prodDb.findTrusted.mockResolvedValue({ docs: [] });
    padCapsMock.mockReset();
  };
  const patch = (payload: Record<string, unknown>) =>
    app.inject({ method: 'PATCH', url: '/api/v1/sources/src-1', headers: AUTH, payload });

  beforeEach(() => {
    sourcesDb.insert.mockClear();
  });

  it('saves the 8 streams of a live read and gives them, with readAt, once the production is stopped', async () => {
    seed();
    goLive();
    const live = await getStreams();
    // A live read is unchanged: no `saved` field.
    expect(live).toEqual({ selectedIndex: 0, discovery: 'available', streams: EIGHT_STREAMS });
    const stored = sourcesStore.get('src-1')!.lastAudioStreams!;
    expect(stored.streams).toEqual(EIGHT_STREAMS);
    expect(Number.isNaN(Date.parse(stored.readAt))).toBe(false);

    stop();
    expect(await getStreams()).toEqual({
      selectedIndex: 0,
      discovery: 'unavailable',
      reason: 'no-live-flow',
      streams: null,
      saved: { streams: EIGHT_STREAMS, readAt: stored.readAt },
    });
  });

  it('gives the saved list on no-signal and strom-unreachable too', async () => {
    seed();
    sourcesStore.get('src-1')!.lastAudioStreams = { streams: [{ index: 0, channels: 2 }], readAt: '2026-12-01T10:00:00.000Z' };
    prodDb.findTrusted.mockResolvedValue({ docs: [PROD] });
    const { StromClientError } = await import('../lib/strom.js');
    padCapsMock.mockRejectedValue(new StromClientError(404, 'Flow not running'));
    expect(await getStreams()).toMatchObject({ discovery: 'unavailable', reason: 'no-signal', streams: null,
      saved: { streams: [{ index: 0, channels: 2 }], readAt: '2026-12-01T10:00:00.000Z' } });
    padCapsMock.mockRejectedValue(new StromClientError(0, 'Strom unreachable'));
    expect(await getStreams()).toMatchObject({ reason: 'strom-unreachable', saved: { readAt: '2026-12-01T10:00:00.000Z' } });
  });

  it('does not write again when a live read finds the same streams, and re-saves when they change', async () => {
    seed();
    goLive();
    await getStreams();
    expect(sourcesDb.insert).toHaveBeenCalledTimes(1);
    await getStreams();
    expect(sourcesDb.insert).toHaveBeenCalledTimes(1);

    padCapsMock.mockResolvedValue({ [DECODEBIN]: [{ pad: 'src_1', direction: 'src', caps: RAW_AUDIO(6) }] });
    await getStreams();
    expect(sourcesDb.insert).toHaveBeenCalledTimes(2);
    expect(sourcesStore.get('src-1')!.lastAudioStreams!.streams).toEqual([{ index: 0, channels: 6 }]);
  });

  it('still answers the live read when saving fails', async () => {
    seed();
    goLive();
    sourcesDb.insert.mockRejectedValueOnce(Object.assign(new Error('conflict'), { statusCode: 409 }));
    expect(await getStreams()).toEqual({ selectedIndex: 0, discovery: 'available', streams: EIGHT_STREAMS });
    expect(sourcesStore.get('src-1')!.lastAudioStreams).toBeUndefined();
  });

  it('does not save over an address changed while discovery ran', async () => {
    seed();
    goLive();
    padCapsMock.mockImplementation(async () => {
      // A PATCH lands while Strom is asked (a new doc, as CouchDB would return).
      sourcesStore.set('src-1', { ...sourcesStore.get('src-1')!, address: 'srt://other:9001', _rev: '3-y' });
      return { [DECODEBIN]: EIGHT };
    });
    expect(await getStreams()).toMatchObject({ discovery: 'available' });
    expect(sourcesDb.insert).not.toHaveBeenCalled();
  });

  it('is not part of the source representation', async () => {
    seed();
    goLive();
    await getStreams();
    const res = await app.inject({ method: 'GET', url: '/api/v1/sources/src-1', headers: AUTH });
    expect(res.statusCode).toBe(200);
    expect(res.json().lastAudioStreams).toBeUndefined();
  });

  it('a PATCH of the address removes the saved list', async () => {
    seed();
    goLive();
    await getStreams();
    expect((await patch({ address: 'srt://host:9000?passphrase=newsecretpass1' })).statusCode).toBe(200);
    expect(sourcesStore.get('src-1')!.lastAudioStreams).toBeUndefined();
    stop();
    expect(await getStreams()).toEqual({ selectedIndex: 0, discovery: 'unavailable', reason: 'no-live-flow', streams: null });
  });

  it('a PATCH of the streamType removes the saved list', async () => {
    seed();
    goLive();
    await getStreams();
    expect((await patch({ streamType: 'efp' })).statusCode).toBe(200);
    expect(sourcesStore.get('src-1')!.lastAudioStreams).toBeUndefined();
  });

  it('a rename, or re-sending the same address, keeps the saved list', async () => {
    seed();
    goLive();
    await getStreams();
    expect((await patch({ name: 'renamed' })).statusCode).toBe(200);
    expect((await patch({ address: 'srt://host:9000' })).statusCode).toBe(200);
    expect(sourcesStore.get('src-1')!.lastAudioStreams!.streams).toEqual(EIGHT_STREAMS);
  });
});
