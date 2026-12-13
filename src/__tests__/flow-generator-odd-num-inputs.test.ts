/**
 * Issue #676 (OL-88): the vision mixer's `num_inputs` must equal the number of
 * live (compacted) sources, not be rounded up to an even number. Strom accepts
 * any integer 2–16 (strom#488); rounding 5 → 6 made Strom draw an unconfigured
 * "In 6" multiview tile.
 *
 * Strom client and CouchDB are mocked — no real services required.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const sourceDocs = vi.hoisted(() => new Map<string, Record<string, unknown>>());

vi.mock('../db/index.js', () => ({
  getSourcesDb: () => ({
    get: vi.fn().mockImplementation(async (id: string) => {
      const doc = sourceDocs.get(id);
      if (!doc) throw Object.assign(new Error('missing'), { statusCode: 404 });
      return { ...doc };
    }),
  }),
  getGraphicsDb: () => ({ get: vi.fn().mockRejectedValue(new Error('not found')) }),
}));

function makeStromClient() {
  const capturedFlows: Record<string, unknown>[] = [];
  return {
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

function makeProduction(
  sources: Array<{ sourceId: string; mixerInput: string; returnFeed?: { synced: 'program' | 'program-minus' } }>,
) {
  return {
    _id: 'prod-test-only',
    _rev: '1-abc',
    type: 'production',
    name: 'Test Production',
    status: 'inactive',
    sources,
    graphicAssignments: [],
    values: {},
    pipeline: { stromConfig: null, status: 'stopped' },
    graphics: [],
    macros: [],
    tally: { pgm: null, pvw: null },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function visionMixerProps(flow: Record<string, unknown>): Record<string, unknown> {
  const blocks = flow['blocks'] as Array<Record<string, unknown>>;
  const mixer = blocks.find((b) => b['block_definition_id'] === 'builtin.vision_mixer')!;
  return mixer['properties'] as Record<string, unknown>;
}

function inputLabelKeys(props: Record<string, unknown>): string[] {
  return Object.keys(props).filter((k) => /^input_\d+_label$/.test(k)).sort();
}

function cameraSources(n: number) {
  return Array.from({ length: n }, (_, i) => ({ sourceId: `src-cam-${i}`, mixerInput: `video_in_${i}` }));
}

describe('activateStromFlow — exact (odd) num_inputs (#676)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sourceDocs.clear();
    for (let i = 0; i < 8; i++) {
      sourceDocs.set(`src-cam-${i}`, {
        _id: `src-cam-${i}`, type: 'source', name: `Camera ${i + 1}`, streamType: 'srt',
        address: `srt://127.0.0.1:${9000 + i}?mode=caller`,
      });
    }
  });

  it.each([3, 5, 7])('%i sources → num_inputs equals the source count with labels input_0..N-1 only', async (n) => {
    const { activateStromFlow } = await import('../lib/flow-generator.js');
    const strom = makeStromClient();

    await activateStromFlow(makeProduction(cameraSources(n)) as never, strom as never);

    const props = visionMixerProps(strom.capturedFlows[0]!);
    expect(props['num_inputs']).toBe(String(n));
    expect(inputLabelKeys(props)).toEqual(Array.from({ length: n }, (_, i) => `input_${i}_label`).sort());
    for (let i = 0; i < n; i++) expect(props[`input_${i}_label`]).toBe(`Camera ${i + 1}`);
    expect(props[`input_${n}_label`]).toBeUndefined();
  });

  it('3 sources + 2 guest slots → num_inputs 5, guest labels unchanged', async () => {
    const { activateStromFlow } = await import('../lib/flow-generator.js');
    const strom = makeStromClient();
    const production = makeProduction([
      ...cameraSources(3),
      { sourceId: 'Whip', mixerInput: 'video_in_8', returnFeed: { synced: 'program-minus' } },
      { sourceId: 'Whip', mixerInput: 'video_in_9', returnFeed: { synced: 'program-minus' } },
    ]);

    await activateStromFlow(production as never, strom as never);

    const props = visionMixerProps(strom.capturedFlows[0]!);
    expect(props['num_inputs']).toBe('5');
    expect(props['input_0_label']).toBe('Camera 1');
    expect(props['input_1_label']).toBe('Camera 2');
    expect(props['input_2_label']).toBe('Camera 3');
    // Compacted: video_in_8 → pad 3, video_in_9 → pad 4. Highest stored index is Guest 1.
    expect(props['input_3_label']).toBe('Guest 2 · In 9');
    expect(props['input_4_label']).toBe('Guest 1 · In 10');
    expect(props['input_5_label']).toBeUndefined();
  });
});
