/**
 * Capture to TAMS in the flow generator (OL-81 ticket 3, issue #647,
 * `docs/specs/tams-capture.md` §4.1-§4.6, ADR-015 A12, A14, A17), driven since
 * OL-82 ticket 3 (#661, `tams-storage-output.md` §5) by the production's
 * `tams` output (settings, `kind: 'tams'` storage connection) and the
 * assignment's `feeds`. The block snapshots are the ones OL-81 recorded for
 * the same choice, unchanged.
 *
 * Strom, CouchDB and the OSC token service are mocked. Covers: the capability
 * check, connection resolution (missing, invalid host, no PAT, SAT refused,
 * static token), §4.3 selection warnings, the §4.5 blocks as JSON snapshots
 * (osc and static), each input at its own size (A17), the iso-only
 * `openlive-input` tag and dot-free tag names (A12, A14), the PAT push (body,
 * URL, key recorded first, transient retry, pending on failure) and the §4.6
 * start fallback (PAT key deleted, or retired when the DELETE fails).
 *
 * Secrets (security consult req. 14): the sentinel PAT and static token never
 * appear in an osc flow; the static flow snapshot is taken with `api_token`
 * replaced by "<redacted>".
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { expectEveryLinkEndpointInFlow } from './fixtures/flow-links.js';
import type { OutputDoc, OutputFeeds, ProductionDoc, TamsOutputSettings, TamsStorageConnectionDoc, TamsCredentialKey } from '../db/types.js';

process.env['STORAGE_CONNECTION_KEY'] = Buffer.alloc(32, 9).toString('base64');

const PAT = 'pat-SENTINEL-647-osc-personal-access-token';
const STATIC_TOKEN = 'tams-SENTINEL-647-static-gateway-token';
const OSC_URL = 'https://acme-replay.eyevinn-tams-gateway.auto.prod.osaas.io';
const STATIC_URL = 'https://tams.example.com';
const FLOW_A = '11111111-1111-4111-8111-111111111111';
const FLOW_B = '22222222-2222-4222-8222-222222222222';

// --- CouchDB --------------------------------------------------------------

const sources: Record<string, unknown> = {
  'src-cam1': { _id: 'src-cam1', type: 'source', name: 'Camera 1', address: 'srt://10.0.0.1:9001?mode=caller', streamType: 'srt', status: 'active' },
  'src-cam2': { _id: 'src-cam2', type: 'source', name: 'Camera, wide', address: 'srt://10.0.0.2:9002?mode=caller', streamType: 'srt', status: 'active' },
  // OL-105: a four-track SRT camera, and an EFP camera.
  'src-cam4': {
    _id: 'src-cam4', type: 'source', name: 'Camera 4', address: 'srt://10.0.0.4:9004?mode=caller', streamType: 'srt', status: 'active',
    audioTracks: [0, 2, 3, 5], audioTrackLabels: ['Main', 'Ref', 'FX', 'Crowd'],
  },
  'src-efp': { _id: 'src-efp', type: 'source', name: 'EFP cam', address: 'srt://10.0.0.5:9005?mode=caller', streamType: 'efp', status: 'active' },
};
const connections = new Map<string, TamsStorageConnectionDoc>();
const outputs = new Map<string, OutputDoc>();
const productions = new Map<string, ProductionDoc>();
let productionInsertFails = false;

vi.mock('../db/index.js', () => ({
  getSourcesDb: () => ({
    get: vi.fn().mockImplementation((id: string) =>
      id in sources ? Promise.resolve({ ...(sources[id] as object) }) : Promise.reject(new Error('not found')),
    ),
  }),
  getGraphicsDb: () => ({ get: vi.fn().mockRejectedValue(new Error('not found')) }),
  getStorageConnectionsDb: () => ({
    get: vi.fn().mockImplementation((id: string) => {
      const doc = connections.get(id);
      return doc ? Promise.resolve({ ...doc }) : Promise.reject(Object.assign(new Error('missing'), { statusCode: 404 }));
    }),
  }),
  getDb: () => ({
    get: vi.fn().mockImplementation((id: string) => {
      const doc = productions.get(id);
      return doc ? Promise.resolve(structuredClone(doc)) : Promise.reject(Object.assign(new Error('missing'), { statusCode: 404 }));
    }),
    insert: vi.fn().mockImplementation((doc: ProductionDoc) => {
      if (productionInsertFails) return Promise.reject(new Error('db down'));
      productions.set(doc._id, structuredClone(doc));
      return Promise.resolve({ ok: true });
    }),
  }),
}));

vi.mock('../services/port-reservation.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/port-reservation.js')>();
  return { ...actual, assignPortsToFlow: vi.fn(), unassignPortsFromFlow: vi.fn() };
});

// --- OSC token service ----------------------------------------------------

const getOscServiceToken = vi.fn();
vi.mock('../lib/strom-token.js', () => ({
  getStromToken: vi.fn().mockResolvedValue(undefined),
  getOscServiceToken: (...args: unknown[]) => getOscServiceToken(...args),
}));

// --- Strom ----------------------------------------------------------------

const TAMS_CAPABLE_BLOCKS = [
  { id: 'builtin.tams_output', exposed_properties: [{ name: 'segment_duration_ms' }, { name: 'tams_key' }, { name: 'gateway_url' }] },
  { id: 'builtin.audioenc', exposed_properties: [] },
];

type Flow = { blocks: Array<Record<string, unknown>>; elements: Array<Record<string, unknown>>; links: Array<{ from: string; to: string }> };

function makeStrom(opts: { blocks?: unknown[]; startFails?: number; setPat?: () => Promise<void>; deletePat?: () => Promise<void> } = {}) {
  const created: Flow[] = [];
  let startCalls = 0;
  const ids = [FLOW_A, FLOW_B];
  const strom = {
    blocks: { list: vi.fn().mockResolvedValue({ blocks: opts.blocks ?? TAMS_CAPABLE_BLOCKS }) },
    flows: {
      create: vi.fn().mockImplementation((flow: Flow) => {
        created.push(flow);
        return Promise.resolve({ flow: { id: ids[created.length - 1] } });
      }),
      start: vi.fn().mockImplementation(() => {
        startCalls++;
        if (startCalls <= (opts.startFails ?? 0)) {
          // Strom echoing a request secret: the PAT, and a static token when the flow carries one.
          const echoed = JSON.stringify(created[created.length - 1]).includes(STATIC_TOKEN) ? ` ${STATIC_TOKEN}` : '';
          return Promise.reject(new Error(`Strom API error 500: tams_key claim conflict${echoed} ${PAT}`));
        }
        return Promise.resolve({});
      }),
      delete: vi.fn().mockResolvedValue(undefined),
    },
    osc: {
      setPat: vi.fn().mockImplementation(opts.setPat ?? (() => Promise.resolve())),
      deletePat: vi.fn().mockImplementation(opts.deletePat ?? (() => Promise.resolve())),
      listPats: vi.fn(),
    },
  };
  return { strom, created };
}

/** The production's `tams` output and the feeds chosen for it (OL-82 spec §5.1). */
interface TamsChoice extends TamsOutputSettings {
  connectionId?: string;
  feeds?: Partial<OutputFeeds>;
}

