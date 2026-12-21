/**
 * Issue #711 (OL-101, part of #710): a production that stores no
 * `pgm_framerate` / `multiview_framerate` activates with the vision mixer at
 * `25/1` for both, instead of falling through to Strom's 30 fps mixer default.
 * A stored value still wins.
 *
 * Strom client and CouchDB are mocked — no real services required.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../db/index.js', () => ({
  getSourcesDb: () => ({ get: vi.fn().mockRejectedValue(Object.assign(new Error('missing'), { statusCode: 404 })) }),
  getGraphicsDb: () => ({ get: vi.fn().mockRejectedValue(new Error('not found')) }),
}));

function makeStromClient() {
  const capturedFlows: Record<string, unknown>[] = [];
  return {
    flows: {
      create: vi.fn().mockImplementation((flow: Record<string, unknown>) => {
        capturedFlows.push(flow);
        return Promise.resolve({ flow: { id: 'flow-test-711' } });
      }),
      start: vi.fn().mockResolvedValue({}),
      delete: vi.fn().mockResolvedValue({}),
    },
    capturedFlows,
  };
}

function makeProduction(values: Record<string, unknown> | undefined) {
  return {
    _id: 'prod-test-711',
    _rev: '1-abc',
    type: 'production',
    name: 'Frame rate default',
    status: 'inactive',
    sources: [{ sourceId: '__test1__', mixerInput: 'video_in_0' }],
    graphicAssignments: [],
    ...(values !== undefined ? { values } : {}),
    pipeline: { stromConfig: null, status: 'stopped' },
    graphics: [],
    macros: [],
    tally: { pgm: null, pvw: null },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

async function mixerProps(values: Record<string, unknown> | undefined): Promise<Record<string, unknown>> {
  const { activateStromFlow } = await import('../lib/flow-generator.js');
  const strom = makeStromClient();
  await activateStromFlow(makeProduction(values) as never, strom as never);
  const blocks = strom.capturedFlows[0]!['blocks'] as Array<Record<string, unknown>>;
  const mixer = blocks.find((b) => b['block_definition_id'] === 'builtin.vision_mixer')!;
  return mixer['properties'] as Record<string, unknown>;
}

describe('activateStromFlow — default frame rate (#711)', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ['empty values', {}],
    ['missing values', undefined],
  ])('sets 25/1 for program and multiview with %s', async (_label, values) => {
    const props = await mixerProps(values);
    expect(props['pgm_framerate']).toBe('25/1');
    expect(props['multiview_framerate']).toBe('25/1');
  });

  it('keeps a stored 30/1 for both', async () => {
    const props = await mixerProps({ pgm_framerate: '30/1', multiview_framerate: '30/1' });
    expect(props['pgm_framerate']).toBe('30/1');
    expect(props['multiview_framerate']).toBe('30/1');
  });

  it('defaults only the frame rate that is not stored', async () => {
    const props = await mixerProps({ pgm_framerate: '50/1' });
    expect(props['pgm_framerate']).toBe('50/1');
    expect(props['multiview_framerate']).toBe('25/1');
  });
});
