/**
 * Replay capture status from Strom events (OL-81 ticket 4, issue #648,
 * `docs/specs/tams-capture.md` §3.2, §4.6 step 4, §5.1).
 *
 * The per-flow state machine (`starting` / `writing` / `stalled` / `error`) and
 * the production state (`capturing` only when every flow writes, else
 * `degraded`), driven by mocked `TamsSegmentRegistered` / `TamsError` event
 * sequences through the real shared event socket (a fake socket injected via
 * the factory hook) and the real in-memory state service. Includes the case
 * from the #648 comment: the gateway answers but its storage refuses every
 * write, while the production stays `active`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ProductionDoc, TamsCaptureRun } from '../db/types.js';
import {
  NO_TAMS_RUNTIME,
  tamsCaptureStatus,
  tamsFlowState,
  tamsStallThresholdMs,
  type TamsBlockRuntime,
} from '../lib/tams-capture.js';
import {
  holdRecorderEvents,
  recorderEventSubscriberCount,
  resetRecorderEvents,
  setRecorderSocketFactory,
  subscribeRecorderEvents,
  type RecorderSocketHandlers,
} from '../services/strom-recorder-events.js';
import {
  __resetTamsCaptureStateForTests,
  applyTamsEvent,
  startTamsCaptureTracking,
  stopTamsCaptureTracking,
  tamsRuntimeLookup,
  timerangeEnd,
  trackedTamsFlow,
} from '../services/tams-capture-state.js';

const FLOW = '0b6c3f4e-1111-4a2b-9c3d-000000000001';
const OTHER_FLOW = '0b6c3f4e-1111-4a2b-9c3d-000000000002';
const PROD = 'prod-648';
const S = 1000; // segmentMs → stall threshold 5000 ms
const T0 = Date.UTC(2026, 11, 1, 9, 0, 0);

const run: TamsCaptureRun = {
  outputId: 'output-tams-1',
  connectionId: 'tamsconn-1',
  segmentMs: S,
  credential: 'pushed',
  flows: [
    { role: 'pgm', sourceId: null, mixerInput: null, tamsKey: `${PROD}/pgm`, label: 'Match – PGM', blockId: 'b-tams-pgm-x' },
    { role: 'iso', sourceId: 'src-2', mixerInput: 'video_in_2', tamsKey: `${PROD}/src/src-2`, label: 'Match – Cam 2', blockId: 'b-tams-2-x' },
  ],
};

const liveDoc = (o: Partial<ProductionDoc> = {}) =>
  ({
    _id: PROD,
    status: 'active',
    stromFlowId: FLOW,
    activatedAt: new Date(T0).toISOString(),
    sources: [{ sourceId: 'src-2', mixerInput: 'video_in_2' }],
    outputAssignments: [{ outputId: 'output-tams-1', feeds: { program: true, sources: ['src-2'] } }],
    tamsCaptureRun: run,
    ...o,
  }) as ProductionDoc;

const segment = (block: string, endSec: number, flow = FLOW) => ({
  type: 'TamsSegmentRegistered' as const,
  data: {
    flow_id: flow,
    block_id: block,
    tams_flow_id: `tf-${block.slice(7)}`,
    object_id: 'bucket/obj',
    timerange: `[${endSec - 1}:0_${endSec}:0)`,
  },
});
const tamsError = (block: string, error: string, flow = FLOW) => ({
  type: 'TamsError' as const,
  data: { flow_id: flow, block_id: block, error },
});

interface FakeSocket {
  handlers: RecorderSocketHandlers;
  close: ReturnType<typeof vi.fn>;
}
let sockets: FakeSocket[];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  sockets = [];
  setRecorderSocketFactory(async (handlers) => {
    const close = vi.fn();
    sockets.push({ handlers, close });
    return close;
  });
});

afterEach(() => {
  __resetTamsCaptureStateForTests();
  resetRecorderEvents();
  setRecorderSocketFactory(undefined);
  vi.useRealTimers();
});

/** Open the shared socket (after a subscriber exists) and return its event sink. */
async function openSocket(): Promise<(e: unknown) => void> {
  await vi.advanceTimersByTimeAsync(0);
  const s = sockets[sockets.length - 1]!;
  s.handlers.onOpen();
  return (e) => s.handlers.onEvent(e as never);
}