const TAMS_OUTPUT_ID = 'output-tams-1';

/**
 * A production with a `tams` output assigned (`tams` = null: none). Defaults:
 * the osc connection, 1 s segments, program and both cameras.
 */
function makeProduction(overrides: Partial<ProductionDoc> = {}, tams: TamsChoice | null = {}): ProductionDoc {
  const { connectionId = 'tamsconn-osc', feeds, ...settings } = tams ?? {};
  if (tams) {
    outputs.set(TAMS_OUTPUT_ID, {
      _id: TAMS_OUTPUT_ID, type: 'output', name: 'Replay', outputType: 'tams', connectionId,
      tams: { segmentMs: 1000, ...settings }, createdAt: '', updatedAt: '',
    });
  }
  return {
    _id: 'prod-1a2b3c4d-0000-4000-8000-000000000001',
    _rev: '1-abc',
    type: 'production',
    name: 'Match day',
    status: 'inactive',
    sources: [
      { sourceId: 'src-cam1', mixerInput: 'video_in_0' },
      { sourceId: 'src-cam2', mixerInput: 'video_in_2' },
      { sourceId: '__test1__', mixerInput: 'video_in_3' },
    ],
    graphicAssignments: [],
    values: { pgm_resolution: '1280x720', pgm_framerate: '30000/1001' },
    outputAssignments: tams
      ? [{ outputId: TAMS_OUTPUT_ID, feeds: { program: true, sources: ['src-cam1', 'src-cam2'], ...feeds } }]
      : [],
    pipeline: { stromConfig: null, status: 'stopped' },
    graphics: [],
    macros: [],
    tally: { pgm: null, pvw: null },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  } as unknown as ProductionDoc;
}

const isTams = (id: unknown) => typeof id === 'string' && id.includes('-tams-');
function tamsOnly(flow: Flow) {
  // Template block ids are random per activation: name them by block type so snapshots are stable.
  const typeOf = new Map(flow.blocks.map((b) => [b['id'] as string, b['block_definition_id'] as string]));
  const stable = (pad: string) => {
    const [id, ...rest] = pad.split(':');
    return /^[0-9a-f]{32}$/.test(id!) ? [`<${typeOf.get(id!) ?? 'template'}>`, ...rest].join(':') : pad;
  };
  return {
    elements: flow.elements.filter((e) => isTams(e['id'])),
    blocks: flow.blocks.filter((b) => isTams(b['id'])),
    links: flow.links
      .filter((l) => isTams(l.from.split(':')[0]) || isTams(l.to.split(':')[0]))
      .map((l) => ({ from: stable(l.from), to: stable(l.to) })),
  };
}
const blockById = (flow: Flow, id: string) => flow.blocks.find((b) => b['id'] === id) as Record<string, unknown> | undefined;
const props = (flow: Flow, id: string) => blockById(flow, id)?.['properties'] as Record<string, unknown>;

// Static flow snapshots are taken with the token replaced (consult req. 14).
expect.addSnapshotSerializer({
  test: (v) => !!v && typeof v === 'object' && !Array.isArray(v) && typeof (v as Record<string, unknown>)['api_token'] === 'string'
    && (v as Record<string, unknown>)['api_token'] !== '<redacted>',
  serialize: (v, config, indentation, depth, refs, printer) =>
    printer({ ...(v as Record<string, unknown>), api_token: '<redacted>' }, config, indentation, depth, refs),
});

let mutableConfig: Record<string, unknown>;
let activateStromFlow: typeof import('../lib/flow-generator.js').activateStromFlow;
let setSleep: typeof import('../lib/tams-credentials.js').__setTamsRetrySleepForTests;
let encryptTamsToken: typeof import('../lib/tams-connection.js').encryptTamsToken;
let consoleLines: string[] = [];

beforeAll(async () => {
  ({ activateStromFlow } = await import('../lib/flow-generator.js'));
  ({ __setTamsRetrySleepForTests: setSleep } = await import('../lib/tams-credentials.js'));
  ({ encryptTamsToken } = await import('../lib/tams-connection.js'));
  const { config } = await import('../config.js');
  mutableConfig = config as unknown as Record<string, unknown>;
});

beforeEach(() => {
  vi.clearAllMocks();
  connections.clear();
  outputs.clear();
  productions.clear();
  productionInsertFails = false;
  connections.set('tamsconn-osc', {
    _id: 'tamsconn-osc', type: 'storage-connection', kind: 'tams', name: 'OSC', gatewayUrl: OSC_URL, authMode: 'osc',
    modeOverridden: false, oscServiceId: 'eyevinn-tams-gateway', createdAt: '', updatedAt: '',
  });
  connections.set('tamsconn-static', {
    _id: 'tamsconn-static', type: 'storage-connection', kind: 'tams', name: 'Static', gatewayUrl: STATIC_URL, authMode: 'static',
    modeOverridden: false, tokenEnc: encryptTamsToken(STATIC_TOKEN), createdAt: '', updatedAt: '',
  });
  mutableConfig['oscPat'] = PAT;
  mutableConfig['trustedTamsHosts'] = [];
  mutableConfig['tamsMaxInputs'] = 4;
  getOscServiceToken.mockResolvedValue('sat-SENTINEL-647');
  setSleep(() => Promise.resolve());
  consoleLines = [];
  for (const level of ['error', 'warn', 'info', 'log', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      consoleLines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    });
  }
});

afterEach(() => {
  setSleep(undefined);
  vi.restoreAllMocks();
  // Consult req. 14: no sentinel in any console line, in any case.
  for (const line of consoleLines) {
    expect(line).not.toContain(PAT);
    expect(line).not.toContain(STATIC_TOKEN);
  }
});

/** The assigned output documents, in assignment order, as `runActivationFlow` loads them. */
function outputDocsOf(production: ProductionDoc): OutputDoc[] {
  return (production.outputAssignments ?? []).flatMap((a) => (outputs.has(a.outputId) ? [outputs.get(a.outputId)!] : []));
}

async function activate(production: ProductionDoc, strom: ReturnType<typeof makeStrom>['strom']) {
  productions.set(production._id, structuredClone(production));
  return activateStromFlow(production, strom as never, undefined, outputDocsOf(production));
}

