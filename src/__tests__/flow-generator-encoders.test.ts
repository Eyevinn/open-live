/**
 * Encoder wiring tests (issue #413).
 *
 * Program over WHEP arrived ~26 ms late because every WHEP viewer inherited
 * whepserversink's GCC pacing of the 10 Mbit/s `Enc PGM` encode. The fix adds a
 * shared low-bitrate `Enc View` encode (option iii) fed from the mixer's pgm_out,
 * and routes WHEP viewers + guest returns onto it while the recorder, RTMP and
 * SRT outputs stay on the full-rate `Enc PGM` encode.
 *
 * These tests pin which encoder feeds each consumer — no prior test covered it.
 * Strom + CouchDB are mocked.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { expectEveryLinkEndpointInFlow } from './fixtures/flow-links.js';

vi.mock('../db/index.js', () => ({
  getSourcesDb: () => ({ get: vi.fn().mockRejectedValue(new Error('not found')) }),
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
  sources: Array<{ sourceId: string; mixerInput: string; returnFeed?: { synced: 'program' | 'program-minus'; lowLatency?: boolean } }>,
  values?: Record<string, unknown>,
) {
  return {
    _id: 'prod-enc-1',
    _rev: '1-abc',
    type: 'production',
    name: 'Enc Production',
    status: 'inactive',
    sources,
    graphicAssignments: [],
    values: values ?? {},
    pipeline: { stromConfig: null, status: 'stopped' },
    graphics: [],
    macros: [],
    tally: { pgm: null, pvw: null },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

type Block = Record<string, unknown>;
type Link = Record<string, unknown>;

const byName = (blocks: Block[], name: string) =>
  blocks.find((b) => b['block_definition_id'] === 'builtin.videoenc' && b['name'] === name);

const feedFor = (links: Link[], blockId: string, pad = 'video_in') =>
  links.find((l) => l['to'] === `${blockId}:${pad}`);

const whepOutput = 'whep' as const;
const recordingOutput = 'recording' as const;

describe('flow-generator — viewer/program encoder split (#413)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('template adds an Enc View encode fed from the mixer pgm_out, feeding the static PGM WHEP output', async () => {
    const { activateStromFlow } = await import('../lib/flow-generator.js');
    const strom = makeStromClient();
    const production = makeProduction([{ sourceId: '__test1__', mixerInput: 'video_in_1' }]);

    await activateStromFlow(production as never, strom as never);
    const flow = strom.capturedFlows[0]!;
    const blocks = flow['blocks'] as Block[];
    const links = flow['links'] as Link[];

    const encView = byName(blocks, 'Enc View');
    expect(encView).toBeDefined();
    // Default viewer encode is low-bitrate (~4 Mbit/s).
    expect((encView!['properties'] as Block)['bitrate']).toBe(4000);

    const mixer = blocks.find((b) => b['block_definition_id'] === 'builtin.vision_mixer')!;
    const mixerId = mixer['id'] as string;
    const encViewId = encView!['id'] as string;

    // Enc View is driven by the mixer's program output pad.
    expect(feedFor(links, encViewId)!['from']).toBe(`${mixerId}:pgm_out`);

    // The template's PGM WHEP output is fed from Enc View, not Enc PGM.
    const pgmWhep = blocks.find((b) => b['block_definition_id'] === 'builtin.whep_output' && b['name'] === 'PGM Output')!;
    const pgmWhepFeed = links.find((l) => l['to'] === `${pgmWhep['id'] as string}:video_in`)!;
    expect(pgmWhepFeed['from']).toBe(`${encViewId}:encoded_out`);
  });

  it('keeps the full-rate Enc PGM encode at 10 Mbit/s when an output uses it', async () => {
    const { activateStromFlow } = await import('../lib/flow-generator.js');
    const strom = makeStromClient();
    const production = makeProduction([{ sourceId: '__test1__', mixerInput: 'video_in_1' }]);

    await activateStromFlow(production as never, strom as never, 'http://localhost:7000', [
      { _id: 'output-rec-abc12345', type: 'output', outputType: recordingOutput, name: 'VOD', createdAt: '', updatedAt: '' },
    ] as never);
    const blocks = strom.capturedFlows[0]!['blocks'] as Block[];
    expect((byName(blocks, 'Enc PGM')!['properties'] as Block)['bitrate']).toBe(10000);
  });

  it('routes the recorder to Enc PGM and a WHEP output to Enc View', async () => {
    const { activateStromFlow } = await import('../lib/flow-generator.js');
    const strom = makeStromClient();
    const production = makeProduction([{ sourceId: '__test1__', mixerInput: 'video_in_1' }]);

    await activateStromFlow(production as never, strom as never, 'http://localhost:7000', [
      { _id: 'output-rec-abc12345', type: 'output', outputType: recordingOutput, name: 'VOD', createdAt: '', updatedAt: '' },
      { _id: 'output-whep-def67890', type: 'output', outputType: whepOutput, name: 'Viewer WHEP', createdAt: '', updatedAt: '' },
    ] as never);

    const flow = strom.capturedFlows[0]!;
    const blocks = flow['blocks'] as Block[];
    const links = flow['links'] as Link[];
    const encViewPad = `${byName(blocks, 'Enc View')!['id'] as string}:encoded_out`;
    const encPgmPad = `${byName(blocks, 'Enc PGM')!['id'] as string}:encoded_out`;

    // Recorder stays on the full-rate program encode.
    const recorder = blocks.find((b) => b['block_definition_id'] === 'builtin.recorder')!;
    expect(feedFor(links, recorder['id'] as string, 'video_in_0')!['from']).toBe(encPgmPad);

    // The dynamic WHEP viewer output is fed from the low-bitrate viewer encode.
    const whep = blocks.find((b) => b['block_definition_id'] === 'builtin.whep_output' && b['name'] === 'Viewer WHEP')!;
    expect(feedFor(links, whep['id'] as string)!['from']).toBe(encViewPad);
  });

  it('routes RTMP and SRT outputs to Enc PGM, not Enc View', async () => {
    const { activateStromFlow } = await import('../lib/flow-generator.js');
    const strom = makeStromClient();
    const production = makeProduction([{ sourceId: '__test1__', mixerInput: 'video_in_1' }]);

    await activateStromFlow(production as never, strom as never, 'http://localhost:7000', [
      { _id: 'output-srt-11112222', type: 'output', outputType: 'mpegtssrt', name: 'SRT Out', url: 'srt://example:6000', createdAt: '', updatedAt: '' },
    ] as never);

    const flow = strom.capturedFlows[0]!;
    const blocks = flow['blocks'] as Block[];
    const links = flow['links'] as Link[];
    const encPgmPad = `${byName(blocks, 'Enc PGM')!['id'] as string}:encoded_out`;

    const srt = blocks.find((b) => b['block_definition_id'] === 'builtin.mpegtssrt_output' && b['name'] === 'SRT Out')!;
    expect(feedFor(links, srt['id'] as string)!['from']).toBe(encPgmPad);
  });

  it('routes guest returns to Enc View', async () => {
    const { activateStromFlow } = await import('../lib/flow-generator.js');
    const strom = makeStromClient();
    const production = makeProduction(
      [
        { sourceId: '__test1__', mixerInput: 'video_in_1' },
        { sourceId: 'Whip', mixerInput: 'video_in_2', returnFeed: { synced: 'program' } },
      ],
      { num_aux_buses: 1 },
    );

    await activateStromFlow(production as never, strom as never);
    const flow = strom.capturedFlows[0]!;
    const blocks = flow['blocks'] as Block[];
    const links = flow['links'] as Link[];
    const encViewPad = `${byName(blocks, 'Enc View')!['id'] as string}:encoded_out`;

    const returnBlock = blocks.find(
      (b) => b['block_definition_id'] === 'builtin.whep_output' && String(b['name']).startsWith('Return ('),
    )!;
    expect(feedFor(links, returnBlock['id'] as string)!['from']).toBe(encViewPad);
  });

  it('applies viewer_bitrate to Enc View independently of bitrate/multiview_bitrate', async () => {
    const { activateStromFlow } = await import('../lib/flow-generator.js');
    const strom = makeStromClient();
    const production = makeProduction([{ sourceId: '__test1__', mixerInput: 'video_in_1' }], {
      bitrate: 8000,
      multiview_bitrate: 3000,
      viewer_bitrate: 2500,
    });

    // A recorder keeps Enc PGM in the flow (it is dropped when nothing uses it, #684).
    await activateStromFlow(production as never, strom as never, 'http://localhost:7000', [
      { _id: 'output-rec-abc12345', type: 'output', outputType: recordingOutput, name: 'VOD', createdAt: '', updatedAt: '' },
    ] as never);
    const blocks = strom.capturedFlows[0]!['blocks'] as Block[];
    expect((byName(blocks, 'Enc PGM')!['properties'] as Block)['bitrate']).toBe(8000);
    expect((byName(blocks, 'Enc MV')!['properties'] as Block)['bitrate']).toBe(3000);
    expect((byName(blocks, 'Enc View')!['properties'] as Block)['bitrate']).toBe(2500);
  });
});

/**
 * Issue #684: the template's 10 Mbit/s `Enc PGM` encode only has consumers when
 * a recorder, RTMP or SRT output is assigned (the template `SRT Output` it fed
 * is stripped). Without one it must not be in the flow at all.
 */