const status = () => tamsCaptureStatus(liveDoc(), tamsRuntimeLookup, Date.now());

describe('tamsFlowState (spec §3.2)', () => {
  const rt = (o: Partial<TamsBlockRuntime>): TamsBlockRuntime => ({
    tamsFlowId: 't', lastSegmentEnd: null, lastSegmentAtMs: null, lastError: null, newest: null, newestAtMs: null, ...o,
  });

  it('stall threshold is max(3 × segmentMs, 5000)', () => {
    expect(tamsStallThresholdMs(200)).toBe(5000);
    expect(tamsStallThresholdMs(1000)).toBe(5000);
    expect(tamsStallThresholdMs(2000)).toBe(6000);
    expect(tamsStallThresholdMs(10_000)).toBe(30_000);
  });

  it('starting before the first segment, stalled when none came within the threshold', () => {
    expect(tamsFlowState(undefined, S, T0 + 4999, T0)).toBe('starting');
    expect(tamsFlowState(undefined, S, T0 + 5000, T0)).toBe('stalled');
  });

  it('writing while the last segment is younger than the threshold, stalled after', () => {
    expect(tamsFlowState(rt({ lastSegmentAtMs: T0, newest: 'segment' }), S, T0 + 4999, T0)).toBe('writing');
    expect(tamsFlowState(rt({ lastSegmentAtMs: T0, newest: 'segment' }), S, T0 + 5000, T0)).toBe('stalled');
  });

  it('error whenever the newest event is a TamsError, however fresh the last segment', () => {
    expect(tamsFlowState(rt({ lastSegmentAtMs: T0, newest: 'error' }), S, T0 + 1, T0)).toBe('error');
    expect(tamsFlowState(rt({ newest: 'error' }), S, T0 + 60_000, T0)).toBe('error');
  });
});