describe('capability check and connection resolution (spec §4.1, §4.2)', () => {
  it('a Strom without segment_duration_ms + tams_key: no TAMS block, strom-capability-missing', async () => {
    const { strom, created } = makeStrom({ blocks: [{ id: 'builtin.tams_output', exposed_properties: [{ name: 'segment_duration_secs' }] }] });
    const res = await activate(makeProduction(), strom);
    expect(tamsOnly(created[0]!).blocks).toEqual([]);
    expect(res.warnings).toContainEqual(expect.objectContaining({ type: 'tams-capture-unavailable', reason: 'strom-capability-missing' }));
    expect(res.tamsCaptureRun).toBeUndefined();
    expect(strom.osc.setPat).not.toHaveBeenCalled();
  });

  it('an unreadable block list counts as missing', async () => {
    const { strom, created } = makeStrom();
    strom.blocks.list.mockRejectedValue(new Error('down'));
    const res = await activate(makeProduction(), strom);
    expect(tamsOnly(created[0]!).blocks).toEqual([]);
    expect(res.warnings).toContainEqual(expect.objectContaining({ reason: 'strom-capability-missing' }));
  });

  it('no tams output assigned: Strom block list is not read and nothing is added', async () => {
    const { strom, created } = makeStrom();
    const res = await activate(makeProduction({}, null), strom);
    expect(strom.blocks.list).not.toHaveBeenCalled();
    expect(tamsOnly(created[0]!).blocks).toEqual([]);
    expect(res.warnings.filter((w) => w.type.startsWith('tams'))).toEqual([]);
    expect(res.tamsCaptureRun).toBeUndefined();
  });

  it('feeds choose nothing (program off, no source, or only unassigned ones): off, no warning, nothing read (OQ15)', async () => {
    for (const sources of [[], ['src-not-on-a-pad']]) {
      const { strom, created } = makeStrom();
      const res = await activate(makeProduction({}, { feeds: { program: false, sources } }), strom);
      expect(strom.blocks.list).not.toHaveBeenCalled();
      expect(getOscServiceToken).not.toHaveBeenCalled();
      expect(tamsOnly(created[0]!).blocks).toEqual([]);
      expect(res.warnings.filter((w) => w.type.startsWith('tams'))).toEqual([]);
    }
  });

  it('a tams output pointing at an s3 storage connection: connection-missing', async () => {
    connections.set('stconn-s3', { _id: 'stconn-s3', type: 'storage-connection', endpoint: 's3.example.com' } as unknown as TamsStorageConnectionDoc);
    const { strom, created } = makeStrom();
    const res = await activate(makeProduction({}, { connectionId: 'stconn-s3' }), strom);
    expect(res.warnings).toContainEqual(expect.objectContaining({ type: 'tams-capture-unavailable', reason: 'connection-missing' }));
    expect(tamsOnly(created[0]!).blocks).toEqual([]);
  });

  it('a second tams output (direct database edit) is ignored with a log line; the first one is used', async () => {
    const production = makeProduction({}, { segmentMs: 2000 });
    outputs.set('output-tams-2', { ...outputs.get(TAMS_OUTPUT_ID)!, _id: 'output-tams-2', tams: { segmentMs: 500 } });
    production.outputAssignments!.push({ outputId: 'output-tams-2', feeds: { program: true, sources: [] } });
    const { strom } = makeStrom();
    const res = await activate(production, strom);
    expect(res.tamsCaptureRun).toMatchObject({ outputId: TAMS_OUTPUT_ID, segmentMs: 2000 });
    expect(res.tamsCaptureRun?.flows).toHaveLength(3);
    expect(consoleLines.some((l) => l.includes('More than one tams output') && l.includes('output-tams-2'))).toBe(true);
  });

  it('a tams assignment stored without feeds (before OL-82 ticket 3) captures program only', async () => {
    const production = makeProduction();
    production.outputAssignments = [{ outputId: TAMS_OUTPUT_ID }];
    const { strom } = makeStrom();
    const res = await activate(production, strom);
    expect(res.tamsCaptureRun?.flows).toEqual([expect.objectContaining({ role: 'pgm' })]);
  });

  it('a deleted connection: connection-missing', async () => {
    const { strom } = makeStrom();
    const res = await activate(makeProduction({}, { connectionId: 'tamsconn-gone' }), strom);
    expect(res.warnings).toContainEqual(expect.objectContaining({ type: 'tams-capture-unavailable', reason: 'connection-missing' }));
  });

  it('an osc connection whose host is no longer an OSC host of the service: connection-invalid', async () => {
    connections.set('tamsconn-osc', { ...connections.get('tamsconn-osc')!, gatewayUrl: 'https://tams.example.com' });
    const { strom } = makeStrom();
    const res = await activate(makeProduction(), strom);
    expect(res.warnings).toContainEqual(expect.objectContaining({ reason: 'connection-invalid' }));
    expect(getOscServiceToken).not.toHaveBeenCalled();
  });

  it('a static connection pointing at an OSC host is refused (validateTamsTarget re-run)', async () => {
    connections.set('tamsconn-static', { ...connections.get('tamsconn-static')!, gatewayUrl: OSC_URL });
    const { strom } = makeStrom();
    const res = await activate(makeProduction({}, { connectionId: 'tamsconn-static' }), strom);
    expect(res.warnings).toContainEqual(expect.objectContaining({ reason: 'connection-invalid' }));
  });

  it('osc without the instance PAT: credential-unavailable', async () => {
    mutableConfig['oscPat'] = undefined;
    const { strom, created } = makeStrom();
    const res = await activate(makeProduction(), strom);
    expect(res.warnings).toContainEqual(expect.objectContaining({ reason: 'credential-unavailable' }));
    expect(tamsOnly(created[0]!).blocks).toEqual([]);
  });

  it('a SAT that cannot be minted (401): credential-unavailable after one attempt, message has no body', async () => {
    getOscServiceToken.mockRejectedValue(new Error(`SAT exchange failed: 401 Unauthorized — bad token ${PAT}`));
    const { strom } = makeStrom();
    const res = await activate(makeProduction(), strom);
    expect(getOscServiceToken).toHaveBeenCalledTimes(1);
    const w = res.warnings.find((x) => x.type === 'tams-capture-unavailable');
    expect(w).toMatchObject({ reason: 'credential-unavailable' });
    expect(JSON.stringify(w)).not.toContain(PAT);
  });

  it('a transient 403 not_entitled on the SAT probe is retried', async () => {
    getOscServiceToken
      .mockRejectedValueOnce(new Error('SAT exchange failed: 403 Forbidden — {"reason":"not_entitled"}'))
      .mockResolvedValue('sat');
    const { strom, created } = makeStrom();
    const res = await activate(makeProduction(), strom);
    expect(getOscServiceToken).toHaveBeenCalledTimes(2);
    expect(res.tamsCaptureRun).toBeDefined();
    expect(tamsOnly(created[0]!).blocks.length).toBeGreaterThan(0);
  });

  it('a static token that does not decrypt: connection-invalid, no ciphertext in the message', async () => {
    connections.set('tamsconn-static', { ...connections.get('tamsconn-static')!, tokenEnc: 'encv1:broken' });
    const { strom } = makeStrom();
    const res = await activate(makeProduction({}, { connectionId: 'tamsconn-static' }), strom);
    const w = res.warnings.find((x) => x.type === 'tams-capture-unavailable');
    expect(w).toMatchObject({ reason: 'connection-invalid' });
    expect(JSON.stringify(w)).not.toContain('encv1');
  });
});

