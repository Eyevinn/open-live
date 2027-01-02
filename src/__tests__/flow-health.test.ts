/**
 * Flow health (issue #697): an `active` production whose Strom flow stops on
 * its own is ended with `endedReason: 'flow-error'` and the last PipelineError
 * text, the reason is broadcast on PRODUCTION_DEACTIVATED, and our own stops
 * never read as a flow error. Startup reconcile does not revive a stopped
 * flow, and re-activation clears the markers. CouchDB, Strom and the Strom
 * event socket are faked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { WebSocket } from '@fastify/websocket';
import type { ProductionDoc } from '../db/types.js';

const productions = new Map<string, ProductionDoc>();
let rev = 1;
const inserts: ProductionDoc[] = [];

vi.mock('../db/index.js', () => ({
  getDb: () => ({
    get: vi.fn(async (id: string) => {
      const doc = productions.get(id);
      if (!doc) throw Object.assign(new Error('missing'), { statusCode: 404 });
      return structuredClone(doc);
    }),
    insert: vi.fn(async (doc: ProductionDoc) => {
      const stored = JSON.parse(JSON.stringify({ ...doc, _rev: `${++rev}-x` })) as ProductionDoc;
      productions.set(doc._id, stored);
      inserts.push(stored);
      return { ok: true, id: doc._id, rev: stored._rev };
    }),
    find: vi.fn(async () => ({ docs: [...productions.values()].map((d) => structuredClone(d)) })),
    findTrusted: vi.fn(async () => ({ docs: [] })),
  }),
  getOutputsDb: () => ({ get: vi.fn(), find: vi.fn(async () => ({ docs: [] })), insert: vi.fn(), destroy: vi.fn() }),
  getSourcesDb: () => ({ get: vi.fn(async () => { throw Object.assign(new Error('missing'), { statusCode: 404 }); }) }),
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
  activateStromFlow: (...args: unknown[]) => mockActivateStromFlow(...args),
  deactivateStromFlow: (...args: unknown[]) => mockDeactivateStromFlow(...args),
}));

/** Flow id → whether Strom reports it running. Absent: 404. */
const stromFlows = new Map<string, boolean>();
/** Flow id → the block ids Strom lists for it. */
const stromBlocks = new Map<string, string[]>();
const mockFlowsStop = vi.fn();
vi.mock('../lib/strom.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/strom.js')>();
  const flows = {
    get: vi.fn(async (id: string) => {
      if (!stromFlows.has(id)) throw new actual.StromClientError(404, 'not found');
      const blocks = (stromBlocks.get(id) ?? []).map((bid) => ({ id: bid, block_definition_id: 'x', properties: {}, position: { x: 0, y: 0 } }));
      return { flow: { id, name: id, running: stromFlows.get(id), blocks } };
    }),
    list: vi.fn(async () => ({ flows: [...stromFlows].map(([id, running]) => ({ id, name: id, running })) })),
    stop: (...args: unknown[]) => mockFlowsStop(...args),
    start: vi.fn(),
    delete: vi.fn(),
  };
  class MockStromClient {
    flows = flows;
    media = { list: vi.fn(async () => ({ entries: [] })) };
    recorder = { splitNow: vi.fn() };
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
  onTrackedFlowChange,
  untrackProductionFlow,
  trackProductionFlow,
  trackedProductionFlow,
  pollOnce,
  __resetFlowHealthForTests,
  MAX_ERROR_LENGTH,
  INPUT_ERROR_WINDOW_MS,
  POLL_GRACE_MS,
  POLL_RECHECK_MS,
} from '../services/flow-health.js';
import { GENERIC_FLOW_ERROR } from '../routes/productions.js';
import {
  setRecorderSocketFactory,
  resetRecorderEvents,
  type RecorderSocketHandlers,
} from '../services/strom-recorder-events.js';
import type { FlowEvent } from '../lib/strom.js';

const PROD = 'prod-1';
const FLOW = 'flow-1';

const silentLog = {
  debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => silentLog,
} as unknown as import('fastify').FastifyBaseLogger;

/** Minimal fake WebSocket that records everything sent to it. */
class FakeWs {
  readonly OPEN = 1;
  readyState = 1;
  sent: string[] = [];
  send(payload: string): void { this.sent.push(payload); }
  messages(): Array<Record<string, unknown>> { return this.sent.map((s) => JSON.parse(s)); }
}

