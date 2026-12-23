/**
 * WHIP ingest state from Strom's WHIP session events (issue #440, spec
 * whip-ingest-status.md §2.3).
 *
 * Mocked Strom frames (wire shape of `types/src/events.rs` @ 3110f1ae) go
 * through the shared Strom event socket (`strom-recorder-events.ts`, its
 * factory replaced) into the relay. CouchDB, flow-health's flow → production
 * lookup and the controller broadcast are mocked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const PROD = 'prod-abcdef1234';
const FLOW = 'flow-1';
const BLOCK = 'b-input-0-abcdef12';
const SRC0 = 'src-cam';
const SRC1 = 'src-guest';
/** `stromWhipEndpointId(PROD, 'video_in_N')`. */
const EP0 = 'whip-0-abcdef12';
const EP1 = 'whip-1-abcdef12';

const productions = new Map<string, Record<string, unknown>>();
vi.mock('../db/index.js', () => ({
  getDb: () => ({
    get: vi.fn(async (id: string) => {
      const doc = productions.get(id);
      if (!doc) throw Object.assign(new Error('missing'), { statusCode: 404 });
      return structuredClone(doc);
    }),
  }),
}));

const flowToProduction = new Map<string, string>();
vi.mock('../services/flow-health.js', () => ({
  productionForStromFlow: (flowId: string) => flowToProduction.get(flowId),
}));

const broadcasts: Array<{ productionId: string; message: Record<string, unknown> }> = [];
vi.mock('../services/tally.service.js', () => ({
  broadcast: (productionId: string, message: Record<string, unknown>) => broadcasts.push({ productionId, message }),
}));

import { setRecorderSocketFactory, resetRecorderEvents, type RecorderSocketHandlers } from '../services/strom-recorder-events.js';
import { startWhipIngestRelay, whipIngestRelayIdle, __resetWhipIngestRelayForTests } from '../services/whip-ingest-relay.js';
import { clearWhipIngestState, getWhipIngestState, stromWhipEndpointId } from '../services/whip-ingest-state.js';

let socket: RecorderSocketHandlers | undefined;

async function send(type: string, data: Record<string, unknown>): Promise<void> {
  socket!.onEvent({ type, data } as never);
  await whipIngestRelayIdle();
}

const started = (session_id: string, slot = 0, endpoint_id = EP0, block_id = BLOCK) =>
  send('WhipSessionStarted', { flow_id: FLOW, block_id, endpoint_id, session_id, slot });
const ended = (session_id: string, reason = 'client_delete', slot = 0, endpoint_id = EP0, block_id = BLOCK) =>
  send('WhipSessionEnded', { flow_id: FLOW, block_id, endpoint_id, session_id, slot, reason });
const health = (status: 'ok' | 'failed', causes?: unknown[], block_id = BLOCK) =>
  send('BlockHealthChanged', {
    flow_id: FLOW,
    block_id,
    status,
    detail: status === 'failed' ? 'whip slot 0 stalled' : null,
    ...(causes ? { causes } : {}),
  });
const stall = (slot: number, medium = 'video', fault = 'publisher_stopped') => ({ kind: 'whip_medium', slot, medium, fault });

const states = () => broadcasts.map((b) => [b.message.sourceId, b.message.state]);

beforeEach(async () => {
  productions.clear();
  flowToProduction.clear();
  broadcasts.length = 0;
  clearWhipIngestState();
  productions.set(PROD, {
    _id: PROD,
    type: 'production',
    status: 'active',
    stromFlowId: FLOW,
    sources: [
      { sourceId: SRC0, mixerInput: 'video_in_0' },
      { sourceId: SRC1, mixerInput: 'video_in_1' },
    ],
  });
  flowToProduction.set(FLOW, PROD);
  setRecorderSocketFactory(async (h) => {
    socket = h;
    queueMicrotask(() => h.onOpen());
    return () => {};
  });
  startWhipIngestRelay();
  await new Promise((r) => setTimeout(r, 0));
});

afterEach(() => {
  __resetWhipIngestRelayForTests();
  resetRecorderEvents();
  setRecorderSocketFactory(undefined);
  socket = undefined;
});

describe('stromWhipEndpointId', () => {
  it('matches the endpoint id the flow generator and WHIP proxy use', () => {
    expect(stromWhipEndpointId(PROD, 'video_in_0')).toBe(EP0);
    expect(stromWhipEndpointId(PROD, 'video_in_1')).toBe(EP1);
  });
});