describe('selection (OL-82 spec §5.2)', () => {
  it('a source on two pads is captured once on the lowest; capped is reported with source ids; a missing source is ignored', async () => {
    mutableConfig['tamsMaxInputs'] = 1;
    const { strom } = makeStrom();
    const res = await activate(makeProduction({
      sources: [
        { sourceId: 'src-cam1', mixerInput: 'video_in_0' },
        { sourceId: 'src-cam1', mixerInput: 'video_in_1' },
        { sourceId: 'src-cam2', mixerInput: 'video_in_2' },
        { sourceId: 'src-gone', mixerInput: 'video_in_4' },
      ],
    }, { feeds: { sources: ['src-cam2', 'src-cam1', 'src-gone'] } }), strom);
    const skipped = res.warnings.filter((w) => w.type === 'tams-capture-skipped');
    expect(skipped).toEqual([
      expect.objectContaining({ reason: 'capped', sourceIds: ['src-cam2'], mixerInputs: ['video_in_2'] }),
    ]);
    // A source that no longer exists is left out of the flow before selection (source-missing).
    expect(res.tamsCaptureRun?.flows.map((f) => f.mixerInput)).toEqual([null, 'video_in_0']);
  });

  it('TAMS_MAX_INPUTS = 0 captures program only', async () => {
    mutableConfig['tamsMaxInputs'] = 0;
    const { strom } = makeStrom();
    const res = await activate(makeProduction(), strom);
    expect(res.tamsCaptureRun?.flows).toEqual([expect.objectContaining({ role: 'pgm' })]);
  });
});

describe('blocks (spec §4.5, ADR-015 A11, A12, A14)', () => {
  it('osc: snapshot of the TAMS branches; neither the PAT nor any api_token is in the flow', async () => {
    const { strom, created } = makeStrom();
    const res = await activate(makeProduction(), strom);
    const flow = created[0]!;
    const json = JSON.stringify(flow);
    expect(json).not.toContain(PAT);
    expect(json).not.toContain('api_token');
    expect(json).not.toContain('sat-SENTINEL-647');
    expect(tamsOnly(flow)).toMatchSnapshot();
    expect(res.tamsCaptureRun).toEqual({
      outputId: TAMS_OUTPUT_ID,
      connectionId: 'tamsconn-osc',
      segmentMs: 1000,
      credential: 'pushed',
      flows: [
        expect.objectContaining({ role: 'pgm', tamsKey: 'prod-1a2b3c4d-0000-4000-8000-000000000001/pgm', label: 'Match day – PGM' }),
        expect.objectContaining({ role: 'iso', mixerInput: 'video_in_0', sourceId: 'src-cam1' }),
        expect.objectContaining({ role: 'iso', mixerInput: 'video_in_2', sourceId: 'src-cam2', label: 'Match day – Camera, wide' }),
      ],
    });
    expect(JSON.stringify(res)).not.toContain(PAT);
  });

  it('a TAMS-only production has no Enc PGM encode: TAMS captures from its own encoders (#684)', async () => {
    const { strom, created } = makeStrom();
    await activate(makeProduction(), strom);
    const flow = created[0]!;
    const encPgm = flow.blocks.find((b) => b['block_definition_id'] === 'builtin.videoenc' && b['name'] === 'Enc PGM');
    expect(encPgm).toBeUndefined();
    // Every link still ends at a block or element that is in the flow.
    expectEveryLinkEndpointInFlow(flow);
  });

  it('static: snapshot with api_token redacted; the token is only in the TAMS Output blocks', async () => {
    const { strom, created } = makeStrom();
    // A pre-OL-93 stored output: `container: mp4` and a bitrate, both ignored (issue #683 AC4).
    const legacy = { connectionId: 'tamsconn-static', retentionS: 14400, container: 'mp4', videoBitrateKbps: 8000 } as TamsChoice;
    const res = await activate(makeProduction({}, legacy), strom);
    const flow = created[0]!;
    for (const b of flow.blocks.filter((x) => x['block_definition_id'] === 'builtin.tams_output')) {
      expect((b['properties'] as Record<string, unknown>)['container']).toBe('mpegts');
    }
    for (const b of flow.blocks.filter((x) => isTams(x['id']) && x['block_definition_id'] === 'builtin.videoenc')) {
      expect((b['properties'] as Record<string, unknown>)['bitrate']).toBe(4000);
    }
    const holders = flow.blocks.filter((b) => JSON.stringify(b).includes(STATIC_TOKEN));
    expect(holders.map((b) => b['block_definition_id'])).toEqual(['builtin.tams_output', 'builtin.tams_output', 'builtin.tams_output']);
    for (const b of holders) expect((b['properties'] as Record<string, unknown>)['api_token']).toBe(STATIC_TOKEN);
    expect(tamsOnly(flow)).toMatchSnapshot();
    // Never in the activation result, tamsCaptureRun or a warning (consult req. 5).
    expect(JSON.stringify(res)).not.toContain(STATIC_TOKEN);
    expect(res.tamsCaptureRun?.credential).toBe('n/a');
    expect(strom.osc.setPat).not.toHaveBeenCalled();
  });

  const OL93_CASES = [
    // 1280x720 @ 29.97: no change from before OL-93 (issue #683 AC1).
    ['1280x720', '30000/1001', 4000],
    ['1920x1080', '50', 13_300],
    ['3840x2160', '60', 40_000],
  ] as const;
  const expectTamsStorageBitrate = (flow: Flow, kbps: number) => {
    const vencs = flow.blocks.filter((b) => isTams(b['id']) && b['block_definition_id'] === 'builtin.videoenc');
    expect(vencs.map((b) => b['id'])).toEqual(['b-tams-pgm-venc-1a2b3c4d', 'b-tams-venc-0-1a2b3c4d', 'b-tams-venc-2-1a2b3c4d']);
    for (const b of vencs) expect((b['properties'] as Record<string, unknown>)['bitrate']).toBe(kbps);
  };

  it.each(OL93_CASES)('OL-93: TAMS program and inputs encode at the storage encode rule for %s @ %s; a TAMS-only production has no Enc PGM', async (res, fps, kbps) => {
    const { strom, created } = makeStrom();
    await activate(makeProduction({ values: { pgm_resolution: res, pgm_framerate: fps, bitrate: 6000 } } as Partial<ProductionDoc>), strom);
    const flow = created[0]!;
    expectTamsStorageBitrate(flow, kbps);
    // Nothing but TAMS is assigned, so the template's Enc PGM is dropped (#684).
    expect(flow.blocks.find((b) => b['name'] === 'Enc PGM')).toBeUndefined();
  });

  it.each(OL93_CASES)('OL-93: with a recorder also assigned at %s @ %s, TAMS keeps the storage encode rule and Enc PGM keeps the production bitrate', async (res, fps, kbps) => {
    const { strom, created } = makeStrom();
    const production = makeProduction({ values: { pgm_resolution: res, pgm_framerate: fps, bitrate: 6000 } } as Partial<ProductionDoc>);
    // A recorder feeds from Enc PGM, so it stays in the flow (#684).
    outputs.set('output-rec-ol93', { _id: 'output-rec-ol93', type: 'output', outputType: 'recording', name: 'VOD', createdAt: '', updatedAt: '' } as OutputDoc);
    production.outputAssignments = [...(production.outputAssignments ?? []), { outputId: 'output-rec-ol93' }] as ProductionDoc['outputAssignments'];
    await activate(production, strom);
    const flow = created[0]!;
    expectTamsStorageBitrate(flow, kbps);
    const encPgm = flow.blocks.find((b) => b['name'] === 'Enc PGM');
    expect(encPgm).toBeDefined();
    expect((encPgm!['properties'] as Record<string, unknown>)['bitrate']).toBe(6000);
  });

  it('A17: every input goes from its queue straight to its own encoder, at its own size (no scaling block)', async () => {
    const { strom, created } = makeStrom();
    await activate(makeProduction({
      sources: [
        { sourceId: 'src-cam1', mixerInput: 'video_in_0' },
        // A test pattern source is produced at 1920x1080 by its own format block.
        { sourceId: '__test1__', mixerInput: 'video_in_1' },
      ],
    }, { feeds: { sources: ['src-cam1', '__test1__'] } }), strom);
    const flow = created[0]!;
    expect((flow.blocks as { id: string }[]).filter((b) => b.id.startsWith('b-tams-') && b.id.includes('vfmt'))).toEqual([]);
    for (const n of [0, 1]) {
      const sfx = '1a2b3c4d';
      expect(flow.links.filter((l) => l.to === `b-tams-venc-${n}-${sfx}:video_in`))
        .toEqual([{ from: `e-tams-vq-${n}-${sfx}:src`, to: `b-tams-venc-${n}-${sfx}:video_in` }]);
      // Tapped after the input's offset (ADR-015 D4).
      expect(flow.links).toContainEqual({ from: `b-offset-${n}-${sfx}:out`, to: `e-tams-vq-${n}-${sfx}:sink` });
    }
    // Program is the mixer output, already at pgm_resolution: no format block.
    expect(blockById(flow, 'b-tams-pgm-vfmt-1a2b3c4d')).toBeUndefined();
  });

  it('A12 + A14: dot-free tags; openlive-input only on iso flows; GOP from segment length', async () => {
    const { strom, created } = makeStrom();
    await activate(makeProduction({}, { connectionId: 'tamsconn-osc', segmentMs: 500 }), strom);
    const flow = created[0]!;
    const pgmTags = props(flow, 'b-tams-pgm-1a2b3c4d')['tags'] as string;
    const isoTags = props(flow, 'b-tams-2-1a2b3c4d')['tags'] as string;
    expect(pgmTags).toBe('openlive-production=prod-1a2b3c4d-0000-4000-8000-000000000001, openlive-role=pgm, openlive-segment_ms=500');
    expect(pgmTags).not.toContain('openlive-input');
    expect(isoTags).toBe(
      'openlive-production=prod-1a2b3c4d-0000-4000-8000-000000000001, openlive-role=iso, openlive-source=src-cam2, openlive-input=2, openlive-segment_ms=500',
    );
    for (const t of [pgmTags, isoTags]) for (const pair of t.split(', ')) expect(pair.split('=')[0]).not.toContain('.');
    // 30000/1001 fps × 0.5 s = 14.985 → 15
    expect(props(flow, 'b-tams-venc-2-1a2b3c4d')['keyframe_interval']).toBe(15);
    expect(props(flow, 'b-tams-pgm-venc-1a2b3c4d')['keyframe_interval']).toBe(15);
  });
});

