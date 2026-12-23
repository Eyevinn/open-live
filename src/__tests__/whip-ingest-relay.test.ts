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
const trackListeners = new Set<(change: { kind: 'tracked' | 'untracked'; productionId: string; flowId: string }) => void>();
/** Flows Strom reports not running (or unknown) on a `stromFlowStopped` read. */
const stoppedOnStrom = new Set<string>();
vi.mock('../services/flow-health.js', () => ({
  productionForStromFlow: (flowId: string) => flowToProduction.get(flowId),
  onTrackedFlowChange: (listener: (change: { kind: 'tracked' | 'untracked'; productionId: string; flowId: string }) => void) => {
    trackListeners.add(listener);
    return () => trackListeners.delete(listener);
  },
  stromFlowStopped: async (flowId: string) => stoppedOnStrom.has(flowId),
}));

/** What flow-health's trackProductionFlow / untrackProductionFlow do, as the relay sees it. */
function track(productionId: string, flowId: string): Promise<void> {
  flowToProduction.set(flowId, productionId);
  for (const l of trackListeners) l({ kind: 'tracked', productionId, flowId });
  return whipIngestRelayIdle();
}
function untrack(productionId: string, flowId: string): Promise<void> {
  flowToProduction.delete(flowId);
  for (const l of trackListeners) l({ kind: 'untracked', productionId, flowId });
  return whipIngestRelayIdle();
}

const broadcasts: Array<{ productionId: string; message: Record<string, unknown> }> = [];
vi.mock('../services/tally.service.js', () => ({
  broadcast: (productionId: string, message: Record<string, unknown>) => broadcasts.push({ productionId, message }),
}));

import { setRecorderSocketFactory, resetRecorderEvents, type RecorderSocketHandlers } from '../services/strom-recorder-events.js';
import { clearProductionWhipIngest, startWhipIngestRelay, whipIngestRelayIdle, __resetWhipIngestRelayForTests } from '../services/whip-ingest-relay.js';
import { clearWhipIngestState, getWhipIngestState, setWhipIngestState, stromWhipEndpointId } from '../services/whip-ingest-state.js';
import { RECENT_EVENT_TTL_MS } from '../services/strom-recorder-events.js';

let socket: RecorderSocketHandlers | undefined;
let connects = 0;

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
  stoppedOnStrom.clear();
  connects = 0;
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
    connects++;
    queueMicrotask(() => h.onOpen());
    return () => {};
  });
  startWhipIngestRelay();
  await new Promise((r) => setTimeout(r, 0));
});

