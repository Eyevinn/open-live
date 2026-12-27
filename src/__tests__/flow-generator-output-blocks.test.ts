/**
 * The flow generator's output block map (issue #703, spec
 * docs/specs/output-failure-reporting.md §4.1, ADR-016 D1):
 *  - every owning block of an output part maps to exactly that part, by its
 *    full id (never the 8-character slug);
 *  - helpers map to every part they feed: the program recorder's audio
 *    encoder, the input recorder's queues and encoder, `Enc PGM` (recorder,
 *    RTMP, SRT) and `Enc View` (WHEP outputs only — not guest returns or the
 *    template's PGM Output);
 *  - two outputs whose ids end in the same 8 alphanumerics get distinct ids;
 *  - the virtual `__whep__` output has a fixed name.
 * Strom and CouchDB are mocked.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { OutputBlockRef, OutputDoc } from '../db/types.js';

vi.hoisted(() => {
  process.env['RTMP_CREDENTIALS_KEY'] = Buffer.alloc(32, 7).toString('base64');
});

const SOURCES: Record<string, Record<string, unknown>> = {
  'src-srt': { _id: 'src-srt', type: 'source', name: 'Camera 1', streamType: 'srt', address: 'srt://10.0.0.1:9000?mode=caller', latency: 125 },
  'src-srt2': { _id: 'src-srt2', type: 'source', name: 'Camera 2', streamType: 'srt', address: 'srt://10.0.0.2:9000?mode=caller', latency: 125 },
};

vi.mock('../db/index.js', () => ({
  getSourcesDb: () => ({
    get: vi.fn(async (id: string) => {
      const doc = SOURCES[id];
      if (!doc) throw Object.assign(new Error('not found'), { statusCode: 404 });
      return { ...doc };
    }),
  }),
  getGraphicsDb: () => ({ get: vi.fn().mockRejectedValue(new Error('not found')) }),
}));

vi.mock('../services/port-reservation.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/port-reservation.js')>();
  return { ...actual, assignPortsToFlow: vi.fn(), unassignPortsFromFlow: vi.fn() };
});

import { activateStromFlow, VIRTUAL_WHEP_OUTPUT_NAME } from '../lib/flow-generator.js';
import { encryptStreamKey } from '../lib/rtmp-credentials-crypto.js';

type Flow = {
  blocks: Array<Record<string, unknown>>;
  elements: Array<Record<string, unknown>>;
  links: Array<{ from: string; to: string }>;
};

function makeStrom(blockIds: string[]) {
  const captured: Flow[] = [];
  return {
    strom: {
      blocks: { list: vi.fn().mockResolvedValue({ blocks: blockIds.map((id) => ({ id })) }) },
      flows: {
        create: vi.fn().mockImplementation((flow: Flow) => {
          captured.push(flow);
          return Promise.resolve({ flow: { id: 'flow-ob-1' } });
        }),
        start: vi.fn().mockResolvedValue({}),
        delete: vi.fn().mockResolvedValue({}),
      },
    },
    captured,
  };
}

type Assignment = { sourceId: string; mixerInput: string; record?: 'transcode'; returnFeed?: { synced: 'program-minus' } };

function production(sources: Assignment[], outputIds: string[], values: Record<string, unknown> = {}) {
  return {
    _id: 'prod-ob-1',
    _rev: '1-abc',
    type: 'production',
    name: 'Blocks',
    status: 'inactive',
    sources,
    outputAssignments: outputIds.map((outputId) => ({ outputId })),
    graphicAssignments: [],
    values,
    pipeline: { stromConfig: null, status: 'stopped' },
    graphics: [],
    macros: [],
    tally: { pgm: null, pvw: null },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

const base = { type: 'output' as const, createdAt: '', updatedAt: '' };
const rtmpOut = (): OutputDoc => ({
  ...base, _id: 'output-rtmp-aaaa1111', name: 'YouTube', outputType: 'rtmp',
  rtmp: { platform: 'youtube', ingestUrl: 'rtmp://a.rtmp.youtube.com/live2', streamKeyEnc: encryptStreamKey('yt-key-123456') },
});
const srtOut = (): OutputDoc => ({ ...base, _id: 'output-srt-bbbb2222', name: 'Venue', outputType: 'mpegtssrt', url: 'srt://10.0.0.9:9000?mode=caller' });
const whepOut = (): OutputDoc => ({ ...base, _id: 'output-whep-cccc3333', name: 'Viewers', outputType: 'whep' });
const recOut = (): OutputDoc => ({ ...base, _id: 'output-rec-dddd4444', name: 'VOD', outputType: 'recording' });

const refOf = (o: OutputDoc, input?: Partial<OutputBlockRef>): OutputBlockRef => ({
  outputId: o._id, outputType: o.outputType, outputName: o.name, mixerInput: null, sourceId: null, sourceName: null, ...input,
});

async function build(sources: Assignment[], outs: OutputDoc[], blockIds: string[], values: Record<string, unknown> = {}) {
  const { strom, captured } = makeStrom(blockIds);
  const result = await activateStromFlow(production(sources, outs.map((o) => o._id), values) as never, strom as never, 'http://localhost:7000', outs);
  return { result, flow: captured[0]! };
}

const idOf = (flow: Flow, prefix: string) => {
  const ids = [...flow.blocks.map((b) => String(b['id'])), ...flow.elements.map((e) => String(e['id']))].filter((id) => id.startsWith(prefix));
  expect(ids).toHaveLength(1);
  return ids[0]!;
};
const namedEncoder = (flow: Flow, name: string) =>
  flow.blocks.find((b) => b['block_definition_id'] === 'builtin.videoenc' && b['name'] === name)?.['id'] as string | undefined;
const sortRefs = (refs: OutputBlockRef[] | undefined) => [...(refs ?? [])].sort((a, b) => a.outputId.localeCompare(b.outputId));

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env['RECORDING_BLOCK'];
});

describe('outputBlocks: owning blocks and helpers (spec §4.1)', () => {
  it('maps each output block to its own output, helpers to every output they feed, and nothing else', async () => {
    const rtmp = rtmpOut(); const srt = srtOut(); const whep = whepOut(); const rec = recOut();
    const { result, flow } = await build(
      [{ sourceId: 'src-srt', mixerInput: 'video_in_0', returnFeed: { synced: 'program-minus' } }, { sourceId: 'src-srt2', mixerInput: 'video_in_1' }],
      [rtmp, srt, whep, rec],
      ['builtin.recorder', 'builtin.audioenc'],
    );
    const map = result.outputBlocks;

    expect(map[idOf(flow, 'b-out-aaaa1111-')]).toEqual([refOf(rtmp)]);
    expect(map[idOf(flow, 'b-out-bbbb2222-')]).toEqual([refOf(srt)]);
    expect(map[idOf(flow, 'b-out-cccc3333-')]).toEqual([refOf(whep)]);
    expect(map[idOf(flow, 'b-out-dddd4444-')]).toEqual([refOf(rec)]);
    // The program recorder's audio encoder (builtin.recorder path).
    expect(map[idOf(flow, 'b-rec-aenc-dddd4444-')]).toEqual([refOf(rec)]);

    // Enc PGM feeds the recorder, RTMP and SRT; Enc View the WHEP output only.
    const encPgm = namedEncoder(flow, 'Enc PGM');
    const encView = namedEncoder(flow, 'Enc View');
    expect(encPgm).toBeDefined();
    expect(encView).toBeDefined();
    expect(sortRefs(map[encPgm!])).toEqual(sortRefs([refOf(rtmp), refOf(srt), refOf(rec)]));
    expect(map[encView!]).toEqual([refOf(whep)]);

    // Every key is a block or element of this flow; returns, previews, the mixer and inputs are not mapped.
    const ids = new Set([...flow.blocks.map((b) => String(b['id'])), ...flow.elements.map((e) => String(e['id']))]);
    for (const key of Object.keys(map)) expect(ids.has(key)).toBe(true);
    expect(Object.keys(map).some((k) => /^b-(return|preview|input|offset|clip)-/.test(k))).toBe(false);
    expect(Object.keys(map)).not.toContain(result.mixerBlockId);
    expect(Object.keys(map)).not.toContain(result.audioMixerBlockId);
  });

  it('an input recording maps its queues, encoder and recorder to (recording output, stored mixer input, source)', async () => {
    const rec = recOut();
    const { result, flow } = await build(
      [{ sourceId: 'src-srt', mixerInput: 'video_in_0' }, { sourceId: 'src-srt2', mixerInput: 'video_in_2', record: 'transcode' }],
      [rec],
      ['builtin.recorder', 'builtin.audioenc', 'builtin.liverecorder'],
    );
    const map = result.outputBlocks;
    const sourceName = result.inputRecorders[0]!.sourceName;
    const inputRef = refOf(rec, { mixerInput: 'video_in_2', sourceId: 'src-srt2', sourceName });
    for (const prefix of ['e-inrec-vq-2-', 'e-inrec-aq-2-', 'b-inrec-venc-2-', 'b-inrec-2-']) {
      expect(map[idOf(flow, prefix)]).toEqual([inputRef]);
    }
    // The program recording (Live Recorder) is the program feed of the same output.
    expect(map[idOf(flow, 'b-out-dddd4444-')]).toEqual([refOf(rec)]);
  });

  it('two outputs whose ids end in the same 8 alphanumerics get distinct block ids and one ref each', async () => {
    const a: OutputDoc = { ...base, _id: 'output-one-12345678', name: 'A', outputType: 'whep' };
    const b: OutputDoc = { ...base, _id: 'output-two-12345678', name: 'B', outputType: 'whep' };
    const { result, flow } = await build([{ sourceId: 'src-srt', mixerInput: 'video_in_0' }], [a, b], []);

    const outBlocks = flow.blocks.filter((x) => String(x['id']).startsWith('b-out-12345678')).map((x) => String(x['id']));
    expect(outBlocks).toHaveLength(2);
    expect(new Set(outBlocks).size).toBe(2);
    expect(outBlocks.map((id) => result.outputBlocks[id])).toEqual([[refOf(a)], [refOf(b)]]);
    const endpoints = result.whepOutputEntries!.map((e) => e.endpointId);
    expect(new Set(endpoints).size).toBe(2);
  });

  it('the virtual __whep__ output has the fixed name', async () => {
    const virtual: OutputDoc = { ...base, _id: '__whep__', name: '', outputType: 'whep' };
    const { result, flow } = await build([{ sourceId: 'src-srt', mixerInput: 'video_in_0' }], [virtual], []);
    expect(result.outputBlocks[idOf(flow, 'b-out-whep-')]).toEqual([{ ...refOf(virtual), outputName: VIRTUAL_WHEP_OUTPUT_NAME }]);
  });

  it('no output assigned: an empty map', async () => {
    const { result } = await build([{ sourceId: 'src-srt', mixerInput: 'video_in_0' }], [], []);
    expect(result.outputBlocks).toEqual({});
  });

  it('attributes Format View to WHEP outputs when Enc View is downscaled', async () => {
    const whep = whepOut(); const rec = recOut();
    const { result, flow } = await build(
      [{ sourceId: 'src-srt', mixerInput: 'video_in_0' }],
      [whep, rec],
      ['builtin.recorder', 'builtin.audioenc'],
      { pgm_resolution: '3840x2160' },
    );
    const fmtViewId = idOf(flow, 'b-fmt-view-');
    expect(result.outputBlocks[fmtViewId]).toEqual([refOf(whep)]);

    // Without any WHEP output, Format View is not attributed to recorder/SRT outputs.
    const { result: recOnlyResult, flow: recOnlyFlow } = await build(
      [{ sourceId: 'src-srt', mixerInput: 'video_in_0' }],
      [rec],
      ['builtin.recorder', 'builtin.audioenc'],
      { pgm_resolution: '3840x2160' },
    );
    expect(recOnlyResult.outputBlocks[idOf(recOnlyFlow, 'b-fmt-view-')]).toBeUndefined();
  });
});
