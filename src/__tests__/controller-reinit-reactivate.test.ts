/**
 * Tests `reinitConnectedControllers` (issue #416): when a production reactivates
 * with a NEW Strom flow while a controller socket stayed open across the
 * deactivate, the activation path must read the new flow's mixer ONCE and tell
 * the connected operator(s), without writing any level or routing.
 *
 * Uses a throwaway HTTP server as Strom (serves the running flow and its mixer
 * state, and records writes) with the token exchange and the relay `ws` sockets
 * mocked, and a fake subscribed socket so `getSubscriberCount` is non-zero and
 * the broadcast frames are captured.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

// --- Production doc the reinit reads ---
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
  getSourcesDb: () => ({ get: vi.fn(), find: vi.fn().mockResolvedValue({ docs: [] }) }),
  getGuestSessionsDb: () => ({ find: vi.fn().mockResolvedValue({ docs: [] }) }),
  getGuestInvitesDb: () => ({ find: vi.fn().mockResolvedValue({ docs: [] }) }),
  connectDb: vi.fn().mockResolvedValue(undefined),
  isDbConnected: vi.fn().mockReturnValue(true),
}));

vi.mock('../lib/strom-token.js', () => ({ getStromToken: vi.fn().mockResolvedValue(undefined) }));

// Mock the relay `ws` sockets so startMeterRelay/startClipRelay do not open real
// connections — we only care that reinit runs audio init + the broadcast here.
vi.mock('ws', () => {
  class FakeWebSocket {
    constructor(_url: string, _opts?: unknown) {}
    on() {}
    close() {}
  }
  return { WebSocket: FakeWebSocket };
});

// --- Throwaway Strom: serves the running flow and its mixer, records writes ---
// The mixer block's live values.
let mixer: Record<string, unknown> = {};
let propertyReads = 0;
const propertyPatches: Array<Record<string, unknown>> = [];
const pipWrites: string[] = [];
const stromServer: Server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    const url = req.url ?? '';
    if (req.method !== 'GET' && url.includes('pip')) pipWrites.push(url);
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.method === 'GET' && /\/api\/flows\/[^/]+$/.test(url)) {
      res.end(JSON.stringify({ flow: { blocks: [{ id: 'audio-mixer-1', block_definition_id: 'builtin.mixer', properties: { num_channels: 2 } }] } }));
      return;
    }
    if (url.endsWith('/properties')) {
      if (req.method === 'PATCH') {
        propertyPatches.push((JSON.parse(Buffer.concat(chunks).toString()) as { properties: Record<string, unknown> }).properties);
      } else {
        propertyReads++;
      }
      res.end(JSON.stringify({ block_id: 'audio-mixer-1', properties: mixer, rejected: {} }));
      return;
    }
    res.end(JSON.stringify({ success: true }));
  });
});
await new Promise<void>((resolve) => stromServer.listen(0, '127.0.0.1', () => resolve()));
process.env['STROM_URL'] = `http://127.0.0.1:${(stromServer.address() as AddressInfo).port}`;
afterAll(() => stromServer.close());

const { reinitConnectedControllers, clearAudioState, clearPipState, hydratePipConfigsFromDoc } = await import('../ws/controller.js');
const { subscribe, unsubscribe, setTally } = await import('../services/tally.service.js');

const PROD = 'prod-reinit-01';

interface FakeSocket { readyState: number; OPEN: number; sent: Array<Record<string, unknown>>; send(p: string): void }
function makeSocket(): FakeSocket {
  return { readyState: 1, OPEN: 1, sent: [], send(p: string) { this.sent.push(JSON.parse(p) as Record<string, unknown>); } };
}

function activeDoc(): Record<string, unknown> {
  return { _id: PROD, type: 'production', status: 'active', stromFlowId: 'flow-new', audioMixerBlockId: 'audio-mixer-1', loudnessMainBlockId: 'loud-1' };
}

beforeEach(() => {
  propertyPatches.length = 0;
  pipWrites.length = 0;
  clearPipState(PROD);
  propertyReads = 0;
  mixer = { ch1_fader: 1.0, ch2_fader: 0.4, main_fader: 0.8, main_mute: false, ch1_to_main: false, ch2_to_main: true };
  clearAudioState(PROD); // simulate deactivate having wiped the registries
  productionDocs.clear();
  productionDocs.set(PROD, activeDoc());
});

describe('reinitConnectedControllers', () => {
  it('tells the connected operator what the new flow holds, without writing it', async () => {
    const sock = makeSocket();
    subscribe(PROD, sock as never);
    try {
      await reinitConnectedControllers(PROD);

      expect(propertyPatches).toHaveLength(0);
      for (const [elementId, property, value] of [
        ['ch1', 'volume', 1.0], ['ch1', 'mute', true], ['ch2', 'volume', 0.4], ['ch2', 'mute', false],
        ['main', 'volume', 0.8], ['main', 'mute', false],
      ]) {
        expect(sock.sent).toContainEqual(expect.objectContaining({ type: 'AUDIO_STATE', elementId, property, value }));
      }
      expect(sock.sent.some((m) => m.type === 'GRP_STATE_RESET')).toBe(true);
    } finally {
      unsubscribe(PROD, sock as never);
    }
  });

  it('reads once: a later pass inherits the registry', async () => {
    const sock = makeSocket();
    subscribe(PROD, sock as never);
    try {
      await reinitConnectedControllers(PROD);
      await reinitConnectedControllers(PROD);
      expect(propertyReads).toBe(1);
    } finally {
      unsubscribe(PROD, sock as never);
    }
  });

  it('sends a socket that stayed open the tally and the saved PiP layout, and restores it in Strom', async () => {
    const layout = [{ bg: 'video_in_1', zones: [], transforms: {} }];
    productionDocs.set(PROD, { ...activeDoc(), mixerBlockId: 'vmix-1', pipConfigs: layout, values: { num_pips: 1 } });
    setTally(PROD, { pgm: 'video_in_0', pvw: 'video_in_1' });
    const sock = makeSocket();
    subscribe(PROD, sock as never);
    try {
      await reinitConnectedControllers(PROD);

      expect(sock.sent).toContainEqual(expect.objectContaining({ type: 'TALLY', pgm: 'video_in_0', pvw: 'video_in_1' }));
      expect(sock.sent).toContainEqual(expect.objectContaining({ type: 'PIP_STATE', pgmPip: null, pvwPip: null, pips: layout }));
      expect(pipWrites).toHaveLength(1);
    } finally {
      unsubscribe(PROD, sock as never);
    }
  });

  it('writes the layout to the new flow when a connect while stopped had already loaded it', async () => {
    const doc = { ...activeDoc(), mixerBlockId: 'vmix-1', pipConfigs: [{ bg: 'video_in_1', zones: [], transforms: {} }], values: { num_pips: 1 } };
    productionDocs.set(PROD, doc);
    hydratePipConfigsFromDoc(doc as never);
    const sock = makeSocket();
    subscribe(PROD, sock as never);
    try {
      await reinitConnectedControllers(PROD);

      expect(pipWrites).toHaveLength(1);
    } finally {
      unsubscribe(PROD, sock as never);
    }
  });

  it('is a no-op when no controller is connected', async () => {
    await reinitConnectedControllers(PROD);
    expect(propertyReads).toBe(0);
    expect(propertyPatches).toHaveLength(0);
  });
});
