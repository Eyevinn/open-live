/**
 * Multi-track audio at activation (issue #681, OL-91, spec
 * docs/specs/audio-stream-selection.md §9, ADR-010 addendum).
 *
 * A source with `audioTracks` brings each selected audio stream into the mixer
 * on its own channel: consecutive channels in track order, labelled
 * `<source> · <label or A<k+1>>`, each `audio_out_<k>` through its own
 * time_offset block, unselected outputs drained, and one
 * `audio-stream-not-applied` warning per track that cannot be applied. A
 * source without `audioTracks` builds exactly the flow it built before #681
 * (checked against a fixture recorded from the pre-#681 flow generator).
 * Strom + CouchDB mocked; `randomUUID` made deterministic so whole flows compare.
 *
 * Fixture amended for issue #684 (2026-12-15): the template's `Enc PGM` block and its
 * `pgm_out → video_in` link were removed BY HAND from `fixtures/pre-681-legacy-audio-flow.json`
 * — the production has no recorder, RTMP or SRT output, so nothing consumes that encode any more.
 * The fixture uses deterministic UUIDs rather than `<id-N>` placeholders, and the encoder is
 * dropped after every id is assigned, so no other id changed. Nothing else was changed.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

let uuidCounter = 0;
vi.mock('crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('crypto')>();
  return {
    ...actual,
    randomUUID: () => `00000000-0000-4000-8000-${String(++uuidCounter).padStart(12, '0')}`,
  };
});

const sources = new Map<string, Record<string, unknown>>();

vi.mock('../db/index.js', () => ({
  getSourcesDb: () => ({
    get: vi.fn().mockImplementation((id: string) => {
      const doc = sources.get(id);
      return doc ? Promise.resolve({ ...doc }) : Promise.reject(new Error('not found'));
    }),
  }),
  getGraphicsDb: () => ({ get: vi.fn().mockRejectedValue(new Error('not found')) }),
}));

function makeSource(id: string, streamType: string, extra: Record<string, unknown> = {}) {
  return {
    _id: id,
    type: 'source',
    name: `Cam ${id}`,
    address: streamType === 'html' ? 'https://example.com/page' : 'srt://192.0.2.10:9000?mode=caller',
    streamType,
    status: 'active',
    latency: 125,
    ...extra,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

const MPEGTS_INPUT_PID_ORDER = {
  id: 'builtin.mpegtssrt_input',
  name: 'MPEG-TS/SRT Input',
  elements: [],
  links: [],
  exposed_properties: [
    { name: 'num_video_tracks' }, { name: 'num_audio_tracks' }, { name: 'srt_uri' }, { name: 'latency' },
    { name: 'map_audio_by_pid', property_type: 'Bool', default_value: false, live: false },
  ],
};
const PID_STROM = { blocks: [MPEGTS_INPUT_PID_ORDER] };
const NO_PID_STROM = { blocks: [{ ...MPEGTS_INPUT_PID_ORDER, exposed_properties: MPEGTS_INPUT_PID_ORDER.exposed_properties.slice(0, 4) }] };

function makeStromClient(blocksResponse: { blocks: Record<string, unknown>[] }) {
  const capturedFlows: Record<string, unknown>[] = [];
  return {
    blocks: { list: vi.fn().mockResolvedValue(blocksResponse) },
    flows: {
      create: vi.fn().mockImplementation((flow: Record<string, unknown>) => {
        capturedFlows.push(flow);
        return Promise.resolve({ flow: { id: 'flow-test-123' } });
      }),
      start: vi.fn().mockResolvedValue({}),
      delete: vi.fn().mockResolvedValue({}),
    },
    capturedFlows,
  };
}

type Block = Record<string, unknown>;
type Link = { from: string; to: string };

async function activate(
  docs: Array<ReturnType<typeof makeSource>>,
  assignments: Array<{ sourceId: string; mixerInput: string }>,
  blocksResponse = PID_STROM,
) {
  uuidCounter = 0;
  sources.clear();
  for (const d of docs) sources.set(d._id, d);
  const { activateStromFlow } = await import('../lib/flow-generator.js');
  const strom = makeStromClient(blocksResponse);
  const production = {
    _id: 'prod-multitrack',
    _rev: '1-abc',
    type: 'production',
    name: 'Multi-track',
    status: 'inactive',
    sources: assignments,
    graphicAssignments: [],
    values: {},
    pipeline: { stromConfig: null, status: 'stopped' },
    graphics: [],
    macros: [],
    tally: { pgm: null, pvw: null },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const result = await activateStromFlow(production as never, strom as never);
  const flow = strom.capturedFlows[0]!;
  const blocks = flow['blocks'] as Block[];
  const links = flow['links'] as Link[];
  const audioMixer = blocks.find((b) => b['block_definition_id'] === 'builtin.mixer')!;
  const visionMixer = blocks.find((b) => b['block_definition_id'] === 'builtin.vision_mixer')!;
  return {
    result,
    flow,
    blocks,
    links,
    elements: flow['elements'] as Block[],
    mixerProps: audioMixer['properties'] as Record<string, unknown>,
    audioMixerId: audioMixer['id'] as string,
    visionMixerId: visionMixer['id'] as string,
  };
}

/** The block feeding `to` (its id, without the pad). */
function feeder(links: Link[], to: string): string | undefined {
  return links.find((l) => l.to === to)?.from;
}