describe('WHIP ingest relay', () => {
  it('started → stalled → resumed → ended', async () => {
    await started('s1');
    expect(getWhipIngestState(SRC0)?.state).toBe('connected');

    await health('failed', [stall(0)]);
    expect(getWhipIngestState(SRC0)?.state).toBe('stalled');

    // Causes change while still failed (audio joins video): no new transition.
    await health('failed', [stall(0), stall(0, 'audio')]);

    await health('ok');
    expect(getWhipIngestState(SRC0)?.state).toBe('connected');

    await ended('s1', 'ice_failed');
    expect(getWhipIngestState(SRC0)?.state).toBe('disconnected');

    expect(states()).toEqual([
      [SRC0, 'connected'],
      [SRC0, 'stalled'],
      [SRC0, 'connected'],
      [SRC0, 'disconnected'],
    ]);
    expect(broadcasts.every((b) => b.productionId === PROD && b.message.type === 'SOURCE_INGEST_STATE')).toBe(true);
    expect(typeof broadcasts[0].message.changedAt).toBe('string');
  });

  it('maps every end reason to disconnected', async () => {
    for (const reason of ['client_delete', 'ice_failed', 'idle_reaped', 'displaced', 'flow_stopped', 'error']) {
      await started(`s-${reason}`);
      await ended(`s-${reason}`, reason);
      expect(getWhipIngestState(SRC0)?.state).toBe('disconnected');
    }
  });

  it('matches stalls by (flow, block, slot): another slot or block leaves the session alone', async () => {
    await started('s1', 0, EP0);
    await started('s2', 1, EP1);
    broadcasts.length = 0;

    await health('failed', [stall(1)]);
    expect(states()).toEqual([[SRC1, 'stalled']]);
    expect(getWhipIngestState(SRC0)?.state).toBe('connected');

    await health('failed', [stall(0)], 'b-input-other');
    expect(getWhipIngestState(SRC0)?.state).toBe('connected');

    // A failed block with an unknown cause kind is not a WHIP stall.
    await health('failed', [{ kind: 'a_later_kind', slot: 1 }]);
    expect(getWhipIngestState(SRC1)?.state).toBe('connected');
  });

  it('a stalled session can end without resuming', async () => {
    await started('s1');
    await health('failed', [stall(0)]);
    await ended('s1', 'idle_reaped');
    expect(states()).toEqual([
      [SRC0, 'connected'],
      [SRC0, 'stalled'],
      [SRC0, 'disconnected'],
    ]);
  });

  it('ignores an unknown flow, endpoint or session', async () => {
    await send('WhipSessionStarted', { flow_id: 'flow-other', block_id: BLOCK, endpoint_id: EP0, session_id: 'x', slot: 0 });
    await started('s-unknown-ep', 0, 'whip-7-abcdef12');
    await health('failed', [stall(0)]);
    await send('WhipSessionEnded', { flow_id: 'flow-other', block_id: BLOCK, endpoint_id: EP0, session_id: 'x', slot: 0, reason: 'client_delete' });
    await ended('s-never-seen', 'client_delete', 0, 'whip-7-abcdef12');
    // Malformed frames are dropped too.
    await send('WhipSessionStarted', { flow_id: FLOW, endpoint_id: EP0, session_id: 'bad' });
    expect(broadcasts).toEqual([]);
    expect(getWhipIngestState(SRC0)).toBeUndefined();
  });

  it('never overwrites the production doc or source status', async () => {
    const before = structuredClone(productions.get(PROD));
    await started('s1');
    await ended('s1');
    expect(productions.get(PROD)).toEqual(before);
  });

  describe('missing Ended', () => {
    it('a new session on the same slot supersedes one that never ended', async () => {
      await started('old');
      await health('failed', [stall(0)]);
      await started('new');
      expect(getWhipIngestState(SRC0)?.state).toBe('connected');

      // A late Ended for the superseded session does not clear the live one.
      await ended('old', 'displaced');
      expect(getWhipIngestState(SRC0)?.state).toBe('connected');

      await ended('new');
      expect(getWhipIngestState(SRC0)?.state).toBe('disconnected');
    });

    it('an Ended for a session started before the relay saw it is routed by endpoint_id', async () => {
      await ended('pre-existing', 'idle_reaped');
      expect(states()).toEqual([[SRC0, 'disconnected']]);
    });

    it('FlowStopped clears sessions whose Ended never arrived', async () => {
      await started('s1', 0, EP0);
      await started('s2', 1, EP1);
      broadcasts.length = 0;
      await send('FlowStopped', { flow_id: FLOW });
      expect(states().sort()).toEqual([
        [SRC0, 'disconnected'],
        [SRC1, 'disconnected'],
      ]);
    });

    it('a duplicate Started is idempotent', async () => {
      await started('s1');
      await started('s1');
      expect(states()).toEqual([[SRC0, 'connected']]);
    });
  });
});