function production(over: Partial<ProductionDoc> = {}): ProductionDoc {
  return {
    _id: PROD,
    _rev: '1-x',
    type: 'production',
    name: 'Show',
    status: 'active',
    stromFlowId: FLOW,
    sources: [],
    outputAssignments: [{ outputId: 'out-1' }],
    tally: { pgm: null, pvw: null },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  } as unknown as ProductionDoc;
}

let socket: RecorderSocketHandlers | undefined;
let ws: FakeWs;

function emit(event: FlowEvent): void {
  socket!.onEvent(event);
}

function messages(type: string): Array<Record<string, unknown>> {
  return ws.messages().filter((m) => m['type'] === type);
}

beforeEach(() => {
  productions.clear();
  inserts.length = 0;
  stromFlows.clear();
  stromBlocks.clear();
  mockFlowsStop.mockReset().mockResolvedValue({});
  mockDeactivateStromFlow.mockReset().mockResolvedValue(undefined);
  mockActivateStromFlow.mockReset();
  socket = undefined;
  setRecorderSocketFactory(async (h) => {
    socket = h;
    queueMicrotask(() => h.onOpen());
    return () => {};
  });
  ws = new FakeWs();
  subscribe(PROD, ws as unknown as WebSocket);
});

afterEach(() => {
  vi.useRealTimers();
  unsubscribe(PROD, ws as unknown as WebSocket);
  __resetFlowHealthForTests();
  resetRecorderEvents();
  setRecorderSocketFactory(undefined);
});

/** Track the active production and wait for the shared socket to open. */
async function watchActive(over: Partial<ProductionDoc> = {}): Promise<void> {
  productions.set(PROD, production(over));
  stromFlows.set(FLOW, true);
  trackProductionFlow(PROD, FLOW);
  await vi.waitFor(() => expect(socket).toBeDefined());
  // Let the connect-time catch-up poll finish while the flow still runs.
  await new Promise((r) => setTimeout(r, 10));
}

describe('flow-health: tracked-flow listeners (issue #440)', () => {
  it('are told when a flow is tracked, replaced and untracked', async () => {
    const changes: unknown[] = [];
    const off = onTrackedFlowChange((c) => changes.push(c));
    await watchActive();
    trackProductionFlow(PROD, FLOW); // same flow: no change
    trackProductionFlow(PROD, 'flow-next');
    untrackProductionFlow(PROD);
    untrackProductionFlow(PROD); // idempotent
    off();
    trackProductionFlow(PROD, FLOW);
    expect(changes).toEqual([
      { kind: 'tracked', productionId: PROD, flowId: FLOW },
      { kind: 'untracked', productionId: PROD, flowId: FLOW },
      { kind: 'tracked', productionId: PROD, flowId: 'flow-next' },
      { kind: 'untracked', productionId: PROD, flowId: 'flow-next' },
    ]);
  });
});

