/// <reference path="./pdfjs-worker.d.ts" />
/**
 * Where a document's pages and blocks come from.
 *
 * The production source parses the PDF with pdf.js (legacy build, which runs
 * in Node) and the rule-based analyzer. Tests inject fixtures instead.
 */

import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type { Block, PageInfo } from '@babelpaper/core';
import { analyzePage, createAnalysisState, extractPage, type AnalysisState } from '../analysis';

/** Bump when analysis output changes in a way that should not mix with stored results. */
export const ANALYZER_VERSION = 4;

/** Native PDF bookmark entry extracted directly from the PDF catalog (no full-book parse needed). */
export interface NativeOutlineItem {
  title: string;
  level: number;
  pageIndex: number;
}

export interface OpenedSource {
  title: string;
  pages: PageInfo[];
  /** Native PDF bookmarks when present in the PDF catalog. */
  nativeOutline?: NativeOutlineItem[];
  /** Analyses one page; `state` carries cross-page context and is updated in place. */
  analyzePage(pageIndex: number, state: AnalysisState): Promise<Block[]>;
  /** Lightweight plain-text extraction for ultra-fast full-book search without full layout parsing. */
  extractPageText?(pageIndex: number): Promise<string>;
  /** Exact viewport dimensions for lazily opened pages (handles landscape wide tables / foldouts). */
  getPageDimensions?(pageIndex: number): Promise<{ width: number; height: number }>;
  /** Bounded preview for structural repair or Agent vision inspection; optional normalized [x0,y0,x1,y1] crop. */
  previewPage?(pageIndex: number, region?: [number, number, number, number]): Promise<{ data: string; mimeType: string }>;
  close(): Promise<void>;
}

export interface DocumentLoader {
  load(data: Uint8Array, fileName: string, options?: { password?: string }): Promise<OpenedSource>;
}

export { createAnalysisState, loadPdfjs, assetDirs, type AnalysisState };

type Pdfjs = typeof import('pdfjs-dist/legacy/build/pdf.mjs');

let pdfjsModule: Promise<Pdfjs> | null = null;

/**
 * pdf.js decides at module load whether it runs in Node, and treats an
 * Electron process whose `process.type` is not 'browser' (e.g. our
 * 'utility' engine process) as a web page. Hide the type while its modules
 * load, and hand it the worker module so it parses in-process.
 */
async function importAsNode(): Promise<Pdfjs> {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'type');
  const hide = descriptor !== undefined && (process as { type?: string }).type !== 'browser';
  if (hide) Object.defineProperty(process, 'type', { value: undefined, configurable: true, writable: true });
  try {
    const [pdfjs, worker] = await Promise.all([
      import('pdfjs-dist/legacy/build/pdf.mjs'),
      import('pdfjs-dist/legacy/build/pdf.worker.mjs'),
    ]);
    (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = worker;
    return pdfjs;
  } finally {
    if (hide) Object.defineProperty(process, 'type', descriptor);
  }
}

function loadPdfjs(): Promise<Pdfjs> {
  pdfjsModule ??= importAsNode();
  return pdfjsModule;
}

/** pdf.js reads fonts and CMaps from disk in Node; it expects directory paths ending in a slash. */
function assetDirs(): Record<'cMapUrl' | 'standardFontDataUrl' | 'wasmUrl' | 'iccUrl', string> {
  const root = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json')).replace(/\\/g, '/');
  return {
    cMapUrl: `${root}/cmaps/`,
    standardFontDataUrl: `${root}/standard_fonts/`,
    wasmUrl: `${root}/wasm/`,
    iccUrl: `${root}/iccs/`,
  };
}

/** Above this page count, open lazily using page 1's dimensions so 1000+ page chip manuals open in milliseconds. */
const EAGER_VIEWPORT_LIMIT = 40;
const MAX_OUTLINE_ITEMS = 6000;
const OUTLINE_BUDGET_MS = 4000;

interface PdfOutlineNode {
  title?: string;
  dest?: string | unknown[] | null;
  items?: PdfOutlineNode[];
}

