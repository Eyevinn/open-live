/**
 * Fade to black state (issue #750, part of #749).
 *
 * Strom's `POST .../blocks/{id}/ftb` only toggles: its request carries only
 * `duration_ms`. So:
 *  - every connecting socket (watchers too) is sent FTB_STATE from Strom's
 *    `ftb_active`, so a reloaded controller knows the program is black;
 *  - an FTB with `active` reads `ftb_active` first and toggles only when the
 *    state differs; FTB without `active` toggles (Classic, Companion);
 *  - FTB commands for one production run one at a time.
 *
 * Same harness as ws-clip-connect-sync.test.ts: the real controller plugin on a
 * listening Fastify server with a live `ws` client for the connect path, and
 * handleMessage for commands. CouchDB is mocked; a throwaway HTTP server plays
 * Strom and keeps the FTB state.
 */

import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { WebSocket } from 'ws';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';

const productionDocs = new Map<string, Record<string, unknown>>();

vi.mock('../db/index.js', () => ({
  getDb: () => ({
    get: vi.fn(async (id: string) => {
      const doc = productionDocs.get(id);
      if (!doc) throw new Error('not_found');
      return doc;
    }),
    insert: vi.fn().mockResolvedValue({ ok: true }),
    find: vi.fn().mockResolvedValue({ docs: [] }),
  }),
  getSourcesDb: () => ({ get: vi.fn(), insert: vi.fn(), find: vi.fn().mockResolvedValue({ docs: [] }) }),
  getOutputsDb: () => ({ get: vi.fn(), find: vi.fn().mockResolvedValue({ docs: [] }) }),
  connectDb: vi.fn().mockResolvedValue(undefined),
  isDbReady: vi.fn().mockResolvedValue(true),
  isDbConnected: vi.fn().mockReturnValue(true),
}));

vi.mock('../lib/flow-generator.js', () => ({
  activateStromFlow: vi.fn(),
  deactivateStromFlow: vi.fn(),
}));

vi.mock('../lib/strom-token.js', () => ({
  getStromToken: vi.fn().mockResolvedValue(undefined),
}));

const broadcasts: Array<Record<string, unknown>> = [];
vi.mock('../services/tally.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/tally.service.js')>();
  return {
    ...actual,
    broadcast: (id: string, message: unknown) => {
      broadcasts.push(message as Record<string, unknown>);
      actual.broadcast(id, message as never);
    },
  };
});

// ---------------------------------------------------------------------------
// Throwaway Strom: GET .../state reports ftb_active, POST .../ftb toggles it.
// ---------------------------------------------------------------------------
const FLOW = 'flow-ftb';
const MIXER = 'mixer-ftb';
const STATE_PATH = `/api/flows/${FLOW}/blocks/${MIXER}/state`;
const FTB_PATH = `/api/flows/${FLOW}/blocks/${MIXER}/ftb`;

let ftbActive = false;
let stateFails = false;
let stromDelayMs = 0;
const stromLog: Array<{ method: string; path: string; body?: unknown }> = [];

const stromServer: Server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    const path = req.url ?? '';
    stromLog.push({ method: req.method ?? '', path, ...(raw ? { body: JSON.parse(raw) as unknown } : {}) });
    const reply = (status: number, body: unknown) => {
      setTimeout(() => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      }, stromDelayMs);
    };
    if (path === STATE_PATH) {
      if (stateFails) return reply(404, { error: 'Block has no live state' });
      return reply(200, { program_input: 0, preview_input: 1, ftb_active: ftbActive });
    }
    if (path === FTB_PATH && req.method === 'POST') {
      ftbActive = !ftbActive;
      return reply(200, { message: ftbActive ? 'FTB activated' : 'FTB deactivated', active: ftbActive });
    }
    if (path === `/api/flows/${FLOW}`) return reply(200, { flow: { id: FLOW, blocks: [] } });
    return reply(200, { success: true });
  });
});
await new Promise<void>((resolve) => stromServer.listen(0, '127.0.0.1', () => resolve()));
process.env['STROM_URL'] = `http://127.0.0.1:${(stromServer.address() as AddressInfo).port}`;
afterAll(() => stromServer.close());

