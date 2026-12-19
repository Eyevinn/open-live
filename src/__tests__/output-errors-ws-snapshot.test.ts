/**
 * Output errors in the controller WS connect snapshot (issue #703, spec
 * docs/specs/output-failure-reporting.md §3.4): a browser that connects after
 * an output part reported a PipelineError gets the entry and the `degraded`
 * status in its `PRODUCTION_STATUS` snapshot frame — the same list REST and
 * the broadcasts carry. Real controller plugin + a live `ws` client; CouchDB,
 * Strom and the Strom event socket are faked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { WebSocket } from 'ws';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';

const PROD = 'prod-ws-oe';
const FLOW = 'flow-ws-oe';
const OUT_A = 'output-aaaa1111';
const OUT_B = 'output-bbbb2222';

const docs = vi.hoisted(() => new Map<string, Record<string, unknown>>());

vi.mock('../db/index.js', () => {
  const get = vi.fn(async (id: string) => {
    const doc = docs.get(id);
    if (!doc) throw Object.assign(new Error('missing'), { statusCode: 404 });
    return structuredClone(doc);
  });
  return {
    getDb: () => ({ get, insert: vi.fn().mockResolvedValue({ ok: true, rev: '2-x' }), find: vi.fn().mockResolvedValue({ docs: [] }), findTrusted: vi.fn().mockResolvedValue({ docs: [] }) }),
    getSourcesDb: () => ({ get, insert: vi.fn(), find: vi.fn().mockResolvedValue({ docs: [] }) }),
    getOutputsDb: () => ({ get, find: vi.fn().mockResolvedValue({ docs: [] }) }),
    getGuestSessionsDb: () => ({ find: vi.fn().mockResolvedValue({ docs: [] }) }),
    getGuestInvitesDb: () => ({ find: vi.fn().mockResolvedValue({ docs: [] }) }),
    connectDb: vi.fn().mockResolvedValue(undefined),
    isDbReady: vi.fn().mockResolvedValue(true),
    isDbConnected: vi.fn().mockReturnValue(true),
  };
});

vi.mock('../lib/flow-generator.js', () => ({
  VIRTUAL_WHEP_OUTPUT_NAME: 'WHEP Output',
  activateStromFlow: vi.fn(),
  deactivateStromFlow: vi.fn(),
}));

vi.mock('../lib/strom-token.js', () => ({
  getStromToken: vi.fn().mockResolvedValue('test-token'),
}));

vi.mock('../lib/strom.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/strom.js')>();
  class MockStromClient {
    flows = {
      get: vi.fn(async (id: string) => ({ flow: { id, running: true, blocks: [] } })),
      list: vi.fn(async () => ({ flows: [{ id: FLOW, running: true }] })),
      getBlockProperties: vi.fn().mockResolvedValue({ properties: {} }),
      updateBlockProperties: vi.fn().mockResolvedValue({}),
    };
    mixer = { getState: vi.fn().mockResolvedValue({}) };
  }
  return { ...actual, StromClient: MockStromClient };
});

import { buildServer } from '../server.js';
import { trackProductionFlow, outputErrorsFor, __resetFlowHealthForTests } from '../services/flow-health.js';
import { setRecorderSocketFactory, resetRecorderEvents, type RecorderSocketHandlers } from '../services/strom-recorder-events.js';

const refA = { outputId: OUT_A, outputType: 'rtmp', outputName: 'YouTube', mixerInput: null, sourceId: null, sourceName: null };
const refB = { outputId: OUT_B, outputType: 'mpegtssrt', outputName: 'Venue', mixerInput: null, sourceId: null, sourceName: null };

let app: FastifyInstance;
let strom: RecorderSocketHandlers | undefined;

async function connectAndCollect(timeoutMs = 400): Promise<Array<Record<string, unknown>>> {
  const { port } = app.server.address() as AddressInfo;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/productions/${PROD}/controller`);
  const messages: Array<Record<string, unknown>> = [];
  await new Promise<void>((resolve, reject) => {
    ws.on('message', (data) => {
      try { messages.push(JSON.parse(data.toString())); } catch { /* ignore */ }
    });
    ws.on('error', reject);
    ws.on('open', () => setTimeout(resolve, timeoutMs));
  });
  ws.close();
  return messages;
}

