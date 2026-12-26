/**
 * Pins zod's validation messages and issue shapes (issue #722).
 *
 * The messages are client-visible beyond the REST 400 body: the WS controller's
 * `ERROR` frame, the recordings list 400, the audio-processing reason and the
 * config-import plan/apply reasons all forward `issue.message`. The snapshots
 * were recorded against zod 3.25 before the zod 4 migration and kept unchanged.
 */

import { describe, it, expect } from 'vitest';
import { z, toClientIssues } from '../lib/zod.js';
import { parseStageParams } from '../lib/audio-processing.js';
import { buildIoConfigFile } from '../lib/config-file.js';
import { planConfigImport, type PlanData } from '../lib/config-import-plan.js';
import { buildConfigImport } from '../lib/config-import-apply.js';
import {
  seedGateways,
  seedGraphics,
  seedIntercom,
  seedOutputs,
  seedProduction,
  seedSources,
  seedStorage,
} from './fixtures/config-export-seed.js';

const META = { now: new Date('2026-11-29T12:00:00.000Z'), openLiveVersion: '9.9.9' };

function seedData(): PlanData {
  return {
    sources: seedSources(),
    gateways: seedGateways(),
    storage: seedStorage(),
    intercom: seedIntercom(),
    graphics: seedGraphics(),
    outputs: seedOutputs(),
    productions: [seedProduction()],
  };
}

function emptyData(): PlanData {
  return { sources: [], gateways: [], storage: [], intercom: undefined, graphics: [], outputs: [], productions: [] };
}

function fail(schema: z.ZodTypeAny, input: unknown) {
  const result = schema.safeParse(input);
  expect(result.success).toBe(false);
  if (result.success) throw new Error('unreachable');
  return { messages: result.error.issues.map((i) => i.message), issues: JSON.parse(JSON.stringify(toClientIssues(result.error.issues))) as unknown };
}

const cases: Array<[string, z.ZodTypeAny, unknown]> = [
  ['required string', z.object({ a: z.string() }), {}],
  ['string got number', z.string(), 1],
  ['string got boolean', z.string(), true],
  ['string got array', z.string(), []],
  ['string got object', z.string(), {}],
  ['string got null', z.string(), null],
  ['number got string', z.number(), '1'],
  ['number got NaN', z.number(), Number.NaN],
  ['coerced number got garbage', z.coerce.number(), 'abc'],
  ['boolean got string', z.boolean(), 'true'],
  ['array got object', z.array(z.string()), {}],
  ['object got string', z.object({}), 'x'],
  ['int got float', z.number().int(), 1.5],
  ['int got Infinity', z.number().int(), Number.POSITIVE_INFINITY],
  ['positive got 0', z.number().positive(), 0],
  ['min number', z.number().min(3), 2],
  ['max number', z.number().max(3), 4],
  ['min string', z.string().min(2), 'a'],
  ['max string', z.string().max(2), 'abc'],
  ['min array', z.array(z.string()).min(1), []],
  ['max array', z.array(z.string()).max(1), ['a', 'b']],
  ['regex', z.string().regex(/^a$/), 'b'],
  ['regex custom message', z.string().regex(/^a$/, 'must be a'), 'b'],
  ['datetime', z.string().datetime(), 'x'],
  ['enum', z.enum(['a', 'b']), 'c'],
  ['enum got number', z.enum(['a', 'b']), 3],
  ['optional enum got undefined is fine, got null', z.enum(['a', 'b']).optional(), null],
  ['literal', z.literal('x'), 'y'],
  ['literal false', z.literal(false), true],
  ['unrecognized keys', z.object({ a: z.string() }).strict(), { a: 'x', b: 1, c: 2 }],
  ['union', z.union([z.string(), z.number()]), true],
  ['nullable union', z.union([z.string(), z.null()]), 1],
  [
    'discriminated union bad discriminator',
    z.discriminatedUnion('type', [z.object({ type: z.literal('A') }), z.object({ type: z.literal('B'), n: z.number() })]),
    { type: 'C' },
  ],
  [
    'discriminated union missing discriminator',
    z.discriminatedUnion('type', [z.object({ type: z.literal('A') }), z.object({ type: z.literal('B') })]),
    {},
  ],
  [
    'discriminated union not an object',
    z.discriminatedUnion('type', [z.object({ type: z.literal('A') }), z.object({ type: z.literal('B') })]),
    'A',
  ],
  ['refine default message', z.number().refine((v) => v > 1), 0],
  ['refine string message', z.number().refine((v) => v > 1, 'too low'), 0],
  ['refine object message', z.number().refine((v) => v > 1, { message: 'too low' }), 0],
  [
    'superRefine custom issue with path',
    z.object({ a: z.string() }).superRefine((_v, ctx) => {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['a'], message: 'bad a' });
    }),
    { a: 'x' },
  ],
  ['record value', z.record(z.string(), z.number()), { k: 'v' }],
  ['record key too short', z.object({ p: z.record(z.string().min(1), z.string()) }), { p: { '': 'v' } }],
  ['record key too long', z.object({ p: z.record(z.string().max(3), z.string()) }), { p: { abcd: 'v' } }],
  ['nested path', z.object({ a: z.array(z.object({ b: z.number() })) }), { a: [{ b: 1 }, { b: 'x' }] }],
];

describe('zod validation messages and client issue shape (#722)', () => {
  it.each(cases)('%s', (_name, schema, input) => {
    expect(fail(schema, input)).toMatchSnapshot();
  });
});

describe('surfaces that forward zod messages (#722)', () => {
  it('audio-processing stage params reason', () => {
    expect([
      parseStageParams('gain', { gain: 'loud' }),
      parseStageParams('gain', { gain: 99 }),
      parseStageParams('gain', { gain: 1, extra: true }),
      parseStageParams('gain', 'x'),
    ]).toMatchSnapshot();
  });

  it('config import plan reasons and envelope error', () => {
    const file = JSON.parse(
      JSON.stringify(buildIoConfigFile(seedData(), ['sources', 'gateways', 'storage', 'intercom', 'graphics', 'outputs', 'recordings'], META)),
    ) as Record<string, unknown[]>;
    (file['sources'][0] as Record<string, unknown>)['streamType'] = 'bogus';
    (file['sources'][1] as Record<string, unknown>)['name'] = 42;
    (file['outputs'][0] as Record<string, unknown>)['type'] = 'nope';
    (file['storage'][0] as Record<string, unknown>)['kind'] = 'ftp';
    (file['graphics'][0] as Record<string, unknown>)['params'] = 'x';
    const result = planConfigImport(file, emptyData());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.items.filter((i) => i.status === 'invalid').map((i) => [i.ref, i.reason])).toMatchSnapshot();

    expect(planConfigImport({ ...file, exportedAt: 'yesterday' }, emptyData())).toMatchSnapshot();
  });

  it('config import apply request reason', () => {
    expect(buildConfigImport({ file: {}, resolutions: { a: { mode: 'merge' } } }, emptyData())).toMatchSnapshot();
    expect(buildConfigImport({ file: {}, resolutions: [] }, emptyData())).toMatchSnapshot();
  });
});