describe('flow-generator — Enc PGM only when an output uses it (#684)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('drops Enc PGM and its pgm_out link when no output is assigned', async () => {
    const { activateStromFlow } = await import('../lib/flow-generator.js');
    const strom = makeStromClient();
    const production = makeProduction([{ sourceId: '__test1__', mixerInput: 'video_in_1' }]);

    await activateStromFlow(production as never, strom as never);
    const flow = strom.capturedFlows[0]!;
    const blocks = flow['blocks'] as Block[];
    const links = flow['links'] as Link[];

    expect(blocks.some((b) => b['name'] === 'Enc PGM')).toBe(false);
    // No pgm_out link is left behind: every link still ends at a block or element that is in the flow.
    expectEveryLinkEndpointInFlow({ blocks, elements: flow['elements'] as Block[], links });
    // The viewer encode is untouched.
    expect(byName(blocks, 'Enc View')).toBeDefined();
  });

  it('drops Enc PGM when only a WHEP output is assigned (it feeds from Enc View)', async () => {
    const { activateStromFlow } = await import('../lib/flow-generator.js');
    const strom = makeStromClient();
    const production = makeProduction([{ sourceId: '__test1__', mixerInput: 'video_in_1' }]);

    await activateStromFlow(production as never, strom as never, 'http://localhost:7000', [
      { _id: 'output-whep-def67890', type: 'output', outputType: whepOutput, name: 'Viewer WHEP', createdAt: '', updatedAt: '' },
    ] as never);
    const blocks = strom.capturedFlows[0]!['blocks'] as Block[];
    expect(byName(blocks, 'Enc PGM')).toBeUndefined();
  });

  it.each([
    ['recorder', { _id: 'output-rec-abc12345', type: 'output', outputType: recordingOutput, name: 'VOD', createdAt: '', updatedAt: '' }],
    ['SRT', { _id: 'output-srt-11112222', type: 'output', outputType: 'mpegtssrt', name: 'SRT Out', url: 'srt://example:6000', createdAt: '', updatedAt: '' }],
  ])('keeps Enc PGM, fed from the mixer pgm_out, when a %s output is assigned', async (_label, output) => {
    const { activateStromFlow } = await import('../lib/flow-generator.js');
    const strom = makeStromClient();
    const production = makeProduction([{ sourceId: '__test1__', mixerInput: 'video_in_1' }]);

    await activateStromFlow(production as never, strom as never, 'http://localhost:7000', [output] as never);
    const flow = strom.capturedFlows[0]!;
    const blocks = flow['blocks'] as Block[];
    const links = flow['links'] as Link[];

    const encPgm = byName(blocks, 'Enc PGM');
    expect(encPgm).toBeDefined();
    const encPgmId = encPgm!['id'] as string;
    const mixerId = blocks.find((b) => b['block_definition_id'] === 'builtin.vision_mixer')!['id'] as string;
    expect(feedFor(links, encPgmId)!['from']).toBe(`${mixerId}:pgm_out`);
    expect(links.some((l) => l['from'] === `${encPgmId}:encoded_out`)).toBe(true);
  });
});