describe('flow-health: a flow that stops on its own ends the production', () => {
  it('FlowStopped ends it with flow-error and broadcasts the reason and the last PipelineError', async () => {
    await watchActive();
    emit({ type: 'PipelineError', data: { flow_id: FLOW, source: 'b-srt-0:srtsrc', error: 'Could not read from resource.' } });
    stromFlows.set(FLOW, false);
    emit({ type: 'FlowStopped', data: { flow_id: FLOW } });

    await vi.waitFor(() => expect(productions.get(PROD)?.status).toBe('ended'));
    const stored = productions.get(PROD)!;
    expect(stored.endedReason).toBe('flow-error');
    expect(stored.endedError).toBe('Could not read from resource.');
    expect(stored.stromFlowId).toBeUndefined();
    // The dead flow is torn down like on any deactivate.
    expect(mockDeactivateStromFlow).toHaveBeenCalledWith(FLOW, expect.anything());

    expect(messages('PRODUCTION_DEACTIVATED')).toEqual([
      expect.objectContaining({ endedReason: 'flow-error', error: 'Could not read from resource.' }),
    ]);
    await vi.waitFor(() => expect(messages('PRODUCTION_STATUS').at(-1)).toMatchObject({
      status: 'ended',
      outputs: [{ id: 'out-1', status: 'down' }],
    }));
    expect(trackedProductionFlow(PROD)).toBeUndefined();
  });

  it('FlowStateChanged to Null without a PipelineError ends it with the generic reason', async () => {
    await watchActive();
    stromFlows.set(FLOW, false);
    emit({ type: 'FlowStateChanged', data: { flow_id: FLOW, state: 'Null' } });

    await vi.waitFor(() => expect(productions.get(PROD)?.status).toBe('ended'));
    expect(productions.get(PROD)).toMatchObject({ endedReason: 'flow-error', endedError: 'Media pipeline stopped unexpectedly' });
  });

  it('scrubs and truncates the PipelineError text', async () => {
    await watchActive();
    emit({ type: 'PipelineError', data: { flow_id: FLOW, source: null, error: 'x'.repeat(2000) } });
    stromFlows.set(FLOW, false);
    emit({ type: 'FlowStopped', data: { flow_id: FLOW } });

    await vi.waitFor(() => expect(productions.get(PROD)?.status).toBe('ended'));
    expect(productions.get(PROD)!.endedError!.length).toBeLessThanOrEqual(MAX_ERROR_LENGTH);
  });

  it('a clip-branch PipelineError alone does not end the production', async () => {
    await watchActive();
    emit({ type: 'PipelineError', data: { flow_id: FLOW, source: 'b-clip-0-abc:appsrc_video', error: 'not-negotiated' } });
    emit({ type: 'FlowStateChanged', data: { flow_id: FLOW, state: 'Playing' } });
    await new Promise((r) => setTimeout(r, 30));

    expect(productions.get(PROD)?.status).toBe('active');
    expect(inserts).toHaveLength(0);
    expect(messages('PRODUCTION_DEACTIVATED')).toHaveLength(0);
  });

  it('does not end it when Strom still reports the flow running', async () => {
    await watchActive();
    emit({ type: 'FlowStateChanged', data: { flow_id: FLOW, state: 'Paused' } });
    await new Promise((r) => setTimeout(r, 30));

    expect(productions.get(PROD)?.status).toBe('active');
    expect(trackedProductionFlow(PROD)).toBe(FLOW);
  });

  it('ignores a stop of a flow that is not the production\'s', async () => {
    await watchActive();
    stromFlows.set('other-flow', false);
    emit({ type: 'FlowStopped', data: { flow_id: 'other-flow' } });
    await new Promise((r) => setTimeout(r, 30));

    expect(productions.get(PROD)?.status).toBe('active');
  });

  it('the poll fallback catches a flow that reports running: false', async () => {
    await watchActive();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    await vi.advanceTimersByTimeAsync(POLL_GRACE_MS);
    emit({ type: 'PipelineError', data: { flow_id: FLOW, error: 'Internal data stream error.' } });
    stromFlows.set(FLOW, false);

    const poll = pollOnce();
    await vi.advanceTimersByTimeAsync(POLL_RECHECK_MS);
    await poll;

    await vi.waitFor(() => expect(productions.get(PROD)?.status).toBe('ended'));
    expect(productions.get(PROD)).toMatchObject({ endedReason: 'flow-error', endedError: 'Internal data stream error.' });
  });

  it('skips a production that is no longer active on that flow', async () => {
    await watchActive();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    await vi.advanceTimersByTimeAsync(POLL_GRACE_MS);
    productions.set(PROD, production({ status: 'ended', stromFlowId: undefined }));
    stromFlows.set(FLOW, false);

    const poll = pollOnce();
    await vi.advanceTimersByTimeAsync(POLL_RECHECK_MS);
    await poll;

    expect(inserts).toHaveLength(0);
    expect(trackedProductionFlow(PROD)).toBeUndefined();
  });
});