const { buildServer } = await import('../server.js');
const { handleMessage } = await import('../ws/controller.js');

const PROD = 'prod-ftb-state';

function makeProductionDoc(overrides: Record<string, unknown> = {}) {
  return {
    _id: PROD,
    _rev: '1-abc',
    type: 'production',
    name: 'FTB State Test',
    status: 'active',
    stromFlowId: FLOW,
    mixerBlockId: MIXER,
    sources: [],
    pipeline: { stromConfig: null, status: 'running' },
    graphics: [],
    macros: [],
    tally: { pgm: null, pvw: null },
    multiviewGrid: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

let app: FastifyInstance;

async function connectAndCollect(query = '', timeoutMs = 400): Promise<Array<Record<string, unknown>>> {
  const { port } = app.server.address() as AddressInfo;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/productions/${PROD}/controller${query}`);
  const messages: Array<Record<string, unknown>> = [];
  await new Promise<void>((resolve, reject) => {
    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString()) as Record<string, unknown>;
        messages.push(msg);
        if (msg.type === 'SNAPSHOT_END') resolve();
      } catch { /* ignore */ }
    });
    ws.on('error', reject);
    ws.on('open', () => setTimeout(resolve, timeoutMs));
  });
  ws.close();
  return messages;
}

function makeSocket() {
  return { send: vi.fn() } as unknown as import('@fastify/websocket').WebSocket & { send: ReturnType<typeof vi.fn> };
}

function send(msg: Record<string, unknown>, ws = makeSocket()) {
  return handleMessage(PROD, ws, JSON.stringify(msg), {});
}

const ftbCalls = () => stromLog.filter((r) => r.path === FTB_PATH);
const ftbStates = () => broadcasts.filter((m) => m.type === 'FTB_STATE');

beforeEach(() => {
  ftbActive = false;
  stateFails = false;
  stromDelayMs = 0;
  stromLog.length = 0;
  broadcasts.length = 0;
  productionDocs.clear();
  productionDocs.set(PROD, makeProductionDoc());
});

describe('FTB_STATE on connect', () => {
  beforeEach(async () => {
    app = await buildServer();
    await app.listen({ port: 0, host: '127.0.0.1' });
  });
  afterEach(async () => {
    await app.close();
  });

  it('tells a connecting controller the program is black', async () => {
    ftbActive = true;
    const messages = await connectAndCollect();
    const ftb = messages.find((m) => m.type === 'FTB_STATE');
    expect(ftb).toMatchObject({ type: 'FTB_STATE', active: true });
    const end = messages.findIndex((m) => m.type === 'SNAPSHOT_END');
    expect(end).toBeGreaterThan(-1);
    expect(messages.indexOf(ftb!)).toBeLessThan(end);
  });

  it('tells a connecting controller the program is not black', async () => {
    ftbActive = false;
    const messages = await connectAndCollect();
    expect(messages.find((m) => m.type === 'FTB_STATE')).toMatchObject({ active: false });
  });

  it('sends FTB_STATE to a watch-only connection too, without toggling', async () => {
    ftbActive = true;
    const messages = await connectAndCollect('?mode=watch');
    expect(messages.find((m) => m.type === 'FTB_STATE')).toMatchObject({ active: true });
    expect(ftbCalls()).toEqual([]);
  });

  it('reads the mixer state once per connect', async () => {
    await connectAndCollect();
    expect(stromLog.filter((r) => r.path === STATE_PATH)).toHaveLength(1);
  });

  it('sends no FTB_STATE when Strom has no mixer state', async () => {
    stateFails = true;
    const messages = await connectAndCollect();
    expect(messages.find((m) => m.type === 'FTB_STATE')).toBeUndefined();
    expect(messages.find((m) => m.type === 'SNAPSHOT_END')).toBeDefined();
  });

  it('sends no FTB_STATE for a production without a vision mixer', async () => {
    productionDocs.set(PROD, makeProductionDoc({ mixerBlockId: undefined }));
    const messages = await connectAndCollect();
    expect(messages.find((m) => m.type === 'FTB_STATE')).toBeUndefined();
    expect(stromLog.filter((r) => r.path.endsWith('/state'))).toEqual([]);
  });
});

describe('FTB command', () => {
  it('active:true while black does not toggle and reports black', async () => {
    ftbActive = true;
    await send({ type: 'FTB', active: true, durationMs: 500 });
    expect(ftbCalls()).toEqual([]);
    expect(ftbActive).toBe(true);
    expect(ftbStates()).toEqual([{ type: 'FTB_STATE', active: true, durationMs: 500 }]);
  });

  it('active:false while on air does not toggle and reports on air', async () => {
    ftbActive = false;
    await send({ type: 'FTB', active: false });
    expect(ftbCalls()).toEqual([]);
    expect(ftbActive).toBe(false);
    expect(ftbStates()).toEqual([{ type: 'FTB_STATE', active: false, durationMs: 1000 }]);
  });

  it('active:true while on air fades to black, sending only duration_ms', async () => {
    await send({ type: 'FTB', active: true, durationMs: 700 });
    expect(ftbCalls()).toHaveLength(1);
    expect(ftbCalls()[0]!.body).toEqual({ duration_ms: 700 });
    expect(ftbStates()).toEqual([{ type: 'FTB_STATE', active: true, durationMs: 700 }]);
  });

  it('active:false while black brings the picture back', async () => {
    ftbActive = true;
    await send({ type: 'FTB', active: false });
    expect(ftbCalls()).toHaveLength(1);
    expect(ftbStates()).toEqual([{ type: 'FTB_STATE', active: false, durationMs: 1000 }]);
  });

  it('without active toggles, without reading the state first', async () => {
    await send({ type: 'FTB' });
    expect(ftbStates().at(-1)).toMatchObject({ active: true });
    await send({ type: 'FTB' });
    expect(ftbStates().at(-1)).toMatchObject({ active: false });
    expect(ftbCalls()).toHaveLength(2);
    expect(stromLog.filter((r) => r.path === STATE_PATH)).toEqual([]);
  });

  it('sends ERROR and does not toggle when the state read fails while active is set', async () => {
    stateFails = true;
    const ws = makeSocket();
    await send({ type: 'FTB', active: true }, ws);
    expect(ftbCalls()).toEqual([]);
    expect(ftbStates()).toEqual([]);
    const sent = ws.send.mock.calls.map(([raw]) => JSON.parse(raw as string) as Record<string, unknown>);
    expect(sent).toContainEqual(expect.objectContaining({ type: 'ERROR' }));
  });

  it('runs concurrent FTB commands one at a time, so two active:true end black', async () => {
    stromDelayMs = 30;
    await Promise.all([
      send({ type: 'FTB', active: true }),
      send({ type: 'FTB', active: true }),
    ]);
    // Read, toggle, read: the second read sees the first toggle.
    expect(stromLog.filter((r) => r.path === STATE_PATH || r.path === FTB_PATH).map((r) => r.path))
      .toEqual([STATE_PATH, FTB_PATH, STATE_PATH]);
    expect(ftbActive).toBe(true);
    expect(ftbStates().map((m) => m.active)).toEqual([true, true]);
  });

  it('runs concurrent toggles in order', async () => {
    stromDelayMs = 20;
    await Promise.all([send({ type: 'FTB' }), send({ type: 'FTB' }), send({ type: 'FTB', active: true })]);
    expect(ftbStates().map((m) => m.active)).toEqual([true, false, true]);
    expect(ftbActive).toBe(true);
  });
});
