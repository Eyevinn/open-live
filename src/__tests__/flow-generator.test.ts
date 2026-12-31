/**
 * Unit tests for activateStromFlow in flow-generator.ts.
 *
 * Strom client and CouchDB are mocked — no real services required.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mock CouchDB
// ---------------------------------------------------------------------------

const sourceDocs = vi.hoisted(() => new Map<string, Record<string, unknown>>());

const graphicsGet = vi.hoisted(() => vi.fn());

vi.mock('../db/index.js', () => ({
  getSourcesDb: () => ({
    get: vi.fn().mockImplementation(async (id: string) => {
      const doc = sourceDocs.get(id);
      if (!doc) throw new Error('not found');
      return { ...doc };
    }),
  }),
  getGraphicsDb: () => ({ get: graphicsGet }),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeStromClient() {
  const capturedFlows: Record<string, unknown>[] = [];
  const client = {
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
  return client;
}

function makeProduction(
  sources: Array<{ sourceId: string; mixerInput: string }>,
  values?: Record<string, unknown>,
  graphicAssignments: Array<{ graphicId: string; dskInput: string }> = [],
) {
  return {
    _id: 'prod-test-only',
    _rev: '1-abc',
    type: 'production',
    name: 'Test Production',
    status: 'inactive',
    sources,
    graphicAssignments,
    values: values ?? {},
    pipeline: { stromConfig: null, status: 'stopped' },
    graphics: [],
    macros: [],
    tally: { pgm: null, pvw: null },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('activateStromFlow — test pattern sources', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    graphicsGet.mockRejectedValue(new Error('not found'));
  });

  it('adds one audiotestsrc per test pattern and sets num_channels correctly (test-only production)', async () => {
    const { activateStromFlow } = await import('../lib/flow-generator.js');
    const strom = makeStromClient();

    const production = makeProduction([
      { sourceId: '__test1__', mixerInput: 'video_in_1' },
      { sourceId: '__test2__', mixerInput: 'video_in_2' },
    ]);

    await activateStromFlow(production as never, strom as never);

    expect(strom.flows.create).toHaveBeenCalledOnce();
    const flow = strom.capturedFlows[0]!;
    const elements = flow['elements'] as Array<Record<string, unknown>>;
    const blocks = flow['blocks'] as Array<Record<string, unknown>>;
    const links = flow['links'] as Array<Record<string, unknown>>;

    // Each test pattern should have one audiotestsrc element
    const audioTestSrcs = elements.filter((e) => e['element_type'] === 'audiotestsrc');
    expect(audioTestSrcs).toHaveLength(2);
    for (const e of audioTestSrcs) {
      expect((e['properties'] as Record<string, unknown>)['wave']).toBe('silence');
    }

    // Audio mixer must have num_channels = 2 (one per test pattern)
    const audioMixer = blocks.find((b) => b['block_definition_id'] === 'builtin.mixer');
    expect(audioMixer).toBeDefined();
    expect((audioMixer!['properties'] as Record<string, unknown>)['num_channels']).toBe(2);

    // Each audiotestsrc must be linked into the audio mixer
    const audioMixerId = audioMixer!['id'] as string;
    const linksToAudioMixer = links.filter(
      (l) => typeof l['to'] === 'string' && (l['to'] as string).startsWith(`${audioMixerId}:input_`),
    );
    expect(linksToAudioMixer).toHaveLength(2);
  });

  it('includes test patterns in audio channel count even alongside other virtual sources', async () => {
    const { activateStromFlow } = await import('../lib/flow-generator.js');
    const strom = makeStromClient();

    // Both test1 and test2 virtual sources — no DB lookup needed
    const production = makeProduction([
      { sourceId: '__test1__', mixerInput: 'video_in_1' },
      { sourceId: '__test2__', mixerInput: 'video_in_2' },
      { sourceId: 'Whip', mixerInput: 'video_in_3' },
    ]);

    await activateStromFlow(production as never, strom as never);

    const flow = strom.capturedFlows[0]!;
    const elements = flow['elements'] as Array<Record<string, unknown>>;
    const blocks = flow['blocks'] as Array<Record<string, unknown>>;

    // Two test patterns → two audiotestsrc elements
    const audioTestSrcs = elements.filter((e) => e['element_type'] === 'audiotestsrc');
    expect(audioTestSrcs).toHaveLength(2);

    // num_channels = 3 (test1 + test2 + WHIP)
    const audioMixer = blocks.find((b) => b['block_definition_id'] === 'builtin.mixer');
    expect((audioMixer!['properties'] as Record<string, unknown>)['num_channels']).toBe(3);
  });

  it('returns flow successfully without throwing for a test-pattern-only production', async () => {
    const { activateStromFlow } = await import('../lib/flow-generator.js');
    const strom = makeStromClient();

    const production = makeProduction([
      { sourceId: '__test1__', mixerInput: 'video_in_1' },
    ]);

    await expect(activateStromFlow(production as never, strom as never)).resolves.toMatchObject({
      flowId: 'flow-test-123',
    });
  });
});

describe('activateStromFlow — mixer min_upstream_latency', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sourceDocs.clear();
  });

  function mixerFloors(flow: Record<string, unknown>) {
    const blocks = flow['blocks'] as Array<Record<string, unknown>>;
    return ['builtin.vision_mixer', 'builtin.mixer'].map((defn) => {
      const block = blocks.find((b) => b['block_definition_id'] === defn);
      return (block!['properties'] as Record<string, unknown>)['min_upstream_latency'];
    });
  }

  it("uses Strom's mixer default when no SRT/EFP source is assigned", async () => {
    const { activateStromFlow } = await import('../lib/flow-generator.js');
    const strom = makeStromClient();

    const production = makeProduction([
      { sourceId: 'Whip', mixerInput: 'video_in_0' },
      { sourceId: '__test1__', mixerInput: 'video_in_1' },
    ]);

    await activateStromFlow(production as never, strom as never);

    expect(mixerFloors(strom.capturedFlows[0]!)).toEqual([30, 30]);
  });

  it('uses the highest SRT/EFP source latency when one is assigned', async () => {
    const { activateStromFlow } = await import('../lib/flow-generator.js');
    const strom = makeStromClient();
    sourceDocs.set('src-cam', { _id: 'src-cam', type: 'source', name: 'Cam', streamType: 'srt', address: 'srt://:5000?mode=listener', latency: 200 });
    sourceDocs.set('src-efp', { _id: 'src-efp', type: 'source', name: 'EFP', streamType: 'efp', address: 'srt://:5001?mode=listener' });

    const production = makeProduction([
      { sourceId: 'src-cam', mixerInput: 'video_in_0' },
      { sourceId: 'src-efp', mixerInput: 'video_in_1' },
      { sourceId: 'Whip', mixerInput: 'video_in_2' },
    ]);

    await activateStromFlow(production as never, strom as never);

    expect(mixerFloors(strom.capturedFlows[0]!)).toEqual([200, 200]);
  });
});

describe('activateStromFlow — DSK graphic alpha mode', () => {
  const GRAPHICS: Record<string, unknown> = {
    'gfx-lower-third': { _id: 'gfx-lower-third', type: 'graphic', name: 'Lower third', url: 'https://example.com/l3.html' },
    'gfx-bug': { _id: 'gfx-bug', type: 'graphic', name: 'Bug', url: 'https://example.com/bug.png' },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    sourceDocs.clear();
    graphicsGet.mockImplementation((id: string) =>
      id in GRAPHICS ? Promise.resolve(GRAPHICS[id]) : Promise.reject(new Error('not found')),
    );
  });

  async function mixerPropsFor(graphicAssignments: Array<{ graphicId: string; dskInput: string }>) {
    const { activateStromFlow } = await import('../lib/flow-generator.js');
    const strom = makeStromClient();
    const production = makeProduction([{ sourceId: '__test1__', mixerInput: 'video_in_1' }], {}, graphicAssignments);

    await activateStromFlow(production as never, strom as never);

    const flow = strom.capturedFlows[0]!;
    const blocks = flow['blocks'] as Array<Record<string, unknown>>;
    const mixer = blocks.find((b) => b['block_definition_id'] === 'builtin.vision_mixer');
    expect(mixer).toBeDefined();
    return {
      props: mixer!['properties'] as Record<string, unknown>,
      elements: flow['elements'] as Array<Record<string, unknown>>,
    };
  }

  function alphaModeKeys(props: Record<string, unknown>) {
    return Object.keys(props).filter((k) => /^dsk_\d+_alpha_mode$/.test(k)).sort();
  }

  // gfx-bug is a raster image: cefsrc renders its wrapper page, so it is premultiplied too.
  it('marks every DSK input fed by a cefsrc as premultiplied', async () => {
    const { props, elements } = await mixerPropsFor([
      { graphicId: 'gfx-lower-third', dskInput: 'dsk_in_0' },
      { graphicId: 'gfx-bug', dskInput: 'dsk_in_1' },
    ]);

    expect(elements.filter((e) => e['element_type'] === 'cefsrc')).toHaveLength(2);
    expect(props['num_dsk_inputs']).toBe(2);
    expect(props['dsk_0_alpha_mode']).toBe('premultiplied');
    expect(props['dsk_1_alpha_mode']).toBe('premultiplied');
    expect(alphaModeKeys(props)).toEqual(['dsk_0_alpha_mode', 'dsk_1_alpha_mode']);
  });

  it('leaves DSK inputs without a graphic unset', async () => {
    const { props } = await mixerPropsFor([{ graphicId: 'gfx-bug', dskInput: 'dsk_in_1' }]);

    expect(props['num_dsk_inputs']).toBe(2);
    expect(alphaModeKeys(props)).toEqual(['dsk_1_alpha_mode']);
    expect(props['dsk_1_alpha_mode']).toBe('premultiplied');
  });

  it('does not set the alpha mode for an assignment whose graphic no longer exists', async () => {
    const { props, elements } = await mixerPropsFor([
      { graphicId: 'gfx-deleted', dskInput: 'dsk_in_0' },
      { graphicId: 'gfx-lower-third', dskInput: 'dsk_in_1' },
    ]);

    expect(elements.filter((e) => e['element_type'] === 'cefsrc')).toHaveLength(1);
    expect(alphaModeKeys(props)).toEqual(['dsk_1_alpha_mode']);
  });

  // Assignments stored before issue #764 may name a missing pad or repeat one.
  it('skips stored assignments for a pad the mixer does not have, or a repeated pad', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { activateStromFlow } = await import('../lib/flow-generator.js');
    const strom = makeStromClient();
    const production = makeProduction([{ sourceId: '__test1__', mixerInput: 'video_in_1' }], {}, [
      { graphicId: 'gfx-lower-third', dskInput: 'dsk_in_0' },
      { graphicId: 'gfx-bug', dskInput: 'dsk_in_5' },
      { graphicId: 'gfx-bug', dskInput: 'dsk_in_01' },
      { graphicId: 'gfx-bug', dskInput: 'dsk_in_0' },
      { graphicId: 'gfx-bug', dskInput: 'dsk_in_3' },
    ]);

    await activateStromFlow(production as never, strom as never);
    const dskWarnings = warn.mock.calls.filter((c) => String(c[0]).includes('DSK pad'));
    warn.mockRestore();

    const flow = strom.capturedFlows[0]!;
    const blocks = flow['blocks'] as Array<Record<string, unknown>>;
    const elements = flow['elements'] as Array<Record<string, unknown>>;
    const links = flow['links'] as Array<{ from: string; to: string }>;
    const mixer = blocks.find((b) => b['block_definition_id'] === 'builtin.vision_mixer')!;
    const props = mixer['properties'] as Record<string, unknown>;

    expect(props['num_dsk_inputs']).toBe(4);
    expect(alphaModeKeys(props)).toEqual(['dsk_0_alpha_mode', 'dsk_3_alpha_mode']);
    const cefsrcs = elements.filter((e) => e['element_type'] === 'cefsrc');
    expect(cefsrcs).toHaveLength(2);
    // dsk_in_0 keeps its first graphic; the repeat is not linked.
    expect(cefsrcs.find((e) => String(e['id']).startsWith('e-dsk-0-'))!['properties']).toMatchObject({ url: 'https://example.com/l3.html' });
    const dskPads = links.filter((l) => l.to.startsWith(`${mixer['id'] as string}:dsk_`)).map((l) => l.to.split(':')[1]).sort();
    expect(dskPads).toEqual(['dsk_in_0', 'dsk_in_3']);
    const ids = [...elements, ...blocks].map((x) => x['id']);
    expect(new Set(ids).size).toBe(ids.length);
    expect(dskWarnings).toHaveLength(3);
  });

  it('sets no alpha mode when the production has no graphics', async () => {
    const { props } = await mixerPropsFor([]);

    expect(props['num_dsk_inputs']).toBeUndefined();
    expect(alphaModeKeys(props)).toEqual([]);
  });
});