describe('activateStromFlow — multi-track audio (#681)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('a production without audioTracks builds the same flow as before #681 (byte-identical)', async () => {
    // Mixed production: srt k = 0, srt k = 2 (applied on a PID Strom), efp k = 1
    // (clamped), WHIP, HTML and a test pattern — every per-type audio branch.
    const { flow, result } = await activate(
      [
        makeSource('src-a', 'srt'),
        makeSource('src-b', 'srt', { audioStreamIndex: 2 }),
        makeSource('src-c', 'efp', { audioStreamIndex: 1 }),
        makeSource('src-d', 'html'),
      ],
      [
        { sourceId: 'src-a', mixerInput: 'video_in_0' },
        { sourceId: 'src-b', mixerInput: 'video_in_1' },
        { sourceId: 'src-c', mixerInput: 'video_in_2' },
        { sourceId: 'Whip', mixerInput: 'video_in_3' },
        { sourceId: 'src-d', mixerInput: 'video_in_4' },
        { sourceId: '__test1__', mixerInput: 'video_in_5' },
      ],
    );
    const fixture = readFileSync(
      fileURLToPath(new URL('./fixtures/pre-681-legacy-audio-flow.json', import.meta.url)),
      'utf8',
    );
    expect(JSON.stringify({ flow, warnings: result.warnings, sourceAudioOffsetBlockIds: result.sourceAudioOffsetBlockIds }, null, 2) + '\n')
      .toBe(fixture);
    expect(result.sourceAudioTrackOffsetBlockIds).toEqual({});
  });

  it('two tracks [0, 2] take two consecutive channels, each fed by its own stream, labelled with source and track', async () => {
    const { blocks, links, elements, mixerProps, audioMixerId, visionMixerId, result } = await activate(
      [
        makeSource('src-a', 'srt', { audioTracks: [0, 2], audioTrackLabels: ['', 'Commentary'], audioStreamIndex: 0 }),
        makeSource('src-b', 'srt'),
      ],
      [
        { sourceId: 'src-a', mixerInput: 'video_in_0' },
        { sourceId: 'src-b', mixerInput: 'video_in_1' },
      ],
    );
    const input = blocks.find((b) => b['id'] === 'b-input-0-multitra')!;
    expect(input['properties']).toEqual({
      srt_uri: 'srt://192.0.2.10:9000?mode=caller',
      latency: 125,
      num_audio_tracks: 3,
      map_audio_by_pid: true,
    });
    expect(mixerProps['num_channels']).toBe(3);

    // Channel 1 ← audio_out_0, channel 2 ← audio_out_2, each via its own offset block.
    const ch1 = feeder(links, `${audioMixerId}:input_1`)!.split(':')[0]!;
    const ch2 = feeder(links, `${audioMixerId}:input_2`)!.split(':')[0]!;
    expect(ch1).toBe('b-audio-offset-0-multitra');
    expect(ch2).toBe('b-audio-offset-0-t1-multitra');
    expect(feeder(links, `${ch1}:in`)).toBe('b-input-0-multitra:audio_out_0');
    expect(feeder(links, `${ch2}:in`)).toBe('b-input-0-multitra:audio_out_2');
    expect(blocks.find((b) => b['id'] === ch2)!['name']).toBe('Offset A0.1');
    // The later source moves up one channel; its own settings follow via the layout key.
    expect(feeder(links, `${audioMixerId}:input_3`)).toBe('b-audio-offset-1-multitra:out');

    // The unselected audio_out_1 is drained exactly once; every output is linked.
    const drains = elements.filter((e) => String(e['id']).startsWith('e-audio-drain-0-'));
    expect(drains.map((d) => d['id'])).toEqual(['e-audio-drain-0-1-multitra']);
    for (const k of [0, 1, 2]) {
      expect(links.filter((l) => l.from === `b-input-0-multitra:audio_out_${k}`)).toHaveLength(1);
    }

    expect(mixerProps['ch1_label']).toBe('Cam src-a · A1');
    expect(mixerProps['ch2_label']).toBe('Cam src-a · Commentary');
    expect(mixerProps['ch3_label']).toBe('Cam src-b');

    // The vision mixer's single audio pad carries the first track.
    expect(feeder(links, `${visionMixerId}:audio_in_0`)).toBe('b-audio-offset-0-multitra:out');
    expect(result.sourceAudioOffsetBlockIds['video_in_0']).toBe('b-audio-offset-0-multitra');
    expect(result.sourceAudioTrackOffsetBlockIds).toEqual({ video_in_0: ['b-audio-offset-0-t1-multitra'] });
    expect(result.warnings).toEqual([]);
  });

  it('four tracks are wired to four consecutive channels in track order', async () => {
    const { links, mixerProps, audioMixerId, blocks, elements } = await activate(
      [makeSource('src-a', 'srt', { audioTracks: [3, 1, 0, 2], audioStreamIndex: 3 })],
      [{ sourceId: 'src-a', mixerInput: 'video_in_1' }],
    );
    expect(mixerProps['num_channels']).toBe(4);
    const input = blocks.find((b) => b['block_definition_id'] === 'builtin.mpegtssrt_input')!;
    expect((input['properties'] as Record<string, unknown>)['num_audio_tracks']).toBe(4);
    const streams = [1, 2, 3, 4].map((n) => {
      const offset = feeder(links, `${audioMixerId}:input_${n}`)!.split(':')[0]!;
      return feeder(links, `${offset}:in`);
    });
    expect(streams).toEqual([3, 1, 0, 2].map((k) => `b-input-1-multitra:audio_out_${k}`));
    expect([1, 2, 3, 4].map((n) => mixerProps[`ch${n}_label`])).toEqual([
      'Cam src-a · A4', 'Cam src-a · A2', 'Cam src-a · A1', 'Cam src-a · A3',
    ]);
    expect(elements.filter((e) => String(e['id']).startsWith('e-audio-drain-'))).toEqual([]);
  });

  it('a track that cannot be applied warns on that input naming the track; the other tracks still play', async () => {
    const { links, mixerProps, audioMixerId, result } = await activate(
      [makeSource('src-a', 'srt', { audioTracks: [1, 9], audioTrackLabels: ['English', 'Spare'], audioStreamIndex: 1 })],
      [{ sourceId: 'src-a', mixerInput: 'video_in_2' }],
    );
    expect(mixerProps['num_channels']).toBe(2);
    const ch1 = feeder(links, `${audioMixerId}:input_1`)!.split(':')[0]!;
    const ch2 = feeder(links, `${audioMixerId}:input_2`)!.split(':')[0]!;
    expect(feeder(links, `${ch1}:in`)).toBe('b-input-2-multitra:audio_out_1');
    expect(feeder(links, `${ch2}:in`)).toBe('b-input-2-multitra:audio_out_0');
    expect(result.warnings).toEqual([
      {
        type: 'audio-stream-not-applied',
        sourceId: 'src-a',
        mixerInput: 'video_in_2',
        requestedIndex: 9,
        appliedIndex: 0,
        reason: 'stream-not-present',
        message: 'Cam src-a (SRT): audio stream 10 (Spare) was not applied, using stream 1. Only audio streams 1-8 can be selected.',
      },
    ]);
  });

  it('on a Strom without map_audio_by_pid every track above 0 warns on its own and is clamped', async () => {
    const { blocks, links, mixerProps, audioMixerId, result } = await activate(
      [makeSource('src-a', 'srt', { audioTracks: [0, 2, 3], audioStreamIndex: 0 })],
      [{ sourceId: 'src-a', mixerInput: 'video_in_0' }],
      NO_PID_STROM,
    );
    const input = blocks.find((b) => b['block_definition_id'] === 'builtin.mpegtssrt_input')!;
    expect(input['properties']).toEqual({ srt_uri: 'srt://192.0.2.10:9000?mode=caller', latency: 125 });
    expect(mixerProps['num_channels']).toBe(3);
    expect(links.some((l) => /:audio_out_[1-9]/.test(l.from))).toBe(false);
    expect(feeder(links, `${audioMixerId}:input_1`)).toBe('b-audio-offset-0-multitra:out');
    expect(result.warnings.map((w) => [w.type, (w as { requestedIndex: number }).requestedIndex, (w as { reason: string }).reason])).toEqual([
      ['audio-stream-not-applied', 2, 'strom-capability-missing'],
      ['audio-stream-not-applied', 3, 'strom-capability-missing'],
    ]);
  });

  it('audioTracks on a non-SRT source is ignored by the flow (one channel, unchanged label)', async () => {
    const { mixerProps } = await activate(
      [makeSource('src-d', 'html', { audioTracks: [0, 1] })],
      [{ sourceId: 'src-d', mixerInput: 'video_in_0' }],
    );
    expect(mixerProps['num_channels']).toBe(1);
    expect(mixerProps['ch1_label']).toBe('Cam src-d');
  });
});