describe('tamsCaptureStatus with Strom events', () => {
  it('reads capturing when every flow writes, with the flow details and no block id', async () => {
    startTamsCaptureTracking(PROD, FLOW);
    const send = await openSocket();
    send(segment('b-tams-pgm-x', 1795950001));
    send(segment('b-tams-2-x', 1795950001));

    const st = status();
    expect(st.state).toBe('capturing');
    expect(st.segmentMs).toBe(S);
    expect(st.connectionId).toBe('tamsconn-1');
    expect(st.flows).toEqual([
      {
        role: 'pgm', sourceId: null, mixerInput: null, tamsKey: `${PROD}/pgm`, label: 'Match – PGM',
        tamsFlowId: 'tf-pgm-x', lastSegmentEnd: '1795950001:0', lastSegmentAt: new Date(T0).toISOString(),
        state: 'writing', lastError: null,
      },
      {
        role: 'iso', sourceId: 'src-2', mixerInput: 'video_in_2', tamsKey: `${PROD}/src/src-2`, label: 'Match – Cam 2',
        tamsFlowId: 'tf-2-x', lastSegmentEnd: '1795950001:0', lastSegmentAt: new Date(T0).toISOString(),
        state: 'writing', lastError: null,
      },
    ]);
    expect(JSON.stringify(st)).not.toContain('b-tams-');
  });

  it('is degraded while any flow is still starting', async () => {
    startTamsCaptureTracking(PROD, FLOW);
    const send = await openSocket();
    send(segment('b-tams-pgm-x', 1795950001));
    const st = status();
    expect(st.state).toBe('degraded');
    expect(st.flows.map((f) => f.state)).toEqual(['writing', 'starting']);
  });

  it("gateway storage refuses every write (#648): a TamsError, then no segment — error and degraded, never capturing, while the production is active", async () => {
    startTamsCaptureTracking(PROD, FLOW);
    const send = await openSocket();
    // Healthy for 10 segments.
    for (let i = 1; i <= 10; i++) {
      send(segment('b-tams-pgm-x', 1795950000 + i));
      send(segment('b-tams-2-x', 1795950000 + i));
      await vi.advanceTimersByTimeAsync(S);
    }
    expect(status().state).toBe('capturing');

    // MinIO behind the gateway is full: Strom's uploader reports the first
    // failure once ("segment upload failed, parked for retry: …") and then
    // parks every segment quietly (uploader.rs upload_segment @ 1654bec).
    send(tamsError('b-tams-pgm-x', 'segment upload failed, parked for retry: presigned PUT: HTTP 507 Insufficient Storage (XMinioStorageFull)'));
    send(tamsError('b-tams-2-x', 'segment upload failed, parked for retry: presigned PUT: HTTP 507 Insufficient Storage (XMinioStorageFull)'));

    for (const after of [0, 4_000, 60_000, 3 * 3600_000]) {
      await vi.advanceTimersByTimeAsync(after);
      const st = status();
      expect(liveDoc().status).toBe('active');
      expect(st.state).toBe('degraded');
      expect(st.flows.every((f) => f.state === 'error')).toBe(true);
      expect(st.flows[0]!.lastError).toContain('XMinioStorageFull');
      // The last good segment is still reported.
      expect(st.flows[0]!.lastSegmentEnd).toBe('1795950010:0');
    }
  });

  it('segments stop with no error event (lost, or never sent): stalled after max(3 × S, 5000) ms, degraded', async () => {
    startTamsCaptureTracking(PROD, FLOW);
    const send = await openSocket();
    send(segment('b-tams-pgm-x', 1795950001));
    send(segment('b-tams-2-x', 1795950001));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(status().state).toBe('capturing');
    await vi.advanceTimersByTimeAsync(1);
    const st = status();
    expect(st.state).toBe('degraded');
    expect(st.flows.map((f) => f.state)).toEqual(['stalled', 'stalled']);
    expect(st.flows[0]!.lastError).toBeNull();
  });

  it('a capture that never writes reads stalled after the threshold, not starting forever', async () => {
    startTamsCaptureTracking(PROD, FLOW);
    await openSocket();
    expect(status().flows.map((f) => f.state)).toEqual(['starting', 'starting']);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(status()).toMatchObject({ state: 'degraded', flows: [{ state: 'stalled' }, { state: 'stalled' }] });
  });

  it('recovers: a segment after an error is writing again, and lastError clears from the view', async () => {
    startTamsCaptureTracking(PROD, FLOW);
    const send = await openSocket();
    send(segment('b-tams-pgm-x', 1795950001));
    send(segment('b-tams-2-x', 1795950001));
    send(tamsError('b-tams-2-x', 'gateway refused the credentials, segment parked until they are fixed: 403'));
    expect(status().flows.map((f) => f.state)).toEqual(['writing', 'error']);
    await vi.advanceTimersByTimeAsync(S);
    send(segment('b-tams-2-x', 1795950002));
    const st = status();
    expect(st.state).toBe('capturing');
    expect(st.flows[1]).toMatchObject({ state: 'writing', lastError: null, lastSegmentEnd: '1795950002:0' });
  });

  it('truncates the error text to 500 characters', async () => {
    startTamsCaptureTracking(PROD, FLOW);
    const send = await openSocket();
    send(tamsError('b-tams-pgm-x', 'x'.repeat(2000)));
    expect(status().flows[0]!.lastError!.length).toBeLessThanOrEqual(500);
  });

  it('replays the events received between flows.start and the subscription (held socket)', async () => {
    const hold = holdRecorderEvents();
    const send = await openSocket();
    send(segment('b-tams-pgm-x', 1795950001));
    send(tamsError('b-tams-2-x', 'segment rejected'));
    await vi.advanceTimersByTimeAsync(500);

    startTamsCaptureTracking(PROD, FLOW);
    hold.release();
    const st = status();
    expect(st.flows.map((f) => f.state)).toEqual(['writing', 'error']);
    expect(st.flows[0]!.lastSegmentAt).toBe(new Date(T0).toISOString());
  });

  it('ignores other flows and malformed frames', async () => {
    startTamsCaptureTracking(PROD, FLOW);
    const send = await openSocket();
    send(segment('b-tams-pgm-x', 1795950001, OTHER_FLOW));
    send({ type: 'TamsSegmentRegistered', data: { flow_id: FLOW, block_id: 'b-tams-pgm-x' } });
    send({ type: 'TamsError', data: { flow_id: FLOW } });
    expect(status().flows.map((f) => f.state)).toEqual(['starting', 'starting']);
  });

  it('stop unsubscribes and drops the state; a flow-scoped stop leaves a newer flow alone', async () => {
    startTamsCaptureTracking(PROD, FLOW);
    const send = await openSocket();
    send(segment('b-tams-pgm-x', 1795950001));
    expect(recorderEventSubscriberCount()).toBe(1);

    stopTamsCaptureTracking(PROD, OTHER_FLOW);
    expect(trackedTamsFlow(PROD)).toBe(FLOW);

    stopTamsCaptureTracking(PROD);
    expect(trackedTamsFlow(PROD)).toBeUndefined();
    expect(recorderEventSubscriberCount()).toBe(0);
    expect(tamsRuntimeLookup.block(FLOW, 'b-tams-pgm-x')).toBeUndefined();
  });

  it('is off once the production is no longer active, whatever the events said', () => {
    applyTamsEvent({ kind: 'segment', flowId: FLOW, blockId: 'b-tams-pgm-x', tamsFlowId: 't', timerange: '[0:0_1:0)', receivedAtMs: T0 });
    expect(tamsCaptureStatus(liveDoc({ status: 'ended' }), tamsRuntimeLookup).state).toBe('off');
  });

  it('without a runtime lookup every flow is starting (degraded)', () => {
    expect(tamsCaptureStatus(liveDoc(), NO_TAMS_RUNTIME, T0 + 1)).toMatchObject({
      state: 'degraded',
      flows: [{ state: 'starting' }, { state: 'starting' }],
    });
  });
});