describe('output error attribution: TAMS ids in outputBlocks (issue #703, output-failure-reporting.md §4.1)', () => {
  it('every queue, encoder and TAMS Output of a TAMS flow maps to that flow\'s output part', async () => {
    const { strom, created } = makeStrom();
    const res = await activate(makeProduction(), strom);
    const flow = created[0]!;
    const output = { outputId: TAMS_OUTPUT_ID, outputType: 'tams', outputName: 'Replay' };
    const tamsIds = [...flow.blocks.map((b) => String(b['id'])), ...flow.elements.map((e) => String(e['id']))].filter(isTams);
    expect(tamsIds.length).toBeGreaterThan(0);
    for (const id of tamsIds) {
      const refs = res.outputBlocks[id];
      expect(refs, id).toHaveLength(1);
      const iso = /^[be]-tams-(?:[a-z]+-)?(\d+)-/.exec(id);
      if (id.includes('-tams-pgm-')) {
        expect(refs![0]).toEqual({ ...output, mixerInput: null, sourceId: null, sourceName: null });
      } else {
        expect(iso, id).not.toBeNull();
        const mixerInput = `video_in_${iso![1]}`;
        expect(refs![0]).toMatchObject({ ...output, mixerInput, sourceId: mixerInput === 'video_in_0' ? 'src-cam1' : 'src-cam2' });
        expect(typeof refs![0]!.sourceName).toBe('string');
      }
    }
    expect(res.outputBlocks[res.tamsCaptureRun!.flows[0]!.blockId]![0]).toMatchObject({ mixerInput: null });
  });

  it('the start fallback without TAMS blocks maps no TAMS id', async () => {
    const { strom } = makeStrom({ startFails: 1 });
    const res = await activate(makeProduction(), strom);
    expect(Object.keys(res.outputBlocks).filter(isTams)).toEqual([]);
  });
});

