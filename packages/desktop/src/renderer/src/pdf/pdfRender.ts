/**
 * Renders whole pages and page regions with pdf.js.
 *
 * Both panes draw from the same `PDFDocumentProxy`: the left pane renders
 * full pages, the right pane renders figure/table/equation regions so that
 * visuals are pixel-identical to the original.
 */

import { getDocument, type PDFDocumentProxy, type PDFPageProxy, type RenderTask } from 'pdfjs-dist';
import type { BBox } from '@babelpaper/core';
import { pdfAssetOptions } from './pdfAssets';

export async function loadPdf(data: Uint8Array): Promise<PDFDocumentProxy> {
  return getDocument({ data: data.slice(), ...pdfAssetOptions() }).promise;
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
const MAX_CANVAS_PIXELS = 16_000_000;

/** Draws a page region into `canvas`, sized for the device pixel ratio. */
export function renderRegion(
  pdf: PDFDocumentProxy,
  pageIndex: number,
  canvas: HTMLCanvasElement,
  options: RenderOptions,
): RenderHandle {
  let task: RenderTask | null = null;
  let cancelled = false;
  const promise = (async () => {
    const page = await getPage(pdf, pageIndex);
    if (cancelled) return;
    const full = page.getViewport({ scale: 1 });
    const [x0, y0, x1, y1] = options.region ?? [0, 0, full.width, full.height];
    const w = Math.max(1, x1 - x0);
    const h = Math.max(1, y1 - y0);
    let scale = options.pixelScale * (window.devicePixelRatio || 1);
    if (w * h * scale * scale > MAX_CANVAS_PIXELS) scale = Math.sqrt(MAX_CANVAS_PIXELS / (w * h));
    const viewport = page.getViewport({ scale, offsetX: -x0 * scale, offsetY: -y0 * scale });
    // Render off-screen first so the visible canvas never flashes blank.
    const scratch = document.createElement('canvas');
    scratch.width = Math.max(1, Math.round(w * scale));
    scratch.height = Math.max(1, Math.round(h * scale));
    task = page.render({ canvas: scratch, viewport });
    try {
      await task.promise;
    } catch (error) {
      if ((error as { name?: string }).name === 'RenderingCancelledException') return;
      throw error;
    }
    if (cancelled) return;
    canvas.width = scratch.width;
    canvas.height = scratch.height;
    canvas.getContext('2d')?.drawImage(scratch, 0, 0);
    canvas.style.width = `${w * options.cssScale}px`;
    canvas.style.height = `${h * options.cssScale}px`;
  })();
  return {
    promise,
    cancel() {
      cancelled = true;
      task?.cancel();
    },
  };
}