beforeEach(async () => {
  docs.clear();
  docs.set(PROD, {
    _id: PROD, _rev: '1-x', type: 'production', name: 'Show', status: 'active', stromFlowId: FLOW,
    sources: [], graphics: [], macros: [], pipeline: { stromConfig: null, status: 'running' },
    outputAssignments: [{ outputId: OUT_A }, { outputId: OUT_B }],
    outputBlocks: { 'b-out-aaaa1111-s1': [refA], 'b-out-bbbb2222-s1': [refB] },
    tally: { pgm: null, pvw: null }, createdAt: '', updatedAt: '',
  });
  strom = undefined;
  setRecorderSocketFactory(async (h) => {
    strom = h;
    queueMicrotask(() => h.onOpen());
    return () => {};
  });
  app = await buildServer();
  await app.listen({ port: 0, host: '127.0.0.1' });
});

afterEach(async () => {
  await app.close();
  __resetFlowHealthForTests();
  resetRecorderEvents();
  setRecorderSocketFactory(undefined);
});

describe('late WS connect gets the output errors in the PRODUCTION_STATUS snapshot (AC 4)', () => {
  it('carries the entry (repeats folded into one) and the degraded status of only that output', async () => {
    trackProductionFlow(PROD, FLOW);
    await vi.waitFor(() => expect(strom).toBeDefined());
    for (let i = 0; i < 3; i++) {
      strom!.onEvent({ type: 'PipelineError', data: { flow_id: FLOW, source: 'b-out-aaaa1111-s1:rtmp2sink', error: 'Could not write to resource.' } });
    }
    await vi.waitFor(() => expect(outputErrorsFor(PROD)[0]?.count).toBe(3));

    const messages = await connectAndCollect();
    const snapshot = messages.filter((m) => m['type'] === 'PRODUCTION_STATUS');
    expect(snapshot).toHaveLength(1);
    expect(snapshot[0]).toMatchObject({
      productionId: PROD,
      status: 'active',
      outputs: [{ id: OUT_A, status: 'degraded' }, { id: OUT_B, status: 'healthy' }],
      outputErrors: [{ ...refA, state: 'error', count: 3, error: 'Could not write to resource.' }],
    });
    expect(snapshot[0]).toHaveProperty('ts');
  });

  it('carries a contained failure as state "stopped" (issue #704)', async () => {
    trackProductionFlow(PROD, FLOW);
    await vi.waitFor(() => expect(strom).toBeDefined());
    strom!.onEvent({
      type: 'PipelineWarning',
      data: { flow_id: FLOW, source: 'b-out-bbbb2222-s1:guard', warning: 'Output cut off.', contained: { block_id: 'b-out-bbbb2222-s1' } },
    });
    await vi.waitFor(() => expect(outputErrorsFor(PROD)).toHaveLength(1));

    const messages = await connectAndCollect();
    expect(messages.find((m) => m['type'] === 'PRODUCTION_STATUS')).toMatchObject({
      status: 'active',
      outputs: [{ id: OUT_A, status: 'healthy' }, { id: OUT_B, status: 'degraded' }],
      outputErrors: [{ ...refB, state: 'stopped', count: 1, error: 'Output cut off.' }],
    });
  });

  it('carries outputErrors: [] when nothing errored', async () => {
    trackProductionFlow(PROD, FLOW);
    const messages = await connectAndCollect();
    expect(messages.find((m) => m['type'] === 'PRODUCTION_STATUS')).toMatchObject({
      outputs: [{ id: OUT_A, status: 'healthy' }, { id: OUT_B, status: 'healthy' }],
      outputErrors: [],
    });
  });
});
