/**
 * Multiview tile layout and the reported tile grid (OL-121, issue #735, spec
 * docs/specs/multiviewer-tile-layout.md, ADR-018).
 *
 * Strom interface (Eyevinn/strom#1967, PR strom#1970):
 * - `builtin.vision_mixer` gains the non-live Enum property `multiview_layout`
 *   with values `standard` (default) and `fill`. Open Live's production value
 *   `large` is sent as `fill`; `standard` sends nothing, so a Standard flow is
 *   byte-identical to one built before this feature.
 * - `GET /api/flows/{flow}/blocks/{block}/state` gains an optional
 *   `multiview_grid { rows, columns, inputs, pips }`. Tiles are row-major,
 *   the inputs first, then the PiPs.
 *
 * Everything Strom-specific stays in this file: the property name, the value
 * map and the grid parser. An older Strom gives the standard layout, no grid
 * (`null`) and an activation that still succeeds.
 */

import type { BlockDefinition, StromClient, VisionMixerStateResponse } from './strom.js';
import type { MultiviewGrid, MultiviewGridTile, MultiviewLayout, ProductionDoc } from '../db/types.js';
import { MULTIVIEW_LAYOUTS } from '../db/types.js';

/** Strom vision-mixer property name (strom#1967). */
export const STROM_MULTIVIEW_LAYOUT_PROPERTY = 'multiview_layout';

/** Open Live layout → Strom `multiview_layout` value. */
export const STROM_MULTIVIEW_LAYOUT_VALUE: Record<MultiviewLayout, string> = {
  standard: 'standard',
  large: 'fill',
};

/** Budget for the post-activation / connect-time grid read (spec §2.5 rule 3). */
export const MULTIVIEW_GRID_READ_TIMEOUT_MS = 3000;

/** Text of the `multiview-layout-not-applied` activation warning (spec §2.4). */
export const MULTIVIEW_LAYOUT_NOT_APPLIED_MESSAGE =
  'This Strom cannot show large multiviewer tiles yet; the standard layout is used.';

/** Strom's vision mixer limits (MIN_NUM_INPUTS, MAX_NUM_INPUTS, MAX_NUM_PIPS). */
const MIN_NUM_INPUTS = 2;
const MAX_NUM_INPUTS = 16;
const MAX_NUM_PIPS = 4;

/** `production.values.multiview_layout`, normalised; anything unknown is `standard`. */
export function requestedMultiviewLayout(values: Record<string, unknown> | undefined): MultiviewLayout {
  const raw = values?.['multiview_layout'];
  if (typeof raw !== 'string') return 'standard';
  const v = raw.trim().toLowerCase();
  return (MULTIVIEW_LAYOUTS as readonly string[]).includes(v) ? (v as MultiviewLayout) : 'standard';
}

/**
 * Whether Strom's `builtin.vision_mixer` offers the larger-tile layout: its
 * `exposed_properties` has `multiview_layout`, and, when the property type is
 * a readable Enum (`{ enum: { values: [{ value }] } }`), one value is `fill`.
 * `null` (unreadable list) answers `false`; the caller decides what that means.
 */
export function stromHasMultiviewLayout(blocks: readonly BlockDefinition[] | null): boolean {
  const def = blocks?.find((b) => b.id === 'builtin.vision_mixer');
  const prop = def?.exposed_properties?.find((p) => p.name === STROM_MULTIVIEW_LAYOUT_PROPERTY);
  if (!prop) return false;
  const values = enumValues(prop.property_type);
  return values === null || values.includes(STROM_MULTIVIEW_LAYOUT_VALUE.large);
}

/** The values of a Strom `PropertyType::Enum`, or `null` when it is not in that shape. */
function enumValues(propertyType: unknown): string[] | null {
  if (!isRecord(propertyType)) return null;
  const e = propertyType['enum'] ?? propertyType['Enum'];
  if (!isRecord(e) || !Array.isArray(e['values'])) return null;
  return e['values'].flatMap((v) => (isRecord(v) && typeof v['value'] === 'string' ? [v['value']] : []));
}

/**
 * What open-live built into the vision mixer, which a reported grid must
 * match (spec §2.5 rule 4).
 */
export interface MultiviewBuild {
  /** Layout sent to Strom (`standard` when nothing was sent). */
  layout: MultiviewLayout;
  /** The mixer's `num_inputs`. */
  inputs: number;
  /** The mixer's `num_pips`. */
  pips: number;
  /**
   * Stored mixerInput → compact pad (issue #463). `undefined` = identity
   * (`video_in_<i>`); an entry missing from a present map is an unassigned tile.
   */
  mixerInputMap: Record<string, number> | undefined;
}

/** The mixer's `num_inputs` for `n` compacted inputs (flow-generator.ts). */
export function mixerNumInputs(n: number): number {
  return Math.max(MIN_NUM_INPUTS, Math.min(MAX_NUM_INPUTS, n));
}

/** The mixer's `num_pips` for a production's `values.num_pips` (flow-generator.ts). */
export function mixerNumPips(values: Record<string, unknown> | undefined): number {
  const n = Number(values?.['num_pips'] ?? 0);
  return Number.isFinite(n) ? Math.min(MAX_NUM_PIPS, Math.max(0, n)) : 0;
}

/**
 * {@link MultiviewBuild} of an active doc whose first grid read failed (the
 * controller-connect re-read, spec §4). The layout is the stored value unless
 * activation reported that Strom could not apply it. A value edited while
 * active (applies from the next activation) can make this disagree with the
 * running mixer; a disagreeing PiP count then withholds the grid (`null`),
 * which only falls back to Studio's own placement.
 */
