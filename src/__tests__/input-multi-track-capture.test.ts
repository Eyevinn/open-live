/**
 * Multi-track ISO recording and TAMS capture (issue #682, OL-92, spec
 * docs/specs/iso-input-recording.md §4.3 and docs/specs/tams-capture.md §4.5).
 *
 * An input with several selected audio tracks (`audioTracks`, issue #681) is
 * recorded with one audio track per selected track, each tapped before the
 * lipsync offset from its own `audio_out_<k>` through its own leaky queue, and
 * captured to TAMS with one AAC encoder per track, each fed AFTER that track's
 * time_offset block (ADR-015 D4), `audio_labels` from the track labels with
 * commas stripped. An input with one track records and captures exactly as
 * before: the whole flow is checked against a fixture recorded from the
 * pre-#682 flow generator.
 *
 * Strom + CouchDB mocked; `randomUUID` made deterministic so whole flows compare.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { OutputDoc, ProductionDoc, TamsStorageConnectionDoc } from '../db/types.js';

let uuidCounter = 0;
vi.mock('crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('crypto')>();
  return {
    ...actual,
    randomUUID: () => `00000000-0000-4000-8000-${String(++uuidCounter).padStart(12, '0')}`,
  };
});

const sources = new Map<string, Record<string, unknown>>();
const connections = new Map<string, TamsStorageConnectionDoc>();

vi.mock('../db/index.js', () => ({
  getSourcesDb: () => ({
    get: vi.fn().mockImplementation((id: string) => {
      const doc = sources.get(id);
      return doc ? Promise.resolve({ ...doc }) : Promise.reject(Object.assign(new Error('not found'), { statusCode: 404 }));
    }),
  }),
  getGraphicsDb: () => ({ get: vi.fn().mockRejectedValue(new Error('not found')) }),
  getStorageConnectionsDb: () => ({
    get: vi.fn().mockImplementation((id: string) => {
      const doc = connections.get(id);
      return doc ? Promise.resolve({ ...doc }) : Promise.reject(Object.assign(new Error('missing'), { statusCode: 404 }));
    }),
  }),
}));

vi.mock('../services/port-reservation.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/port-reservation.js')>();
  return { ...actual, assignPortsToFlow: vi.fn(), unassignPortsFromFlow: vi.fn() };
});

function makeSource(id: string, streamType: string, extra: Record<string, unknown> = {}) {
  return {
    _id: id,
    type: 'source',
    name: `Cam ${id}`,
    address: 'srt://192.0.2.10:9000?mode=caller',
    streamType,
    status: 'active',
    latency: 125,
    ...extra,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

const STROM_BLOCKS = {
  blocks: [
    { id: 'builtin.liverecorder', exposed_properties: [] },
    { id: 'builtin.audioenc', exposed_properties: [] },
    { id: 'builtin.tams_output', exposed_properties: [{ name: 'segment_duration_ms' }, { name: 'tams_key' }, { name: 'gateway_url' }] },
    {
      id: 'builtin.mpegtssrt_input',
      exposed_properties: [
        { name: 'num_video_tracks' }, { name: 'num_audio_tracks' }, { name: 'srt_uri' }, { name: 'latency' },
        { name: 'map_audio_by_pid', property_type: 'Bool', default_value: false, live: false },
      ],
    },
  ],
};

function makeStromClient() {
  const capturedFlows: Record<string, unknown>[] = [];
  return {
    blocks: { list: vi.fn().mockResolvedValue(STROM_BLOCKS) },
    flows: {
      create: vi.fn().mockImplementation((flow: Record<string, unknown>) => {
        capturedFlows.push(flow);
        return Promise.resolve({ flow: { id: 'flow-682' } });
      }),
      start: vi.fn().mockResolvedValue({}),
      delete: vi.fn().mockResolvedValue({}),
    },
    osc: { setPat: vi.fn(), deletePat: vi.fn(), listPats: vi.fn() },
    capturedFlows,
  };
}

const RECORDING_OUTPUT: OutputDoc = {
  _id: 'output-rec-682', type: 'output', outputType: 'recording', name: 'VOD Recording', createdAt: '', updatedAt: '',
} as OutputDoc;
const TAMS_OUTPUT: OutputDoc = {
  _id: 'output-tams-682', type: 'output', outputType: 'tams', name: 'Replay', connectionId: 'tamsconn-static',
  tams: { segmentMs: 1000 }, createdAt: '', updatedAt: '',
} as OutputDoc;

type Block = Record<string, unknown>;
type Link = { from: string; to: string };
type Flow = { blocks: Block[]; elements: Block[]; links: Link[] };
type Assignment = { sourceId: string; mixerInput: string; record?: 'transcode' };

let mutableConfig: Record<string, unknown>;
beforeAll(async () => {
  const { config } = await import('../config.js');
  mutableConfig = config as unknown as Record<string, unknown>;
});

beforeEach(() => {
  vi.clearAllMocks();
  connections.clear();
  connections.set('tamsconn-static', {
    _id: 'tamsconn-static', type: 'storage-connection', kind: 'tams', name: 'Static', gatewayUrl: 'https://tams.example.com',
    authMode: 'static', modeOverridden: false, createdAt: '', updatedAt: '',
  } as TamsStorageConnectionDoc);
  mutableConfig['trustedTamsHosts'] = [];
  mutableConfig['tamsMaxInputs'] = 8;
  mutableConfig['recordingMaxInputs'] = 8;
});

async function activate(docs: Array<ReturnType<typeof makeSource>>, assignments: Assignment[]) {
  uuidCounter = 0;
  sources.clear();
  for (const d of docs) sources.set(d._id, d);
  const { activateStromFlow } = await import('../lib/flow-generator.js');
  const strom = makeStromClient();
  const production = {
    _id: 'prod-682',
    _rev: '1-abc',
    type: 'production',
    name: 'Multi-track capture',
    status: 'inactive',
    sources: assignments,
    graphicAssignments: [],
    values: {},
    outputAssignments: [
      { outputId: RECORDING_OUTPUT._id },
      { outputId: TAMS_OUTPUT._id, feeds: { program: true, sources: assignments.map((a) => a.sourceId) } },
    ],
    pipeline: { stromConfig: null, status: 'stopped' },
    graphics: [],
    macros: [],
    tally: { pgm: null, pvw: null },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  } as unknown as ProductionDoc;
  const result = await activateStromFlow(production, strom as never, undefined, [RECORDING_OUTPUT, TAMS_OUTPUT]);
  return { result, flow: strom.capturedFlows[0] as unknown as Flow };
}

const blockById = (flow: Flow, id: string) => flow.blocks.find((b) => b['id'] === id);
const props = (flow: Flow, id: string) => blockById(flow, id)?.['properties'] as Record<string, unknown>;
const feeder = (flow: Flow, to: string) => flow.links.find((l) => l.to === to)?.from;
const linksTo = (flow: Flow, to: string) => flow.links.filter((l) => l.to === to);

describe('single-track inputs record and capture exactly as before (#682 AC 3)', () => {
  it('builds the same flow as the pre-#682 flow generator (byte-identical)', async () => {
    // srt (implicit stream 0), srt with an explicit single track [2], efp and
    // WHIP, all recorded and captured to TAMS together with program.
    const { flow, result } = await activate(
      [
        makeSource('src-a', 'srt'),
        makeSource('src-b', 'srt', { audioTracks: [2], audioTrackLabels: ['Commentary, English'] }),
        makeSource('src-c', 'efp'),
      ],
      [
        { sourceId: 'src-a', mixerInput: 'video_in_0', record: 'transcode' },
        { sourceId: 'src-b', mixerInput: 'video_in_1', record: 'transcode' },
        { sourceId: 'src-c', mixerInput: 'video_in_2', record: 'transcode' },
        { sourceId: 'Whip', mixerInput: 'video_in_3', record: 'transcode' },
      ],
    );
    const fixture = readFileSync(
      fileURLToPath(new URL('./fixtures/pre-682-single-track-capture-flow.json', import.meta.url)),
      'utf8',
    );
    expect(
      JSON.stringify({ flow, warnings: result.warnings, inputRecorders: result.inputRecorders, tamsCaptureRun: result.tamsCaptureRun }, null, 2) + '\n',
    ).toBe(fixture);
    for (const r of result.inputRecorders) expect(r).not.toHaveProperty('audioTracks');
  });
});

describe('multi-track input recording (#682 scope 1, 2, 4)', () => {
  const docs = () => [
    makeSource('src-a', 'srt', { audioTracks: [0, 2, 3], audioTrackLabels: ['Main', '', 'Ref, clean'] }),
    makeSource('src-b', 'srt'),
  ];
  const assignments: Assignment[] = [
    { sourceId: 'src-a', mixerInput: 'video_in_0', record: 'transcode' },
    { sourceId: 'src-b', mixerInput: 'video_in_1', record: 'transcode' },
  ];

  it('gives the recorder one audio track per selected track, each from its own pre-offset pad via its own leaky queue', async () => {
    const { flow } = await activate(docs(), assignments);
    const recId = 'b-inrec-0-682';
    expect(props(flow, recId)).toMatchObject({ num_video_tracks: 1, num_audio_tracks: 3 });
    const expected = ['audio_out_0', 'audio_out_2', 'audio_out_3'];
    expected.forEach((pad, p) => {
      const queue = feeder(flow, `${recId}:audio_in_${p}`)!.split(':')[0]!;
      expect(queue).toBe(p === 0 ? 'e-inrec-aq-0-682' : `e-inrec-aq-0-t${p}-682`);
      const q = flow.elements.find((e) => e['id'] === queue)!;
      expect(q['element_type']).toBe('queue');
      expect(q['properties']).toEqual({ leaky: 'downstream', 'max-size-buffers': 0, 'max-size-bytes': 0, 'max-size-time': 1_000_000_000 });
      // Tapped before the offset: the same input pad feeds the track's time_offset block.
      expect(feeder(flow, `${queue}:sink`)).toBe(`b-input-0-682:${pad}`);
      expect(flow.links.filter((l) => l.from === `b-input-0-682:${pad}`).map((l) => l.to))
        .toEqual(expect.arrayContaining([expect.stringMatching(/^b-audio-offset-0-.*:in$/)]));
      expect(linksTo(flow, `${recId}:audio_in_${p}`)).toHaveLength(1);
    });
    // The single-track input next to it is unchanged.
    expect(props(flow, 'b-inrec-1-682')).toMatchObject({ num_audio_tracks: 1 });
    expect(feeder(flow, 'b-inrec-1-682:audio_in_0')).toBe('e-inrec-aq-1-682:src');
    expect(flow.elements.some((e) => String(e['id']).startsWith('e-inrec-aq-1-t'))).toBe(false);
  });

  it('records the tracks and their labels on the activation entry (RecordingDoc.audioTracks source)', async () => {
    const { result } = await activate(docs(), assignments);
    expect(result.inputRecorders[0]).toMatchObject({
      mixerInput: 'video_in_0',
      audioTracks: [
        { index: 0, label: 'Main' },
        { index: 1, label: 'A3' },
        { index: 2, label: 'Ref, clean' },
      ],
    });
    expect(result.inputRecorders[1]).not.toHaveProperty('audioTracks');
  });

  it('a clamped track is recorded from the stream the mixer actually gets', async () => {
    // efp cannot carry more than one track, so use an srt track above the PID range (8 = clamped).
    const { flow, result } = await activate(
      [makeSource('src-a', 'srt', { audioTracks: [1, 9] })],
      [{ sourceId: 'src-a', mixerInput: 'video_in_0', record: 'transcode' }],
    );
    expect(result.warnings).toContainEqual(expect.objectContaining({ type: 'audio-stream-not-applied', requestedIndex: 9 }));
    expect(feeder(flow, 'e-inrec-aq-0-682:sink')).toBe('b-input-0-682:audio_out_1');
    expect(feeder(flow, 'e-inrec-aq-0-t1-682:sink')).toBe('b-input-0-682:audio_out_0');
    expect(feeder(flow, 'b-audio-offset-0-t1-682:in')).toBe('b-input-0-682:audio_out_0');
  });
});

describe('multi-track TAMS capture (#682 scope 3, ADR-015 D4)', () => {
  it('duplicate, collide-after-strip and reserved track labels still give unique, non-reserved audio_labels', async () => {
    const { flow } = await activate(
      [makeSource('src-a', 'srt', { audioTracks: [0, 1, 2, 3], audioTrackLabels: ['A,B', 'AB', 'video', ''] })],
      [{ sourceId: 'src-a', mixerInput: 'video_in_0' }],
    );
    expect(props(flow, 'b-tams-0-682')).toMatchObject({ num_audio_tracks: 4, audio_labels: 'AB,AB (2),A3,A4' });
  });

  it('one AAC encoder per track, each after its own time_offset block, audio_labels from the track labels without commas', async () => {
    const { flow } = await activate(
      [makeSource('src-a', 'srt', { audioTracks: [0, 2, 3], audioTrackLabels: ['Main', '', 'Ref, clean'] })],
      [{ sourceId: 'src-a', mixerInput: 'video_in_0' }],
    );
    const outId = 'b-tams-0-682';
    expect(props(flow, outId)).toMatchObject({ num_video_tracks: 1, num_audio_tracks: 3, audio_labels: 'Main,A3,Ref clean' });
    const offsets = ['b-audio-offset-0-682', 'b-audio-offset-0-t1-682', 'b-audio-offset-0-t2-682'];
    offsets.forEach((offset, p) => {
      const enc = feeder(flow, `${outId}:audio_in_${p}`)!.split(':')[0]!;
      expect(enc).toBe(p === 0 ? 'b-tams-aenc-0-682' : `b-tams-aenc-0-t${p}-682`);
      expect(blockById(flow, enc)!['block_definition_id']).toBe('builtin.audioenc');
      expect(props(flow, enc)).toEqual({ codec: 'aac' });
      const queue = feeder(flow, `${enc}:audio_in`)!.split(':')[0]!;
      expect(flow.elements.find((e) => e['id'] === queue)!['element_type']).toBe('queue');
      expect(feeder(flow, `${queue}:sink`)).toBe(`${offset}:out`);
    });
  });
});