async function extractNativeOutline(pdf: Awaited<ReturnType<Pdfjs['getDocument']>['promise']>): Promise<NativeOutlineItem[]> {
  const raw = (await pdf.getOutline().catch(() => null)) as PdfOutlineNode[] | null;
  if (!raw || raw.length === 0) return [];
  const flat: Array<{ title: string; level: number; dest: PdfOutlineNode['dest'] }> = [];
  const walk = (nodes: PdfOutlineNode[], level: number) => {
    for (const node of nodes) {
      if (flat.length >= MAX_OUTLINE_ITEMS) return;
      const title = (node.title ?? '').replace(/\s+/g, ' ').trim();
      if (title) flat.push({ title, level: Math.min(level, 3), dest: node.dest });
      if (node.items?.length) walk(node.items, level + 1);
    }
  };
  walk(raw, 1);

  const deadline = Date.now() + OUTLINE_BUDGET_MS;
  const destCache = new Map<string, number | null>();
  const refCache = new Map<string, number | null>();

  const resolvePage = async (dest: PdfOutlineNode['dest']): Promise<number | null> => {
    if (!dest) return null;
    try {
      let arr: unknown[] | null = null;
      if (typeof dest === 'string') {
        if (destCache.has(dest)) return destCache.get(dest)!;
        arr = (await pdf.getDestination(dest)) as unknown[] | null;
      } else if (Array.isArray(dest)) {
        arr = dest;
      }
      const ref = arr?.[0];
      if (typeof ref === 'number') return ref >= 0 && ref < pdf.numPages ? ref : null;
      if (ref && typeof ref === 'object') {
        const key = JSON.stringify(ref);
        if (refCache.has(key)) return refCache.get(key)!;
        const idx = await pdf.getPageIndex(ref as Parameters<typeof pdf.getPageIndex>[0]);
        const valid = idx >= 0 && idx < pdf.numPages ? idx : null;
        refCache.set(key, valid);
        if (typeof dest === 'string') destCache.set(dest, valid);
        return valid;
      }
    } catch {
      return null;
    }
    return null;
  };

  const result: NativeOutlineItem[] = [];
  const BATCH = 32;
  for (let i = 0; i < flat.length; i += BATCH) {
    if (Date.now() > deadline) break;
    const chunk = flat.slice(i, i + BATCH);
    const resolved = await Promise.all(chunk.map((item) => resolvePage(item.dest)));
    for (let j = 0; j < chunk.length; j++) {
      const pageIndex = resolved[j];
      if (pageIndex !== null && pageIndex !== undefined) {
        result.push({ title: chunk[j]!.title, level: chunk[j]!.level, pageIndex });
      }
    }
  }
  return result;
}

