/**
 * The project's zod entry point (issue #722): import `z` from here, never from
 * `'zod'` directly, so the zod 3 compatible error output below is in place before
 * any schema parses.
 *
 * zod 4 changed the default issue messages ("Required" became "Invalid input:
 * expected string, received undefined"), several issue codes (`invalid_enum_value`
 * and `invalid_literal` became `invalid_value`, `invalid_string` became
 * `invalid_format`, a discriminated union miss became `invalid_union`) and their
 * fields (`received` is gone, `type` became `origin`, `unionErrors` became
 * `errors`). Those messages and issues are part of the API: the REST 400 body
 * carries `issues` verbatim, and the WS `ERROR` frame, the recordings list 400,
 * the audio-processing reason and the config-import reasons carry `issue.message`.
 * So every issue keeps its zod 3 shape, message and key order:
 *
 * - `customError` (the global error map) rewrites each issue that has no explicit
 *   message into its zod 3 form while zod still holds the input (needed for
 *   `received`), then returns the zod 3 default message. zod copies the rewritten
 *   own keys into the final issue and drops `input` itself, so no input value is
 *   reported beyond what zod 3 reported (`received` of an enum/literal miss and
 *   the type name otherwise). `reportInput` stays off.
 * - {@link toClientIssues} applies the same rewrite to finished issues: the ones
 *   whose message came from the schema (`.regex(re, 'msg')`) never reach the error
 *   map, and `unionErrors` need the union's path prefixed (zod 4 keeps nested union
 *   issues relative, zod 3 reported full paths).
 */
import { z, ZodError } from 'zod';

export { z, ZodError };
export type { ZodTypeAny } from 'zod';

/** A zod issue as seen by the error map (raw) or after finalisation. */
type MutableIssue = Record<string, unknown> & { code?: string; path?: PropertyKey[]; message?: string };

/** zod 3 `getParsedType`: the type name zod 3 reported as `received`. */
function zod3Type(data: unknown): string {
  switch (typeof data) {
    case 'undefined':
      return 'undefined';
    case 'string':
      return 'string';
    case 'number':
      return Number.isNaN(data) ? 'nan' : 'number';
    case 'boolean':
      return 'boolean';
    case 'function':
      return 'function';
    case 'bigint':
      return 'bigint';
    case 'symbol':
      return 'symbol';
    default:
      if (data === null) return 'null';
      if (Array.isArray(data)) return 'array';
      if (typeof (data as { then?: unknown }).then === 'function' && typeof (data as { catch?: unknown }).catch === 'function') {
        return 'promise';
      }
      if (data instanceof Map) return 'map';
      if (data instanceof Set) return 'set';
      if (data instanceof Date) return 'date';
      return 'object';
  }
}

/** zod 3 `util.joinValues`. */
function joinValues(values: readonly unknown[], separator = ' | '): string {
  return values.map((v) => (typeof v === 'string' ? `'${v}'` : String(v))).join(separator);
}

/** zod 4 `expected` names that zod 3 spelled differently. */
const EXPECTED_ZOD3: Record<string, string> = { int: 'integer', record: 'object', tuple: 'array' };

/** zod 4 `origin` names that zod 3 spelled differently (`type` on too_small/too_big). */
const SIZE_TYPE_ZOD3: Record<string, string> = { int: 'number' };

/** zod 4 string formats that zod 3 named differently (`validation` on invalid_string). */
const FORMAT_ZOD3: Record<string, string> = { ipv4: 'ip', ipv6: 'ip', cidrv4: 'cidr', cidrv6: 'cidr' };

const UNSET = Symbol('unset');

/**
 * Replace every own key of `issue` except zod's internal ones with `fields`, in
 * order, followed by `path`: zod 3 built issues as `{ ...issueData, path, message }`,
 * and the order shows in `ZodError.message` (JSON), which one route forwards.
 */
function rebuild(issue: MutableIssue, fields: Array<[string, unknown]>): void {
  const { path, message } = issue;
  for (const key of Object.keys(issue)) {
    if (key === 'input' || key === 'inst' || key === 'schema' || key === 'continue') continue;
    delete issue[key];
  }
  for (const [key, value] of fields) if (value !== UNSET) issue[key] = value;
  if (path !== undefined) issue['path'] = path;
  if (message !== undefined) issue['message'] = message;
}

function prefixed(issue: MutableIssue, prefix: readonly PropertyKey[]): MutableIssue {
  const out: MutableIssue = {};
  for (const [key, value] of Object.entries(issue)) {
    if (key === 'path') out[key] = [...prefix, ...((value as PropertyKey[] | undefined) ?? [])];
    else if (key === 'unionErrors') {
      out[key] = (value as Array<{ issues: MutableIssue[]; name: string }>).map((e) => ({
        issues: e.issues.map((i) => prefixed(i, prefix)),
        name: e.name,
      }));
    } else out[key] = value;
  }
  return out;
}

