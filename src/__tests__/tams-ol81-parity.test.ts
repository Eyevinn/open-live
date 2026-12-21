/**
 * OL-82 parity with OL-81 (issue #661, #657 AC3, `docs/specs/tams-storage-output.md`
 * §5.2 "Parity with OL-81").
 *
 * `fixtures/tams-ol81-parity.json` is the WHOLE Strom flow (every element,
 * block and link, not only the TAMS branches), the `tamsCaptureRun` and the
 * warnings that OL-81's activation built from `tamsCapture` + per-pad
 * `capture` flags, recorded from main at 13047a5 (before OL-82 ticket 3)
 * with the same mocks as below. This test builds the same choice the OL-82
 * way — a `tams` output (settings), a `kind: 'tams'` storage connection and
 * the assignment's `feeds` (source ids) — and requires the identical flow
 * JSON: TAMS blocks, keys, tags, labels and links. The only differences
 * allowed are the ones OL-82 adds on purpose: `tamsCaptureRun.outputId`,
 * and the connection id (a `stconn-` storage connection id).
 *
 * Amended for ADR-015 A17 (2026-12-11): the four `b-tams-vfmt-*` blocks and their links were removed
 * from the fixture BY HAND, because an input is captured at its own size. Nothing else was changed, so
 * the rest is still the OL-81 recording.
 *
 * Amended for issue #676 (2026-12-13): the vision mixer's `num_inputs` in `static-sources-only-mp4`
 * changed BY HAND from "4" to "3" — the mixer is now sized to the exact source count (3) instead of
 * being rounded up to an even number. Nothing else was changed.
 *
 * Amended for issue #684 (2026-12-15): in both cases the template's `Enc PGM` block and its
 * `pgm_out → video_in` link were removed BY HAND and the later `<id-N>` placeholders shifted down by
 * one — neither case has a recorder, RTMP or SRT output, so nothing consumes that encode any more.
 * Nothing else was changed.
 *
 * Template block ids are random per activation (32 hex chars); they are
 * numbered in order of first appearance, as when the fixture was recorded.
 */
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { readFileSync } from 'fs';
import type { OutputDoc, OutputFeeds, ProductionDoc, TamsOutputSettings } from '../db/types.js';

process.env['STORAGE_CONNECTION_KEY'] = Buffer.alloc(32, 9).toString('base64');

const OSC_URL = 'https://acme-replay.eyevinn-tams-gateway.auto.prod.osaas.io';
const PROD_ID = 'prod-1a2b3c4d-0000-4000-8000-000000000001';

const sources: Record<string, unknown> = {
  'src-cam1': { _id: 'src-cam1', type: 'source', name: 'Camera 1', address: 'srt://10.0.0.1:9001?mode=caller', streamType: 'srt', status: 'active' },
  'src-cam2': { _id: 'src-cam2', type: 'source', name: 'Camera, wide', address: 'srt://10.0.0.2:9002?mode=caller', streamType: 'srt', status: 'active' },
  'src-cam3': { _id: 'src-cam3', type: 'source', name: 'Camera 3', address: 'srt://10.0.0.3:9003?mode=caller', streamType: 'srt', status: 'active' },
};
/** The OL-81 fixture's `conn-osc` / `conn-static`, now `kind: 'tams'` storage connections. */
const connections: Record<string, unknown> = {
  'stconn-osc': {
    _id: 'stconn-osc', type: 'storage-connection', kind: 'tams', name: 'OSC', gatewayUrl: OSC_URL, authMode: 'osc',
    modeOverridden: false, oscServiceId: 'eyevinn-tams-gateway', createdAt: '', updatedAt: '',
  },
  'stconn-static': {
    _id: 'stconn-static', type: 'storage-connection', kind: 'tams', name: 'Static', gatewayUrl: 'https://tams.example.com',
    authMode: 'static', modeOverridden: false, createdAt: '', updatedAt: '',
  },
};
const productions = new Map<string, unknown>();

