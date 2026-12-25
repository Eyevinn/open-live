/**
 * WHEP aux track fan-out is capped at Strom's 8-track maximum (issue #717,
 * parent Eyevinn/open-live-studio#302). Strom's `builtin.whep_output` accepts
 * `num_audio_tracks` 0..=8: PGM (audio_in) + MON (audio_in_1) + at most 6 crew
 * aux buses. Both WHEP code paths are covered:
 *  - the activation rewire of the template's WHEP outputs;
 *  - WHEP outputs built from assigned output docs.
 * The mixer's num_aux_buses, guest return WHEP outputs and the 0..6 aux cases
 * are unchanged. Strom and CouchDB are mocked.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { OutputDoc } from '../db/types.js';

vi.mock('../db/index.js', () => ({
  getSourcesDb: () => ({ get: vi.fn().mockRejectedValue(new Error('not found')) }),
  getGraphicsDb: () => ({ get: vi.fn().mockRejectedValue(new Error('not found')) }),
}));

vi.mock('../services/port-reservation.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/port-reservation.js')>();
  return { ...actual, assignPortsToFlow: vi.fn(), unassignPortsFromFlow: vi.fn() };
});

import { activateStromFlow, MAX_WHEP_AUDIO_TRACKS, whepAuxTrackCount } from '../lib/flow-generator.js';

type Block = Record<string, unknown>;
type Flow = { blocks: Block[]; links: Array<{ from: string; to: string }> };

function makeStrom() {
  const captured: Flow[] = [];
  return {
    strom: {
      flows: {
        create: vi.fn().mockImplementation((flow: Flow) => {
          captured.push(flow);
          return Promise.resolve({ flow: { id: 'flow-whep-cap-1' } });
        }),
        start: vi.fn().mockResolvedValue({}),
        delete: vi.fn().mockResolvedValue({}),
      },
    },
    captured,
  };
}

type Assignment = { sourceId: string; mixerInput: string; returnFeed?: { synced: 'program' | 'program-minus' } };

function production(sources: Assignment[], numAuxBuses: number, outputIds: string[]) {
  return {
    _id: 'prod-whep-cap',
    _rev: '1-abc',
    type: 'production',
    name: 'WHEP cap',
    status: 'inactive',
    sources,
    outputAssignments: outputIds.map((outputId) => ({ outputId })),
    graphicAssignments: [],
    values: { num_aux_buses: numAuxBuses },
    pipeline: { stromConfig: null, status: 'stopped' },
    graphics: [],
    macros: [],
    tally: { pgm: null, pvw: null },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

const whepOut: OutputDoc = { type: 'output', createdAt: '', updatedAt: '', _id: 'output-whep-cccc3333', name: 'Viewers', outputType: 'whep' };

async function build(numAuxBuses: number, sources: Assignment[] = [{ sourceId: '__test1__', mixerInput: 'video_in_1' }]) {
  const { strom, captured } = makeStrom();
  const result = await activateStromFlow(
    production(sources, numAuxBuses, [whepOut._id]) as never,
    strom as never,
    'http://localhost:7000',
    [whepOut],
  );
  const flow = captured[0]!;
  const mixer = flow.blocks.find((b) => b['block_definition_id'] === 'builtin.mixer')!;
  const whepBlocks = flow.blocks.filter((b) => b['block_definition_id'] === 'builtin.whep_output');
  const isReturn = (b: Block) => String(b['name']).startsWith('Return (');
  const isOutputPath = (b: Block) => String(b['id']).startsWith('b-out-');
  return {
    result,
    flow,
    mixerId: mixer['id'] as string,
    mixerProps: mixer['properties'] as Record<string, unknown>,
    templateWheps: whepBlocks.filter((b) => !isReturn(b) && !isOutputPath(b)),
    outputWheps: whepBlocks.filter((b) => !isReturn(b) && isOutputPath(b)),
    returnWheps: whepBlocks.filter(isReturn),
  };
}

/** Audio links into a WHEP block, as `pad ← source` pairs sorted by pad. */
function audioLinks(flow: Flow, whepId: string) {
  return flow.links
    .filter((l) => l.to.startsWith(`${whepId}:audio`))
    .map((l) => ({ pad: l.to.slice(whepId.length + 1), from: l.from }))
    .sort((a, b) => a.pad.localeCompare(b.pad, undefined, { numeric: true }));
}