export const pdfLoader: DocumentLoader = {
  async load(data, fileName, options) {
    const pdfjs = await loadPdfjs();
    // pdf.js transfers the buffer it is given; keep the caller's copy intact.
    let pdf: Awaited<ReturnType<Pdfjs['getDocument']>['promise']>;
    try {
      pdf = await pdfjs.getDocument({
        data: data.slice(),
        ...(options?.password ? { password: options.password } : {}),
        cMapPacked: true,
        verbosity: 0,
        ...assetDirs(),
      }).promise;
    } catch (err) {
      const e = err as { name?: string; code?: number; message?: string };
      if (e?.name === 'PasswordException' || /password/i.test(e?.message ?? '')) {
        if (e?.code === 2) {
          throw new Error('PDF_PASSWORD_INCORRECT: PDF 密码错误，请重新输入');
        }
        throw new Error('PDF_PASSWORD_REQUIRED: 该 PDF 受密码保护，请输入打开密码');
      }
      throw err;
    }
    const [meta, nativeOutline] = await Promise.all([
      pdf.getMetadata().catch(() => null),
      extractNativeOutline(pdf).catch(() => [] as NativeOutlineItem[]),
    ]);
    const metaTitle = (meta?.info as { Title?: string } | undefined)?.Title?.trim();
    const pages: PageInfo[] = [];
    if (pdf.numPages <= EAGER_VIEWPORT_LIMIT) {
      for (let i = 1; i <= pdf.numPages; i++) {
        const page = await pdf.getPage(i);
        const viewport = page.getViewport({ scale: 1 });
        pages.push({ index: i - 1, width: viewport.width, height: viewport.height });
      }
    } else {
      // Instant open for ultra-long manuals: seed with page 1's dimensions (updated lazily if needed).
      const firstPage = await pdf.getPage(1);
      const firstVp = firstPage.getViewport({ scale: 1 });
      firstPage.cleanup();
      for (let i = 0; i < pdf.numPages; i++) {
        pages.push({ index: i, width: firstVp.width, height: firstVp.height });
      }
    }
    return {
      title: metaTitle || fileName.replace(/\.pdf$/i, ''),
      pages,
      nativeOutline,
      async analyzePage(pageIndex, state) {
        const page = await pdf.getPage(pageIndex + 1);
        try {
          return analyzePage(await extractPage(pdfjs, page), state);
        } finally {
          page.cleanup();
        }
      },
      async getPageDimensions(pageIndex) {
        const page = await pdf.getPage(pageIndex + 1);
        try {
          const vp = page.getViewport({ scale: 1 });
          return { width: vp.width, height: vp.height };
        } finally {
          page.cleanup();
        }
      },
      async extractPageText(pageIndex) {
        const page = await pdf.getPage(pageIndex + 1);
        try {
          const content = await page.getTextContent();
          const lines: string[] = [];
          let current = '';
          let lastY: number | null = null;
          for (const rawItem of content.items) {
            if (!('str' in rawItem)) continue;
            const text = rawItem.str;
            const y = Array.isArray(rawItem.transform) ? Number(rawItem.transform[5]) : null;
            if (lastY !== null && y !== null && Math.abs(y - lastY) > 4) {
              if (current.trim()) lines.push(current.trim());
              current = text;
            } else {
              current += (current && text && !current.endsWith(' ') && !text.startsWith(' ') ? ' ' : '') + text;
            }
            if (y !== null) lastY = y;
            if (rawItem.hasEOL) {
              if (current.trim()) lines.push(current.trim());
              current = '';
              lastY = null;
            }
          }
          if (current.trim()) lines.push(current.trim());
          return lines.join('\n');
        } finally {
          page.cleanup();
        }
      },
      async previewPage(pageIndex, region) {
        const { createCanvas } = await import('@napi-rs/canvas');
        const page = await pdf.getPage(pageIndex + 1);
        const natural = page.getViewport({ scale: 1 });
        try {
          if (region) {
            const x0 = Math.max(0, Math.min(0.95, region[0]));
            const y0 = Math.max(0, Math.min(0.95, region[1]));
            const x1 = Math.max(x0 + 0.05, Math.min(1, region[2]));
            const y1 = Math.max(y0 + 0.05, Math.min(1, region[3]));
            const cropW = natural.width * (x1 - x0);
            const cropH = natural.height * (y1 - y0);
            const scale = Math.min(2.5, 1600 / Math.max(cropW, cropH));
            const viewport = page.getViewport({ scale });
            const w = Math.max(16, Math.ceil(cropW * scale));
            const h = Math.max(16, Math.ceil(cropH * scale));
            const canvas = createCanvas(w, h);
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, w, h);
            ctx.translate(-x0 * viewport.width, -y0 * viewport.height);
            await page.render({ canvas: canvas as unknown as Parameters<typeof page.render>[0]['canvas'], viewport }).promise;
            return { data: canvas.toBuffer('image/png').toString('base64'), mimeType: 'image/png' };
          }
          const viewport = page.getViewport({ scale: Math.min(1.6, 1400 / Math.max(natural.width, natural.height)) });
          const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
          await page.render({ canvas: canvas as unknown as Parameters<typeof page.render>[0]['canvas'], viewport }).promise;
          return { data: canvas.toBuffer('image/png').toString('base64'), mimeType: 'image/png' };
        } finally {
          page.cleanup();
        }
      },
      close: () => pdf.loadingTask.destroy(),
    };
  },
};
