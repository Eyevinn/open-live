/**
 * Unit tests for the on-demand source check (issue #738, spec
 * docs/specs/source-check.md): the check against a stubbed Strom and stubbed
 * CouchDB reads, timing under a fake clock, busy/cancel, cleanup layers and
 * the pure helpers.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ProductionDoc, SourceDoc } from '../db/types.js';
import { StromClientError } from '../lib/strom.js';
import {
  SourceChecks,
  buildCheckFlow,
  checkSummary,
  clearLastCheck,
  clearLastCheckForSources,
  padCapsSnapshot,
  persistCheckResult,
  selectSweepTargets,
  sourceCheckMode,
  srtDataReceived,
  srtTargetKey,
  videoFromPadCaps,
  type SourceCheckDeps,
  type SourceCheckOutcome,
  type SourceCheckResult,
  type SourceCheckStrom,
} from '../services/source-check.js';
import type { SrtStromInfo } from '../lib/srt-connect.js';

const BLOCK = 'b-check-input';
const PASS = 'supersecretpass1';

const CPU_VIDEO = 'video/x-raw, format=(string)I420, width=(int)1920, height=(int)1080, interlace-mode=(string)progressive, pixel-aspect-ratio=(fraction)1/1, framerate=(fraction)50/1';
const CUDA_VIDEO = 'video/x-raw(memory:CUDAMemory), format=(string)NV12, width=(int)1280, height=(int)720, interlace-mode=(string)interleaved, framerate=(fraction)30000/1001';
const audio = (ch: number): string => `audio/x-raw, format=(string)F32LE, layout=(string)interleaved, rate=(int)48000, channels=(int)${ch}`;

function padCaps(pads: Array<[string, string]>): Record<string, unknown> {
  return {
    [`${BLOCK}:decodebin`]: [
      { pad: 'sink', direction: 'sink', caps: 'video/mpegts, systemstream=(boolean)true' },
      ...pads.map(([pad, caps]) => ({ pad, direction: 'src', caps })),
    ],
  };
}

const FULL_FEED = padCaps([['src_0', CPU_VIDEO], ['src_1', audio(2)], ['src_2', audio(2)], ['src_3', audio(1)]]);

function source(overrides: Partial<SourceDoc> = {}): SourceDoc {
  return {
    _id: 'src-1', _rev: '1-a', type: 'source', name: 'cam1',
    address: `srt://cam.example.com:9000?passphrase=${PASS}`,
    streamType: 'srt', status: 'inactive', createdAt: 'x', updatedAt: 'x',
    ...overrides,
  };
}

function makeStrom(): SourceCheckStrom & { flows: { [K in keyof SourceCheckStrom['flows']]: ReturnType<typeof vi.fn> } } {
  return {
    flows: {
      create: vi.fn(async () => ({})),
      start: vi.fn(async () => ({})),
      padCaps: vi.fn(async () => ({})),
      srtStats: vi.fn(async () => ({ stats: { connections: {} } })),
      delete: vi.fn(async () => undefined),
      list: vi.fn(async () => ({ flows: [] })),
    },
  } as never;
}

const OK_CAPS: SrtStromInfo = { state: 'ok', srt: { modes: { listener: true, caller: true, rendezvous: true }, relays: [{ name: 'default', public: 'relay.example.com:7000' }] } };

function makeDeps(strom: SourceCheckStrom, docs: SourceDoc[] = [source()], overrides: Partial<SourceCheckDeps> = {}): SourceCheckDeps {
  const store = new Map(docs.map((d) => [d._id, d]));
  return {
    strom: async () => strom,
    getSource: async (id) => {
      const d = store.get(id);
      if (!d) throw Object.assign(new Error('not_found'), { statusCode: 404 });
      return d;
    },
    findLiveProductions: async () => [],
    getSources: async (ids) => ids.flatMap((id) => (store.has(id) ? [store.get(id)!] : [])),
    capabilities: async () => OK_CAPS,
    ownerId: 'owner-a',
    stromUrl: 'http://strom.example.com:7000',
    srtPublicHost: undefined,
    windowMs: 8000,
    maxConcurrent: 2,
    log: { warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as never,
    ...overrides,
  };
}

/** Run a check to completion under the fake clock. */
async function settle<T>(p: Promise<T>, maxMs = 30_000): Promise<T> {
  let done = false;
  let value: T;
  let error: unknown;
  p.then((v) => { done = true; value = v; }, (e: unknown) => { done = true; error = e; });
  for (let t = 0; t < maxMs && !done; t += 50) await vi.advanceTimersByTimeAsync(50);
  if (!done) throw new Error('check did not settle');
  if (error) throw error;
  return value!;
}

function body(outcome: SourceCheckOutcome): SourceCheckResult {
  expect(outcome.status).toBe(200);
  return outcome.body as SourceCheckResult;
}