describe('PAT push (spec §4.6 step 1, consult req. 2, 6, 9)', () => {
  it('records the key BEFORE the PUT, then pushes { pat } for the flow id only', async () => {
    const order: string[] = [];
    const { strom } = makeStrom({
      setPat: async () => {
        order.push(`setPat:${JSON.stringify(productions.get('prod-1a2b3c4d-0000-4000-8000-000000000001')?.tamsCredentialKeys)}`);
      },
    });
    const res = await activate(makeProduction(), strom);
    expect(strom.osc.setPat).toHaveBeenCalledTimes(1);
    expect(strom.osc.setPat).toHaveBeenCalledWith(FLOW_A, PAT);
    expect(order).toEqual([`setPat:${JSON.stringify([{ stromFlowId: FLOW_A, retireAt: null }])}`]);
    expect(strom.osc.setPat.mock.invocationCallOrder[0]).toBeLessThan(strom.flows.start.mock.invocationCallOrder[0]!);
    expect(res.tamsCredentialKey).toBe(FLOW_A);
    expect(res.tamsCaptureRun?.credential).toBe('pushed');
  });

  it('a transient 403 not_entitled is retried, then pushed', async () => {
    const { StromClientError } = await import('../lib/strom.js');
    let n = 0;
    const { strom } = makeStrom({
      setPat: async () => {
        n++;
        if (n === 1) throw new StromClientError(403, 'not_entitled');
      },
    });
    const res = await activate(makeProduction(), strom);
    expect(strom.osc.setPat).toHaveBeenCalledTimes(2);
    expect(res.tamsCaptureRun?.credential).toBe('pushed');
  });

  it('a 401 is not retried: credential pending, key kept, blocks kept, flow still starts', async () => {
    const { StromClientError } = await import('../lib/strom.js');
    const { strom, created } = makeStrom({ setPat: async () => { throw new StromClientError(401, `unauthorized ${PAT}`); } });
    const res = await activate(makeProduction(), strom);
    expect(strom.osc.setPat).toHaveBeenCalledTimes(1);
    expect(res.tamsCaptureRun?.credential).toBe('pending');
    expect(tamsOnly(created[0]!).blocks.length).toBeGreaterThan(0);
    expect(productions.get('prod-1a2b3c4d-0000-4000-8000-000000000001')?.tamsCredentialKeys).toEqual([{ stromFlowId: FLOW_A, retireAt: null }]);
    expect(strom.flows.start).toHaveBeenCalledWith(FLOW_A);
  });

  it('5xx keeps failing: at most 5 attempts, then pending', async () => {
    const { StromClientError } = await import('../lib/strom.js');
    const { strom } = makeStrom({ setPat: async () => { throw new StromClientError(503, 'unavailable'); } });
    const res = await activate(makeProduction(), strom);
    expect(strom.osc.setPat).toHaveBeenCalledTimes(5);
    expect(res.tamsCaptureRun?.credential).toBe('pending');
  });

  it('the key cannot be recorded: the PAT is not pushed (an untracked key could never be cleaned up)', async () => {
    productionInsertFails = true;
    const { strom } = makeStrom();
    const res = await activate(makeProduction(), strom);
    expect(strom.osc.setPat).not.toHaveBeenCalled();
    expect(res.tamsCaptureRun?.credential).toBe('pending');
    expect(res.tamsCredentialKey).toBeUndefined();
  });

  it('an abort stops the retries', async () => {
    const { StromClientError } = await import('../lib/strom.js');
    const ac = new AbortController();
    const { strom } = makeStrom({
      setPat: async () => {
        ac.abort();
        throw new StromClientError(503, 'unavailable');
      },
    });
    const production = makeProduction();
    productions.set(production._id, structuredClone(production));
    const res = await activateStromFlow(production, strom as never, undefined, outputDocsOf(production), { signal: ac.signal });
    expect(strom.osc.setPat).toHaveBeenCalledTimes(1);
    expect(res.tamsCaptureRun?.credential).toBe('pending');
  });
});