describe('flow-health: one poll snapshot right after activation is not a stop (issue #713)', () => {
  const fakeTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });

  it('running: false in the catch-up poll right after track does not end the production', async () => {
    fakeTimers();
    productions.set(PROD, production());
    // Strom lists the flow it just set PLAYING as not running for a moment.
    stromFlows.set(FLOW, false);
    trackProductionFlow(PROD, FLOW);
    await vi.waitFor(() => expect(socket).toBeDefined());
    await vi.advanceTimersByTimeAsync(100);
    await pollOnce();
    stromFlows.set(FLOW, true);
    await vi.advanceTimersByTimeAsync(POLL_RECHECK_MS * 4);

    expect(productions.get(PROD)?.status).toBe('active');
    expect(inserts).toHaveLength(0);
    expect(mockDeactivateStromFlow).not.toHaveBeenCalled();
    expect(trackedProductionFlow(PROD)).toBe(FLOW);
  });

  it('the poll leaves a newly tracked flow alone even when a re-read would agree it is stopped', async () => {
    await watchActive();
    fakeTimers();
    trackProductionFlow(PROD, FLOW);
    stromFlows.set(FLOW, false);

    const poll = pollOnce();
    await vi.advanceTimersByTimeAsync(POLL_RECHECK_MS);
    await poll;

    expect(productions.get(PROD)?.status).toBe('active');
    expect(inserts).toHaveLength(0);
    expect(mockDeactivateStromFlow).not.toHaveBeenCalled();
  });

  it('a running: false poll the re-check finds running again does not end the production', async () => {
    await watchActive();
    fakeTimers();
    await vi.advanceTimersByTimeAsync(POLL_GRACE_MS);
    stromFlows.set(FLOW, false);

    const poll = pollOnce();
    await vi.advanceTimersByTimeAsync(100);
    stromFlows.set(FLOW, true);
    await vi.advanceTimersByTimeAsync(POLL_RECHECK_MS);
    await poll;

    expect(productions.get(PROD)?.status).toBe('active');
    expect(inserts).toHaveLength(0);
    expect(mockDeactivateStromFlow).not.toHaveBeenCalled();
  });

  it('running: false that lasts through the re-check ends it with flow-error and the generic reason', async () => {
    await watchActive();
    fakeTimers();
    await vi.advanceTimersByTimeAsync(POLL_GRACE_MS);
    stromFlows.set(FLOW, false);

    const poll = pollOnce();
    await vi.advanceTimersByTimeAsync(POLL_RECHECK_MS - 100);
    // Not before the re-check.
    expect(productions.get(PROD)?.status).toBe('active');
    await vi.advanceTimersByTimeAsync(100);
    await poll;

    await vi.waitFor(() => expect(productions.get(PROD)?.status).toBe('ended'));
    expect(productions.get(PROD)).toMatchObject({ endedReason: 'flow-error', endedError: GENERIC_FLOW_ERROR });
    expect(mockDeactivateStromFlow).toHaveBeenCalledWith(FLOW, expect.anything());
  });

  it('a flow that stays stopped past the grace period is ended by the next poll', async () => {
    fakeTimers();
    productions.set(PROD, production());
    stromFlows.set(FLOW, false);
    trackProductionFlow(PROD, FLOW);
    await vi.waitFor(() => expect(socket).toBeDefined());
    await vi.advanceTimersByTimeAsync(100);
    expect(productions.get(PROD)?.status).toBe('active');

    await vi.advanceTimersByTimeAsync(POLL_GRACE_MS);
    const poll = pollOnce();
    await vi.advanceTimersByTimeAsync(POLL_RECHECK_MS);
    await poll;

    await vi.waitFor(() => expect(productions.get(PROD)?.status).toBe('ended'));
    expect(productions.get(PROD)).toMatchObject({ endedReason: 'flow-error', endedError: GENERIC_FLOW_ERROR });
  });
});

describe('flow-health: our own stops are never a flow error', () => {
  it('an explicit deactivate stays endedReason deactivated, even with FlowStopped arriving mid-stop', async () => {
    await watchActive();
    // Strom emits FlowStopped when open-live itself stops the flow.
    mockDeactivateStromFlow.mockImplementation(async () => {
      stromFlows.set(FLOW, false);
      emit({ type: 'FlowStopped', data: { flow_id: FLOW } });
      emit({ type: 'FlowStateChanged', data: { flow_id: FLOW, state: 'Null' } });
    });

    const app = await buildServer();
    const res = await app.inject({ method: 'POST', url: `/api/v1/productions/${PROD}/deactivate` });
    await pollOnce();

    expect(res.statusCode).toBe(200);
    expect(mockDeactivateStromFlow).toHaveBeenCalledTimes(1);
    expect(productions.get(PROD)).toMatchObject({ status: 'ended', endedReason: 'deactivated' });
    expect(productions.get(PROD)?.endedError).toBeUndefined();
    expect(inserts).toHaveLength(1);
    expect(messages('PRODUCTION_DEACTIVATED')).toEqual([expect.objectContaining({ endedReason: 'deactivated' })]);
    expect(messages('PRODUCTION_DEACTIVATED')[0]).not.toHaveProperty('error');
  });

  it('an idle auto-deactivate stays endedReason idle and says so on PRODUCTION_DEACTIVATED', async () => {
    await watchActive();
    mockDeactivateStromFlow.mockImplementation(async () => {
      stromFlows.set(FLOW, false);
      emit({ type: 'FlowStopped', data: { flow_id: FLOW } });
      emit({ type: 'FlowStateChanged', data: { flow_id: FLOW, state: 'Null' } });
    });

    await deactivateProduction(PROD, silentLog);
    await pollOnce();

    expect(mockDeactivateStromFlow).toHaveBeenCalledTimes(1);
    expect(productions.get(PROD)).toMatchObject({ status: 'ended', endedReason: 'idle' });
    expect(inserts).toHaveLength(1);
    expect(messages('PRODUCTION_DEACTIVATED')).toEqual([expect.objectContaining({ endedReason: 'idle' })]);
  });
});