/** A stub call that rejects like the Strom client when its timeout passes, and never answers otherwise. */
function hangUntilTimeout(): ReturnType<typeof vi.fn> {
  return vi.fn((...args: unknown[]) => new Promise((_resolve, reject) => {
    const timeoutMs = args.find((a) => typeof a === 'number') as number;
    setTimeout(() => reject(new StromClientError(0, `Strom did not answer within ${timeoutMs} ms`)), timeoutMs);
  }));
}

let checks: SourceChecks;

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2027-01-10T09:12:00.000Z') });
  checks = new SourceChecks();
});

afterEach(() => {
  checks.stopTimers();
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------

describe('sending', () => {
  it('answers picture size, frame rate and all audio tracks, exits early once two polls agree, and deletes the flow', async () => {
    const strom = makeStrom();
    strom.flows.padCaps.mockResolvedValue(FULL_FEED);
    const out = await settle(checks.check('src-1', makeDeps(strom)));
    const b = body(out);
    expect(b).toMatchObject({
      sourceId: 'src-1', result: 'sending', mode: 'caller', cleanup: 'done',
      video: { width: 1920, height: 1080, framerate: '50/1', interlaced: false },
      audioStreams: [{ index: 0, channels: 2 }, { index: 1, channels: 2 }, { index: 2, channels: 1 }],
    });
    expect(b.durationMs).toBeLessThan(2000);
    expect(strom.flows.padCaps).toHaveBeenCalledTimes(2);
    expect(strom.flows.srtStats).not.toHaveBeenCalled();
    const flowId = (strom.flows.create.mock.calls[0]![0] as { id: string }).id;
    expect(strom.flows.start).toHaveBeenCalledWith(flowId, expect.any(Number));
    expect(strom.flows.delete).toHaveBeenCalledWith(flowId, expect.any(Number));
    expect(checks.size).toBe(0);
  });

  it('builds the spec flow: client id, ephemeral, owner-tagged description, decrypted srt_uri, numeric latency, drained outputs', async () => {
    const strom = makeStrom();
    strom.flows.padCaps.mockResolvedValue(FULL_FEED);
    await settle(checks.check('src-1', makeDeps(strom, [source({ latency: 300 })])));
    const flow = strom.flows.create.mock.calls[0]![0] as Record<string, any>;
    expect(flow['id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(flow['name']).toBe('source-check-src-1');
    expect(flow['properties'].ephemeral).toBe(true);
    expect(flow['properties'].description).toMatch(/^source-check:owner-a:\d+:src-1$/);
    expect(flow['blocks'][0]).toMatchObject({
      id: BLOCK, block_definition_id: 'builtin.mpegtssrt_input',
      properties: { srt_uri: `srt://cam.example.com:9000?passphrase=${PASS}`, latency: 300 },
    });
    expect(flow['blocks'][0].properties).not.toHaveProperty('num_audio_tracks');
    expect(flow['elements'].map((e: { properties: unknown }) => e.properties)).toEqual([{ sync: false, async: false }, { sync: false, async: false }]);
    expect(flow['links']).toEqual([
      { from: `${BLOCK}:video_out`, to: 'e-check-video-drain:sink' },
      { from: `${BLOCK}:audio_out_0`, to: 'e-check-audio-drain:sink' },
    ]);
  });

  it('sends latency 125 as a number when the source has none', () => {
    const flow = buildCheckFlow({ flowId: 'f', sourceId: 's', ownerId: 'o', startedAtMs: 1, address: 'srt://h:1', latency: 125 }) as unknown as { blocks: Array<{ properties: { latency: unknown } }> };
    expect(flow.blocks[0]!.properties.latency).toBe(125);
    expect(typeof flow.blocks[0]!.properties.latency).toBe('number');
  });

  it('waits for an audio pad whose caps arrive a poll later', async () => {
    const strom = makeStrom();
    strom.flows.padCaps
      .mockResolvedValueOnce(padCaps([['src_0', CPU_VIDEO], ['src_1', 'NOT NEGOTIATED']]))
      .mockResolvedValue(padCaps([['src_0', CPU_VIDEO], ['src_1', audio(2)]]));
    const b = body(await settle(checks.check('src-1', makeDeps(strom))));
    expect(b).toMatchObject({ result: 'sending', audioStreams: [{ index: 0, channels: 2 }] });
    expect(strom.flows.padCaps).toHaveBeenCalledTimes(3);
  });

  it('answers an audio-only feed with video null', async () => {
    const strom = makeStrom();
    strom.flows.padCaps.mockResolvedValue(padCaps([['src_0', audio(2)]]));
    const b = body(await settle(checks.check('src-1', makeDeps(strom))));
    expect(b).toMatchObject({ result: 'sending', video: null, audioStreams: [{ index: 0, channels: 2 }] });
  });

  it('answers sending with what was negotiated when the pads never settle', async () => {
    const strom = makeStrom();
    let n = 0;
    strom.flows.padCaps.mockImplementation(async () => padCaps([['src_0', `${CPU_VIDEO}, seq=(int)${n++}`]]));
    const b = body(await settle(checks.check('src-1', makeDeps(strom))));
    expect(b).toMatchObject({ result: 'sending', video: { width: 1920 } });
    expect(b.durationMs).toBeGreaterThanOrEqual(7900);
    expect(b.durationMs).toBeLessThanOrEqual(15_000);
  });
});

describe('not sending', () => {
  it('caller with no SRT data: unreachable / no-connection within 15 s, flow deleted', async () => {
    const strom = makeStrom();
    strom.flows.srtStats.mockResolvedValue({ stats: { connections: { [`${BLOCK}:srtsrc`]: { connected: false } } } });
    const b = body(await settle(checks.check('src-1', makeDeps(strom))));
    expect(b).toMatchObject({ result: 'unreachable', reason: 'no-connection', mode: 'caller', cleanup: 'done' });
    expect(b.durationMs).toBeGreaterThanOrEqual(8000);
    expect(b.durationMs).toBeLessThanOrEqual(15_000);
    expect(strom.flows.delete).toHaveBeenCalledTimes(1);
    expect(checks.size).toBe(0);
  });

  it('caller with SRT data but nothing decoded: unreachable / no-media', async () => {
    const strom = makeStrom();
    strom.flows.srtStats.mockResolvedValue({ stats: { connections: { [`${BLOCK}:srtsrc`]: { connected: true } } } });
    const b = body(await settle(checks.check('src-1', makeDeps(strom))));
    expect(b).toMatchObject({ result: 'unreachable', reason: 'no-media' });
  });

  it('a completed handshake with no data reads connected:false: no-connection (caller), waiting-for-connection (listener)', async () => {
    const stats = { stats: { connections: { [`${BLOCK}:srtsrc`]: { connected: false, role: 'caller', callers: [] } } } };
    const caller = makeStrom();
    caller.flows.srtStats.mockResolvedValue(stats);
    expect(body(await settle(checks.check('src-1', makeDeps(caller))))).toMatchObject({ result: 'unreachable', reason: 'no-connection' });

    const listener = makeStrom();
    listener.flows.srtStats.mockResolvedValue(stats);
    const doc = source({ address: 'srt://:9001?mode=listener' });
    expect(body(await settle(checks.check('src-1', makeDeps(listener, [doc]))))).toMatchObject({ result: 'waiting-for-connection', mode: 'listener' });
  });

  it('listener with data but nothing decoded: no-media', async () => {
    const strom = makeStrom();
    strom.flows.srtStats.mockResolvedValue({ stats: { connections: { [`${BLOCK}:srtsrc`]: { connected: true } } } });
    const b = body(await settle(checks.check('src-1', makeDeps(strom, [source({ address: 'srt://:9001' })]))));
    expect(b).toMatchObject({ result: 'unreachable', reason: 'no-media', mode: 'listener' });
  });

  it('relay with no data: waiting-for-connection', async () => {
    const strom = makeStrom();
    const doc = source({ address: 'srt+relay://AbCdEfGhIjKlMnOpQr12' });
    const b = body(await settle(checks.check('src-1', makeDeps(strom, [doc]))));
    expect(b).toMatchObject({ result: 'waiting-for-connection', mode: 'relay' });
  });

  it('an unreadable srt-stats (older Strom: 404) counts as not connected', async () => {
    const strom = makeStrom();
    strom.flows.srtStats.mockRejectedValue(new StromClientError(404, 'Not Found'));
    const b = body(await settle(checks.check('src-1', makeDeps(strom))));
    expect(b).toMatchObject({ result: 'unreachable', reason: 'no-connection' });
  });

  it('pad-caps 404 after start: unreachable / flow-failed "the check flow stopped"', async () => {
    const strom = makeStrom();
    strom.flows.padCaps.mockRejectedValue(new StromClientError(404, 'Flow not running'));
    const b = body(await settle(checks.check('src-1', makeDeps(strom))));
    expect(b).toMatchObject({ result: 'unreachable', reason: 'flow-failed', detail: 'the check flow stopped' });
    expect(strom.flows.delete).toHaveBeenCalled();
  });

  it('Strom refusing to start: flow-failed with the passphrase scrubbed, and the flow deleted', async () => {
    const strom = makeStrom();
    strom.flows.start.mockRejectedValue(new StromClientError(500, `Failed to start — srtsrc uri=srt://cam.example.com:9000?passphrase=${PASS} refused`));
    const b = body(await settle(checks.check('src-1', makeDeps(strom))));
    expect(b).toMatchObject({ result: 'unreachable', reason: 'flow-failed' });
    expect((b as { detail: string }).detail).not.toContain(PASS);
    expect(strom.flows.padCaps).not.toHaveBeenCalled();
    expect(strom.flows.delete).toHaveBeenCalled();
  });

  it('Strom not answering the start: 503 Strom unavailable, flow deleted', async () => {
    const strom = makeStrom();
    strom.flows.start.mockRejectedValue(new StromClientError(0, 'Strom unreachable'));
    const out = await settle(checks.check('src-1', makeDeps(strom)));
    expect(out).toMatchObject({ status: 503, body: { error: 'Strom unavailable', statusCode: 503 } });
    expect(strom.flows.delete).toHaveBeenCalled();
  });
});

describe('answered before any flow', () => {
  it('unsupported-type for every stream type but srt, without touching Strom', async () => {
    for (const streamType of ['efp', 'whip', 'html', 'clip'] as const) {
      const strom = makeStrom();
      const b = body(await settle(checks.check('src-1', makeDeps(strom, [source({ streamType })]))));
      expect(b).toMatchObject({ result: 'unsupported-type', streamType });
      expect(strom.flows.create).not.toHaveBeenCalled();
    }
  });

  it('404 for a source that is not saved', async () => {
    const out = await settle(checks.check('src-nope', makeDeps(makeStrom())));
    expect(out).toEqual({ status: 404, body: { error: 'Source not found', statusCode: 404 } });
  });

  it('passphrase-unreadable when the stored passphrase does not decrypt', async () => {
    const strom = makeStrom();
    const b = body(await settle(checks.check('src-1', makeDeps(strom, [source({ address: 'srt://cam.example.com:9000?passphrase=encv1:AAAA' })]))));
    expect(b).toMatchObject({ result: 'unreachable', reason: 'passphrase-unreadable', cleanup: 'done' });
    expect(strom.flows.create).not.toHaveBeenCalled();
    expect(checks.size).toBe(0);
  });

  it('address-not-allowed when the stored address fails today\'s rules', async () => {
    const strom = makeStrom();
    const b = body(await settle(checks.check('src-1', makeDeps(strom, [source({ address: 'srt://10.0.0.5:9000' })]))));
    expect(b).toMatchObject({ result: 'unreachable', reason: 'address-not-allowed' });
    expect(strom.flows.create).not.toHaveBeenCalled();
  });

  it('strom-cannot-receive for a listener when Strom reports listener mode unsupported', async () => {
    const strom = makeStrom();
    const caps: SrtStromInfo = { state: 'ok', srt: { modes: { listener: false, caller: true, rendezvous: true }, relays: [] } };
    const b = body(await settle(checks.check('src-1', makeDeps(strom, [source({ address: 'srt://:9001' })], { capabilities: async () => caps }))));
    expect(b).toMatchObject({ result: 'unreachable', reason: 'strom-cannot-receive', detail: 'srt-listener-unsupported', mode: 'listener' });
    expect(strom.flows.create).not.toHaveBeenCalled();
  });

  it('strom-cannot-receive for a relay address when Strom reports no relay', async () => {
    const strom = makeStrom();
    const caps: SrtStromInfo = { state: 'ok', srt: { modes: { listener: true, caller: true, rendezvous: true }, relays: [] } };
    const doc = source({ address: 'srt+relay://AbCdEfGhIjKlMnOpQr12' });
    const b = body(await settle(checks.check('src-1', makeDeps(strom, [doc], { capabilities: async () => caps }))));
    expect(b).toMatchObject({ result: 'unreachable', reason: 'strom-cannot-receive', detail: 'srt-relay-not-configured' });
  });
});

describe('busy', () => {
  it('live: the source is in an active or activating production; no flow', async () => {
    const strom = makeStrom();
    const prod = { _id: 'prod-abc', sources: [{ sourceId: 'src-1', mixerInput: 'video_in_0' }] } as Pick<ProductionDoc, '_id' | 'sources'>;
    const b = body(await settle(checks.check('src-1', makeDeps(strom, undefined, { findLiveProductions: async () => [prod] }))));
    expect(b).toMatchObject({ result: 'busy', reason: 'live', productionId: 'prod-abc' });
    expect(strom.flows.create).not.toHaveBeenCalled();
    expect(checks.size).toBe(0);
  });

  it('address-in-use: another source with the same SRT target (passphrase aside) is live', async () => {
    const strom = makeStrom();
    const other = source({ _id: 'src-2', address: 'srt://CAM.example.com:9000?passphrase=differentpass1' });
    const prod = { _id: 'prod-abc', sources: [{ sourceId: 'src-2', mixerInput: 'video_in_0' }] } as Pick<ProductionDoc, '_id' | 'sources'>;
    const b = body(await settle(checks.check('src-1', makeDeps(strom, [source(), other], { findLiveProductions: async () => [prod] }))));
    expect(b).toMatchObject({ result: 'busy', reason: 'address-in-use', productionId: 'prod-abc', otherSourceId: 'src-2' });
    expect(strom.flows.create).not.toHaveBeenCalled();
  });

  it('checking: a check of this source is already running; check-limit: the instance cap is reached', async () => {
    const strom = makeStrom();
    const deps = makeDeps(strom, [source(), source({ _id: 'src-2', address: 'srt://cam2.example.com:9000' }), source({ _id: 'src-3', address: 'srt://cam3.example.com:9000' })]);
    const first = checks.check('src-1', deps);
    await vi.advanceTimersByTimeAsync(10);
    expect(body(await checks.check('src-1', deps))).toMatchObject({ result: 'busy', reason: 'checking' });
    const second = checks.check('src-2', deps);
    await vi.advanceTimersByTimeAsync(10);
    expect(body(await checks.check('src-3', deps))).toMatchObject({ result: 'busy', reason: 'check-limit' });
    await settle(Promise.all([first, second]));
    expect(checks.size).toBe(0);
  });

  it('registers before it reads productions (so activation always finds it or it sees activating)', async () => {
    const strom = makeStrom();
    let sizeDuringRead = -1;
    const deps = makeDeps(strom, undefined, { findLiveProductions: async () => { sizeDuringRead = checks.size; return []; } });
    await settle(checks.check('src-1', deps));
    expect(sizeDuringRead).toBe(1);
  });

  it('production-starting: activation cancels a running check, waits for its delete, then goes on', async () => {
    const strom = makeStrom();
    let releaseDelete!: () => void;
    strom.flows.delete.mockImplementation(() => new Promise<void>((resolve) => { releaseDelete = resolve; }));
    const running = checks.check('src-1', makeDeps(strom));
    await vi.advanceTimersByTimeAsync(1000);
    expect(strom.flows.padCaps).toHaveBeenCalled();

    let cancelled: boolean | undefined;
    const cancel = checks.cancel(['src-1', 'src-other'], 'prod-new', { timeoutMs: 5000 }).then((v) => { cancelled = v; });
    await vi.advanceTimersByTimeAsync(100);
    expect(strom.flows.delete).toHaveBeenCalled();
    expect(cancelled).toBeUndefined(); // still waiting for the delete
    releaseDelete();
    await settle(cancel);
    expect(cancelled).toBe(true);
    expect(body(await running)).toMatchObject({ result: 'busy', reason: 'production-starting', productionId: 'prod-new' });
    expect(checks.size).toBe(0);
  });

  it('activation stops waiting after its timeout when Strom does not answer the delete', async () => {
    const strom = makeStrom();
    strom.flows.delete.mockImplementation(hangUntilTimeout());
    void checks.check('src-1', makeDeps(strom));
    await vi.advanceTimersByTimeAsync(1000);
    const log = { warn: vi.fn() };
    const result = await settle(checks.cancel(['src-1'], 'prod-new', { timeoutMs: 5000, log }));
    expect(result).toBe(false);
    expect(log.warn).toHaveBeenCalled();
  });

  it('cancel with no running check resolves at once', async () => {
    await expect(checks.cancel(['src-1'], 'prod-x', { timeoutMs: 5000 })).resolves.toBe(true);
  });
});

describe('timing: the 15 s ceiling', () => {
  it('a cold capabilities read is cut at 1 s and counts as unknown', async () => {
    const strom = makeStrom();
    strom.flows.padCaps.mockResolvedValue(FULL_FEED);
    const t0 = Date.now();
    let createdAt = 0;
    strom.flows.create.mockImplementation(async () => { createdAt = Date.now(); return {}; });
    const b = body(await settle(checks.check('src-1', makeDeps(strom, undefined, { capabilities: () => new Promise(() => undefined) }))));
    expect(b.result).toBe('sending');
    expect(createdAt - t0).toBeGreaterThanOrEqual(1000);
    expect(createdAt - t0).toBeLessThan(1100);
  });

  it('a pre-flow step past t0 + 2 s answers 503 "Source check could not start", creates nothing and unregisters', async () => {
    const strom = makeStrom();
    const out = await settle(checks.check('src-1', makeDeps(strom, undefined, { findLiveProductions: () => new Promise(() => undefined) })));
    expect(out).toEqual({ status: 503, body: { error: 'Source check could not start', statusCode: 503 } });
    expect(strom.flows.create).not.toHaveBeenCalled();
    expect(checks.size).toBe(0);
  });

  it('every Strom call hanging to its timeout still answers by t0 + 15 s, each timeout clamped to its mark', async () => {
    const strom = makeStrom();
    const t0 = Date.now();
    const calls: Array<{ name: string; at: number; timeoutMs: number }> = [];
    const record = (name: string, answer: 'late-ok' | 'timeout') => vi.fn((...args: unknown[]) => {
      const timeoutMs = args.find((a) => typeof a === 'number') as number;
      calls.push({ name, at: Date.now() - t0, timeoutMs });
      return new Promise((resolve, reject) => setTimeout(
        () => (answer === 'late-ok' ? resolve({}) : reject(new StromClientError(0, 'timeout'))),
        answer === 'late-ok' ? timeoutMs - 1 : timeoutMs,
      ));
    });
    strom.flows.create = record('create', 'late-ok') as never;
    strom.flows.start = record('start', 'late-ok') as never;
    strom.flows.padCaps = record('padCaps', 'timeout') as never;
    strom.flows.srtStats = record('srtStats', 'timeout') as never;
    strom.flows.delete = record('delete', 'timeout') as never;
    const deps = makeDeps(strom, undefined, { windowMs: 11_000, capabilities: () => new Promise(() => undefined) });
    const out = await settle(checks.check('src-1', deps));
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThanOrEqual(15_000);
    expect(body(out)).toMatchObject({ result: 'unreachable', reason: 'no-connection', cleanup: 'pending' });
    const end = (c: { at: number; timeoutMs: number }): number => c.at + c.timeoutMs;
    const create = calls.find((c) => c.name === 'create')!;
    expect(create.timeoutMs).toBeLessThanOrEqual(3000);
    expect(end(create)).toBeLessThanOrEqual(5000);
    expect(end(calls.find((c) => c.name === 'start')!)).toBeLessThanOrEqual(8000);
    const polls = calls.filter((c) => c.name === 'padCaps');
    expect(polls.length).toBeGreaterThan(0);
    for (const p of polls) {
      expect(p.timeoutMs).toBeLessThanOrEqual(1000);
      expect(end(p)).toBeLessThanOrEqual(11_500);
    }
    expect(end(calls.find((c) => c.name === 'srtStats')!)).toBeLessThanOrEqual(12_500);
    expect(end(calls.find((c) => c.name === 'delete')!)).toBeLessThanOrEqual(15_000);
    // The flow stays registered (and the source busy) until the retry deletes it.
    expect(checks.size).toBe(1);
  });
});

describe('cleanup', () => {
  it('create timing out: 503, the registered flow id goes to the retry list, and a later retry releases it', async () => {
    const strom = makeStrom();
    strom.flows.create.mockImplementation(hangUntilTimeout());
    strom.flows.delete.mockRejectedValueOnce(new StromClientError(0, 'unreachable'));
    const out = await settle(checks.check('src-1', makeDeps(strom)));
    expect(out).toMatchObject({ status: 503, body: { error: 'Strom unavailable' } });
    const flowId = (strom.flows.create.mock.calls[0]![0] as { id: string }).id;
    expect(checks.pendingFlowIds()).toEqual([flowId]);
    expect(body(await checks.check('src-1', makeDeps(strom)))).toMatchObject({ result: 'busy', reason: 'checking' });
    await vi.advanceTimersByTimeAsync(5000); // retry tick: delete answers now
    expect(checks.pendingFlowIds()).toEqual([]);
    expect(checks.size).toBe(0);
  });

  it('a delete that times out answers cleanup: pending; the retry treats 404 as done', async () => {
    const strom = makeStrom();
    strom.flows.padCaps.mockResolvedValue(FULL_FEED);
    strom.flows.delete.mockImplementationOnce(hangUntilTimeout()).mockRejectedValue(new StromClientError(404, 'not found'));
    const b = body(await settle(checks.check('src-1', makeDeps(strom))));
    expect(b).toMatchObject({ result: 'sending', cleanup: 'pending' });
    expect(checks.size).toBe(1);
    await checks.retryPendingDeletes();
    expect(checks.size).toBe(0);
  });

  it('the retry gives up after 60 s and leaves the flow to the sweep', async () => {
    const strom = makeStrom();
    strom.flows.padCaps.mockResolvedValue(FULL_FEED);
    strom.flows.delete.mockRejectedValue(new StromClientError(503, 'busy'));
    await settle(checks.check('src-1', makeDeps(strom)));
    expect(checks.size).toBe(1);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(checks.size).toBe(0);
    expect(checks.pendingFlowIds()).toEqual([]);
  });

  it('the sweep deletes only this owner\'s check flows, never a registered young one (create in flight)', async () => {
    const strom = makeStrom();
    let finishCreate!: () => void;
    strom.flows.create.mockImplementation(() => new Promise((resolve) => { finishCreate = () => resolve({}); }));
    strom.flows.padCaps.mockResolvedValue(FULL_FEED);
    const running = checks.check('src-1', makeDeps(strom));
    await vi.advanceTimersByTimeAsync(10);
    const flowId = (strom.flows.create.mock.calls[0]![0] as { id: string }).id;
    const now = Date.now();
    strom.flows.list.mockResolvedValue({ flows: [
      { id: flowId, name: 'x', properties: { description: `source-check:owner-a:${now}:src-1` } },
      { id: 'orphan', name: 'x', properties: { description: `source-check:owner-a:${now}:src-9` } },
      { id: 'old', name: 'x', properties: { description: `source-check:owner-a:${now - 31_000}:src-8` } },
      { id: 'other-owner', name: 'x', properties: { description: `source-check:owner-b:${now - 99_000}:src-1` } },
      { id: 'production', name: 'x', properties: { description: 'prod:prod-1' } },
    ] });
    const log = { warn: vi.fn(), info: vi.fn() };
    const deleted = await checks.sweep(strom, 'owner-a', log);
    expect(deleted.sort()).toEqual(['old', 'orphan']);
    finishCreate();
    await settle(running);
  });

  it('the startup sweep deletes every check flow of this owner; Strom unreachable is skipped', async () => {
    const strom = makeStrom();
    strom.flows.list.mockResolvedValue({ flows: [
      { id: 'a', name: 'x', properties: { description: `source-check:owner-a:${Date.now()}:src-1` } },
      { id: 'b', name: 'x', properties: { description: `source-check:owner-b:${Date.now()}:src-1` } },
    ] });
    const log = { warn: vi.fn(), info: vi.fn() };
    expect(await checks.sweep(strom, 'owner-a', log, { all: true })).toEqual(['a']);
    strom.flows.list.mockRejectedValue(new StromClientError(0, 'down'));
    expect(await checks.sweep(strom, 'owner-a', log, { all: true })).toEqual([]);
    expect(log.warn).toHaveBeenCalled();
  });

  it('shutdown aborts running checks and waits for their deletes', async () => {
    const strom = makeStrom();
    const running = checks.check('src-1', makeDeps(strom));
    await vi.advanceTimersByTimeAsync(1000);
    await settle(checks.shutdown(3000));
    expect(strom.flows.delete).toHaveBeenCalled();
    expect(await running).toMatchObject({ status: 503 });
  });
});

describe('persistence (lastCheck, saved audio streams)', () => {
  function db(doc: SourceDoc) {
    const store = new Map([[doc._id, doc]]);
    return {
      store,
      get: vi.fn(async (id: string) => {
        const d = store.get(id);
        if (!d) throw Object.assign(new Error('not_found'), { statusCode: 404 });
        return d;
      }),
      insert: vi.fn(async (d: SourceDoc) => { store.set(d._id, d); return { ok: true }; }),
    };
  }
  const log = { warn: vi.fn() } as never;
  const sending: SourceCheckResult = {
    sourceId: 'src-1', result: 'sending', checkedAt: '2027-01-10T09:12:03.512Z', durationMs: 4180, mode: 'caller',
    video: { width: 1920, height: 1080, framerate: '50/1', interlaced: false },
    audioStreams: [{ index: 0, channels: 2 }, { index: 1, channels: 2 }], cleanup: 'done',
  };

  it('a sending result writes lastCheck and the step-1 saved list', async () => {
    const d = db(source());
    await persistCheckResult(d, source(), sending, log);
    const saved = d.store.get('src-1')!;
    expect(saved.lastCheck).toEqual({ result: 'sending', video: sending.result === 'sending' ? sending.video : null, checkedAt: sending.checkedAt });
    expect(saved.lastAudioStreams?.streams).toEqual([{ index: 0, channels: 2 }, { index: 1, channels: 2 }]);
  });

  it('unreachable and waiting-for-connection write lastCheck only', async () => {
    const d = db(source());
    await persistCheckResult(d, source(), { sourceId: 'src-1', result: 'unreachable', reason: 'no-connection', mode: 'caller', checkedAt: 't', durationMs: 1, cleanup: 'done' }, log);
    expect(d.store.get('src-1')!.lastCheck).toEqual({ result: 'unreachable', reason: 'no-connection', checkedAt: 't' });
    expect(d.store.get('src-1')!.lastAudioStreams).toBeUndefined();
    expect(checkSummary({ sourceId: 's', result: 'waiting-for-connection', mode: 'listener', checkedAt: 't', durationMs: 1, cleanup: 'done' }))
      .toEqual({ result: 'waiting-for-connection', checkedAt: 't' });
  });

  it('busy and unsupported-type are not written', async () => {
    const d = db(source());
    await persistCheckResult(d, source(), { sourceId: 'src-1', result: 'busy', reason: 'live', checkedAt: 't', durationMs: 1 }, log);
    await persistCheckResult(d, source(), { sourceId: 'src-1', result: 'unsupported-type', streamType: 'whip', checkedAt: 't', durationMs: 1 }, log);
    expect(d.insert).not.toHaveBeenCalled();
  });

  it('skips the write when the address or stream type changed since the check read the doc', async () => {
    const d = db(source({ address: 'srt://other.example.com:9000' }));
    await persistCheckResult(d, source(), sending, log);
    expect(d.insert).not.toHaveBeenCalled();
    const e = db(source({ streamType: 'efp' }));
    await persistCheckResult(e, source(), sending, log);
    expect(e.insert).not.toHaveBeenCalled();
  });

  it('clearLastCheck removes it (guarded on address); clearLastCheckForSources removes it from each source', async () => {
    const withCheck = source({ lastCheck: { result: 'unreachable', reason: 'no-connection', checkedAt: 't' } });
    const d = db(withCheck);
    await clearLastCheck(d, withCheck, log);
    expect(d.store.get('src-1')!.lastCheck).toBeUndefined();

    const moved = db({ ...withCheck, address: 'srt://other.example.com:9000' });
    await clearLastCheck(moved, withCheck, log);
    expect(moved.insert).not.toHaveBeenCalled();

    const e = db(withCheck);
    await clearLastCheckForSources(e, ['src-1', 'src-missing', 'src-1'], { warn: vi.fn() });
    expect(e.insert).toHaveBeenCalledTimes(1);
    expect(e.store.get('src-1')!.lastCheck).toBeUndefined();
  });
});

describe('helpers', () => {
  it('videoFromPadCaps reads CPU and CUDA caps, 0/1 as null, interlaced, and skips pads without dimensions', () => {
    expect(videoFromPadCaps(FULL_FEED, BLOCK)).toEqual({ width: 1920, height: 1080, framerate: '50/1', interlaced: false });
    expect(videoFromPadCaps(padCaps([['src_0', CUDA_VIDEO]]), BLOCK)).toEqual({ width: 1280, height: 720, framerate: '30000/1001', interlaced: true });
    expect(videoFromPadCaps(padCaps([['src_0', 'video/x-raw, width=640, height=360, framerate=0/1, interlace-mode=mixed']]), BLOCK))
      .toEqual({ width: 640, height: 360, framerate: null, interlaced: true });
    expect(videoFromPadCaps(padCaps([['src_0', 'video/x-raw, format=(string)I420']]), BLOCK)).toBeNull();
    expect(videoFromPadCaps(padCaps([['src_0', 'NOT NEGOTIATED']]), BLOCK)).toBeNull();
    expect(videoFromPadCaps({}, BLOCK)).toBeNull();
  });

  it('padCapsSnapshot counts negotiated streams and changes signature when a pad changes', () => {
    const a = padCapsSnapshot(FULL_FEED, BLOCK);
    expect(a.count).toBe(4);
    const b = padCapsSnapshot(padCaps([['src_0', CPU_VIDEO], ['src_1', audio(2)]]), BLOCK);
    expect(b.signature).not.toBe(a.signature);
    expect(padCapsSnapshot(padCaps([['src_0', 'NOT NEGOTIATED']]), BLOCK).count).toBe(0);
  });

  it('srtDataReceived reads connected on the check input only', () => {
    expect(srtDataReceived({ stats: { connections: { [`${BLOCK}:srtsrc`]: { connected: true } } } }, BLOCK)).toBe(true);
    expect(srtDataReceived({ stats: { connections: { [`${BLOCK}:srtsrc`]: { connected: false } } } }, BLOCK)).toBe(false);
    expect(srtDataReceived({ stats: { connections: { 'b-other:srtsrc': { connected: true } } } }, BLOCK)).toBe(false);
    expect(srtDataReceived(undefined, BLOCK)).toBe(false);
  });

  it('srtTargetKey ignores passphrase/pbkeylen and case, keys listeners by port and relays by id', () => {
    expect(srtTargetKey('srt://Cam.example.com:9000?passphrase=a1234567890&pbkeylen=16&streamid=x'))
      .toBe(srtTargetKey('srt://cam.example.com:9000?streamid=x&passphrase=b1234567890'));
    expect(srtTargetKey('srt://cam.example.com:9000?streamid=x')).not.toBe(srtTargetKey('srt://cam.example.com:9000?streamid=y'));
    expect(srtTargetKey('srt://:9001?mode=listener')).toBe('listener:9001');
    expect(srtTargetKey('srt://:9001')).toBe('listener:9001');
    expect(srtTargetKey('srt+relay://AbCdEfGhIjKlMnOpQr12@eu?passphrase=x')).toBe('relay:AbCdEfGhIjKlMnOpQr12');
    expect(srtTargetKey('https://example.com')).toBeNull();
  });

  it('sourceCheckMode maps addresses to caller / listener / rendezvous / relay', () => {
    expect(sourceCheckMode('srt://h.example.com:1')).toBe('caller');
    expect(sourceCheckMode('srt://:1')).toBe('listener');
    expect(sourceCheckMode('srt://h.example.com:1?mode=rendezvous')).toBe('rendezvous');
    expect(sourceCheckMode('srt+relay://AbCdEfGhIjKlMnOpQr12')).toBe('relay');
  });

  it('selectSweepTargets: own owner only; older than 30 s or unregistered; all at startup', () => {
    const now = 100_000;
    const flows = [
      { id: 'young-registered', properties: { description: `source-check:o:${now - 1000}:s` } },
      { id: 'young-unregistered', properties: { description: `source-check:o:${now - 1000}:s` } },
      { id: 'old-registered', properties: { description: `source-check:o:${now - 31_000}:s:with:colons` } },
      { id: 'other', properties: { description: `source-check:o2:${now - 99_000}:s` } },
      { id: 'no-desc' },
    ];
    const registered = new Set(['young-registered', 'old-registered']);
    expect(selectSweepTargets(flows, 'o', registered, now)).toEqual(['young-unregistered', 'old-registered']);
    expect(selectSweepTargets(flows, 'o', registered, now, { all: true })).toEqual(['young-registered', 'young-unregistered', 'old-registered']);
  });
});