vi.mock('../db/index.js', () => ({
  getSourcesDb: () => ({
    get: (id: string) => (id in sources ? Promise.resolve({ ...(sources[id] as object) }) : Promise.reject(new Error('nf'))),
  }),
  getGraphicsDb: () => ({ get: () => Promise.reject(new Error('nf')) }),
  getStorageConnectionsDb: () => ({
    get: (id: string) =>
      id in connections
        ? Promise.resolve({ ...(connections[id] as object) })
        : Promise.reject(Object.assign(new Error('nf'), { statusCode: 404 })),
  }),
  getDb: () => ({
    get: (id: string) => Promise.resolve(structuredClone(productions.get(id))),
    insert: (d: { _id: string }) => {
      productions.set(d._id, d);
      return Promise.resolve({ ok: true });
    },
  }),
}));
vi.mock('../services/port-reservation.js', async (orig) => ({
  ...(await orig<object>()),
  assignPortsToFlow: vi.fn(),
  unassignPortsFromFlow: vi.fn(),
}));
vi.mock('../lib/strom-token.js', () => ({
  getStromToken: vi.fn().mockResolvedValue(undefined),
  getOscServiceToken: vi.fn().mockResolvedValue('sat'),
}));

function normalize(flow: unknown): unknown {
  const ids = new Map<string, string>();
  const json = JSON.stringify(flow).replace(/\b[0-9a-f]{32}\b/g, (m) => {
    if (!ids.has(m)) ids.set(m, `<id-${ids.size}>`);
    return ids.get(m)!;
  });
  return { ...(JSON.parse(json) as Record<string, unknown>), id: '<flow-id>', name: '<flow-name>' };
}

function makeStrom() {
  const created: unknown[] = [];
  return {
    created,
    strom: {
      blocks: {
        list: vi.fn().mockResolvedValue({
          blocks: [{ id: 'builtin.tams_output', exposed_properties: [{ name: 'segment_duration_ms' }, { name: 'tams_key' }] }],
        }),
      },
      flows: {
        create: vi.fn((f: unknown) => {
          created.push(f);
          return Promise.resolve({ flow: { id: 'flow-1' } });
        }),
        start: vi.fn().mockResolvedValue({}),
        delete: vi.fn(),
      },
      osc: { setPat: vi.fn().mockResolvedValue(undefined), deletePat: vi.fn(), listPats: vi.fn() },
    },
  };
}

interface Case {
  sources: Array<{ sourceId: string; mixerInput: string }>;
  connectionId: string;
  tams: TamsOutputSettings;
  feeds: OutputFeeds;
}

/**
 * The OL-82 form of each fixture case. OL-81 had, respectively:
 *  - `tamsCapture { enabled, connectionId: conn-osc, program: true, segmentMs: 1000, retentionS: 14400 }`
 *    and `capture: true` on video_in_0 (src-cam1) and video_in_2 (src-cam2);
 *  - `tamsCapture { enabled, connectionId: conn-static, program: false, segmentMs: 500, container: mp4,
 *    videoBitrateKbps: 6000 }` and `capture: true` on video_in_1 (src-cam2) and video_in_2 (__test1__).
 *
 * OL-93 (issue #683) then removed `container` and `videoBitrateKbps` as
 * settings. The second case keeps them in the stored output (a document saved
 * before OL-93) and its expected flow is the OL-81 fixture with the OL-93 delta
 * applied ({@link withOl93Delta}): it activates as MPEG-TS at the storage
 * encode rule's bitrate, 4000 for 1280x720 @ 30000/1001.
 *
 * OL-101 (issue #711) then defaulted an unstored `multiview_framerate` to
 * `25/1` on the mixer; both cases store only `pgm_framerate`, so the mixer
 * gains `multiview_framerate: '25/1'` (also applied by {@link withOl93Delta}).
 */
const CASES: Record<string, Case> = {
  'osc-program-two-sources': {
    sources: [
      { sourceId: 'src-cam1', mixerInput: 'video_in_0' },
      { sourceId: 'src-cam3', mixerInput: 'video_in_1' },
      { sourceId: 'src-cam2', mixerInput: 'video_in_2' },
      { sourceId: '__test1__', mixerInput: 'video_in_3' },
    ],
    connectionId: 'stconn-osc',
    tams: { segmentMs: 1000, retentionS: 14400 },
    feeds: { program: true, sources: ['src-cam2', 'src-cam1'] },
  },
  'static-sources-only-mp4': {
    sources: [
      { sourceId: 'src-cam1', mixerInput: 'video_in_0' },
      { sourceId: 'src-cam2', mixerInput: 'video_in_1' },
      { sourceId: '__test1__', mixerInput: 'video_in_2' },
    ],
    connectionId: 'stconn-static',
    // Pre-OL-93 fields, as a stored document may still carry them: ignored.
    tams: { segmentMs: 500, container: 'mp4', videoBitrateKbps: 6000 } as TamsOutputSettings,
    feeds: { program: false, sources: ['__test1__', 'src-cam2'] },
  },
};

