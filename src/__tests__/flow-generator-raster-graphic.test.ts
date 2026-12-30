/**
 * Issue #760: a DSK graphic whose URL is a raster image gets a transparent HTML
 * wrapper page as its cefsrc url (sized for the programme resolution); an HTML
 * graphic and a `streamType: 'html'` source keep their URL byte-identical.
 *
 * Strom client and CouchDB are mocked — no real services required.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const sourceDocs = vi.hoisted(() => new Map<string, Record<string, unknown>>());
const graphicDocs = vi.hoisted(() => new Map<string, Record<string, unknown>>());

vi.mock('../db/index.js', () => ({
  getSourcesDb: () => ({
    get: vi.fn().mockImplementation(async (id: string) => {
      const doc = sourceDocs.get(id);
      if (!doc) throw Object.assign(new Error('missing'), { statusCode: 404 });
      return { ...doc };
    }),
  }),
  getGraphicsDb: () => ({
    get: vi.fn().mockImplementation(async (id: string) => {
      const doc = graphicDocs.get(id);
      if (!doc) throw Object.assign(new Error('missing'), { statusCode: 404 });
      return { ...doc };
    }),
  }),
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

function makeProduction(values: Record<string, unknown> = {}) {
  return {
    _id: 'prod-rastergfx',
    _rev: '1-abc',
    type: 'production',
    name: 'Test Production',
    status: 'inactive',
    sources: [{ sourceId: 'src-html', mixerInput: 'video_in_0' }],
    graphicAssignments: [
      { graphicId: 'gfx-png', dskInput: 'dsk_in_0' },
      { graphicId: 'gfx-html', dskInput: 'dsk_in_1' },
    ],
    values,
    pipeline: { stromConfig: null, status: 'stopped' },
    graphics: [],
    macros: [],
    tally: { pgm: null, pvw: null },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

const PNG_URL = 'https://example.com/logo.png?v=1&t=2';
const HTML_GFX_URL = 'https://example.com/lower-third.html?team=a&b=1';
const HTML_SRC_URL = 'https://example.com/board.png.html';

function cefsrcUrl(flow: Record<string, unknown>, idPrefix: string): string {
  const elements = flow['elements'] as Array<Record<string, unknown>>;
  const el = elements.find((e) => String(e['id']).startsWith(idPrefix));
  expect(el, idPrefix).toBeDefined();
  expect(el!['element_type']).toBe('cefsrc');
  return (el!['properties'] as Record<string, string>)['url']!;
}

describe('activateStromFlow — raster DSK graphics (#760)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sourceDocs.clear();
    graphicDocs.clear();
    sourceDocs.set('src-html', { _id: 'src-html', type: 'source', name: 'Board', streamType: 'html', address: HTML_SRC_URL });
    graphicDocs.set('gfx-png', { _id: 'gfx-png', type: 'graphic', name: 'Logo', url: PNG_URL });
    graphicDocs.set('gfx-html', { _id: 'gfx-html', type: 'graphic', name: 'L3', url: HTML_GFX_URL });
  });

  it('wraps the raster graphic and leaves HTML graphics and HTML sources unchanged', async () => {
    const { activateStromFlow } = await import('../lib/flow-generator.js');
    const strom = makeStromClient();
    await activateStromFlow(makeProduction({ pgm_resolution: '1920x1080' }) as never, strom as never);
    const flow = strom.capturedFlows[0]!;

    const pngUrl = cefsrcUrl(flow, 'e-dsk-0-');
    expect(pngUrl.startsWith('data:text/html;charset=utf-8;base64,')).toBe(true);
    const html = Buffer.from(pngUrl.split(',')[1]!, 'base64').toString('utf8');
    expect(html).toContain('<img src="https://example.com/logo.png?v=1&amp;t=2"');
    expect(html).toContain('var W=1920,H=1080');

    expect(cefsrcUrl(flow, 'e-dsk-1-')).toBe(HTML_GFX_URL);
    expect(cefsrcUrl(flow, 'e-html-')).toBe(HTML_SRC_URL);
  });

  it('sizes the wrapper for the default 1280x720 programme', async () => {
    const { activateStromFlow } = await import('../lib/flow-generator.js');
    const strom = makeStromClient();
    await activateStromFlow(makeProduction() as never, strom as never);
    const html = Buffer.from(cefsrcUrl(strom.capturedFlows[0]!, 'e-dsk-0-').split(',')[1]!, 'base64').toString('utf8');
    expect(html).toContain('var W=1280,H=720');
  });
});
