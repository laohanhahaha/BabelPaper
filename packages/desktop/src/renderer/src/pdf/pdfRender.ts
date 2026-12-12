/**
 * Renders whole pages and page regions with pdf.js.
 *
 * Both panes draw from the same `PDFDocumentProxy`: the left pane renders
 * full pages, the right pane renders figure/table/equation regions so that
 * visuals are pixel-identical to the original.
 */

import { getDocument, type PDFDocumentProxy, type PDFPageProxy } from 'pdfjs-dist';
import type { BBox } from '@babelpaper/core';
import { pdfAssetOptions } from './pdfAssets';

export async function loadPdf(
  source: Uint8Array | { url: string },
  password?: string,
): Promise<PDFDocumentProxy> {
  try {
    if (source instanceof Uint8Array) {
      return await getDocument({
        data: source.slice(),
        ...(password ? { password } : {}),
        ...pdfAssetOptions(),
      }).promise;
    }
    return await getDocument({
      url: source.url,
      ...(password ? { password } : {}),
      disableAutoFetch: true,
      disableStream: false,
      rangeChunkSize: 65536,
      ...pdfAssetOptions(),
    }).promise;
  } catch (err) {
    const e = err as { name?: string; code?: number; message?: string };
    if (e?.name === 'PasswordException' || /PDF_PASSWORD_|No password given/i.test(e?.message ?? '')) {
      if (e?.code === 2 || /PDF_PASSWORD_INCORRECT|Incorrect Password/i.test(e?.message ?? '')) {
        throw new Error('PDF_PASSWORD_INCORRECT: PDF 密码错误，请重新输入');
      }
      throw new Error('PDF_PASSWORD_REQUIRED: 该 PDF 受密码保护，请输入密码');
    }
    throw err;
  }
}

const pageCache = new WeakMap<PDFDocumentProxy, Map<number, Promise<PDFPageProxy>>>();

export function getPage(pdf: PDFDocumentProxy, index: number): Promise<PDFPageProxy> {
  let pages = pageCache.get(pdf);
  if (!pages) {
    pages = new Map();
    pageCache.set(pdf, pages);
  }
  let page = pages.get(index);
  if (!page) {
    page = pdf.getPage(index + 1);
    pages.set(index, page);
  }
  return page;
}

export interface RenderHandle {
  promise: Promise<void>;
  cancel(): void;
}

export interface RenderOptions {
  /** Page region in points (top-left origin); whole page when omitted. */
  region?: BBox;
  /** CSS pixels per point for the canvas element's layout size. */
  cssScale: number;
  /**
   * Backing-store pixels per point, before device pixel ratio. Differs from
   * `cssScale` when the canvas sits inside a CSS-transformed (zoomed) page.
   */
  pixelScale: number;
}

/** Hard cap on canvas backing size to keep memory bounded at high zoom. */
const MAX_CANVAS_PIXELS = 24_000_000;
const RASTER_CACHE_PIXELS = 8_000_000;

interface Raster { canvas: HTMLCanvasElement; scale: number }
interface RasterEntry { promise: Promise<Raster | null>; pixels: number; settled: boolean; needed: Set<() => boolean> }
const rasters = new WeakMap<PDFDocumentProxy, Map<string, RasterEntry>>();
let renderTail: Promise<void> = Promise.resolve();

/** Page setup allocates large canvases and fonts. Start one page per turn,
 * leaving a frame for incoming sentences between page renders. */
function scheduleRaster(work: () => Promise<Raster | null>): Promise<Raster | null> {
  const result = renderTail.then(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))).then(work);
  renderTail = result.then(() => {}, () => {});
  return result;
}

function trimRasters(cache: Map<string, RasterEntry>): void {
  let pixels = [...cache.values()].reduce((n, r) => n + r.pixels, 0);
  for (const [key, entry] of cache) {
    if (pixels <= RASTER_CACHE_PIXELS || cache.size === 1) break;
    // Keep pending entries shared until their render settles. Removing one here
    // would make the next crop start a duplicate PDF render.
    if (!entry.settled) continue;
    cache.delete(key); pixels -= entry.pixels;
  }
}

/** Crops share a page render. Completed rasters use a 32 MiB LRU allowance,
 * except one high-resolution page (up to 64 MiB); pending renders are retained. */
async function pageRaster(pdf: PDFDocumentProxy, pageIndex: number, pixelScale: number, needed: () => boolean): Promise<Raster | null> {
  const page = await getPage(pdf, pageIndex);
  const natural = page.getViewport({ scale: 1 });
  const desired = pixelScale * (window.devicePixelRatio || 1);
  const scale = Math.min(desired, Math.sqrt(MAX_CANVAS_PIXELS / (natural.width * natural.height)));
  const key = `${pageIndex}:${scale}`;
  let cache = rasters.get(pdf);
  if (!cache) { cache = new Map(); rasters.set(pdf, cache); }
  const existing = cache.get(key);
  if (existing) {
    if (!existing.settled) existing.needed.add(needed);
    cache.delete(key); cache.set(key, existing); return existing.promise;
  }
  const viewport = page.getViewport({ scale });
  const entry: RasterEntry = { pixels: 0, settled: false, needed: new Set([needed]),
    promise: scheduleRaster(async () => {
      if (![...entry.needed].some((active) => active())) return null;
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
      entry.pixels = canvas.width * canvas.height;
      trimRasters(cache);
      const task = page.render({ canvas, viewport });
      task.onContinue = (resume: () => void) => { requestAnimationFrame(() => resume()); };
      await task.promise;
      return { canvas, scale };
    }) };
  cache.set(key, entry);
  trimRasters(cache);
  try {
    const result = await entry.promise;
    if (!result && cache.get(key) === entry) cache.delete(key);
    return result;
  }
  catch (error) { if (cache.get(key) === entry) cache.delete(key); throw error; }
  finally { entry.settled = true; entry.needed.clear(); trimRasters(cache); }
}

export function clearRasterCache(pdf: PDFDocumentProxy): void { rasters.delete(pdf); }

/** Draws a page region into `canvas`, sized for the device pixel ratio. */
export function renderRegion(
  pdf: PDFDocumentProxy,
  pageIndex: number,
  canvas: HTMLCanvasElement,
  options: RenderOptions,
): RenderHandle {
  let cancelled = false;
  const promise = (async () => {
    const page = await getPage(pdf, pageIndex);
    if (cancelled) return;
    const full = page.getViewport({ scale: 1 });
    const [x0, y0, x1, y1] = options.region ?? [0, 0, full.width, full.height];
    const w = Math.max(1, x1 - x0);
    const h = Math.max(1, y1 - y0);
    const raster = await pageRaster(pdf, pageIndex, options.pixelScale, () => !cancelled);
    if (!raster) return;
    const scale = raster.scale;
    if (cancelled) return;
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    const context = canvas.getContext('2d');
    if (context) {
      context.imageSmoothingEnabled = true;
      if ('imageSmoothingQuality' in context) context.imageSmoothingQuality = 'high';
      context.fillStyle = '#ffffff'; context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(raster.canvas, x0 * scale, y0 * scale, w * scale, h * scale, 0, 0, canvas.width, canvas.height);
    }
    canvas.style.width = `${w * options.cssScale}px`;
    canvas.style.height = `${h * options.cssScale}px`;
  })();
  return {
    promise,
    cancel() {
      cancelled = true;
    },
  };
}