afterEach(() => {
  vi.useRealTimers();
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

  describe('Strom socket reconnect (Strom restart: no Ended is sent)', () => {
    const PROD2 = 'prod-99887766aa';
    const FLOW2 = 'flow-2';

    async function dropAndReconnect(): Promise<void> {
      vi.useFakeTimers();
      const before = connects;
      socket!.onClose();
      await vi.advanceTimersByTimeAsync(1000);
      expect(connects).toBe(before + 1);
      await whipIngestRelayIdle();
      vi.useRealTimers();
    }

    beforeEach(() => {
      productions.set(PROD2, {
        _id: PROD2,
        type: 'production',
        status: 'active',
        stromFlowId: FLOW2,
        sources: [{ sourceId: 'src-other', mixerInput: 'video_in_0' }],
      });
      flowToProduction.set(FLOW2, PROD2);
    });

    it('drops sessions of a flow Strom no longer runs, keeps those of a running flow', async () => {
      await started('s1', 0, EP0);
      await send('WhipSessionStarted', { flow_id: FLOW2, block_id: BLOCK, endpoint_id: 'whip-0-99887766', session_id: 'o1', slot: 0 });
      expect(getWhipIngestState('src-other')?.state).toBe('connected');
      broadcasts.length = 0;

      stoppedOnStrom.add(FLOW);
      await dropAndReconnect();

      expect(states()).toEqual([[SRC0, 'disconnected']]);
      expect(getWhipIngestState(SRC0)?.state).toBe('disconnected');
      expect(getWhipIngestState('src-other')?.state).toBe('connected');
    });

    it('drops sessions of a flow no longer tracked', async () => {
      await started('s1', 0, EP0);
      flowToProduction.delete(FLOW);
      await dropAndReconnect();
      expect(getWhipIngestState(SRC0)?.state).toBe('disconnected');
    });

    it('the first connect drops nothing', async () => {
      // beforeEach already connected once; a session started now survives a
      // reconnect only while its flow runs.
      await started('s1', 0, EP0);
      await dropAndReconnect();
      expect(getWhipIngestState(SRC0)?.state).toBe('connected');
    });
  });

  describe('activation: events before flow-health tracks the flow', () => {
    beforeEach(() => {
      flowToProduction.delete(FLOW);
    });

    it('buffers a Started (and a stall) until the flow is tracked, then replays them in order', async () => {
      await started('s1', 0, EP0);
      await started('s2', 1, EP1);
      await health('failed', [stall(1)]);
      expect(broadcasts).toEqual([]);

      await track(PROD, FLOW);
      expect(getWhipIngestState(SRC0)?.state).toBe('connected');
      expect(getWhipIngestState(SRC1)?.state).toBe('stalled');

      // The session is tracked now: its stall and its Ended are seen.
      await health('ok');
      expect(getWhipIngestState(SRC1)?.state).toBe('connected');
      await ended('s1');
      expect(getWhipIngestState(SRC0)?.state).toBe('disconnected');
    });

    it('a Started and its Ended both before tracking leave the source disconnected', async () => {
      await started('s1');
      await ended('s1', 'ice_failed');
      await track(PROD, FLOW);
      expect(states()).toEqual([
        [SRC0, 'connected'],
        [SRC0, 'disconnected'],
      ]);
    });

    it('does not replay a buffered event older than RECENT_EVENT_TTL_MS', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      await started('s1');
      vi.setSystemTime(Date.now() + RECENT_EVENT_TTL_MS + 1);
      await track(PROD, FLOW);
      expect(getWhipIngestState(SRC0)).toBeUndefined();
    });

    it('a stop clears the replayed session, and a proxy-marked source, without any Ended', async () => {
      await started('s1', 0, EP0);
      await track(PROD, FLOW);
      // The WHIP proxy fast-path marked the guest connected; Strom's Started never reached us.
      setWhipIngestState(SRC1, 'connected');
      broadcasts.length = 0;

      // Every stop path untracks before it stops the flow.
      await untrack(PROD, FLOW);
      expect(states().sort()).toEqual([
        [SRC0, 'disconnected'],
        [SRC1, 'disconnected'],
      ]);

      // The late flow_stopped Ended and FlowStopped change nothing and are not buffered.
      broadcasts.length = 0;
      await ended('s1', 'flow_stopped');
      await send('FlowStopped', { flow_id: FLOW });
      await track(PROD, FLOW);
      expect(broadcasts).toEqual([]);
    });

    describe('a stop before the flow was ever tracked (finding B)', () => {
      /** The WHIP proxy marked SRC0 connected; Strom's Started and its flow_stopped Ended are buffered. */
      async function proxyMarkedThenFlowStopped(): Promise<void> {
        setWhipIngestState(SRC0, 'connected');
        await started('s1');
        await ended('s1', 'flow_stopped');
        await send('FlowStopped', { flow_id: FLOW });
        broadcasts.length = 0;
      }

      it('without a clear, the buffered events are dropped and the proxy-marked source stays connected', async () => {
        await proxyMarkedThenFlowStopped();
        expect(getWhipIngestState(SRC0)?.state).toBe('connected');
      });

      it('aborted activation: the deactivate clear disconnects the proxy-marked source', async () => {
        await proxyMarkedThenFlowStopped();
        clearProductionWhipIngest(PROD, FLOW);
        await whipIngestRelayIdle();
        expect(getWhipIngestState(SRC0)?.state).toBe('disconnected');
        expect(states()).toEqual([[SRC0, 'disconnected']]);
      });

      it('aborted activation whose flow id the deactivate never read: clears by production', async () => {
        setWhipIngestState(SRC0, 'connected');
        setWhipIngestState(SRC1, 'stalled');
        await started('s1');
        clearProductionWhipIngest(PROD);
        await whipIngestRelayIdle();
        expect(getWhipIngestState(SRC0)?.state).toBe('disconnected');
        expect(getWhipIngestState(SRC1)?.state).toBe('disconnected');
      });

      it('failed activation: a clear before the flow stops retires the flow, so its late events change nothing', async () => {
        setWhipIngestState(SRC0, 'connected');
        await started('s1');
        broadcasts.length = 0;
        clearProductionWhipIngest(PROD, FLOW);
        await whipIngestRelayIdle();
        expect(states()).toEqual([[SRC0, 'disconnected']]);

        broadcasts.length = 0;
        await ended('s1', 'flow_stopped');
        await send('FlowStopped', { flow_id: FLOW });
        // A later activation reusing the id would replay nothing of the dead one.
        await track(PROD, FLOW);
        expect(broadcasts).toEqual([]);
        expect(getWhipIngestState(SRC0)?.state).toBe('disconnected');
      });

      it('is a no-op with nothing to clear, and tolerates a production doc that is gone', async () => {
        clearProductionWhipIngest(PROD, FLOW);
        await whipIngestRelayIdle();
        expect(broadcasts).toEqual([]);

        setWhipIngestState(SRC0, 'connected');
        productions.delete(PROD);
        clearProductionWhipIngest(PROD, FLOW);
        await whipIngestRelayIdle();
        expect(broadcasts).toEqual([]);
      });
    });
  });
});