function sizeMessage(code: 'too_small' | 'too_big', type: string, exact: boolean, inclusive: boolean, bound: unknown): string {
  const small = code === 'too_small';
  switch (type) {
    case 'array':
      return `Array must contain ${exact ? 'exactly' : inclusive ? (small ? 'at least' : 'at most') : small ? 'more than' : 'less than'} ${String(bound)} element(s)`;
    case 'string':
      return `String must contain ${exact ? 'exactly' : inclusive ? (small ? 'at least' : 'at most') : small ? 'over' : 'under'} ${String(bound)} character(s)`;
    case 'number':
      return small
        ? `Number must be ${exact ? 'exactly equal to ' : inclusive ? 'greater than or equal to ' : 'greater than '}${String(bound)}`
        : `Number must be ${exact ? 'exactly' : inclusive ? 'less than or equal to' : 'less than'} ${String(bound)}`;
    case 'bigint':
      return small
        ? `Number must be ${exact ? 'exactly equal to ' : inclusive ? 'greater than or equal to ' : 'greater than '}${String(bound)}`
        : `BigInt must be ${exact ? 'exactly' : inclusive ? 'less than or equal to' : 'less than'} ${String(bound)}`;
    case 'date':
      return small
        ? `Date must be ${exact ? 'exactly equal to ' : inclusive ? 'greater than or equal to ' : 'greater than '}${new Date(Number(bound)).toString()}`
        : `Date must be ${exact ? 'exactly' : inclusive ? 'smaller than or equal to' : 'smaller than'} ${new Date(Number(bound)).toString()}`;
    default:
      return 'Invalid input';
  }
}

/**
 * Rewrite one zod 4 issue (raw, or finished) into its zod 3 form in place, and
 * return the zod 3 default message for it. Idempotent: an issue already in zod 3
 * form maps onto itself. `hasInput` is false for finished issues, whose input zod
 * has dropped: zod 3 fields that need the input (`received`) are then left out.
 */