function expectedAudioLinks(mixerId: string, auxCount: number) {
  const links = [
    { pad: 'audio_in', from: `${mixerId}:main_out` },
    { pad: 'audio_in_1', from: `${mixerId}:monitor_out` },
  ];
  for (let i = 1; i <= auxCount; i++) links.push({ pad: `audio_in_${i + 1}`, from: `${mixerId}:aux_out_${i}` });
  return links;
}

const padIndex = (pad: string) => (pad === 'audio_in' ? 0 : Number(pad.slice('audio_in_'.length)));

beforeEach(() => vi.clearAllMocks());

describe('whepAuxTrackCount', () => {
  it('is 8 tracks total: PGM + MON + 6 aux', () => {
    expect(MAX_WHEP_AUDIO_TRACKS).toBe(8);
    expect(whepAuxTrackCount(6, true)).toBe(6);
    expect(whepAuxTrackCount(8, true)).toBe(6);
    expect(whepAuxTrackCount(8, false)).toBe(7);
    expect(whepAuxTrackCount(4, true)).toBe(4);
    expect(whepAuxTrackCount(0, true)).toBe(0);
  });
});

describe.each([
  ['template WHEP outputs (activation rewire)', 'templateWheps'],
  ['assigned WHEP outputs (output build)', 'outputWheps'],
] as const)('%s', (_label, which) => {
  it.each([0, 1, 2, 4, 6])('with %i aux buses: num_audio_tracks = 2 + aux and every aux bus is linked (unchanged)', async (n) => {
    const built = await build(n);
    const wheps = built[which];
    expect(wheps.length).toBeGreaterThan(0);
    for (const w of wheps) {
      expect((w['properties'] as Record<string, unknown>)['num_audio_tracks']).toBe(2 + n);
      expect(audioLinks(built.flow, w['id'] as string)).toEqual(expectedAudioLinks(built.mixerId, n));
    }
  });

  it('with 6 aux buses: num_audio_tracks is 8 and aux_out_1..6 are linked', async () => {
    const built = await build(6);
    for (const w of built[which]) {
      expect((w['properties'] as Record<string, unknown>)['num_audio_tracks']).toBe(8);
      expect(audioLinks(built.flow, w['id'] as string)).toEqual(expectedAudioLinks(built.mixerId, 6));
    }
  });

  it('with 8 aux buses: num_audio_tracks is capped at 8, PGM + MON kept, only aux_out_1..6 linked', async () => {
    const built = await build(8);
    const wheps = built[which];
    expect(wheps.length).toBeGreaterThan(0);
    for (const w of wheps) {
      const whepId = w['id'] as string;
      expect((w['properties'] as Record<string, unknown>)['num_audio_tracks']).toBe(MAX_WHEP_AUDIO_TRACKS);
      const links = audioLinks(built.flow, whepId);
      expect(links).toEqual(expectedAudioLinks(built.mixerId, 6));
      // No link targets a pad Strom does not create (audio_in_8 or higher).
      for (const l of links) expect(padIndex(l.pad)).toBeLessThan(MAX_WHEP_AUDIO_TRACKS);
      expect(links.some((l) => l.from === `${built.mixerId}:aux_out_7` || l.from === `${built.mixerId}:aux_out_8`)).toBe(false);
    }
  });
});

describe('8 aux buses: mixer and guest returns are unaffected', () => {
  it('keeps num_aux_buses = 8 on the mixer', async () => {
    const built = await build(8);
    expect(built.mixerProps['num_aux_buses']).toBe(8);
  });

  it('a guest return still gets aux bus 9 on its own single-track WHEP output', async () => {
    const built = await build(8, [
      { sourceId: '__test1__', mixerInput: 'video_in_1' },
      { sourceId: 'Whip', mixerInput: 'video_in_2', returnFeed: { synced: 'program-minus' } },
    ]);
    expect(built.mixerProps['num_aux_buses']).toBe(9);
    expect(built.result.returnBuses[0]).toMatchObject({ mixerInput: 'video_in_2', auxBus: 9 });
    expect(built.returnWheps).toHaveLength(1);
    const ret = built.returnWheps[0]!;
    expect((ret['properties'] as Record<string, unknown>)['num_audio_tracks']).toBe(1);
    expect(audioLinks(built.flow, ret['id'] as string)).toEqual([{ pad: 'audio_in', from: `${built.mixerId}:aux_out_9` }]);
    // Shared WHEP outputs stay capped and never carry the return bus.
    for (const w of [...built.templateWheps, ...built.outputWheps]) {
      expect((w['properties'] as Record<string, unknown>)['num_audio_tracks']).toBe(8);
      expect(audioLinks(built.flow, w['id'] as string)).toEqual(expectedAudioLinks(built.mixerId, 6));
    }
  });
});