describe('reconcile: a listed but stopped flow is not revived (issue #697)', () => {
  it('ends an active production whose flow is listed with running: false with flow-error', async () => {
    productions.set(PROD, production());
    stromFlows.set(FLOW, false);

    await reconcileProductionStatuses(silentLog);

    expect(productions.get(PROD)).toMatchObject({
      status: 'ended',
      endedReason: 'flow-error',
      endedError: 'Media pipeline stopped unexpectedly',
    });
    expect(productions.get(PROD)?.stromFlowId).toBeUndefined();
    expect(inserts.some((d) => d.status === 'active')).toBe(false);
    expect(mockDeactivateStromFlow).toHaveBeenCalledWith(FLOW, expect.anything());
  });

  it('does not restore an ended production to active when its flow is listed but not running', async () => {
    productions.set(PROD, production({ status: 'ended', stromFlowId: undefined, endedReason: 'deactivated' }));
    stromFlows.set(FLOW, false);
    // Found by its description tag only.
    const { StromClient } = await import('../lib/strom.js');
    const flows = new StromClient({ baseUrl: 'http://strom' }).flows as unknown as { list: ReturnType<typeof vi.fn> };
    flows.list.mockResolvedValueOnce({ flows: [{ id: FLOW, name: FLOW, running: false, properties: { description: `prod:${PROD}` } }] });

    await reconcileProductionStatuses(silentLog);

    expect(inserts).toHaveLength(0);
    expect(productions.get(PROD)?.status).toBe('ended');
  });

  it('restores and watches a production whose flow is running', async () => {
    productions.set(PROD, production());
    stromFlows.set(FLOW, true);

    await reconcileProductionStatuses(silentLog);

    expect(inserts).toHaveLength(0);
    expect(trackedProductionFlow(PROD)).toBe(FLOW);
  });
});

describe('re-activation clears the flow-error markers', () => {
  it('clears endedReason and endedError on the activating write', async () => {
    productions.set(PROD, production({
      status: 'ended',
      stromFlowId: undefined,
      endedReason: 'flow-error',
      endedError: 'Could not read from resource.',
    }));
    mockActivateStromFlow.mockRejectedValue(new Error('stop here'));

    const app = await buildServer();
    const res = await app.inject({ method: 'POST', url: `/api/v1/productions/${PROD}/activate` });

    expect(res.statusCode).toBeLessThan(300);
    const activating = inserts.find((d) => d.status === 'activating');
    expect(activating).toBeDefined();
    expect(activating!.endedReason).toBeUndefined();
    expect(activating!.endedError).toBeUndefined();
    expect(JSON.parse(res.body)).not.toHaveProperty('endedError');
  });

  it('GET /productions/:id returns endedReason and endedError', async () => {
    productions.set(PROD, production({
      status: 'ended',
      stromFlowId: undefined,
      endedReason: 'flow-error',
      endedError: 'Could not read from resource.',
    }));

    const app = await buildServer();
    const res = await app.inject({ method: 'GET', url: `/api/v1/productions/${PROD}` });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ endedReason: 'flow-error', endedError: 'Could not read from resource.' });
  });
});