function toZod3(issue: MutableIssue, hasInput: boolean): string {
  const input = issue['input'];
  const instType = (issue['inst'] as { _zod?: { def?: { type?: string } } } | undefined)?._zod?.def?.type;

  switch (issue.code) {
    case 'invalid_type': {
      const zod4Received = issue['received'];
      const expected = EXPECTED_ZOD3[String(issue['expected'])] ?? String(issue['expected']);
      if (zod4Received === 'Infinity' || zod4Received === '-Infinity') {
        // zod 3 accepted ±Infinity on z.number() and reported it on .int() as a float.
        if (expected === 'integer' || (issue['inst'] as { isInt?: boolean } | undefined)?.isInt === true) {
          rebuild(issue, [['code', 'invalid_type'], ['expected', 'integer'], ['received', 'float']]);
          return 'Expected integer, received float';
        }
        rebuild(issue, [['code', 'not_finite']]);
        return 'Number must be finite';
      }
      let received: unknown = UNSET;
      if (expected === 'integer') received = 'float';
      else if (zod4Received === 'NaN') received = 'nan';
      else if (hasInput) received = zod3Type(input);
      else if (typeof zod4Received === 'string') received = zod4Received;
      rebuild(issue, [['code', 'invalid_type'], ['expected', expected], ['received', received]]);
      if (received === 'undefined') return 'Required';
      return received === UNSET ? `Expected ${expected}` : `Expected ${expected}, received ${String(received)}`;
    }

    case 'invalid_value': {
      const values = (issue['values'] as unknown[] | undefined) ?? [];
      const isLiteral = instType ? instType === 'literal' : values.length === 1;
      if (isLiteral) {
        const expected = values[0];
        rebuild(issue, [['received', hasInput ? input : UNSET], ['code', 'invalid_literal'], ['expected', expected]]);
        return `Invalid literal value, expected ${JSON.stringify(expected)}`;
      }
      if (hasInput && typeof input !== 'string') {
        // zod 3's z.enum() type-checked first.
        const expected = joinValues(values);
        const received = zod3Type(input);
        rebuild(issue, [['code', 'invalid_type'], ['expected', expected], ['received', received]]);
        return received === 'undefined' ? 'Required' : `Expected ${expected}, received ${received}`;
      }
      rebuild(issue, [['received', hasInput ? input : UNSET], ['code', 'invalid_enum_value'], ['options', values]]);
      return hasInput
        ? `Invalid enum value. Expected ${joinValues(values)}, received '${String(input)}'`
        : `Invalid enum value. Expected ${joinValues(values)}`;
    }

    case 'invalid_literal': {
      return `Invalid literal value, expected ${JSON.stringify(issue['expected'])}`;
    }

    case 'invalid_enum_value': {
      const options = (issue['options'] as unknown[] | undefined) ?? [];
      return 'received' in issue
        ? `Invalid enum value. Expected ${joinValues(options)}, received '${String(issue['received'])}'`
        : `Invalid enum value. Expected ${joinValues(options)}`;
    }

    case 'too_small':
    case 'too_big': {
      const small = issue.code === 'too_small';
      const bound = small ? issue['minimum'] : issue['maximum'];
      const rawType = String(issue['type'] ?? issue['origin']);
      const type = SIZE_TYPE_ZOD3[rawType] ?? rawType;
      const exact = issue['exact'] === true;
      const inclusive = issue['inclusive'] === true;
      rebuild(issue, [
        ['code', issue.code],
        [small ? 'minimum' : 'maximum', typeof bound === 'bigint' ? Number(bound) : bound],
        ['type', type],
        ['inclusive', inclusive],
        ['exact', exact],
      ]);
      return sizeMessage(issue.code as 'too_small' | 'too_big', type, exact, inclusive, bound);
    }

    case 'invalid_format':
    case 'invalid_string': {
      let validation: unknown = issue['validation'];
      if (issue.code === 'invalid_format') {
        const format = String(issue['format']);
        if (format === 'starts_with') validation = { startsWith: issue['prefix'] };
        else if (format === 'ends_with') validation = { endsWith: issue['suffix'] };
        else if (format === 'includes') validation = { includes: issue['includes'] };
        else validation = FORMAT_ZOD3[format] ?? format;
      }
      rebuild(issue, [['validation', validation], ['code', 'invalid_string']]);
      if (typeof validation === 'object' && validation !== null) {
        const v = validation as { startsWith?: string; endsWith?: string; includes?: string };
        if (v.includes !== undefined) return `Invalid input: must include "${v.includes}"`;
        if (v.startsWith !== undefined) return `Invalid input: must start with "${v.startsWith}"`;
        if (v.endsWith !== undefined) return `Invalid input: must end with "${v.endsWith}"`;
        return 'Invalid';
      }
      return validation === 'regex' ? 'Invalid' : `Invalid ${String(validation)}`;
    }

    case 'not_multiple_of': {
      const multipleOf = issue['multipleOf'] ?? issue['divisor'];
      rebuild(issue, [['code', 'not_multiple_of'], ['multipleOf', multipleOf]]);
      return `Number must be a multiple of ${String(multipleOf)}`;
    }

    case 'not_finite':
      return 'Number must be finite';

    case 'unrecognized_keys': {
      const keys = (issue['keys'] as string[] | undefined) ?? [];
      rebuild(issue, [['code', 'unrecognized_keys'], ['keys', keys]]);
      return `Unrecognized key(s) in object: ${joinValues(keys, ', ')}`;
    }

    case 'invalid_union': {
      if ('unionErrors' in issue) return 'Invalid input';
      const errors = (issue['errors'] as MutableIssue[][] | undefined) ?? [];
      if (errors.length === 0 && issue['discriminator'] !== undefined) {
        // zod 4 already reports the miss on the discriminator's path, like zod 3.
        const options = (issue['options'] as unknown[] | undefined) ?? [];
        rebuild(issue, [['code', 'invalid_union_discriminator'], ['options', options]]);
        return `Invalid discriminator value. Expected ${joinValues(options)}`;
      }
      const prefix = issue.path ?? [];
      const unionErrors = errors.map((issues) => ({
        issues: issues.map((nested) => {
          const copy: MutableIssue = { ...nested };
          const message = toZod3(copy, false);
          copy.message ??= message;
          return prefixed(copy, prefix);
        }),
        name: 'ZodError',
      }));
      rebuild(issue, [['code', 'invalid_union'], ['unionErrors', unionErrors]]);
      return 'Invalid input';
    }

    case 'invalid_key': {
      // zod 3 reported a bad record key as the key schema's own issue on the
      // key's path; zod 4 wraps the key schema's issues (relative paths) in one.
      const nested = (issue['issues'] as MutableIssue[] | undefined)?.[0];
      if (!nested) return 'Invalid input';
      const copy: MutableIssue = { ...nested };
      const message = copy.message ?? toZod3(copy, false);
      toZod3(copy, false);
      const fields = Object.entries(copy).filter(([key]) => key !== 'path' && key !== 'message');
      rebuild(issue, fields);
      return message;
    }

    case 'invalid_union_discriminator': {
      return `Invalid discriminator value. Expected ${joinValues((issue['options'] as unknown[] | undefined) ?? [])}`;
    }

    default:
      return 'Invalid input';
  }
}

z.config({
  customError: (issue) => toZod3(issue as unknown as MutableIssue, true),
});

/**
 * Finished zod issues in their zod 3 client shape (see the module comment), for a
 * response body. Never mutates `issues`.
 */
export function toClientIssues(issues: ZodError['issues']): unknown[] {
  return issues.map((issue) => {
    const copy = { ...(issue as unknown as MutableIssue) };
    toZod3(copy, false);
    return copy;
  });
}
