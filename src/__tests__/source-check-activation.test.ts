/**
 * Activation and the source check (issue #738, spec source-check.md §2.6 rule
 * 4, §3 rule 2): activation cancels a running check of its sources and waits
 * for the check flow's delete before it builds its own flow, and clears
 * `lastCheck` on its sources once the production is active.
 * CouchDB, Strom and the flow generator are mocked.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SourceDoc } from '../db/types.js';

const prod = vi.hoisted(() => ({ get: vi.fn(), insert: vi.fn(), find: vi.fn(), findTrusted: vi.fn() }));
const sourcesStore = vi.hoisted(() => new Map<string, unknown>());
const mockActivateStromFlow = vi.hoisted(() => vi.fn());
const mockFlowsGet = vi.hoisted(() => vi.fn());

vi.mock('../db/index.js', () => ({
  getDb: () => prod,
  getSourcesDb: () => ({
    get: vi.fn(async (id: string) => {
      const d = sourcesStore.get(id);
      if (!d) throw Object.assign(new Error('not_found'), { statusCode: 404 });
      return d;
    }),
    insert: vi.fn(async (d: { _id: string }) => { sourcesStore.set(d._id, d); return { ok: true }; }),
  }),
  getOutputsDb: () => ({ get: vi.fn() }),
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
  reinitConnectedControllers: vi.fn(),
}));

vi.mock('../lib/flow-generator.js', () => ({
  activateStromFlow: (...args: unknown[]) => mockActivateStromFlow(...args),
  deactivateStromFlow: vi.fn(),
}));

vi.mock('../lib/strom.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/strom.js')>();
  class MockStromClient {
    system = { version: vi.fn(), iceServers: vi.fn() };
    flows = { get: mockFlowsGet, start: vi.fn(), stop: vi.fn(), delete: vi.fn() };
    mixer = { multiviewEndpoint: vi.fn().mockResolvedValue({}) };
  }
  return { ...actual, StromClient: MockStromClient };
});

vi.mock('../lib/strom-token.js', () => ({ getStromToken: vi.fn().mockResolvedValue('t') }));

import { buildServer } from '../server.js';
import { sourceChecks, type SourceCheckDeps, type SourceCheckStrom } from '../services/source-check.js';

const SOURCE: SourceDoc = {
  _id: 'src-1', _rev: '1-a', type: 'source', name: 'cam1', address: 'srt://cam.example.com:9000',
  streamType: 'srt', status: 'inactive', createdAt: 'x', updatedAt: 'x',
};

function productionDoc(status: string) {
  return {
    _id: 'prod-test-1', _rev: '1-abc', type: 'production', name: 'P', status,
    sources: [{ sourceId: 'src-1', mixerInput: 'video_in_0' }],
    pipeline: { stromConfig: null, status: 'stopped' }, graphics: [], macros: [], tally: { pgm: null, pvw: null },
    createdAt: 'x', updatedAt: 'x',
  };
}

function activationResult() {
  return {
    flowId: 'flow-prod', mixerBlockId: null, audioMixerBlockId: null, loudnessMainBlockId: null, warnings: [],
    sourceOffsetBlockIds: {}, sourceAudioOffsetBlockIds: {}, clipPlayerBlockIds: {}, returnBuses: [],
    returnWhepEntries: [], previewWhepEntries: [], whepOutputEntries: [], mixerInputMap: {},
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  sourcesStore.clear();
  prod.find.mockResolvedValue({ docs: [] });
  prod.findTrusted.mockResolvedValue({ docs: [] });
  prod.insert.mockResolvedValue({ ok: true, rev: '2-x' });
  mockActivateStromFlow.mockResolvedValue(activationResult());
  mockFlowsGet.mockResolvedValue({ flow: { id: 'flow-prod', running: true, blocks: [] } });
});

describe('activation and a running source check', () => {
  it('cancels the check (busy / production-starting) and builds its flow only after the check flow is deleted', async () => {
    sourcesStore.set('src-1', SOURCE);
    prod.get.mockResolvedValue(productionDoc('inactive'));
    const checkFlows = {
      create: vi.fn(async () => ({})),
      start: vi.fn(async () => ({})),
      padCaps: vi.fn(async () => ({})),
      srtStats: vi.fn(async () => ({})),
      delete: vi.fn(async () => { await new Promise((r) => setTimeout(r, 50)); }),
      list: vi.fn(async () => ({ flows: [] })),
    };
    const deps: SourceCheckDeps = {
      strom: async () => ({ flows: checkFlows }) as SourceCheckStrom,
      getSource: async () => SOURCE,
      findLiveProductions: async () => [],
      getSources: async () => [],
      capabilities: async () => ({ state: 'ok', srt: { relays: [] } }),
      ownerId: 'owner', stromUrl: 'http://strom.example.com', windowMs: 8000, maxConcurrent: 2,
      log: { warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as never,
    };
    const running = sourceChecks.check('src-1', deps);
    await vi.waitFor(() => expect(checkFlows.padCaps).toHaveBeenCalled());

    const app = await buildServer();
    const res = await app.inject({ method: 'POST', url: '/api/v1/productions/prod-test-1/activate' });
    expect(res.statusCode).toBe(200);

    const result = await running;
    expect(result).toMatchObject({ status: 200, body: { result: 'busy', reason: 'production-starting', productionId: 'prod-test-1' } });
    await vi.waitFor(() => expect(mockActivateStromFlow).toHaveBeenCalled());
    expect(checkFlows.delete.mock.invocationCallOrder[0]!).toBeLessThan(mockActivateStromFlow.mock.invocationCallOrder[0]!);
    expect(sourceChecks.size).toBe(0);
    await app.close();
  });

  it('clears lastCheck on the production\'s sources once it is active', async () => {
    sourcesStore.set('src-1', { ...SOURCE, lastCheck: { result: 'unreachable', reason: 'no-connection', checkedAt: 't' } });
    prod.get.mockResolvedValue(productionDoc('inactive'));
    const app = await buildServer();
    await app.inject({ method: 'POST', url: '/api/v1/productions/prod-test-1/activate' });
    await vi.waitFor(() => {
      expect((sourcesStore.get('src-1') as SourceDoc).lastCheck).toBeUndefined();
    }, { timeout: 5000 });
    expect(prod.insert.mock.calls.some((c) => (c[0] as { status?: string }).status === 'active')).toBe(true);
    await app.close();
  });
});