describe('flow-health: PipelineErrors alone can end the production (issue #699)', () => {
  const MIXER = 'b-mixer-7f3a';
  const IN0 = 'b-input-0-1';
  const IN1 = 'b-input-1-1';
  const IN2 = 'b-input-2-1';

  /** An active production on a flow Strom keeps listing as running, with two SRT inputs and side branches. */
  async function watchRunningFlow(): Promise<void> {
    stromBlocks.set(FLOW, [MIXER, IN0, IN1, 'b-offset-0-1', 'b-clip-3-1', 'b-rec-aenc-pgm-1', 'b-tams-pgm-1', 'b-out-srt-1']);
    await watchActive({ mixerBlockId: MIXER } as Partial<ProductionDoc>);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  }

  function pipelineError(source: string, error: string): void {
    emit({ type: 'PipelineError', data: { flow_id: FLOW, source, error } });
  }

  it('AC1: a mixer error then srtsrc errors from every input end it with flow-error while the flow stays running', async () => {
    await watchRunningFlow();
    pipelineError(`${MIXER}:queue_post_dist`, 'Internal data stream error.');
    await vi.advanceTimersByTimeAsync(100);
    pipelineError(`${IN0}:srtsrc`, 'Could not read from resource.');
    pipelineError(`${IN1}:srtsrc`, 'Could not read from resource.');

    await vi.advanceTimersByTimeAsync(10_000);

    expect(stromFlows.get(FLOW)).toBe(true);
    const stored = productions.get(PROD)!;
    expect(stored).toMatchObject({ status: 'ended', endedReason: 'flow-error', endedError: 'Internal data stream error.' });
    expect(stored.stromFlowId).toBeUndefined();
    expect(mockDeactivateStromFlow).toHaveBeenCalledWith(FLOW, expect.anything());
    expect(messages('PRODUCTION_DEACTIVATED')).toEqual([
      expect.objectContaining({ endedReason: 'flow-error', error: 'Internal data stream error.' }),
    ]);
    expect(inserts.filter((d) => d.status === 'ended')).toHaveLength(1);
    expect(trackedProductionFlow(PROD)).toBeUndefined();
  });

  it('a mixer error alone ends it after the debounce, not before', async () => {
    await watchRunningFlow();
    pipelineError(`${MIXER}:queue_post_dist`, 'Internal data stream error.');

    await vi.advanceTimersByTimeAsync(1000);
    expect(productions.get(PROD)?.status).toBe('active');

    await vi.advanceTimersByTimeAsync(9000);
    expect(productions.get(PROD)).toMatchObject({ status: 'ended', endedReason: 'flow-error', endedError: 'Internal data stream error.' });
  });

  it('every live input erroring within the window ends it, with the first input error as the reason', async () => {
    await watchRunningFlow();
    pipelineError(`${IN0}:srtsrc`, 'Could not read from resource (input 0).');
    await vi.advanceTimersByTimeAsync(INPUT_ERROR_WINDOW_MS / 2);
    pipelineError(`${IN1}:srtsrc`, 'Could not read from resource (input 1).');

    await vi.advanceTimersByTimeAsync(10_000);
    expect(productions.get(PROD)).toMatchObject({
      status: 'ended',
      endedReason: 'flow-error',
      endedError: 'Could not read from resource (input 0).',
    });
  });

  it('AC2: an error from a single input, a clip, a recorder, a TAMS block or an output does not end it', async () => {
    await watchRunningFlow();
    pipelineError(`${IN0}:srtsrc`, 'Could not read from resource.');
    pipelineError('b-clip-3-1:appsrc_video', 'not-negotiated');
    pipelineError('b-rec-aenc-pgm-1:avenc_aac', 'Internal data stream error.');
    pipelineError('b-tams-pgm-1:sink', 'Upload failed.');
    pipelineError('b-out-srt-1:srtsink', 'Could not write to resource.');

    await vi.advanceTimersByTimeAsync(15_000);
    expect(productions.get(PROD)?.status).toBe('active');
    expect(inserts).toHaveLength(0);
    expect(messages('PRODUCTION_DEACTIVATED')).toHaveLength(0);
    expect(trackedProductionFlow(PROD)).toBe(FLOW);
  });

  it('AC2: one srtsrc error on a single-input flow does not end it', async () => {
    stromBlocks.set(FLOW, [MIXER, IN0, 'b-offset-0-1', 'b-clip-3-1']);
    await watchActive({ mixerBlockId: MIXER } as Partial<ProductionDoc>);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    pipelineError(`${IN0}:srtsrc`, 'Could not read from resource.');

    await vi.advanceTimersByTimeAsync(10_000);
    expect(productions.get(PROD)?.status).toBe('active');
    expect(inserts).toHaveLength(0);
    expect(messages('PRODUCTION_DEACTIVATED')).toHaveLength(0);
    expect(trackedProductionFlow(PROD)).toBe(FLOW);
  });

  it('input errors spread wider than the window do not end it', async () => {
    await watchRunningFlow();
    pipelineError(`${IN0}:srtsrc`, 'Could not read from resource.');
    await vi.advanceTimersByTimeAsync(INPUT_ERROR_WINDOW_MS + 500);
    pipelineError(`${IN1}:srtsrc`, 'Could not read from resource.');

    await vi.advanceTimersByTimeAsync(10_000);
    expect(productions.get(PROD)?.status).toBe('active');
  });

  it('errors from only some of three inputs do not end it', async () => {
    stromBlocks.set(FLOW, [MIXER, IN0, IN1, IN2]);
    await watchActive({ mixerBlockId: MIXER } as Partial<ProductionDoc>);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    pipelineError(`${IN0}:srtsrc`, 'Could not read from resource.');
    pipelineError(`${IN2}:srtsrc`, 'Could not read from resource.');

    await vi.advanceTimersByTimeAsync(10_000);
    expect(productions.get(PROD)?.status).toBe('active');
  });

  it('an idle auto-deactivate during the debounce stays endedReason idle', async () => {
    await watchRunningFlow();
    pipelineError(`${MIXER}:queue_post_dist`, 'Internal data stream error.');
    await vi.advanceTimersByTimeAsync(100);

    await deactivateProduction(PROD, silentLog);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(productions.get(PROD)).toMatchObject({ status: 'ended', endedReason: 'idle' });
    expect(inserts).toHaveLength(1);
    expect(messages('PRODUCTION_DEACTIVATED')).toEqual([expect.objectContaining({ endedReason: 'idle' })]);
  });

  it('re-tracking the production on a new flow drops the pending end and the old errors', async () => {
    await watchRunningFlow();
    pipelineError(`${MIXER}:queue_post_dist`, 'Internal data stream error.');
    await vi.advanceTimersByTimeAsync(100);

    productions.set(PROD, production({ stromFlowId: 'flow-2', mixerBlockId: MIXER } as Partial<ProductionDoc>));
    stromFlows.set('flow-2', true);
    trackProductionFlow(PROD, 'flow-2');
    await vi.advanceTimersByTimeAsync(10_000);

    expect(productions.get(PROD)?.status).toBe('active');
    expect(trackedProductionFlow(PROD)).toBe('flow-2');
  });
});

