/**
 * Issue #760: a raster image graphic gets a transparent HTML wrapper page so it
 * keys over the programme; HTML graphics are passed to cefsrc unchanged.
 */

import { describe, it, expect } from 'vitest';
import {
  escapeHtmlAttribute,
  graphicRenderUrl,
  isRasterGraphicUrl,
  rasterWrapperHtml,
} from '../lib/graphic-render-url.js';

const WRAPPER_PREFIX = 'data:text/html;charset=utf-8;base64,';

function decode(renderUrl: string): string {
  expect(renderUrl.startsWith(WRAPPER_PREFIX)).toBe(true);
  return Buffer.from(renderUrl.slice(WRAPPER_PREFIX.length), 'base64').toString('utf8');
}

function imgSrc(html: string): string {
  const m = /<img src="([^"]*)"/.exec(html);
  expect(m).not.toBeNull();
  return m![1]!;
}

const PNG_DATA = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

describe('isRasterGraphicUrl', () => {
  it.each([
    'https://upload.wikimedia.org/wikipedia/commons/4/47/PNG_transparency_demonstration_1.png',
    'http://example.com/logo.jpg',
    'https://example.com/logo.jpeg',
    'https://example.com/logo.gif',
    'https://example.com/logo.webp',
    'https://example.com/logo.png?v=1',
    'https://example.com/logo.png#frag',
    'https://example.com/LOGO.PNG',
    'https://example.com/a/b/Logo.JpEg?x=1&y=2',
    PNG_DATA,
    'data:image/jpeg;base64,AAAA',
    'data:image/gif,abc',
    'DATA:IMAGE/WEBP;base64,AAAA',
  ])('treats %s as raster', (url) => {
    expect(isRasterGraphicUrl(url)).toBe(true);
  });

  it.each([
    'https://example.com/lower-third.html',
    'https://example.com/',
    'https://example.com/graphic?file=logo.png',
    'https://example.com/logo.png/index.html',
    'https://example.com/logo.pngx',
    'https://example.com/logo.svg',
    'data:image/svg+xml;base64,AAAA',
    'data:text/html,<p>hi</p>',
    'ftp://example.com/logo.png',
    'not a url.png',
  ])('treats %s as not raster', (url) => {
    expect(isRasterGraphicUrl(url)).toBe(false);
  });
});

describe('escapeHtmlAttribute', () => {
  it('escapes quotes, ampersands and angle brackets', () => {
    expect(escapeHtmlAttribute(`a"b'c&d<e>f`)).toBe('a&quot;b&#39;c&amp;d&lt;e&gt;f');
  });
});

describe('graphicRenderUrl', () => {
  it('wraps an https .png in a transparent HTML page', () => {
    const url = 'https://upload.wikimedia.org/wikipedia/commons/4/47/PNG_transparency_demonstration_1.png';
    const html = decode(graphicRenderUrl(url, 1280, 720));
    expect(imgSrc(html)).toBe(url);
    expect(html).toContain('html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent}');
    // Exactly one image, sized against the programme resolution.
    expect(html.match(/<img /g)).toHaveLength(1);
    expect(html).toContain('var W=1280,H=720');
  });

  it('wraps a data:image/png URI', () => {
    const html = decode(graphicRenderUrl(PNG_DATA, 1920, 1080));
    expect(imgSrc(html)).toBe(PNG_DATA);
    expect(html).toContain('var W=1920,H=1080');
  });

  it('wraps a URL with a query string and keeps the query', () => {
    const html = decode(graphicRenderUrl('https://example.com/logo.png?v=1', 1280, 720));
    expect(imgSrc(html)).toBe('https://example.com/logo.png?v=1');
  });

  it('wraps an uppercase extension', () => {
    const html = decode(graphicRenderUrl('https://example.com/LOGO.PNG', 1280, 720));
    expect(imgSrc(html)).toBe('https://example.com/LOGO.PNG');
  });

  it('HTML-escapes quotes, ampersands and angle brackets in the image URL', () => {
    const url = `https://example.com/a.png?q="x"&r='y'&s=<script>`;
    const html = decode(graphicRenderUrl(url, 1280, 720));
    expect(imgSrc(html)).toBe('https://example.com/a.png?q=&quot;x&quot;&amp;r=&#39;y&#39;&amp;s=&lt;script&gt;');
    // The only <script> is the sizing script the wrapper itself adds.
    expect(html.match(/<script>/g)).toHaveLength(1);
    expect(html).not.toContain('"x"');
  });

  it.each([
    'https://example.com/lower-third.html',
    'https://example.com/graphic?file=logo.png',
    'https://example.com/scoreboard',
  ])('passes the HTML graphic %s through byte-identical', (url) => {
    expect(graphicRenderUrl(url, 1280, 720)).toBe(url);
  });
});

describe('rasterWrapperHtml sizing script', () => {
  // Run the generated sizing script against a fake image and return the CSS it sets.
  function layout(nw: number, nh: number, pgmW: number, pgmH: number): Record<string, string> {
    const html = rasterWrapperHtml('https://example.com/a.png', pgmW, pgmH);
    const script = /<script>([\s\S]*)<\/script>/.exec(html)![1]!;
    const style: Record<string, string> = {};
    const img = { naturalWidth: nw, naturalHeight: nh, complete: true, style, addEventListener: () => {} };
    new Function('document', script)({ images: [img] });
    return style;
  }

  it('fills the programme exactly with an image of the programme size', () => {
    expect(layout(1280, 720, 1280, 720)).toMatchObject({ width: '100vw', height: '100vh', visibility: 'visible' });
  });

  it('keeps a smaller image at its native size in programme pixels', () => {
    // 800x600 on 1280x720 = 62.5% x 83.33% of the frame.
    const s = layout(800, 600, 1280, 720);
    expect(s['width']).toBe('62.5vw');
    expect(parseFloat(s['height']!)).toBeCloseTo(83.333, 2);
  });

  it('scales a larger image down to fit, keeping its aspect ratio', () => {
    // 1920x1440 (4:3) on 1280x720: limited by height -> 960x720 programme pixels.
    const s = layout(1920, 1440, 1280, 720);
    expect(s['width']).toBe('75vw');
    expect(s['height']).toBe('100vh');
  });

  it('leaves an image that failed to decode hidden', () => {
    expect(layout(0, 0, 1280, 720)['visibility']).toBeUndefined();
  });
});
