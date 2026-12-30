/**
 * The URL a DSK graphic's `cefsrc` element is given (issue #760).
 *
 * `cefsrc` is a Chromium browser. An HTML graphic keeps a transparent page
 * background, so it keys over the programme. A raster image URL instead opens
 * in Chromium's built-in image viewer, which paints an opaque page and a
 * backdrop behind the centred image, so the DSK hides the whole programme.
 *
 * For a raster URL we therefore hand `cefsrc` a generated HTML wrapper page with
 * a transparent background and a single `<img>`. The image is sized in
 * programme pixels: native size, centred, scaled down to fit (keeping its aspect
 * ratio) if it is larger than the programme. `cefsrc` renders at its own
 * viewport size and `builtin.videoformat` then scales that to the programme
 * resolution, so the size is expressed as a fraction of the viewport
 * (vw/vh) rather than in CSS pixels.
 *
 * Every other URL (HTML graphics) is returned unchanged.
 */

import { ALLOWED_DATA_MIME } from './url-validation.js';

/** http(s) pathnames treated as raster images. Case-insensitive; the query is not part of the pathname. */
const RASTER_PATH_EXT = /\.(png|jpe?g|gif|webp)$/i;

/**
 * True for a raster image graphic URL: a `data:image/(png|jpeg|gif|webp)` URI
 * (the same allowlist as `graphicUrl()`), or an http(s) URL whose pathname ends
 * in .png/.jpg/.jpeg/.gif/.webp (case-insensitive, query and fragment ignored).
 */
export function isRasterGraphicUrl(url: string): boolean {
  if (ALLOWED_DATA_MIME.test(url)) return true;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  return RASTER_PATH_EXT.test(parsed.pathname);
}

/** Escapes a string for use inside a double-quoted HTML attribute value. */
export function escapeHtmlAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * The transparent HTML wrapper page for a raster image, sized for a
 * `pgmWidth` x `pgmHeight` programme. The image stays hidden until it has
 * loaded (and if it fails to load), so the DSK is transparent rather than
 * showing a broken-image icon or a frame at the wrong size.
 */
export function rasterWrapperHtml(imageUrl: string, pgmWidth: number, pgmHeight: number): string {
  const w = Math.round(pgmWidth);
  const h = Math.round(pgmHeight);
  return '<!DOCTYPE html><html><head><meta charset="utf-8"><style>'
    + 'html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent}'
    + 'img{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);max-width:none;max-height:none;visibility:hidden}'
    + `</style></head><body><img src="${escapeHtmlAttribute(imageUrl)}" alt="">`
    + '<script>(function(){'
    + `var W=${w},H=${h},i=document.images[0];`
    + 'function f(){var nw=i.naturalWidth,nh=i.naturalHeight;if(!nw||!nh)return;'
    + 'var s=Math.min(1,W/nw,H/nh);'
    + "i.style.width=(nw*s/W*100)+'vw';i.style.height=(nh*s/H*100)+'vh';"
    + "i.style.visibility='visible'}"
    + "if(i.complete)f();else i.addEventListener('load',f)"
    + '})();</script></body></html>';
}

/**
 * The URL to give a DSK graphic's `cefsrc`: a `data:text/html` wrapper for a
 * raster image (see {@link isRasterGraphicUrl}), the URL itself otherwise.
 */
export function graphicRenderUrl(url: string, pgmWidth: number, pgmHeight: number): string {
  if (!isRasterGraphicUrl(url)) return url;
  const html = rasterWrapperHtml(url, pgmWidth, pgmHeight);
  return `data:text/html;charset=utf-8;base64,${Buffer.from(html, 'utf8').toString('base64')}`;
}
