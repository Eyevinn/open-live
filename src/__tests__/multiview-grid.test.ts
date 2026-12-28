/**
 * Multiview tile layout capability and grid parsing (OL-121, issue #735, spec
 * docs/specs/multiviewer-tile-layout.md §2.1, §2.3, §2.5). The Strom shapes are
 * the ones in Eyevinn/strom#1970: the vision mixer's Enum property
 * `multiview_layout` (`standard` | `fill`) and `multiview_grid { rows, columns,
 * inputs, pips }` on the block-state route.
 */

import { describe, it, expect, vi } from 'vitest';
import {
  MULTIVIEW_GRID_READ_TIMEOUT_MS,
  multiviewBuildFromDoc,
  multiviewGridFromState,
  multiviewGridMessage,
  parseMultiviewGrid,
  readMultiviewGrid,
  requestedMultiviewLayout,
  stromHasMultiviewLayout,
  type MultiviewBuild,
} from '../lib/multiview-grid.js';
import type { BlockDefinition } from '../lib/strom.js';
import type { ProductionDoc } from '../db/types.js';

/** `builtin.vision_mixer` as strom#1970 serialises it (PropertyType rename_all = "lowercase"). */
function visionMixer(extra: BlockDefinition['exposed_properties'] = []): BlockDefinition {
  return {
    id: 'builtin.vision_mixer',
    name: 'Vision Mixer',
    elements: [],
    links: [],
    exposed_properties: [{ name: 'num_inputs' }, { name: 'num_pips' }, ...extra],
  };
}
const LAYOUT_PROPERTY = {
  name: 'multiview_layout',
  property_type: {
    enum: {
      values: [
        { value: 'standard', label: 'Standard' },
        { value: 'fill', label: 'Fill (larger tiles)' },
      ],
    },
  },
  default_value: 'standard',
  live: false,
};

/** Identity map for `n` contiguous inputs. */
function identity(n: number): Record<string, number> {
  return Object.fromEntries(Array.from({ length: n }, (_, i) => [`video_in_${i}`, i]));
}

function build(inputs: number, pips = 0, overrides: Partial<MultiviewBuild> = {}): MultiviewBuild {
  return { layout: 'standard', inputs, pips, mixerInputMap: identity(inputs), ...overrides };
}

describe('requestedMultiviewLayout', () => {
  it('reads standard and large, case- and space-tolerant', () => {
    expect(requestedMultiviewLayout({ multiview_layout: 'large' })).toBe('large');
    expect(requestedMultiviewLayout({ multiview_layout: ' Large ' })).toBe('large');
    expect(requestedMultiviewLayout({ multiview_layout: 'standard' })).toBe('standard');
  });

  it('treats absent, "", unknown and non-string values as standard', () => {
    for (const v of [undefined, '', 'fill', 'huge', 1, true]) {
      expect(requestedMultiviewLayout({ multiview_layout: v })).toBe('standard');
    }
    expect(requestedMultiviewLayout(undefined)).toBe('standard');
  });
});

describe('stromHasMultiviewLayout', () => {
  it('is true when the vision mixer offers multiview_layout with fill', () => {
    expect(stromHasMultiviewLayout([visionMixer([LAYOUT_PROPERTY])])).toBe(true);
  });

  it('is false for an older Strom whose vision mixer has no multiview_layout', () => {
    expect(stromHasMultiviewLayout([visionMixer()])).toBe(false);
  });

  it('is false when the enum is readable but has no fill value', () => {
    const noFill = { ...LAYOUT_PROPERTY, property_type: { enum: { values: [{ value: 'standard' }] } } };
    expect(stromHasMultiviewLayout([visionMixer([noFill])])).toBe(false);
  });

  it('trusts the property name when the type is not a readable enum', () => {
    expect(stromHasMultiviewLayout([visionMixer([{ name: 'multiview_layout' }])])).toBe(true);
  });

  it('is false without a vision mixer or a block list', () => {
    expect(stromHasMultiviewLayout([])).toBe(false);
    expect(stromHasMultiviewLayout(null)).toBe(false);
  });
});

