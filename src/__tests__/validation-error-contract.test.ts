/**
 * Pins the client-visible 400 validation-error contract (issue #722).
 *
 * Every REST route validates its input with zod and lets the global error
 * handler in `src/server.ts` turn the thrown `ZodError` into
 * `{ error: 'Validation error', issues, statusCode: 400 }`. Clients (the studio's
 * `saveErrorMessage`/`tamsErrorMessage`, toast issue lists) read `issues[].path`
 * and `issues[].message`, so the body must not change when the zod major does.
 *
 * The inline snapshots below were recorded against zod 3.25 before the zod 4
 * migration, then kept unchanged: a diff here is a client-visible contract change.
 *
 * CouchDB and the WS controller are mocked — no real services required.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { buildServer } from '../server.js';

const mockGet = vi.fn();
const mockInsert = vi.fn();
const mockFind = vi.fn();

vi.mock('../db/index.js', () => {
  const db = () => ({ get: mockGet, insert: mockInsert, find: mockFind });
  return {
    getDb: db,
    getSourcesDb: db,
    getOutputsDb: db,
    getConfigsDb: db,
    getGraphicsDb: db,
    getGatewaysDb: db,
    getRecordingsDb: db,
    getStorageConnectionsDb: db,
    connectDb: vi.fn().mockResolvedValue(undefined),
    isDbReady: vi.fn().mockResolvedValue(true),
    isDbConnected: vi.fn().mockReturnValue(true),
  };
});

vi.mock('../ws/controller.js', () => ({
  default: async () => {},
  clearAudioState: vi.fn(),
  clearPipState: vi.fn(),
  clearFxState: vi.fn(),
}));

const PRODUCTION = {
  _id: 'prod-1',
  _rev: '1-abc',
  type: 'production',
  name: 'Test Production',
  status: 'inactive',
  sources: [],
  pipeline: { stromConfig: null, status: 'stopped' },
  graphics: [],
  macros: [],
  tally: { pgm: null, pvw: null },
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

async function send(method: 'POST' | 'PATCH', url: string, payload?: unknown) {
  const app = await buildServer();
  const res = await app.inject({ method, url, ...(payload === undefined ? {} : { payload: payload as object }) });
  expect(res.statusCode).toBe(400);
  expect(mockInsert).not.toHaveBeenCalled();
  return res.json() as unknown;
}

describe('400 validation-error body contract (#722)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGet.mockResolvedValue(structuredClone(PRODUCTION));
    mockFind.mockResolvedValue({ docs: [] });
  });

  describe('invalid_type / too_small / too_big', () => {
    it('missing required field', async () => {
      expect(await send('POST', '/api/v1/gateways', {})).toMatchInlineSnapshot(`
        {
          "error": "Validation error",
          "issues": [
            {
              "code": "invalid_type",
              "expected": "string",
              "message": "Required",
              "path": [
                "name",
              ],
              "received": "undefined",
            },
          ],
          "statusCode": 400,
        }
      `);
    });

    it('wrong primitive type', async () => {
      expect(await send('POST', '/api/v1/gateways', { name: 5 })).toMatchInlineSnapshot(`
        {
          "error": "Validation error",
          "issues": [
            {
              "code": "invalid_type",
              "expected": "string",
              "message": "Expected string, received number",
              "path": [
                "name",
              ],
              "received": "number",
            },
          ],
          "statusCode": 400,
        }
      `);
    });

    it('null where a string is required', async () => {
      expect(await send('PATCH', '/api/v1/productions/prod-1', { name: null })).toMatchInlineSnapshot(`
        {
          "error": "Validation error",
          "issues": [
            {
              "code": "invalid_type",
              "expected": "string",
              "message": "Expected string, received null",
              "path": [
                "name",
              ],
              "received": "null",
            },
          ],
          "statusCode": 400,
        }
      `);
    });

    it('array where an object (record) is required', async () => {
      expect(await send('POST', '/api/v1/production-configs', { name: 'c', values: [] })).toMatchInlineSnapshot(`
        {
          "error": "Validation error",
          "issues": [
            {
              "code": "invalid_type",
              "expected": "object",
              "message": "Expected object, received array",
              "path": [
                "values",
              ],
              "received": "array",
            },
          ],
          "statusCode": 400,
        }
      `);
    });

    it('no body at all', async () => {
      expect(await send('POST', '/api/v1/gateways')).toMatchInlineSnapshot(`
        {
          "error": "Validation error",
          "issues": [
            {
              "code": "invalid_type",
              "expected": "object",
              "message": "Required",
              "path": [],
              "received": "undefined",
            },
          ],
          "statusCode": 400,
        }
      `);
    });

    it('string shorter than min', async () => {
      expect(await send('POST', '/api/v1/gateways', { name: '' })).toMatchInlineSnapshot(`
        {
          "error": "Validation error",
          "issues": [
            {
              "code": "too_small",
              "exact": false,
              "inclusive": true,
              "message": "String must contain at least 1 character(s)",
              "minimum": 1,
              "path": [
                "name",
              ],
              "type": "string",
            },
          ],
          "statusCode": 400,
        }
      `);
    });

    it('string longer than max', async () => {
      expect(await send('POST', '/api/v1/gateways', { name: 'x'.repeat(257) })).toMatchInlineSnapshot(`
        {
          "error": "Validation error",
          "issues": [
            {
              "code": "too_big",
              "exact": false,
              "inclusive": true,
              "maximum": 256,
              "message": "String must contain at most 256 character(s)",
              "path": [
                "name",
              ],
              "type": "string",
            },
          ],
          "statusCode": 400,
        }
      `);
    });

    it('number below min and non-integer', async () => {
      expect(
        await send('POST', '/api/v1/sources', { name: 's', address: 'x', streamType: 'whip', latency: 5, audioStreamIndex: 1.5 }),
      ).toMatchInlineSnapshot(`
        {
          "error": "Validation error",
          "issues": [
            {
              "code": "too_small",
              "exact": false,
              "inclusive": true,
              "message": "Number must be greater than or equal to 20",
              "minimum": 20,
              "path": [
                "latency",
              ],
              "type": "number",
            },
            {
              "code": "invalid_type",
              "expected": "integer",
              "message": "Expected integer, received float",
              "path": [
                "audioStreamIndex",
              ],
              "received": "float",
            },
          ],
          "statusCode": 400,
        }
      `);
    });

    it('number above max', async () => {
      expect(
        await send('POST', '/api/v1/productions/prod-1/macros', { slot: 8, label: 'm', color: '#ffffff' }),
      ).toMatchInlineSnapshot(`
        {
          "error": "Validation error",
          "issues": [
            {
              "code": "too_big",
              "exact": false,
              "inclusive": true,
              "maximum": 7,
              "message": "Number must be less than or equal to 7",
              "path": [
                "slot",
              ],
              "type": "number",
            },
          ],
          "statusCode": 400,
        }
      `);
    });
  });

  describe('string formats', () => {
    it('regex without a custom message', async () => {
      expect(
        await send('POST', '/api/v1/productions/prod-1/macros', { slot: 0, label: 'm', color: 'red' }),
      ).toMatchInlineSnapshot(`
        {
          "error": "Validation error",
          "issues": [
            {
              "code": "invalid_string",
              "message": "Invalid",
              "path": [
                "color",
              ],
              "validation": "regex",
            },
          ],
          "statusCode": 400,
        }
      `);
    });

    it('regex with a custom message', async () => {
      expect(
        await send('POST', '/api/v1/productions/prod-1/sources', { sourceId: 's', mixerInput: 'bad' }),
      ).toMatchInlineSnapshot(`
        {
          "error": "Validation error",
          "issues": [
            {
              "code": "invalid_string",
              "message": "mixerInput must match video_in_N format",
              "path": [
                "mixerInput",
              ],
              "validation": "regex",
            },
          ],
          "statusCode": 400,
        }
      `);
    });

    it('datetime', async () => {
      expect(await send('PATCH', '/api/v1/productions/prod-1', { airTime: 'not-a-date' })).toMatchInlineSnapshot(`
        {
          "error": "Validation error",
          "issues": [
            {
              "code": "invalid_string",
              "message": "Invalid datetime",
              "path": [
                "airTime",
              ],
              "validation": "datetime",
            },
          ],
          "statusCode": 400,
        }
      `);
    });
  });

  describe('enum / literal / union', () => {
    it('enum value', async () => {
      expect(
        await send('POST', '/api/v1/sources', { name: 's', address: 'x', streamType: 'bogus' }),
      ).toMatchInlineSnapshot(`
        {
          "error": "Validation error",
          "issues": [
            {
              "code": "invalid_enum_value",
              "message": "Invalid enum value. Expected 'srt' | 'efp' | 'whip' | 'html' | 'clip', received 'bogus'",
              "options": [
                "srt",
                "efp",
                "whip",
                "html",
                "clip",
              ],
              "path": [
                "streamType",
              ],
              "received": "bogus",
            },
          ],
          "statusCode": 400,
        }
      `);
    });

    it('nested enum value', async () => {
      expect(
        await send('POST', '/api/v1/productions/prod-1/sources', {
          sourceId: 's',
          mixerInput: 'video_in_0',
          returnFeed: { synced: 'nope' },
        }),
      ).toMatchInlineSnapshot(`
        {
          "error": "Validation error",
          "issues": [
            {
              "code": "invalid_enum_value",
              "message": "Invalid enum value. Expected 'program' | 'program-minus', received 'nope'",
              "options": [
                "program",
                "program-minus",
              ],
              "path": [
                "returnFeed",
                "synced",
              ],
              "received": "nope",
            },
          ],
          "statusCode": 400,
        }
      `);
    });

    it('literal value', async () => {
      expect(
        await send('POST', '/api/v1/productions/prod-1/sources', {
          sourceId: 's',
          mixerInput: 'video_in_0',
          returnFeed: { lowLatency: true },
        }),
      ).toMatchInlineSnapshot(`
        {
          "error": "Validation error",
          "issues": [
            {
              "code": "invalid_literal",
              "expected": false,
              "message": "Invalid literal value, expected false",
              "path": [
                "returnFeed",
                "lowLatency",
              ],
              "received": true,
            },
          ],
          "statusCode": 400,
        }
      `);
    });

    it('union of primitives (record value)', async () => {
      expect(
        await send('POST', '/api/v1/production-configs', { name: 'c', values: { k: { nested: 1 } } }),
      ).toMatchInlineSnapshot(`
        {
          "error": "Validation error",
          "issues": [
            {
              "code": "invalid_union",
              "message": "Invalid input",
              "path": [
                "values",
                "k",
              ],
              "unionErrors": [
                {
                  "issues": [
                    {
                      "code": "invalid_type",
                      "expected": "string",
                      "message": "Expected string, received object",
                      "path": [
                        "values",
                        "k",
                      ],
                      "received": "object",
                    },
                  ],
                  "name": "ZodError",
                },
                {
                  "issues": [
                    {
                      "code": "invalid_type",
                      "expected": "number",
                      "message": "Expected number, received object",
                      "path": [
                        "values",
                        "k",
                      ],
                      "received": "object",
                    },
                  ],
                  "name": "ZodError",
                },
                {
                  "issues": [
                    {
                      "code": "invalid_type",
                      "expected": "boolean",
                      "message": "Expected boolean, received object",
                      "path": [
                        "values",
                        "k",
                      ],
                      "received": "object",
                    },
                  ],
                  "name": "ZodError",
                },
              ],
            },
          ],
          "statusCode": 400,
        }
      `);
    });

    it('discriminated union with an unknown discriminator', async () => {
      expect(
        await send('POST', '/api/v1/productions/prod-1/macros', {
          slot: 0,
          label: 'm',
          color: '#ffffff',
          actions: [{ type: 'NOPE' }],
        }),
      ).toMatchInlineSnapshot(`
        {
          "error": "Validation error",
          "issues": [
            {
              "code": "invalid_union_discriminator",
              "message": "Invalid discriminator value. Expected 'CUT' | 'TRANSITION' | 'TAKE' | 'GRAPHIC_ON' | 'GRAPHIC_OFF' | 'DSK_TOGGLE'",
              "options": [
                "CUT",
                "TRANSITION",
                "TAKE",
                "GRAPHIC_ON",
                "GRAPHIC_OFF",
                "DSK_TOGGLE",
              ],
              "path": [
                "actions",
                0,
                "type",
              ],
            },
          ],
          "statusCode": 400,
        }
      `);
    });

    it('discriminated union option with an invalid field', async () => {
      expect(
        await send('POST', '/api/v1/productions/prod-1/macros', {
          slot: 0,
          label: 'm',
          color: '#ffffff',
          actions: [{ type: 'TRANSITION', durationMs: -1 }],
        }),
      ).toMatchInlineSnapshot(`
        {
          "error": "Validation error",
          "issues": [
            {
              "code": "too_small",
              "exact": false,
              "inclusive": false,
              "message": "Number must be greater than 0",
              "minimum": 0,
              "path": [
                "actions",
                0,
                "durationMs",
              ],
              "type": "number",
            },
          ],
          "statusCode": 400,
        }
      `);
    });
  });

  describe('strict objects reject unknown keys', () => {
    it('top-level strict body', async () => {
      expect(await send('POST', '/api/v1/sources/src-1/auth/rotate', { value: 'v', extra: 1 })).toMatchInlineSnapshot(`
        {
          "error": "Validation error",
          "issues": [
            {
              "code": "unrecognized_keys",
              "keys": [
                "extra",
              ],
              "message": "Unrecognized key(s) in object: 'extra'",
              "path": [],
            },
          ],
          "statusCode": 400,
        }
      `);
    });

    it('strict option of a discriminated union', async () => {
      expect(
        await send('POST', '/api/v1/productions/prod-1/macros', {
          slot: 0,
          label: 'm',
          color: '#ffffff',
          actions: [{ type: 'CUT', overlayId: 'o' }],
        }),
      ).toMatchInlineSnapshot(`
        {
          "error": "Validation error",
          "issues": [
            {
              "code": "unrecognized_keys",
              "keys": [
                "overlayId",
              ],
              "message": "Unrecognized key(s) in object: 'overlayId'",
              "path": [
                "actions",
                0,
              ],
            },
          ],
          "statusCode": 400,
        }
      `);
    });

    it('nested strict object', async () => {
      expect(
        await send('POST', '/api/v1/sources', {
          name: 's',
          address: 'https://example.com/page',
          streamType: 'html',
          auth: { mode: 'header', header: { name: 'X-Key', other: 'x' } },
        }),
      ).toMatchInlineSnapshot(`
        {
          "error": "Validation error",
          "issues": [
            {
              "code": "unrecognized_keys",
              "keys": [
                "other",
              ],
              "message": "Unrecognized key(s) in object: 'other'",
              "path": [
                "auth",
                "header",
              ],
            },
          ],
          "statusCode": 400,
        }
      `);
    });

    it('tams output settings', async () => {
      expect(
        await send('POST', '/api/v1/outputs', { name: 'o', outputType: 'tams', connectionId: 'c', tams: { segmentMs: 2000, extra: 1 } }),
      ).toMatchInlineSnapshot(`
        {
          "error": "Validation error",
          "issues": [
            {
              "code": "unrecognized_keys",
              "keys": [
                "extra",
              ],
              "message": "Unrecognized key(s) in object: 'extra'",
              "path": [
                "tams",
              ],
            },
          ],
          "statusCode": 400,
        }
      `);
    });

    it('clip cue body', async () => {
      expect(
        await send('POST', '/api/v1/productions/prod-1/clips/video_in_0/cue', { clipId: 'c', extra: 1 }),
      ).toMatchInlineSnapshot(`
        {
          "error": "Validation error",
          "issues": [
            {
              "code": "unrecognized_keys",
              "keys": [
                "extra",
              ],
              "message": "Unrecognized key(s) in object: 'extra'",
              "path": [],
            },
          ],
          "statusCode": 400,
        }
      `);
    });

    it('tams storage connection create body', async () => {
      expect(
        await send('POST', '/api/v1/storage-connections', { kind: 'tams', name: 't', gatewayUrl: 'https://tams.example.com', extra: 1 }),
      ).toMatchInlineSnapshot(`
        {
          "error": "Validation error",
          "issues": [
            {
              "code": "unrecognized_keys",
              "keys": [
                "extra",
              ],
              "message": "Unrecognized key(s) in object: 'extra'",
              "path": [],
            },
          ],
          "statusCode": 400,
        }
      `);
    });

    it('auth token request body', async () => {
      expect(await send('POST', '/api/v1/auth/token', { foo: 'bar' })).toMatchInlineSnapshot(`
        {
          "error": "Validation error",
          "issues": [
            {
              "code": "unrecognized_keys",
              "keys": [
                "foo",
              ],
              "message": "Unrecognized key(s) in object: 'foo'",
              "path": [],
            },
          ],
          "statusCode": 400,
        }
      `);
    });
  });

  describe('messages that embed zod output', () => {
    it('clip source with a malformed clip reference', async () => {
      expect(
        await send('POST', '/api/v1/sources', { name: 'c', address: JSON.stringify({ type: 'url' }), streamType: 'clip' }),
      ).toMatchInlineSnapshot(`
        {
          "error": "Validation error",
          "issues": [
            {
              "code": "custom",
              "message": "[
          {
            "code": "invalid_type",
            "expected": "string",
            "received": "undefined",
            "path": [
              "url"
            ],
            "message": "Required"
          }
        ]",
              "path": [
                "address",
              ],
            },
          ],
          "statusCode": 400,
        }
      `);
    });

    it('clip source with an unknown clip reference type', async () => {
      expect(
        await send('POST', '/api/v1/sources', { name: 'c', address: JSON.stringify({ type: 'ftp' }), streamType: 'clip' }),
      ).toMatchInlineSnapshot(`
        {
          "error": "Validation error",
          "issues": [
            {
              "code": "custom",
              "message": "[
          {
            "code": "invalid_union_discriminator",
            "options": [
              "url",
              "s3",
              "tams"
            ],
            "path": [
              "type"
            ],
            "message": "Invalid discriminator value. Expected 'url' | 's3' | 'tams'"
          }
        ]",
              "path": [
                "address",
              ],
            },
          ],
          "statusCode": 400,
        }
      `);
    });

    it('recordings list filter', async () => {
      const app = await buildServer();
      const res = await app.inject({ method: 'GET', url: '/api/v1/recordings?kind=bogus' });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchInlineSnapshot(`
        {
          "error": "Invalid enum value. Expected 'program' | 'input', received 'bogus'",
          "statusCode": 400,
        }
      `);
    });
  });

  describe('refinements', () => {
    it('custom issue from superRefine on a record', async () => {
      expect(
        await send('PATCH', '/api/v1/productions/prod-1', { values: { pgm_resolution: 'big', clock: 'evil' } }),
      ).toMatchInlineSnapshot(`
        {
          "error": "Validation error",
          "issues": [
            {
              "code": "custom",
              "message": "pgm_resolution must match <width>x<height> (e.g. "1280x720")",
              "path": [
                "values",
                "pgm_resolution",
              ],
            },
            {
              "code": "custom",
              "message": "clock must be one of: ntp, gst, system",
              "path": [
                "values",
                "clock",
              ],
            },
          ],
          "statusCode": 400,
        }
      `);
    });

    it('custom issue alongside a field error', async () => {
      expect(
        await send('POST', '/api/v1/sources', { name: '', address: 'not-an-srt-url', streamType: 'srt' }),
      ).toMatchInlineSnapshot(`
        {
          "error": "Validation error",
          "issues": [
            {
              "code": "too_small",
              "exact": false,
              "inclusive": true,
              "message": "String must contain at least 1 character(s)",
              "minimum": 1,
              "path": [
                "name",
              ],
              "type": "string",
            },
            {
              "code": "custom",
              "message": "Invalid SRT URL format — expected srt://host:port or srt://:port with safe query params",
              "path": [
                "address",
              ],
            },
          ],
          "statusCode": 400,
        }
      `);
    });

    it('custom issue is skipped when a field has the wrong type', async () => {
      expect(
        await send('POST', '/api/v1/sources', { name: 7, address: 'not-an-srt-url', streamType: 'srt' }),
      ).toMatchInlineSnapshot(`
        {
          "error": "Validation error",
          "issues": [
            {
              "code": "invalid_type",
              "expected": "string",
              "message": "Expected string, received number",
              "path": [
                "name",
              ],
              "received": "number",
            },
          ],
          "statusCode": 400,
        }
      `);
    });

    it('custom issue on a string field', async () => {
      expect(
        await send('POST', '/api/v1/graphics', { name: 'g', url: 'javascript:alert(1)' }),
      ).toMatchInlineSnapshot(`
        {
          "error": "Validation error",
          "issues": [
            {
              "code": "custom",
              "message": "Disallowed URL scheme in graphic URL",
              "path": [
                "url",
              ],
            },
          ],
          "statusCode": 400,
        }
      `);
    });
  });
});