describe('activateStromFlow — audioMapInputs for the runtime stream check (#591)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('lists an input built with map_audio_by_pid with its applied tracks above 0 and their labels', async () => {
    const { result } = await activate(
      [makeSource('src-a', 'srt', { audioTracks: [0, 2, 3, 9], audioTrackLabels: ['Main', 'English', '', 'Spare'] })],
      [{ sourceId: 'src-a', mixerInput: 'video_in_2' }],
    );
    // Track 0 always has a stream; track 9 is clamped at build time and warned already.
    expect(result.audioMapInputs).toEqual([
      {
        blockId: 'b-input-2-multitra',
        sourceId: 'src-a',
        mixerInput: 'video_in_2',
        label: 'Cam src-a (SRT)',
        tracks: [{ index: 2, label: 'English' }, { index: 3 }],
      },
    ]);
  });

  it('is absent when no input is built with map_audio_by_pid', async () => {
    const pidless = await activate(
      [makeSource('src-a', 'srt', { audioTracks: [0, 2] })],
      [{ sourceId: 'src-a', mixerInput: 'video_in_0' }],
      NO_PID_STROM,
    );
    expect(pidless.result.audioMapInputs).toBeUndefined();
    const firstStreamOnly = await activate(
      [makeSource('src-b', 'srt')],
      [{ sourceId: 'src-b', mixerInput: 'video_in_0' }],
    );
    expect(firstStreamOnly.result.audioMapInputs).toBeUndefined();
  });
});