describe('start fallback (spec §4.6 step 2, consult req. 7, 10)', () => {
  it('start refused with TAMS blocks: flow and PAT key deleted, same flow without TAMS started, strom-refused warning', async () => {
    const { strom, created } = makeStrom({ startFails: 1 });
    const res = await activate(makeProduction(), strom);
    expect(created).toHaveLength(2);
    expect(tamsOnly(created[0]!).blocks.length).toBeGreaterThan(0);
    expect(tamsOnly(created[1]!)).toEqual({ elements: [], blocks: [], links: [] });
    // Same flow otherwise.
    expect(created[1]!.blocks.length).toBe(created[0]!.blocks.length - tamsOnly(created[0]!).blocks.length);
    expect(strom.flows.delete).toHaveBeenCalledWith(FLOW_A);
    expect(strom.osc.deletePat).toHaveBeenCalledWith(FLOW_A);
    // Flow A's port declaration is dropped before flow B declares the same ports.
    const { unassignPortsFromFlow } = await import('../services/port-reservation.js');
    expect(unassignPortsFromFlow).toHaveBeenCalledWith(expect.anything(), FLOW_A);
    expect(unassignPortsFromFlow).not.toHaveBeenCalledWith(expect.anything(), FLOW_B);
    // The PAT is pushed once, for the TAMS flow only — never for the fallback flow.
    expect(strom.osc.setPat).toHaveBeenCalledTimes(1);
    expect(strom.osc.setPat).toHaveBeenCalledWith(FLOW_A, PAT);
    expect(res.flowId).toBe(FLOW_B);
    expect(res.tamsCaptureRun).toBeUndefined();
    expect(res.tamsCredentialKey).toBeUndefined();
    expect(productions.get('prod-1a2b3c4d-0000-4000-8000-000000000001')?.tamsCredentialKeys).toBeUndefined();
    const w = res.warnings.find((x) => x.type === 'tams-capture-unavailable');
    expect(w).toMatchObject({ reason: 'strom-refused' });
    expect(w!.message).toContain('tams_key claim conflict');
    expect(w!.message).not.toContain(PAT);
    expect(w!.message).not.toContain(STATIC_TOKEN);
    // Both errors are logged as separate scrubbed fields when the retry fails too (next test);
    // here the first one is logged.
    expect(consoleLines.some((l) => l.includes('firstErr'))).toBe(true);
  });

  it('static: the decrypted token is scrubbed from the Strom error in the warning', async () => {
    const { strom } = makeStrom({ startFails: 1 });
    const res = await activate(makeProduction({}, { connectionId: 'tamsconn-static' }), strom);
    const w = res.warnings.find((x) => x.type === 'tams-capture-unavailable')!;
    expect(w.message).toContain('[REDACTED]');
    expect(w.message).not.toContain(STATIC_TOKEN);
    expect(w.message.length).toBeLessThan(320);
    expect(strom.osc.deletePat).not.toHaveBeenCalled();
  });

  it('the fallback fails too: both errors logged, the retry error is thrown, both flows deleted', async () => {
    const { strom, created } = makeStrom({ startFails: 2 });
    await expect(activate(makeProduction(), strom)).rejects.toThrow('claim conflict');
    expect(created).toHaveLength(2);
    expect(strom.flows.delete).toHaveBeenCalledWith(FLOW_A);
    expect(strom.flows.delete).toHaveBeenCalledWith(FLOW_B);
    const { unassignPortsFromFlow } = await import('../services/port-reservation.js');
    expect(unassignPortsFromFlow).toHaveBeenCalledWith(expect.anything(), FLOW_A);
    expect(unassignPortsFromFlow).toHaveBeenCalledWith(expect.anything(), FLOW_B);
    expect(consoleLines.some((l) => l.includes('firstErr') && l.includes('retryErr'))).toBe(true);
  });

  it('the PAT DELETE fails: the key is kept with retireAt = now for the sweep', async () => {
    const { StromClientError } = await import('../lib/strom.js');
    const { strom } = makeStrom({ startFails: 1, deletePat: async () => { throw new StromClientError(503, 'down'); } });
    const before = Date.now();
    await activate(makeProduction(), strom);
    const keys = productions.get('prod-1a2b3c4d-0000-4000-8000-000000000001')?.tamsCredentialKeys as TamsCredentialKey[];
    expect(keys).toHaveLength(1);
    expect(keys[0]!.stromFlowId).toBe(FLOW_A);
    expect(Date.parse(keys[0]!.retireAt!)).toBeGreaterThanOrEqual(before - 1000);
  });

  it('static: a refused create whose error echoes the token is rethrown scrubbed, same class and status, no cause', async () => {
    const { StromClientError } = await import('../lib/strom.js');
    const { strom } = makeStrom();
    const original = Object.assign(
      new StromClientError(422, `invalid block b-tams-pgm: api_token=${STATIC_TOKEN}`),
      { cause: new Error(`body ${STATIC_TOKEN}`) },
    );
    strom.flows.create.mockRejectedValueOnce(original);
    const err = await activate(makeProduction({}, { connectionId: 'tamsconn-static' }), strom)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StromClientError);
    expect((err as InstanceType<typeof StromClientError>).status).toBe(422);
    expect((err as Error).message).toBe('Strom API error 422: invalid block b-tams-pgm: api_token=[REDACTED]');
    expect((err as Error).stack).not.toContain(STATIC_TOKEN);
    expect((err as Error).cause).toBeUndefined();
  });

  it('a flow without TAMS blocks keeps the existing failure path (no retry)', async () => {
    const { strom, created } = makeStrom({ startFails: 1 });
    await expect(activate(makeProduction({}, null), strom)).rejects.toThrow();
    expect(created).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// OL-105 (issue #732, spec ol-105-tams-audio-passthrough.md §11.1): record a
// captured SRT input's sound from its encoded outputs.
// ---------------------------------------------------------------------------

describe('OL-105: TAMS audio passthrough (spec ol-105 §3, §5.3, §11.1)', () => {
  const SFX = '1a2b3c4d';
  const srtDef = (...names: string[]) => ({ id: 'builtin.mpegtssrt_input', exposed_properties: names.map((name) => ({ name })) });
  const PASSES = [...TAMS_CAPABLE_BLOCKS, srtDef('srt_uri', 'map_audio_by_pid', 'encoded_audio_outputs', 'encoded_audio_codec')];
  const OUTPUTS_ONLY = [...TAMS_CAPABLE_BLOCKS, srtDef('srt_uri', 'map_audio_by_pid', 'encoded_audio_outputs')];
  const NEITHER = [...TAMS_CAPABLE_BLOCKS, srtDef('srt_uri', 'map_audio_by_pid')];

  beforeEach(() => {
    mutableConfig['tamsAudioPassthrough'] = 'auto';
  });
  afterEach(() => {
    mutableConfig['tamsAudioPassthrough'] = 'auto';
  });

  /** The whole topology, with the per-activation random template ids replaced in order of appearance. */
  function normalized(flow: Flow): string {
    const json = JSON.stringify({ elements: flow.elements, blocks: flow.blocks, links: flow.links });
    const seen = new Map<string, string>();
    return json.replace(/[0-9a-f]{32}/g, (id) => {
      if (!seen.has(id)) seen.set(id, `<id${seen.size}>`);
      return seen.get(id)!;
    });
  }
  const encodedProps = (flow: Flow) => flow.blocks.filter((b) => {
    const p = (b['properties'] ?? {}) as Record<string, unknown>;
    return 'encoded_audio_outputs' in p || 'encoded_audio_codec' in p;
  });
  const fourTrackProduction = (feeds: Partial<OutputFeeds> = { sources: ['src-cam4', 'src-cam1'] }) => makeProduction({
    sources: [
      { sourceId: 'src-cam1', mixerInput: 'video_in_0' },
      { sourceId: 'src-cam4', mixerInput: 'video_in_2' },
      { sourceId: 'src-efp', mixerInput: 'video_in_3' },
      { sourceId: '__test1__', mixerInput: 'video_in_4' },
    ],
  }, { feeds });

  it('§11.1.1: without encoded_audio_codec, with neither property, and with TAMS_AUDIO_PASSTHROUGH=off the flow is byte-identical to today', async () => {
    const flows: string[] = [];
    for (const blocks of [TAMS_CAPABLE_BLOCKS, OUTPUTS_ONLY, NEITHER]) {
      const { strom, created } = makeStrom({ blocks });
      const res = await activate(makeProduction(), strom);
      expect(res.sourceAudioTamsOffsetBlockIds).toEqual({});
      expect(encodedProps(created[0]!)).toEqual([]);
      flows.push(normalized(created[0]!));
    }
    mutableConfig['tamsAudioPassthrough'] = 'off';
    const { strom, created } = makeStrom({ blocks: PASSES });
    const res = await activate(makeProduction(), strom);
    expect(res.sourceAudioTamsOffsetBlockIds).toEqual({});
    flows.push(normalized(created[0]!));
    for (const f of flows.slice(1)) expect(f).toBe(flows[0]);
    // ...and today's flow is still the recorded OL-81 snapshot (unchanged file).
    expect(flows[0]).toContain(`b-tams-aenc-0-${SFX}`);
  });

  it('§11.1.1: an unreadable block list leaves no encoded_audio_* property', async () => {
    const { strom, created } = makeStrom();
    strom.blocks.list.mockRejectedValue(new Error('down'));
    const res = await activate(makeProduction(), strom);
    expect(encodedProps(created[0]!)).toEqual([]);
    expect(res.sourceAudioTamsOffsetBlockIds).toEqual({});
  });

  it('§11.1.2/3/5: a four-track SRT camera records from audio_enc_out_<k> with no audioenc; program, EFP and test inputs keep encoding', async () => {
    const { strom, created } = makeStrom({ blocks: PASSES });
    const res = await activate(fourTrackProduction({ sources: ['src-cam4', 'src-cam1', 'src-efp', '__test1__'] }), strom);
    const flow = created[0]!;
    expectEveryLinkEndpointInFlow(flow);

    // Input block: today's properties plus both new ones.
    expect(props(flow, `b-input-2-${SFX}`)).toMatchObject({
      num_audio_tracks: 6, map_audio_by_pid: true, encoded_audio_outputs: true, encoded_audio_codec: 'aac',
    });
    // Camera 1 (single track SRT, captured) passes through too.
    expect(props(flow, `b-input-0-${SFX}`)).toMatchObject({ encoded_audio_outputs: true, encoded_audio_codec: 'aac' });
    // The EFP input never gets them.
    expect(props(flow, `b-input-3-${SFX}`)).not.toHaveProperty('encoded_audio_outputs');
    expect(encodedProps(flow).map((b) => b['id']).sort()).toEqual([`b-input-0-${SFX}`, `b-input-2-${SFX}`]);

    const offsets = flow.blocks.filter((b) => typeof b['name'] === 'string' && (b['name'] as string).startsWith('TAMS Offset A2'));
    expect(offsets.map((b) => [b['id'], b['name'], b['block_definition_id']])).toEqual([
      [`b-tams-aoff-2-${SFX}`, 'TAMS Offset A2', 'builtin.time_offset'],
      [`b-tams-aoff-2-t1-${SFX}`, 'TAMS Offset A2.1', 'builtin.time_offset'],
      [`b-tams-aoff-2-t2-${SFX}`, 'TAMS Offset A2.2', 'builtin.time_offset'],
      [`b-tams-aoff-2-t3-${SFX}`, 'TAMS Offset A2.3', 'builtin.time_offset'],
    ]);
    const streams = [0, 2, 3, 5];
    streams.forEach((k, p) => {
      const aoff = p === 0 ? `b-tams-aoff-2-${SFX}` : `b-tams-aoff-2-t${p}-${SFX}`;
      const aq = p === 0 ? `e-tams-aq-2-${SFX}` : `e-tams-aq-2-t${p}-${SFX}`;
      expect(flow.links).toEqual(expect.arrayContaining([
        { from: `b-input-2-${SFX}:audio_enc_out_${k}`, to: `${aoff}:in` },
        { from: `${aoff}:out`, to: `${aq}:sink` },
        { from: `${aq}:src`, to: `b-tams-2-${SFX}:audio_in_${p}` },
      ]));
    });
    expect(props(flow, `b-tams-2-${SFX}`)).toMatchObject({ num_audio_tracks: 4, audio_labels: 'Main,Ref,FX,Crowd' });
    // The on-air path is unchanged: Offset A2.* still read audio_out_<k>.
    expect(flow.links).toContainEqual({ from: `b-input-2-${SFX}:audio_out_5`, to: `b-audio-offset-2-t3-${SFX}:in` });

    const aencIds = flow.blocks.filter((b) => b['block_definition_id'] === 'builtin.audioenc' && isTams(b['id'])).map((b) => b['id']);
    expect(aencIds.filter((id) => /aenc-(0|2)-/.test(id as string))).toEqual([]);
    expect(aencIds).toEqual(expect.arrayContaining([`b-tams-pgm-aenc-${SFX}`, `b-tams-aenc-3-${SFX}`, `b-tams-aenc-4-${SFX}`]));

    expect(res.sourceAudioTamsOffsetBlockIds).toEqual({
      video_in_0: [`b-tams-aoff-0-${SFX}`],
      video_in_2: [`b-tams-aoff-2-${SFX}`, `b-tams-aoff-2-t1-${SFX}`, `b-tams-aoff-2-t2-${SFX}`, `b-tams-aoff-2-t3-${SFX}`],
    });
    // §11.1.9: the new ids belong to that TAMS flow's output part (ADR-016).
    for (const id of [`b-tams-aoff-2-t3-${SFX}`, `e-tams-aq-2-t3-${SFX}`]) {
      expect(res.outputBlocks[id]).toEqual([expect.objectContaining({ outputId: TAMS_OUTPUT_ID, mixerInput: 'video_in_2' })]);
    }
    expect(res.outputBlocks[`b-tams-aenc-2-${SFX}`]).toBeUndefined();
  });

  it('§11.1.3: a clamped track links audio_enc_out_0, as its decoded twin links audio_out_0', async () => {
    const saved = sources['src-cam4'];
    // Stream 10 cannot be selected (stream-not-present): clamped to stream 1 (k = 0).
    sources['src-cam4'] = { ...(saved as object), audioTracks: [2, 10], audioTrackLabels: undefined };
    try {
      const { strom, created } = makeStrom({ blocks: PASSES });
      const res = await activate(fourTrackProduction(), strom);
      const flow = created[0]!;
      expect(res.warnings).toContainEqual(expect.objectContaining({ type: 'audio-stream-not-applied', mixerInput: 'video_in_2' }));
      expect(flow.links).toEqual(expect.arrayContaining([
        { from: `b-input-2-${SFX}:audio_enc_out_2`, to: `b-tams-aoff-2-${SFX}:in` },
        { from: `b-input-2-${SFX}:audio_enc_out_0`, to: `b-tams-aoff-2-t1-${SFX}:in` },
        { from: `b-input-2-${SFX}:audio_out_0`, to: `b-audio-offset-2-t1-${SFX}:in` },
      ]));
    } finally {
      sources['src-cam4'] = saved;
    }
  });

  it('§11.1.7: an SRT input that is not captured gets no encoded_audio_* property', async () => {
    const { strom, created } = makeStrom({ blocks: PASSES });
    await activate(fourTrackProduction({ sources: ['src-cam4'] }), strom);
    expect(encodedProps(created[0]!).map((b) => b['id'])).toEqual([`b-input-2-${SFX}`]);
    expect(props(created[0]!, `b-input-0-${SFX}`)).not.toHaveProperty('encoded_audio_outputs');
  });

  it('only program captured: the block list is not read for passthrough and nothing changes', async () => {
    const { strom, created } = makeStrom({ blocks: PASSES });
    const res = await activate(makeProduction({}, { feeds: { program: true, sources: [] } }), strom);
    expect(encodedProps(created[0]!)).toEqual([]);
    expect(res.sourceAudioTamsOffsetBlockIds).toEqual({});
  });

  it('§11.1.8: the §4.6 fallback flow has no encoded_audio_* property and no TAMS block; no TAMS offset ids', async () => {
    const { strom, created } = makeStrom({ blocks: PASSES, startFails: 1 });
    const res = await activate(fourTrackProduction(), strom);
    expect(created).toHaveLength(2);
    expect(encodedProps(created[0]!).length).toBe(2);
    expect(encodedProps(created[1]!)).toEqual([]);
    expect(tamsOnly(created[1]!).blocks).toEqual([]);
    expect(res.sourceAudioTamsOffsetBlockIds).toEqual({});
    expect(res.warnings).toContainEqual(expect.objectContaining({ type: 'tams-capture-unavailable', reason: 'strom-refused' }));
    // Same flow without the TAMS parts as a Strom without the capability builds.
    const { strom: plain, created: plainCreated } = makeStrom({ blocks: NEITHER, startFails: 1 });
    await activate(fourTrackProduction(), plain);
    expect(normalized(created[1]!)).toBe(normalized(plainCreated[1]!));
  });
});