const OL81 = JSON.parse(readFileSync(new URL('./fixtures/tams-ol81-parity.json', import.meta.url), 'utf8')) as Record<
  string,
  { flow: unknown; tamsCaptureRun: Record<string, unknown>; warnings: unknown[] }
>;
/**
 * The OL-81 flow with OL-93 applied: every TAMS Output writes `mpegts`, and
 * every TAMS video encode runs at the storage encode rule's `kbps`.
 */
function withOl93Delta(flow: unknown, kbps: number): unknown {
  const f = structuredClone(flow) as { blocks: Array<{ id: string; block_definition_id: string; properties: Record<string, unknown> }> };
  for (const b of f.blocks) {
    if (b.block_definition_id === 'builtin.tams_output') b.properties['container'] = 'mpegts';
    if (b.block_definition_id === 'builtin.videoenc' && b.id.startsWith('b-tams-')) b.properties['bitrate'] = kbps;
    if (b.block_definition_id === 'builtin.vision_mixer') b.properties['multiview_framerate'] = '25/1';
  }
  return f;
}

/** OL-81 connection id → the OL-82 storage connection it became. */
const CONNECTION_IDS: Record<string, string> = { 'conn-osc': 'stconn-osc', 'conn-static': 'stconn-static' };

let activateStromFlow: typeof import('../lib/flow-generator.js').activateStromFlow;

beforeAll(async () => {
  const { config } = await import('../config.js');
  Object.assign(config as object, {
    oscPat: 'pat', trustedTamsHosts: [], tamsMaxInputs: 4, tamsSegmentMs: 1000, tamsRetentionS: 0,
  });
  ({ activateStromFlow } = await import('../lib/flow-generator.js'));
});

describe('OL-82 builds the same Strom flow as OL-81 for the same choice (AC3)', () => {
  it('the fixture covers both cases', () => {
    expect(Object.keys(OL81).sort()).toEqual(Object.keys(CASES).sort());
  });

  it.each(Object.keys(CASES))('%s', async (name) => {
    const c = CASES[name]!;
    const output: OutputDoc = {
      _id: 'output-tams-parity', type: 'output', name: 'Replay', outputType: 'tams',
      connectionId: c.connectionId, tams: c.tams, createdAt: '', updatedAt: '',
    };
    const production = {
      _id: PROD_ID, _rev: '1-a', type: 'production', name: 'Match day', status: 'inactive',
      sources: c.sources,
      outputAssignments: [{ outputId: output._id, feeds: c.feeds }],
      graphicAssignments: [], values: { pgm_resolution: '1280x720', pgm_framerate: '30000/1001' },
      pipeline: { stromConfig: null, status: 'stopped' }, graphics: [], macros: [], tally: { pgm: null, pvw: null },
      createdAt: '', updatedAt: '',
    } as unknown as ProductionDoc;
    productions.set(PROD_ID, structuredClone(production));
    const { strom, created } = makeStrom();

    const res = await activateStromFlow(production, strom as never, undefined, [output]);

    const expected = OL81[name]!;
    expect(created).toHaveLength(1);
    expect(normalize(created[0])).toEqual(withOl93Delta(expected.flow, 4000));
    expect(res.warnings).toEqual(expected.warnings);
    expect(res.tamsCaptureRun).toEqual({
      ...expected.tamsCaptureRun,
      outputId: output._id,
      connectionId: CONNECTION_IDS[expected.tamsCaptureRun['connectionId'] as string],
    });
    // Sanity: the fixture really holds TAMS blocks for this case.
    expect(JSON.stringify(expected.flow)).toContain('builtin.tams_output');
  });
});