export function multiviewBuildFromDoc(doc: ProductionDoc): MultiviewBuild {
  const notApplied = (doc.activationWarnings ?? []).some((w) => w.type === 'multiview-layout-not-applied');
  const map = doc.mixerInputMap ?? {};
  return {
    layout: notApplied ? 'standard' : requestedMultiviewLayout(doc.values),
    inputs: mixerNumInputs(Object.keys(map).length),
    pips: mixerNumPips(doc.values),
    // The activation write leaves the map out when it is empty (no inputs):
    // every tile is then unassigned, not `video_in_<i>`.
    mixerInputMap: map,
  };
}

/** Minimal logger the parser warns on. */
export interface GridLogger {
  warn: (obj: unknown, msg: string) => void;
}

/**
 * Parse Strom's `multiview_grid` (spec §2.5 rule 4). Returns `null`, with a
 * warning, unless: `rows`, `columns` (or `cols`) are integers ≥ 1; `inputs`,
 * `pips` integers ≥ 0; `rows * columns >= inputs + pips`; `order` absent or
 * `inputs_then_pips`; and `inputs` / `pips` equal what open-live built. A grid
 * that disagrees with the built flow is withheld rather than shown wrong.
 * Unknown extra fields are ignored. `layout`, when Strom reports one, wins
 * over the layout open-live sent.
 */
export function parseMultiviewGrid(raw: unknown, build: MultiviewBuild, log?: GridLogger): MultiviewGrid | null {
  const reject = (reason: string): null => {
    log?.warn({ reason, grid: raw, build: { layout: build.layout, inputs: build.inputs, pips: build.pips } }, 'Multiview grid from Strom withheld');
    return null;
  };
  if (!isRecord(raw)) return reject('not an object');
  const rows = raw['rows'];
  const cols = raw['columns'] ?? raw['cols'];
  const inputs = raw['inputs'];
  const pips = raw['pips'];
  if (!isInt(rows, 1) || !isInt(cols, 1)) return reject('rows/columns must be integers >= 1');
  if (!isInt(inputs, 0) || !isInt(pips, 0)) return reject('inputs/pips must be integers >= 0');
  if (rows * cols < inputs + pips) return reject('grid has fewer cells than tiles');
  const order = raw['order'];
  if (order !== undefined && order !== 'inputs_then_pips') return reject(`unknown order ${String(order)}`);
  if (inputs !== build.inputs || pips !== build.pips) return reject('grid does not match the built mixer');
  const layout = stromLayout(raw['layout']) ?? build.layout;
  return {
    layout,
    rows,
    cols,
    inputs,
    pips,
    order: 'inputs-then-pips',
    tiles: gridTiles(inputs, pips, build.mixerInputMap),
  };
}

/** A Strom-reported layout name in Open Live terms, or `undefined`. */
function stromLayout(v: unknown): MultiviewLayout | undefined {
  if (v === 'standard') return 'standard';
  if (v === STROM_MULTIVIEW_LAYOUT_VALUE.large || v === 'large') return 'large';
  return undefined;
}

/** Tiles in the stored identity: compact pad i → its stored mixerInput, then the PiPs. */
function gridTiles(inputs: number, pips: number, map: Record<string, number> | undefined): MultiviewGridTile[] {
  const byPad = new Map<number, string>();
  if (map) for (const [mixerInput, pad] of Object.entries(map)) byPad.set(pad, mixerInput);
  const tiles: MultiviewGridTile[] = [];
  for (let i = 0; i < inputs; i++) {
    tiles.push({ kind: 'input', mixerInput: map ? byPad.get(i) ?? null : `video_in_${i}` });
  }
  for (let p = 0; p < pips; p++) tiles.push({ kind: 'pip', pip: p });
  return tiles;
}

/**
 * The grid from a state response: the parsed grid; `null` when Strom answered
 * without one (older Strom) or it was withheld.
 */
export function multiviewGridFromState(
  state: Pick<VisionMixerStateResponse, 'multiview_grid'> | null | undefined,
  build: MultiviewBuild,
  log?: GridLogger,
): MultiviewGrid | null {
  const raw = state?.multiview_grid;
  if (raw === undefined || raw === null) return null;
  return parseMultiviewGrid(raw, build, log);
}

/**
 * Read the grid from Strom (spec §2.5 rules 3-5). Never throws: an error or a
 * timeout gives `undefined` (not read; a controller connect retries).
 */
export async function readMultiviewGrid(
  strom: Pick<StromClient, 'mixer'>,
  flowId: string,
  mixerBlockId: string,
  build: MultiviewBuild,
  log?: GridLogger,
  timeoutMs = MULTIVIEW_GRID_READ_TIMEOUT_MS,
): Promise<MultiviewGrid | null | undefined> {
  try {
    const state = await strom.mixer.getState(flowId, mixerBlockId, timeoutMs);
    return multiviewGridFromState(state, build, log);
  } catch (err) {
    log?.warn({ err: err instanceof Error ? err.message : String(err), flowId }, 'Could not read the multiview grid from Strom');
    return undefined;
  }
}

/** Controller WS frame carrying the grid (spec §2.3); `null` = no grid. */
export function multiviewGridMessage(grid: MultiviewGrid | null | undefined): { type: 'MULTIVIEW_GRID'; grid: MultiviewGrid | null } {
  return { type: 'MULTIVIEW_GRID', grid: grid ?? null };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isInt(v: unknown, min: number): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= min;
}