describe('flow-health: a flow Strom no longer has ends the production as flow-lost', () => {
  /** Poll with the flow past its grace period, running the re-check delays. */
  async function pollPastGrace(): Promise<void> {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(Date.now() + POLL_GRACE_MS + 1);
    const polled = pollOnce();
    await vi.advanceTimersByTimeAsync(2 * POLL_RECHECK_MS);
    await polled;
    vi.useRealTimers();
  }

  async function flowsMock() {
    const { StromClient } = await import('../lib/strom.js');
    return new StromClient({ baseUrl: 'http://strom' }).flows as unknown as {
      list: ReturnType<typeof vi.fn>; get: ReturnType<typeof vi.fn>;
    };
  }

  function expectFlowLost(): void {
    const doc = productions.get(PROD)!;
    expect(doc.status).toBe('ended');
    expect(doc.endedReason).toBe('flow-lost');
    expect(doc.endedError).toBeUndefined();
    expect(doc.stromFlowId).toBeUndefined();
    expect(messages('PRODUCTION_DEACTIVATED')).toEqual([expect.objectContaining({ endedReason: 'flow-lost' })]);
    expect(messages('PRODUCTION_DEACTIVATED')[0]).not.toHaveProperty('error');
    expect(trackedProductionFlow(PROD)).toBeUndefined();
  }

  function expectUntouched(): void {
    expect(productions.get(PROD)!.status).toBe('active');
    expect(inserts).toEqual([]);
    expect(messages('PRODUCTION_DEACTIVATED')).toEqual([]);
    expect(trackedProductionFlow(PROD)).toBe(FLOW);
  }

  it('the poll ends it when the flow is gone from the list and the re-read answers 404', async () => {
    await watchActive();
    stromFlows.delete(FLOW);
    await pollPastGrace();
    await vi.waitFor(() => expectFlowLost());
    expect(messages('PRODUCTION_STATUS').length).toBeGreaterThan(0);
  });

  it('a non-fatal PipelineError seen earlier does not turn it into a flow error', async () => {
    await watchActive();
    emit({ type: 'PipelineError', data: { flow_id: FLOW, source: 'b-clip-0-abc:appsrc_video', error: 'not-negotiated' } });
    stromFlows.delete(FLOW);
    await pollPastGrace();
    await vi.waitFor(() => expectFlowLost());
  });

  it('a stop event whose reads answer 404 ends it, only after the second read', async () => {
    await watchActive();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    stromFlows.delete(FLOW);
    emit({ type: 'FlowStopped', data: { flow_id: FLOW } });
    await vi.advanceTimersByTimeAsync(POLL_RECHECK_MS - 100);
    expectUntouched();
    await vi.advanceTimersByTimeAsync(200);
    vi.useRealTimers();
    await vi.waitFor(() => expectFlowLost());
  });

  it('a flow missing once that is back on the re-read is left alone', async () => {
    await watchActive();
    const flows = await flowsMock();
    flows.list.mockResolvedValueOnce({ flows: [] });
    flows.get.mockClear();
    await pollPastGrace();
    expect(flows.get).toHaveBeenCalled();
    expectUntouched();
  });

  it('one 404 followed by a running flow is left alone', async () => {
    await watchActive();
    const { StromClientError } = await import('../lib/strom.js');
    const flows = await flowsMock();
    flows.list.mockResolvedValueOnce({ flows: [] });
    flows.get.mockRejectedValueOnce(new StromClientError(404, 'not found'));
    await pollPastGrace();
    expectUntouched();
  });

  it('an unreachable Strom ends nothing', async () => {
    await watchActive();
    const flows = await flowsMock();
    stromFlows.delete(FLOW);
    flows.list.mockRejectedValueOnce(new TypeError('fetch failed'));
    flows.get.mockClear();
    await pollPastGrace();
    expect(flows.get).not.toHaveBeenCalled();
    expectUntouched();
  });

  it.each([
    ['a network error', async () => new TypeError('fetch failed')],
    ['a 503', async () => new (await import('../lib/strom.js')).StromClientError(503, 'unavailable')],
  ])('a re-read failing with %s ends nothing, and a later poll still ends it', async (_name, makeError) => {
    await watchActive();
    const flows = await flowsMock();
    stromFlows.delete(FLOW);
    flows.get.mockRejectedValueOnce(await makeError());
    await pollPastGrace();
    expectUntouched();
    await pollPastGrace();
    await vi.waitFor(() => expectFlowLost());
  });

  it('a flow tracked less than the grace period ago is not judged', async () => {
    await watchActive();
    const flows = await flowsMock();
    stromFlows.delete(FLOW);
    flows.get.mockClear();
    await pollOnce();
    expect(flows.get).not.toHaveBeenCalled();
    expectUntouched();
  });

  const stops = {
    deactivated: async () => {
      const app = await buildServer();
      await app.inject({ method: 'POST', url: `/api/v1/productions/${PROD}/deactivate` });
      await app.close();
    },
    idle: () => deactivateProduction(PROD, silentLog),
  };

  // The re-check delays run in real time: the stop lands while the check is waiting in one.
  it.each([
    ['deactivated', 'before the first read', 100, 0],
    ['idle', 'before the first read', 100, 0],
    ['deactivated', 'between the two 404s', POLL_RECHECK_MS + 200, 1],
    ['idle', 'between the two 404s', POLL_RECHECK_MS + 200, 1],
  ] as const)('a %s stop %s keeps its own reason', async (reason, _when, waitMs, readsBefore) => {
    await watchActive();
    const flows = await flowsMock();
    stromFlows.delete(FLOW);
    flows.get.mockClear();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + POLL_GRACE_MS + 1);
    let settled = false;
    const polled = pollOnce().then(() => { settled = true; });
    await new Promise((r) => setTimeout(r, waitMs));
    vi.useRealTimers();
    expect(settled).toBe(false);
    expect(flows.get).toHaveBeenCalledTimes(readsBefore);
    await stops[reason]();
    await polled;
    expect(productions.get(PROD)!.endedReason).toBe(reason);
    expect(messages('PRODUCTION_DEACTIVATED').map((m) => m['endedReason'])).toEqual([reason]);
  });

  it('a stop that fails is retried by a later poll and still ends as flow-lost', async () => {
    await watchActive();
    stromFlows.delete(FLOW);
    // getDb() builds a fresh fake per call: fail the teardown's write through the shared map.
    const set = vi.spyOn(productions, 'set').mockImplementationOnce(() => { throw new Error('db down'); });
    await pollPastGrace();
    set.mockRestore();
    expect(productions.get(PROD)!.status).toBe('active');
    expect(trackedProductionFlow(PROD)).toBe(FLOW);
    await pollPastGrace();
    await vi.waitFor(() => expect(productions.get(PROD)!.endedReason).toBe('flow-lost'));
  });
});
