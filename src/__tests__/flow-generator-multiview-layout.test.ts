/**
 * The multiview tile layout at activation (OL-121, issue #735, spec
 * docs/specs/multiviewer-tile-layout.md §2.4, §2.5 rules 1-2).
 *
 * - Standard (absent / "" / unknown) sets no `multiview_layout` property and
 *   does not read Strom's block list: the flow is unchanged.
 * - Large sets `multiview_layout: "fill"` (strom#1970's value) when the vision
 *   mixer offers it, or when the block list cannot be read.
 * - Large on a Strom whose block list proves the layout is missing keeps the
 *   standard layout and raises one `multiview-layout-not-applied` warning; the
 *   activation still succeeds.
 *
 * Strom + CouchDB mocked.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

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

function makeSource(id: string) {
  return {
    _id: id,
    type: 'source',
    name: `Cam ${id}`,
    address: 'srt://192.0.2.10:9000?mode=caller',
    streamType: 'srt',
    status: 'active',
    latency: 125,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

const VISION_MIXER_OLD = {
  id: 'builtin.vision_mixer',
  name: 'Vision Mixer',
  elements: [],
  links: [],
  exposed_properties: [{ name: 'num_inputs' }, { name: 'num_pips' }],
};
/** strom#1970: the Enum property `multiview_layout` (`standard` | `fill`). */
const VISION_MIXER_FILL = {
  ...VISION_MIXER_OLD,
  exposed_properties: [
    ...VISION_MIXER_OLD.exposed_properties,
    {
      name: 'multiview_layout',
      property_type: { enum: { values: [{ value: 'standard' }, { value: 'fill' }] } },
      default_value: 'standard',
      live: false,
    },
  ],
};

type BlocksResponse = { blocks: Record<string, unknown>[] } | Error;

function makeStromClient(blocksResponse: BlocksResponse) {
  const capturedFlows: Record<string, unknown>[] = [];
  return {
    blocks: {
      list: blocksResponse instanceof Error
        ? vi.fn().mockRejectedValue(blocksResponse)
        : vi.fn().mockResolvedValue(blocksResponse),
    },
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

async function activate(values: Record<string, unknown>, blocksResponse: BlocksResponse = { blocks: [VISION_MIXER_FILL] }) {
  sources.clear();
  const assignments = ['video_in_0', 'video_in_1', 'video_in_2'].map((mixerInput, i) => {
    const src = makeSource(`src-${i}`);
    sources.set(src._id, src);
    return { sourceId: src._id, mixerInput };
  });
  const { activateStromFlow } = await import('../lib/flow-generator.js');
  const strom = makeStromClient(blocksResponse);
  const result = await activateStromFlow({
    _id: 'prod-mvlayout',
    _rev: '1-abc',
    type: 'production',
    name: 'Multiview layout',
    status: 'inactive',
    sources: assignments,
    graphicAssignments: [],
    values,
    pipeline: { stromConfig: null, status: 'stopped' },
    graphics: [],
    macros: [],
    tally: { pgm: null, pvw: null },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  } as never, strom as never);
  const flow = strom.capturedFlows[0]!;
  const mixer = (flow['blocks'] as Array<Record<string, unknown>>)
    .find((b) => b['block_definition_id'] === 'builtin.vision_mixer')!;
  return { result, mixerProps: mixer['properties'] as Record<string, unknown>, strom };
}

const layoutWarnings = (warnings: Array<{ type: string }>) =>
  warnings.filter((w) => w.type === 'multiview-layout-not-applied');

describe('activateStromFlow — multiview_layout (OL-121)', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ['absent', {}],
    ['standard', { multiview_layout: 'standard' }],
    ['""', { multiview_layout: '' }],
    ['unknown', { multiview_layout: 'huge' }],
  ])('Standard (%s) sets no property and does not read the block list', async (_label, values) => {
    const { result, mixerProps, strom } = await activate(values);
    expect(mixerProps).not.toHaveProperty('multiview_layout');
    expect(strom.blocks.list).not.toHaveBeenCalled();
    expect(layoutWarnings(result.warnings)).toEqual([]);
    expect(result.multiviewBuild).toEqual({
      layout: 'standard',
      inputs: 3,
      pips: 0,
      mixerInputMap: { video_in_0: 0, video_in_1: 1, video_in_2: 2 },
    });
  });

  it('Large on a Strom that offers it sends multiview_layout: "fill"', async () => {
    const { result, mixerProps, strom } = await activate({ multiview_layout: 'large', num_pips: 1 });
    expect(strom.blocks.list).toHaveBeenCalledOnce();
    expect(mixerProps['multiview_layout']).toBe('fill');
    expect(layoutWarnings(result.warnings)).toEqual([]);
    expect(result.multiviewBuild).toMatchObject({ layout: 'large', inputs: 3, pips: 1 });
  });

  it('Large on an older Strom keeps the standard layout and warns, without failing activation', async () => {
    const { result, mixerProps } = await activate({ multiview_layout: 'large' }, { blocks: [VISION_MIXER_OLD] });
    expect(result.flowId).toBe('flow-test-123');
    expect(mixerProps).not.toHaveProperty('multiview_layout');
    expect(layoutWarnings(result.warnings)).toEqual([{
      type: 'multiview-layout-not-applied',
      requestedLayout: 'large',
      appliedLayout: 'standard',
      reason: 'strom-capability-missing',
      message: 'This Strom cannot show large multiviewer tiles yet; the standard layout is used.',
    }]);
    expect(result.multiviewBuild?.layout).toBe('standard');
  });

  it('Large with an unreadable block list sends the property anyway and does not warn', async () => {
    const { result, mixerProps } = await activate({ multiview_layout: 'large' }, new Error('ECONNREFUSED'));
    expect(mixerProps['multiview_layout']).toBe('fill');
    expect(layoutWarnings(result.warnings)).toEqual([]);
    expect(result.multiviewBuild?.layout).toBe('large');
  });
});
