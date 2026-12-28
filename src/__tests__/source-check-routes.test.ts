/**
 * Route tests for POST /api/v1/sources/:id/check and the `lastCheck` field
 * (issue #738, spec docs/specs/source-check.md §2.1, §3). CouchDB and Strom
 * are mocked; the check itself is covered in source-check.test.ts.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { SourceDoc } from '../db/types.js';

const strom = vi.hoisted(() => ({
  create: vi.fn(),
  start: vi.fn(),
  padCaps: vi.fn(),
  srtStats: vi.fn(),
  delete: vi.fn(),
  list: vi.fn(),
}));

const TEST_KEY = 'test-secret-key';
process.env['API_KEY'] = TEST_KEY;

const sourcesStore = new Map<string, SourceDoc>();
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
  destroy: vi.fn(),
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
  getGatewaysDb: () => ({ get: vi.fn(), insert: vi.fn(), find: vi.fn(), destroy: vi.fn() }),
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
    system = { version: vi.fn(), iceServers: vi.fn(), capabilities: vi.fn() };
    flows = { get: vi.fn(), stop: vi.fn(), ...strom };
  }
  return { ...actual, StromClient: MockStromClient };
});

vi.mock('../lib/strom-token.js', () => ({
  getStromToken: vi.fn().mockResolvedValue('test-token'),
}));

vi.mock('../services/strom-capabilities.js', () => ({
  getStromCapabilities: vi.fn(async () => ({ state: 'ok', inboundReachable: true, ports: null, srt: { modes: { listener: true, caller: true, rendezvous: true }, relays: [] }, error: null })),
  srtCapabilitiesFor: vi.fn(async () => undefined),
}));

vi.mock('../services/port-reservation.js', () => ({
  getPortReservation: () => ({ status: 'unsupported' }),
  deriveOwnerId: () => 'owner-test',
}));

const AUTH = { authorization: `Bearer ${TEST_KEY}` };
const decodebin = (pads: Array<[string, string]>) => ({
  'b-check-input:decodebin': pads.map(([pad, caps]) => ({ pad, direction: 'src', caps })),
});
const FEED = decodebin([
  ['src_0', 'video/x-raw, width=(int)1920, height=(int)1080, framerate=(fraction)50/1'],
  ['src_1', 'audio/x-raw, channels=(int)2'],
  ['src_2', 'audio/x-raw, channels=(int)1'],
]);

let app: FastifyInstance;

beforeAll(async () => {
  const { buildServer } = await import('../server.js');
  app = await buildServer();
});

beforeEach(() => {
  sourcesStore.clear();
  sourcesDb.insert.mockClear();
  prodDb.findTrusted.mockReset();
  prodDb.findTrusted.mockResolvedValue({ docs: [] });
  for (const fn of Object.values(strom)) fn.mockReset();
  strom.create.mockResolvedValue({});
  strom.start.mockResolvedValue({});
  strom.padCaps.mockResolvedValue(FEED);
  strom.srtStats.mockResolvedValue({ stats: { connections: {} } });
  strom.delete.mockResolvedValue(undefined);
  strom.list.mockResolvedValue({ flows: [] });
});

function seed(overrides: Partial<SourceDoc> = {}): void {
  sourcesStore.set('src-1', {
    _id: 'src-1', _rev: '1-a', type: 'source', name: 'cam1',
    address: 'srt://cam.example.com:9000', streamType: 'srt', status: 'inactive',
    createdAt: 'x', updatedAt: 'x',
    ...overrides,
  });
}

describe('POST /api/v1/sources/:id/check', () => {
  it('404 for a source that is not saved', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/sources/src-nope/check', headers: AUTH });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'Source not found', statusCode: 404 });
  });

  it('requires the API key', async () => {
    seed();
    const res = await app.inject({ method: 'POST', url: '/api/v1/sources/src-1/check' });
    expect(res.statusCode).toBe(401);
  });

  it('answers unsupported-type for a WHIP source and saves nothing', async () => {
    seed({ streamType: 'whip', address: '' });
    const res = await app.inject({ method: 'POST', url: '/api/v1/sources/src-1/check', headers: AUTH, payload: {} });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ sourceId: 'src-1', result: 'unsupported-type', streamType: 'whip' });
    expect(typeof res.json().durationMs).toBe('number');
    expect(strom.create).not.toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 20));
    expect(sourcesDb.insert).not.toHaveBeenCalled();
  });

  it('answers sending for a camera that sends, ignores body fields, and saves lastCheck and the audio list after the reply', async () => {
    seed();
    const res = await app.inject({ method: 'POST', url: '/api/v1/sources/src-1/check', headers: AUTH, payload: { address: 'srt://evil.example.com:1' } });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({
      sourceId: 'src-1', result: 'sending', mode: 'caller', cleanup: 'done',
      video: { width: 1920, height: 1080, framerate: '50/1', interlaced: false },
      audioStreams: [{ index: 0, channels: 2 }, { index: 1, channels: 1 }],
    });
    expect(Date.parse(body.checkedAt)).not.toBeNaN();
    expect(strom.create.mock.calls[0]![0].blocks[0].properties.srt_uri).toBe('srt://cam.example.com:9000');
    await vi.waitFor(() => {
      expect(sourcesStore.get('src-1')!.lastCheck).toMatchObject({ result: 'sending', video: { width: 1920 } });
      expect(sourcesStore.get('src-1')!.lastAudioStreams?.streams).toEqual([{ index: 0, channels: 2 }, { index: 1, channels: 1 }]);
    });

    // Exposed read-only on GET.
    const get = await app.inject({ method: 'GET', url: '/api/v1/sources/src-1', headers: AUTH });
    expect(get.json().lastCheck).toMatchObject({ result: 'sending' });
    expect(get.json()).not.toHaveProperty('lastAudioStreams');
  });

  it('answers busy / live for a source in an active production without creating a flow', async () => {
    seed();
    prodDb.findTrusted.mockResolvedValue({ docs: [{ _id: 'prod-live', sources: [{ sourceId: 'src-1', mixerInput: 'video_in_0' }] }] });
    const res = await app.inject({ method: 'POST', url: '/api/v1/sources/src-1/check', headers: AUTH });
    expect(res.json()).toMatchObject({ result: 'busy', reason: 'live', productionId: 'prod-live' });
    expect(strom.create).not.toHaveBeenCalled();
    const selector = (prodDb.findTrusted.mock.calls[0] as unknown as [{ selector: unknown; limit: number }])[0];
    expect(selector).toMatchObject({ selector: { type: 'production', status: { $in: ['active', 'activating'] } } });
    expect(selector.limit).toBeGreaterThan(25);
  });
});

describe('lastCheck clearing', () => {
  const check = { result: 'unreachable' as const, reason: 'no-connection' as const, checkedAt: '2027-01-01T00:00:00.000Z' };

  it('a PATCH of the address or stream type removes it; a rename keeps it', async () => {
    seed({ lastCheck: check });
    await app.inject({ method: 'PATCH', url: '/api/v1/sources/src-1', headers: AUTH, payload: { name: 'renamed' } });
    expect(sourcesStore.get('src-1')!.lastCheck).toEqual(check);
    await app.inject({ method: 'PATCH', url: '/api/v1/sources/src-1', headers: AUTH, payload: { address: 'srt://cam2.example.com:9000' } });
    expect(sourcesStore.get('src-1')!.lastCheck).toBeUndefined();

    seed({ lastCheck: check });
    await app.inject({ method: 'PATCH', url: '/api/v1/sources/src-1', headers: AUTH, payload: { streamType: 'efp' } });
    expect(sourcesStore.get('src-1')!.lastCheck).toBeUndefined();
  });

  it('an available live read removes it, even when the saved stream list is unchanged', async () => {
    seed({ lastCheck: check, lastAudioStreams: { streams: [{ index: 0, channels: 2 }], readAt: 't' } });
    prodDb.findTrusted.mockResolvedValue({ docs: [{ _id: 'prod-abcdef12', sources: [{ sourceId: 'src-1', mixerInput: 'video_in_0' }], stromFlowId: 'flow-1' }] });
    strom.padCaps.mockResolvedValue({ 'b-input-0-abcdef12:decodebin': [{ pad: 'src_0', direction: 'src', caps: 'audio/x-raw, channels=(int)2' }] });
    const res = await app.inject({ method: 'GET', url: '/api/v1/sources/src-1/audio-streams', headers: AUTH });
    expect(res.json()).toMatchObject({ discovery: 'available' });
    expect(sourcesStore.get('src-1')!.lastCheck).toBeUndefined();
    expect(sourcesStore.get('src-1')!.lastAudioStreams).toEqual({ streams: [{ index: 0, channels: 2 }], readAt: 't' });
  });

  it('an unavailable read keeps it', async () => {
    seed({ lastCheck: check });
    await app.inject({ method: 'GET', url: '/api/v1/sources/src-1/audio-streams', headers: AUTH });
    expect(sourcesStore.get('src-1')!.lastCheck).toEqual(check);
  });
});

describe('rate limit', () => {
  it('allows 20 checks a minute per client, then 429', async () => {
    seed({ streamType: 'whip', address: '' });
    const codes: number[] = [];
    for (let i = 0; i < 21; i++) {
      codes.push((await app.inject({ method: 'POST', url: '/api/v1/sources/src-1/check', headers: AUTH, remoteAddress: '10.9.9.9' })).statusCode);
    }
    expect(codes.slice(0, 20).every((c) => c === 200)).toBe(true);
    expect(codes[20]).toBe(429);
  });
});