describe('parseMultiviewGrid', () => {
  it.each([
    // [inputs, pips, rows, columns] — as Strom's pick_grid reports them
    [3, 0, 1, 3],
    [6, 0, 2, 3],
    [12, 0, 2, 6],
    [12, 1, 3, 5],
  ])('passes rows/cols through and lists %i inputs then %i PiPs', (inputs, pips, rows, columns) => {
    const grid = parseMultiviewGrid({ rows, columns, inputs, pips }, build(inputs, pips));
    expect(grid).toMatchObject({ layout: 'standard', rows, cols: columns, inputs, pips, order: 'inputs-then-pips' });
    expect(grid!.tiles).toHaveLength(inputs + pips);
    expect(grid!.tiles.slice(0, inputs)).toEqual(
      Array.from({ length: inputs }, (_, i) => ({ kind: 'input', mixerInput: `video_in_${i}` })),
    );
    expect(grid!.tiles.slice(inputs)).toEqual(Array.from({ length: pips }, (_, p) => ({ kind: 'pip', pip: p })));
  });

  it('maps compact pads back to the stored mixerInput (sparse guest slots, issue #463)', () => {
    const map = { video_in_0: 0, video_in_14: 2, video_in_15: 3, video_in_3: 1 };
    const grid = parseMultiviewGrid({ rows: 1, columns: 4, inputs: 4, pips: 0 }, build(4, 0, { mixerInputMap: map }));
    expect(grid!.tiles.map((t) => (t.kind === 'input' ? t.mixerInput : null))).toEqual([
      'video_in_0', 'video_in_3', 'video_in_14', 'video_in_15',
    ]);
  });

  it('marks the single-source padding tile as unassigned (Strom minimum of 2, issue #676)', () => {
    const grid = parseMultiviewGrid(
      { rows: 1, columns: 2, inputs: 2, pips: 0 },
      build(2, 0, { mixerInputMap: { video_in_5: 0 } }),
    );
    expect(grid!.tiles).toEqual([
      { kind: 'input', mixerInput: 'video_in_5' },
      { kind: 'input', mixerInput: null },
    ]);
  });

  it('uses video_in_<i> when no map is known', () => {
    const grid = parseMultiviewGrid({ rows: 1, columns: 2, inputs: 2, pips: 0 }, build(2, 0, { mixerInputMap: undefined }));
    expect(grid!.tiles).toEqual([
      { kind: 'input', mixerInput: 'video_in_0' },
      { kind: 'input', mixerInput: 'video_in_1' },
    ]);
  });

  it('reports the layout open-live sent, unless Strom names one', () => {
    const raw = { rows: 1, columns: 3, inputs: 3, pips: 0 };
    expect(parseMultiviewGrid(raw, build(3, 0, { layout: 'large' }))!.layout).toBe('large');
    expect(parseMultiviewGrid({ ...raw, layout: 'fill' }, build(3))!.layout).toBe('large');
    expect(parseMultiviewGrid({ ...raw, layout: 'standard' }, build(3, 0, { layout: 'large' }))!.layout).toBe('standard');
  });

  it('accepts the spec-proposed cols / order spelling and ignores extra fields', () => {
    const grid = parseMultiviewGrid({ rows: 1, cols: 3, inputs: 3, pips: 0, order: 'inputs_then_pips', future: 1 }, build(3));
    expect(grid).toMatchObject({ rows: 1, cols: 3 });
  });

  it.each([
    ['not an object', 'grid'],
    ['zero rows', { rows: 0, columns: 3, inputs: 3, pips: 0 }],
    ['fractional columns', { rows: 1, columns: 2.5, inputs: 3, pips: 0 }],
    ['negative pips', { rows: 1, columns: 3, inputs: 3, pips: -1 }],
    ['missing columns', { rows: 1, inputs: 3, pips: 0 }],
    ['fewer cells than tiles', { rows: 1, columns: 2, inputs: 3, pips: 0 }],
    ['an unknown order', { rows: 1, columns: 3, inputs: 3, pips: 0, order: 'pips_first' }],
    ['inputs that differ from the built mixer', { rows: 1, columns: 4, inputs: 4, pips: 0 }],
    ['PiPs that differ from the built mixer', { rows: 2, columns: 2, inputs: 3, pips: 1 }],
  ])('withholds a grid with %s (null, logged)', (_label, raw) => {
    const log = { warn: vi.fn() };
    expect(parseMultiviewGrid(raw, build(3), log)).toBeNull();
    expect(log.warn).toHaveBeenCalledOnce();
  });
});

describe('multiviewGridFromState / readMultiviewGrid', () => {
  it('is null when Strom answers without multiview_grid (older Strom)', () => {
    expect(multiviewGridFromState({}, build(3))).toBeNull();
    expect(multiviewGridFromState({ multiview_grid: null }, build(3))).toBeNull();
  });

  it('reads the state with the 3 s budget and parses the grid', async () => {
    const getState = vi.fn().mockResolvedValue({ multiview_grid: { rows: 1, columns: 3, inputs: 3, pips: 0 } });
    const grid = await readMultiviewGrid({ mixer: { getState } } as never, 'flow-1', 'mixer-1', build(3));
    expect(getState).toHaveBeenCalledWith('flow-1', 'mixer-1', MULTIVIEW_GRID_READ_TIMEOUT_MS);
    expect(MULTIVIEW_GRID_READ_TIMEOUT_MS).toBe(3000);
    expect(grid).toMatchObject({ rows: 1, cols: 3 });
  });

  it('is undefined (not read) when Strom errors or times out, and never throws', async () => {
    const getState = vi.fn().mockRejectedValue(new Error('Strom did not answer within 3000 ms'));
    const log = { warn: vi.fn() };
    await expect(readMultiviewGrid({ mixer: { getState } } as never, 'flow-1', 'mixer-1', build(3), log)).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledOnce();
  });
});

describe('multiviewBuildFromDoc', () => {
  const doc = (over: Partial<ProductionDoc>) => ({ values: {}, ...over }) as ProductionDoc;

  it('derives the built mixer from the doc: compacted inputs (min 2), clamped PiPs, the stored layout', () => {
    expect(multiviewBuildFromDoc(doc({
      values: { multiview_layout: 'large', num_pips: 9 },
      mixerInputMap: { video_in_0: 0, video_in_4: 1, video_in_7: 2 },
    }))).toEqual({
      layout: 'large', inputs: 3, pips: 4, mixerInputMap: { video_in_0: 0, video_in_4: 1, video_in_7: 2 },
    });
    expect(multiviewBuildFromDoc(doc({}))).toEqual({ layout: 'standard', inputs: 2, pips: 0, mixerInputMap: {} });
  });

  it('is standard when activation reported that Strom could not apply large', () => {
    const d = doc({
      values: { multiview_layout: 'large' },
      activationWarnings: [{
        type: 'multiview-layout-not-applied', requestedLayout: 'large', appliedLayout: 'standard',
        reason: 'strom-capability-missing', message: 'x',
      }],
    });
    expect(multiviewBuildFromDoc(d).layout).toBe('standard');
  });
});

describe('multiviewGridMessage', () => {
  it('sends null for no grid', () => {
    expect(multiviewGridMessage(undefined)).toEqual({ type: 'MULTIVIEW_GRID', grid: null });
    expect(multiviewGridMessage(null)).toEqual({ type: 'MULTIVIEW_GRID', grid: null });
  });
});