describe('flow-generator — Enc PGM codec and quality_preset', () => {
  beforeEach(() => vi.clearAllMocks());

  it('leaves Enc PGM properties unchanged when pgm_codec and pgm_quality_preset are unset', async () => {
    const { activateStromFlow } = await import('../lib/flow-generator.js');
    const strom = makeStromClient();
    const production = makeProduction([{ sourceId: '__test1__', mixerInput: 'video_in_1' }]);

    const res = await activateStromFlow(production as never, strom as never, 'http://localhost:7000', [
      { _id: 'output-rec-abc12345', type: 'output', outputType: recordingOutput, name: 'VOD', createdAt: '', updatedAt: '' },
    ] as never);
    const blocks = strom.capturedFlows[0]!['blocks'] as Block[];
    const encPgmProps = byName(blocks, 'Enc PGM')!['properties'] as Block;
    expect(encPgmProps['codec']).toBeUndefined();
    expect(encPgmProps['quality_preset']).toBeUndefined();
    expect(res.warnings.filter((w) => w.type === 'pgm-codec-not-applied')).toEqual([]);
  });

  it('applies pgm_codec and pgm_quality_preset to Enc PGM only, leaving Enc View and Enc MV untouched', async () => {
    const { activateStromFlow } = await import('../lib/flow-generator.js');
    const strom = makeStromClient();
    const production = makeProduction([{ sourceId: '__test1__', mixerInput: 'video_in_1' }], {
      pgm_codec: 'h265',
      pgm_quality_preset: 'medium',
    });

    const res = await activateStromFlow(production as never, strom as never, 'http://localhost:7000', [
      { _id: 'output-srt-11112222', type: 'output', outputType: 'mpegtssrt', name: 'SRT Out', url: 'srt://example:6000', createdAt: '', updatedAt: '' },
      { _id: 'output-rec-abc12345', type: 'output', outputType: recordingOutput, name: 'VOD', createdAt: '', updatedAt: '' },
      { _id: 'output-whep-def67890', type: 'output', outputType: whepOutput, name: 'Viewers', createdAt: '', updatedAt: '' },
    ] as never);

    const blocks = strom.capturedFlows[0]!['blocks'] as Block[];
    const encPgmProps = byName(blocks, 'Enc PGM')!['properties'] as Block;
    const encViewProps = byName(blocks, 'Enc View')!['properties'] as Block;
    const encMvProps = byName(blocks, 'Enc MV')!['properties'] as Block;

    expect(encPgmProps['codec']).toBe('h265');
    expect(encPgmProps['quality_preset']).toBe('medium');
    expect(encViewProps['codec']).toBeUndefined();
    expect(encViewProps['quality_preset']).toBeUndefined();
    expect(encMvProps['codec']).toBeUndefined();
    expect(encMvProps['quality_preset']).toBeUndefined();
    expect(res.warnings.filter((w) => w.type === 'pgm-codec-not-applied')).toEqual([]);
  });

  it('falls back to H.264 with a warning when pgm_codec=h265 and an RTMP output is wired', async () => {
    process.env['RTMP_CREDENTIALS_KEY'] = Buffer.alloc(32, 7).toString('base64');
    const { encryptStreamKey } = await import('../lib/rtmp-credentials-crypto.js');
    const { activateStromFlow } = await import('../lib/flow-generator.js');
    const strom = makeStromClient();
    const production = makeProduction([{ sourceId: '__test1__', mixerInput: 'video_in_1' }], {
      pgm_codec: 'h265',
      pgm_quality_preset: 'fast',
    });

    const res = await activateStromFlow(production as never, strom as never, 'http://localhost:7000', [
      {
        _id: 'output-rtmp-aaaa1111',
        type: 'output',
        outputType: 'rtmp',
        name: 'YouTube',
        rtmp: { platform: 'youtube', ingestUrl: 'rtmp://a.rtmp.youtube.com/live2', streamKeyEnc: encryptStreamKey('yt-key-123456') },
        createdAt: '',
        updatedAt: '',
      },
    ] as never);

    const blocks = strom.capturedFlows[0]!['blocks'] as Block[];
    const encPgmProps = byName(blocks, 'Enc PGM')!['properties'] as Block;
    expect(encPgmProps['codec']).toBeUndefined();
    expect(encPgmProps['quality_preset']).toBe('fast');
    expect(res.warnings).toContainEqual(
      expect.objectContaining({
        type: 'pgm-codec-not-applied',
        requestedCodec: 'h265',
        appliedCodec: 'h264',
        reason: 'rtmp-requires-h264',
      }),
    );
  });

  it('normalizes whitespace and case for pgm_codec and pgm_quality_preset', async () => {
    const { activateStromFlow } = await import('../lib/flow-generator.js');
    const strom = makeStromClient();
    const production = makeProduction([{ sourceId: '__test1__', mixerInput: 'video_in_1' }], {
      pgm_codec: ' H265 ',
      pgm_quality_preset: ' MEDIUM ',
    });

    await activateStromFlow(production as never, strom as never, 'http://localhost:7000', [
      { _id: 'output-rec-abc12345', type: 'output', outputType: recordingOutput, name: 'VOD', createdAt: '', updatedAt: '' },
    ] as never);
    const blocks = strom.capturedFlows[0]!['blocks'] as Block[];
    const encPgmProps = byName(blocks, 'Enc PGM')!['properties'] as Block;
    expect(encPgmProps['codec']).toBe('h265');
    expect(encPgmProps['quality_preset']).toBe('medium');
  });

  it('applies explicit pgm_codec=h264 cleanly without warnings', async () => {
    const { activateStromFlow } = await import('../lib/flow-generator.js');
    const strom = makeStromClient();
    const production = makeProduction([{ sourceId: '__test1__', mixerInput: 'video_in_1' }], {
      pgm_codec: 'h264',
    });

    const res = await activateStromFlow(production as never, strom as never, 'http://localhost:7000', [
      { _id: 'output-rec-abc12345', type: 'output', outputType: recordingOutput, name: 'VOD', createdAt: '', updatedAt: '' },
    ] as never);
    const blocks = strom.capturedFlows[0]!['blocks'] as Block[];
    const encPgmProps = byName(blocks, 'Enc PGM')!['properties'] as Block;
    expect(encPgmProps['codec']).toBe('h264');
    expect(res.warnings.filter((w) => w.type === 'pgm-codec-not-applied')).toEqual([]);
  });

  it.each([
    ['empty strings', { pgm_codec: '', pgm_quality_preset: '' }],
    ['whitespace-only strings', { pgm_codec: '   ', pgm_quality_preset: '   ' }],
    ['unknown enum values', { pgm_codec: 'av1', pgm_quality_preset: 'placebo' }],
    ['non-string values', { pgm_codec: 265, pgm_quality_preset: true }],
  ])('ignores %s without setting Enc PGM codec or quality_preset', async (_label, values) => {
    const { activateStromFlow } = await import('../lib/flow-generator.js');
    const strom = makeStromClient();
    const production = makeProduction([{ sourceId: '__test1__', mixerInput: 'video_in_1' }], values);

    const res = await activateStromFlow(production as never, strom as never, 'http://localhost:7000', [
      { _id: 'output-rec-abc12345', type: 'output', outputType: recordingOutput, name: 'VOD', createdAt: '', updatedAt: '' },
    ] as never);
    const blocks = strom.capturedFlows[0]!['blocks'] as Block[];
    const encPgmProps = byName(blocks, 'Enc PGM')!['properties'] as Block;
    expect(encPgmProps['codec']).toBeUndefined();
    expect(encPgmProps['quality_preset']).toBeUndefined();
    expect(res.warnings.filter((w) => w.type === 'pgm-codec-not-applied')).toEqual([]);
  });

  it('emits no warning when pgm_codec=h265 and Enc PGM is dropped because no program outputs are assigned', async () => {
    const { activateStromFlow } = await import('../lib/flow-generator.js');
    const strom = makeStromClient();
    const production = makeProduction([{ sourceId: '__test1__', mixerInput: 'video_in_1' }], {
      pgm_codec: 'h265',
      pgm_quality_preset: 'medium',
    });

    const res = await activateStromFlow(production as never, strom as never);
    const blocks = strom.capturedFlows[0]!['blocks'] as Block[];
    expect(byName(blocks, 'Enc PGM')).toBeUndefined();
    expect(res.warnings.filter((w) => w.type === 'pgm-codec-not-applied')).toEqual([]);
  });

  it('applies pgm_codec=h265 when an unconfigured RTMP output is skipped alongside an SRT output', async () => {
    const { activateStromFlow } = await import('../lib/flow-generator.js');
    const strom = makeStromClient();
    const production = makeProduction([{ sourceId: '__test1__', mixerInput: 'video_in_1' }], {
      pgm_codec: 'h265',
    });

    const res = await activateStromFlow(production as never, strom as never, 'http://localhost:7000', [
      { _id: 'output-rtmp-empty000', type: 'output', outputType: 'rtmp', name: 'Unconfigured RTMP', createdAt: '', updatedAt: '' },
      { _id: 'output-srt-11112222', type: 'output', outputType: 'mpegtssrt', name: 'SRT Out', url: 'srt://example:6000', createdAt: '', updatedAt: '' },
    ] as never);
    const blocks = strom.capturedFlows[0]!['blocks'] as Block[];
    expect(blocks.some((b) => b['block_definition_id'] === 'builtin.rtmp_output')).toBe(false);
    expect((byName(blocks, 'Enc PGM')!['properties'] as Block)['codec']).toBe('h265');
    expect(res.warnings.filter((w) => w.type === 'pgm-codec-not-applied')).toEqual([]);
  });
});

