/**
 * SOURCE_AUDIO_OFFSET_SET fans out to the TAMS audio offset blocks of an input
 * that records its sound from the SRT input's encoded outputs (OL-105, issue
 * #732, spec ol-105-tams-audio-passthrough.md D2, §4.4, §11.1.10): main,
 * per-track and TAMS offset blocks in that order, in the same debounced call,
 * one try per block so a failed update does not stop the others.
 *
 * Same harness as ws-unmapped-mixer-input.test.ts: the real StromClient talks
 * to a throwaway HTTP server that records requests, CouchDB is mocked.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

const mockGet = vi.fn();
const mockInsert = vi.fn().mockResolvedValue({ ok: true });

vi.mock('../db/index.js', () => ({
  getDb: () => ({ get: mockGet, insert: mockInsert, find: vi.fn().mockResolvedValue({ docs: [] }) }),
  getSourcesDb: () => ({ get: mockGet, insert: mockInsert, find: vi.fn().mockResolvedValue({ docs: [] }) }),
  connectDb: vi.fn().mockResolvedValue(undefined),
  isDbReady: vi.fn().mockResolvedValue(true),
}));

vi.mock('../routes/productions.js', () => ({
  updateProductionDoc: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../lib/strom-token.js', () => ({
  getStromToken: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../services/tally.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/tally.service.js')>();
  return { ...actual, broadcast: vi.fn() };
});

interface StromRequest {
  method: string;
  path: string;
  body?: unknown;
}

const stromRequests: StromRequest[] = [];
/** Block ids whose offset update the fake Strom refuses with a 500. */
const failingBlocks = new Set<string>();

const stromServer: Server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    const path = decodeURIComponent(req.url ?? '');
    stromRequests.push({ method: req.method ?? '', path, ...(raw ? { body: JSON.parse(raw) as unknown } : {}) });
    const failing = [...failingBlocks].some((id) => path.includes(`/elements/${id}:offset_identity/`));
    res.writeHead(failing ? 500 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(failing ? { error: 'boom' } : { success: true }));
  });
});

await new Promise<void>((resolve) => {
  stromServer.listen(0, '127.0.0.1', () => resolve());
});
process.env['STROM_URL'] = `http://127.0.0.1:${(stromServer.address() as AddressInfo).port}`;

afterAll(() => {
  stromServer.close();
});

const { handleMessage } = await import('../ws/controller.js');

const PROD = 'prod-ol105-offset-1';

function makeProductionDoc(extra: Record<string, unknown> = {}) {
  return {
    _id: PROD,
    _rev: '1-abc',
    type: 'production',
    name: 'OL-105 offset',
    status: 'active',
    stromFlowId: 'flow-1',
    mixerBlockId: 'mixer-1',
    mixerInputMap: { video_in_3: 0 },
    sources: [{ sourceId: 'cam3', mixerInput: 'video_in_3' }],
    sourceAudioOffsetBlockIds: { video_in_3: 'b-audio-offset-3' },
    sourceAudioTrackOffsetBlockIds: { video_in_3: ['b-audio-offset-3-t1'] },
    pipeline: { stromConfig: null, status: 'running' },
    graphics: [],
    macros: [],
    tally: { pgm: null, pvw: null },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  };
}

const ws = { send: vi.fn() } as unknown as import('@fastify/websocket').WebSocket;

/** The block ids that got an offset_ms update, in request order. */
function updatedOffsetBlocks(): string[] {
  return stromRequests
    .map((r) => /\/elements\/([^/]+):offset_identity\/properties$/.exec(r.path)?.[1])
    .filter((id): id is string => id !== undefined);
}

async function sendAndSettle(expectedRequests: number) {
  await handleMessage(PROD, ws, JSON.stringify({ type: 'SOURCE_AUDIO_OFFSET_SET', mixerInput: 'video_in_3', offsetMs: 120 }), {});
  // Debounced by 150 ms, then one request per block.
  const deadline = Date.now() + 3000;
  while (updatedOffsetBlocks().length < expectedRequests && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  // Give a straggler the chance to show up, so "no more than expected" is checked too.
  await new Promise((r) => setTimeout(r, 50));
}

beforeEach(() => {
  stromRequests.length = 0;
  failingBlocks.clear();
  mockGet.mockReset();
  (ws.send as ReturnType<typeof vi.fn>).mockClear();
});

describe('SOURCE_AUDIO_OFFSET_SET with TAMS offset blocks (OL-105 §11.1.10)', () => {
  it('updates the main, per-track and TAMS offset blocks in that order with the same value', async () => {
    mockGet.mockResolvedValue(makeProductionDoc({ sourceAudioTamsOffsetBlockIds: { video_in_3: ['b-tams-aoff-3', 'b-tams-aoff-3-t1'] } }));
    await sendAndSettle(4);
    expect(updatedOffsetBlocks()).toEqual(['b-audio-offset-3', 'b-audio-offset-3-t1', 'b-tams-aoff-3', 'b-tams-aoff-3-t1']);
    for (const r of stromRequests) expect(r.body).toEqual({ property_name: 'offset_ms', value: 120 });
  });

  it('one failing update does not stop the others, and is logged', async () => {
    mockGet.mockResolvedValue(makeProductionDoc({ sourceAudioTamsOffsetBlockIds: { video_in_3: ['b-tams-aoff-3', 'b-tams-aoff-3-t1'] } }));
    failingBlocks.add('b-audio-offset-3-t1');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await sendAndSettle(4);
    const warned = warn.mock.calls.map((c) => c.map(String).join(' '));
    warn.mockRestore();
    expect(updatedOffsetBlocks()).toEqual(['b-audio-offset-3', 'b-audio-offset-3-t1', 'b-tams-aoff-3', 'b-tams-aoff-3-t1']);
    expect(warned.some((l) => l.includes('SOURCE_AUDIO_OFFSET_SET error') && l.includes('b-audio-offset-3-t1'))).toBe(true);
  });

  it('no TAMS map: as before, main and per-track blocks only', async () => {
    mockGet.mockResolvedValue(makeProductionDoc());
    await sendAndSettle(2);
    expect(updatedOffsetBlocks()).toEqual(['b-audio-offset-3', 'b-audio-offset-3-t1']);
  });
});