describe('strom-recorder-events: TAMS dispatch', () => {
  it('passes TAMS events only to subscribers that take them, and recorder events only to theirs', async () => {
    const onFile = vi.fn();
    const onTams = vi.fn();
    subscribeRecorderEvents({ onFileChanged: onFile });
    subscribeRecorderEvents({ onTamsEvent: onTams });
    const send = await openSocket();
    send(segment('b-tams-pgm-x', 1795950001));
    send(tamsError('b-tams-pgm-x', 'boom'));
    send({ type: 'RecorderFileChanged', data: { flow_id: FLOW, block_id: 'rec', filename: 'a/b.mp4' } });
    expect(onTams).toHaveBeenCalledTimes(2);
    expect(onTams.mock.calls[0]![0]).toEqual({
      kind: 'segment', flowId: FLOW, blockId: 'b-tams-pgm-x', tamsFlowId: 'tf-pgm-x',
      timerange: '[1795950000:0_1795950001:0)', receivedAtMs: T0,
    });
    expect(onTams.mock.calls[1]![0]).toEqual({ kind: 'error', flowId: FLOW, blockId: 'b-tams-pgm-x', error: 'boom', receivedAtMs: T0 });
    expect(onFile).toHaveBeenCalledTimes(1);
  });

  it('keeps only the newest segment and error per block for replay, so recorder events are never crowded out', async () => {
    const hold = holdRecorderEvents();
    const send = await openSocket();
    send({ type: 'RecorderFileChanged', data: { flow_id: FLOW, block_id: 'rec', filename: 'p/part0.mp4' } });
    for (let i = 1; i <= 1500; i++) send(segment('b-tams-pgm-x', 1795950000 + i));

    const onFile = vi.fn();
    const onTams = vi.fn();
    subscribeRecorderEvents({ onFileChanged: onFile, onTamsEvent: onTams }, { replayFlowId: FLOW });
    hold.release();
    expect(onFile).toHaveBeenCalledTimes(1);
    expect(onTams).toHaveBeenCalledTimes(1);
    expect(onTams.mock.calls[0]![0]).toMatchObject({ kind: 'segment', timerange: '[1795951499:0_1795951500:0)' });
  });
});

describe('timerangeEnd', () => {
  it('reads the end of a TAMS timerange', () => {
    expect(timerangeEnd('[1795950000:0_1795950000:500000000)')).toBe('1795950000:500000000');
    expect(timerangeEnd('[1:0_2:0]')).toBe('2:0');
    expect(timerangeEnd('[1:0_)')).toBeNull();
    expect(timerangeEnd('garbage')).toBeNull();
  });
});