describe('flow-generator — Enc View resolution cap (viewer_resolution)', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ['640x360', undefined, '640x360'],
    ['1280x720', undefined, '1280x720'],
    ['1920x1080', undefined, '1920x1080'],
    ['2560x1440', undefined, '1920x1080'],
    ['3840x2160', undefined, '1920x1080'],
    ['1080x1920', undefined, '1080x1920'],
    ['2160x3840', undefined, '1080x1920'],
    ['2048x1536', undefined, '1440x1080'],
    ['2160x2160', undefined, '1080x1080'],
    ['3840x2160', '1280x720', '1280x720'],
    ['1920x1080', '1280x720', '1280x720'],
    ['3840x2160', '3840x2160', '3840x2160'],
    ['3840x2160', '', '1920x1080'],
    ['3840x2160', '   ', '1920x1080'],
    ['3840x2160', ' 1280X720 ', '1280x720'],
    [' 1920x1080 ', undefined, '1920x1080'],
    ['1280x720', '640x360', '640x360'],
  ])('resolveViewerResolution(%s, %s) → %s', async (pgm, explicit, expected) => {
    const { resolveViewerResolution } = await import('../lib/flow-generator.js');
    expect(resolveViewerResolution(pgm, explicit)).toBe(expected);
  });

  it.each(['1280x720', '1920x1080'])(
    'does not insert Format View when pgm_resolution is %s (1080p or smaller)',
    async (pgmResolution) => {
      const { activateStromFlow } = await import('../lib/flow-generator.js');
      const strom = makeStromClient();
      const production = makeProduction([{ sourceId: '__test1__', mixerInput: 'video_in_1' }], {
        pgm_resolution: pgmResolution,
      });

      await activateStromFlow(production as never, strom as never);
      const flow = strom.capturedFlows[0]!;
      const blocks = flow['blocks'] as Block[];
      const links = flow['links'] as Link[];

      expect(blocks.some((b) => b['name'] === 'Format View')).toBe(false);
      const mixerId = blocks.find((b) => b['block_definition_id'] === 'builtin.vision_mixer')!['id'] as string;
      const encViewId = byName(blocks, 'Enc View')!['id'] as string;
      expect(feedFor(links, encViewId)!['from']).toBe(`${mixerId}:pgm_out`);
      expectEveryLinkEndpointInFlow({ blocks, elements: flow['elements'] as Block[], links });
    },
  );

  it.each(['2560x1440', '3840x2160'])(
    'inserts Format View at 1920x1080 before Enc View for %s while keeping Enc PGM direct',
    async (pgmResolution) => {
      const { activateStromFlow } = await import('../lib/flow-generator.js');
      const strom = makeStromClient();
      const production = makeProduction([{ sourceId: '__test1__', mixerInput: 'video_in_1' }], {
        pgm_resolution: pgmResolution,
        pgm_framerate: '60000/1001',
      });

      await activateStromFlow(production as never, strom as never, 'http://localhost:7000', [
        { _id: 'output-rec-abc12345', type: 'output', outputType: recordingOutput, name: 'VOD', createdAt: '', updatedAt: '' },
      ] as never);

      const flow = strom.capturedFlows[0]!;
      const blocks = flow['blocks'] as Block[];
      const links = flow['links'] as Link[];

      const formatView = blocks.find(
        (b) => b['block_definition_id'] === 'builtin.videoformat' && b['name'] === 'Format View',
      );
      expect(formatView).toBeDefined();
      expect(formatView!['properties']).toEqual({ resolution: '1920x1080' });

      const mixerId = blocks.find((b) => b['block_definition_id'] === 'builtin.vision_mixer')!['id'] as string;
      const formatViewId = formatView!['id'] as string;
      const encViewId = byName(blocks, 'Enc View')!['id'] as string;
      const encPgmId = byName(blocks, 'Enc PGM')!['id'] as string;

      // Mixer pgm_out → Format View → Enc View; Mixer pgm_out → Enc PGM stays direct.
      expect(feedFor(links, formatViewId)!['from']).toBe(`${mixerId}:pgm_out`);
      expect(feedFor(links, encViewId)!['from']).toBe(`${formatViewId}:video_out`);
      expect(feedFor(links, encPgmId)!['from']).toBe(`${mixerId}:pgm_out`);
      expectEveryLinkEndpointInFlow({ blocks, elements: flow['elements'] as Block[], links });
    },
  );

  it('honors an explicit viewer_resolution override (e.g. 720p)', async () => {
    const { activateStromFlow } = await import('../lib/flow-generator.js');
    const strom = makeStromClient();
    const production = makeProduction([{ sourceId: '__test1__', mixerInput: 'video_in_1' }], {
      pgm_resolution: '3840x2160',
      viewer_resolution: '1280x720',
    });

    await activateStromFlow(production as never, strom as never);
    const flow = strom.capturedFlows[0]!;
    const blocks = flow['blocks'] as Block[];
    const links = flow['links'] as Link[];

    const formatView = blocks.find(
      (b) => b['block_definition_id'] === 'builtin.videoformat' && b['name'] === 'Format View',
    );
    expect(formatView).toBeDefined();
    expect(formatView!['properties']).toEqual({ resolution: '1280x720' });
    expectEveryLinkEndpointInFlow({ blocks, elements: flow['elements'] as Block[], links });
  });

  it('omits Format View when viewer_resolution explicitly matches pgm_resolution', async () => {
    const { activateStromFlow } = await import('../lib/flow-generator.js');
    const strom = makeStromClient();
    const production = makeProduction([{ sourceId: '__test1__', mixerInput: 'video_in_1' }], {
      pgm_resolution: '3840x2160',
      viewer_resolution: '3840x2160',
    });

    await activateStromFlow(production as never, strom as never);
    const flow = strom.capturedFlows[0]!;
    const blocks = flow['blocks'] as Block[];
    const links = flow['links'] as Link[];

    expect(blocks.some((b) => b['name'] === 'Format View')).toBe(false);
    const mixerId = blocks.find((b) => b['block_definition_id'] === 'builtin.vision_mixer')!['id'] as string;
    const encViewId = byName(blocks, 'Enc View')!['id'] as string;
    expect(feedFor(links, encViewId)!['from']).toBe(`${mixerId}:pgm_out`);
    expectEveryLinkEndpointInFlow({ blocks, elements: flow['elements'] as Block[], links });
  });
});
