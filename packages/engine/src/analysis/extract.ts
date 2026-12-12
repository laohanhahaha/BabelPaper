/**
 * Pulls raw text runs and graphics boxes out of a pdf.js page, in page
 * points with a top-left origin.
 *
 * The pdf.js module is passed in rather than imported: the renderer uses the
 * browser build and the engine the legacy (Node) build.
 */

import type { PDFPageProxy } from 'pdfjs-dist';
import type { TextItem } from 'pdfjs-dist/types/src/display/api';
import type { BBox } from '@babelpaper/core';
import type { GraphicBox, PageData, TextRun } from './analyze';
import { normalizePdfGlyphText } from './glyphHealth';

type Matrix = [number, number, number, number, number, number];

/** The parts of the pdf.js module extraction needs. */
export interface PdfjsApi {
  OPS: typeof import('pdfjs-dist').OPS;
  Util: typeof import('pdfjs-dist').Util;
}

const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

function boxUnder(pdfjs: PdfjsApi, matrix: Matrix, rect: [number, number, number, number]): BBox {
  const out: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
  pdfjs.Util.axialAlignedBoundingBox(rect, matrix, out);
  return out;
}

function toMatrix(value: unknown): Matrix | null {
  if (!value || (typeof value !== 'object')) return null;
  const arr = value as ArrayLike<number>;
  if (typeof arr.length !== 'number' || arr.length < 6) return null;
  return [arr[0]!, arr[1]!, arr[2]!, arr[3]!, arr[4]!, arr[5]!];
}

function toRect(value: unknown): [number, number, number, number] | null {
  if (!value || (typeof value !== 'object')) return null;
  const arr = value as ArrayLike<number>;
  if (typeof arr.length !== 'number' || arr.length < 4) return null;
  return [arr[0]!, arr[1]!, arr[2]!, arr[3]!];
}

function intersectBox(a: BBox, b: BBox): BBox | null {
  const x0 = Math.max(a[0], b[0]);
  const y0 = Math.max(a[1], b[1]);
  const x1 = Math.min(a[2], b[2]);
  const y1 = Math.min(a[3], b[3]);
  if (!Number.isFinite(x0) || !Number.isFinite(y0) || !Number.isFinite(x1) || !Number.isFinite(y1)) return null;
  if (x1 < x0 || y1 < y0) return null;
  return [x0, y0, x1, y1];
}

/** True when a PDF RGB color argument represents white or transparent (invisible on paper). */
function isWhiteOrTransparent(args: unknown): boolean {
  if (!Array.isArray(args) || args.length === 0) return false;
  const first = args[0];
  if (typeof first === 'string') {
    const c = first.trim().toLowerCase();
    if (c === 'transparent' || c === 'none') return true;
    const hex6 = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/.exec(c);
    if (hex6) {
      return parseInt(hex6[1]!, 16) >= 250 && parseInt(hex6[2]!, 16) >= 250 && parseInt(hex6[3]!, 16) >= 250;
    }
    const hex3 = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(c);
    if (hex3) return hex3[1] === 'f' && hex3[2] === 'f' && hex3[3] === 'f';
    return false;
  }
  if (args.length >= 3 && typeof args[0] === 'number' && typeof args[1] === 'number' && typeof args[2] === 'number') {
    const [r, g, b] = args as [number, number, number];
    const scale = r <= 1 && g <= 1 && b <= 1 ? 1 : 255;
    return r >= 0.98 * scale && g >= 0.98 * scale && b >= 0.98 * scale;
  }
  return false;
}

interface GraphicsState {
  ctm: Matrix;
  clip: BBox | null;
  fillHidden: boolean;
  strokeHidden: boolean;
  fillAlpha: number;
  strokeAlpha: number;
  inSMask: boolean;
}

function cloneState(s: GraphicsState): GraphicsState {
  return { ...s, ctm: [...s.ctm] as Matrix, clip: s.clip ? [...s.clip] as BBox : null };
}

async function extractRuns(
  pdfjs: PdfjsApi,
  page: PDFPageProxy,
  viewport: Matrix,
  pageBox: BBox,
): Promise<{ runs: TextRun[]; rotatedLabels: GraphicBox[] }> {
  const content = await page.getTextContent();
  const runs: TextRun[] = [];
  const rotatedLabels: GraphicBox[] = [];
  const maxLabelSpan = 0.35 * Math.max(pageBox[2] - pageBox[0], pageBox[3] - pageBox[1]);
  for (const item of content.items) {
    if (!('str' in item)) continue;
    const text = item as TextItem;
    if (text.str.length === 0) continue;
    const [a, b, c, d, e, f] = text.transform as Matrix;
    // Classify orientation after the page rotation/crop/UserUnit transform,
    // just as the PDF renderer does. Rotated labels remain visual regions.
    const visual = pdfjs.Util.transform(viewport, text.transform) as Matrix;
    const size = Math.hypot(visual[2], visual[3]);
    const norm = Math.hypot(a, b);
    if (norm === 0) continue;
    if (visual[0] <= 0 || Math.abs(visual[1]) > 1e-3 || Math.abs(visual[2]) > 1e-3) {
      // Preserve small rotated figure/axis labels (e.g. vertical Y-axis titles)
      // as graphic boxes so figure crops do not clip them, while skipping margin watermarks.
      const trimmed = text.str.trim();
      if (trimmed.length > 0 && size <= 14 && !/arxiv:|confidential|under\s+review|draft|preprint/i.test(trimmed)) {
        const ux = a / norm;
        const uy = b / norm;
        const corners = [
          [e - 0.25 * c, f - 0.25 * d],
          [e + text.width * ux - 0.25 * c, f + text.width * uy - 0.25 * d],
          [e + 0.85 * c, f + 0.85 * d],
          [e + text.width * ux + 0.85 * c, f + text.width * uy + 0.85 * d],
        ];
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const pt of corners) {
          pdfjs.Util.applyTransform(pt, viewport);
          x0 = Math.min(x0, pt[0]!);
          y0 = Math.min(y0, pt[1]!);
          x1 = Math.max(x1, pt[0]!);
          y1 = Math.max(y1, pt[1]!);
        }
        const clipped = intersectBox([x0, y0, x1, y1], pageBox);
        if (clipped && clipped[2] - clipped[0] < maxLabelSpan && clipped[3] - clipped[1] < maxLabelSpan) {
          rotatedLabels.push({ bbox: clipped, image: false });
        }
      }
      continue;
    }
    const point = [e, f];
    const end = [e + text.width * a / norm, f + text.width * b / norm];
    pdfjs.Util.applyTransform(point, viewport);
    pdfjs.Util.applyTransform(end, viewport);
    const [x0, baseline] = point as [number, number];
    const cleanStr = normalizePdfGlyphText(text.str);
    if (cleanStr.length === 0) continue;
    runs.push({ str: cleanStr, x0, x1: end[0]!, baseline, size, font: text.fontName });
  }
  return { runs, rotatedLabels };
}

async function extractGraphics(
  pdfjs: PdfjsApi,
  page: PDFPageProxy,
  viewport: Matrix,
  pageBox: BBox,
): Promise<GraphicBox[]> {
  const { OPS, Util } = pdfjs;
  const ops = await page.getOperatorList();
  const boxes: GraphicBox[] = [];
  const stack: GraphicsState[] = [];
  let state: GraphicsState = {
    ctm: IDENTITY,
    clip: pageBox,
    fillHidden: false,
    strokeHidden: false,
    fillAlpha: 1,
    strokeAlpha: 1,
    inSMask: false,
  };
  let pendingClip = false;

  const pushVisible = (raw: BBox, image: boolean) => {
    if (state.inSMask || !state.clip) return;
    const clipped = intersectBox(raw, state.clip);
    if (!clipped) return;
    // Allow hairline rules (width == 0 or height == 0) that sit inside the clip.
    if (clipped[2] - clipped[0] === 0 && clipped[3] - clipped[1] === 0) return;
    boxes.push({ bbox: clipped, image });
  };

  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i];
    const args = ops.argsArray[i];
    switch (fn) {
      case OPS.save:
        stack.push(cloneState(state));
        break;
      case OPS.restore:
        state = stack.pop() ?? state;
        pendingClip = false;
        break;
      case OPS.transform: {
        const m = toMatrix(args);
        if (m) state.ctm = Util.transform(state.ctm, m) as Matrix;
        break;
      }
      case OPS.beginGroup: {
        stack.push(cloneState(state));
        const grp = args?.[0] as { bbox?: ArrayLike<number> | null; matrix?: ArrayLike<number> | null; smask?: unknown } | null | undefined;
        if (grp?.smask) state.inSMask = true;
        const rect = toRect(grp?.bbox);
        if (rect && state.clip) {
          const gm = toMatrix(grp?.matrix);
          const clipCtm = gm ? (Util.transform(state.ctm, gm) as Matrix) : state.ctm;
          const groupBox = boxUnder(pdfjs, Util.transform(viewport, clipCtm) as Matrix, rect);
          state.clip = intersectBox(state.clip, groupBox);
        }
        break;
      }
      case OPS.endGroup:
        state = stack.pop() ?? state;
        pendingClip = false;
        break;
      case OPS.paintFormXObjectBegin: {
        stack.push(cloneState(state));
        const m = toMatrix(args?.[0]);
        if (m) state.ctm = Util.transform(state.ctm, m) as Matrix;
        const rect = toRect(args?.[1]);
        if (rect && state.clip) {
          const formBox = boxUnder(pdfjs, Util.transform(viewport, state.ctm) as Matrix, rect);
          state.clip = intersectBox(state.clip, formBox);
        }
        break;
      }
      case OPS.paintFormXObjectEnd:
        state = stack.pop() ?? state;
        pendingClip = false;
        break;
      case OPS.clip:
      case OPS.eoClip:
        pendingClip = true;
        break;
      case OPS.endPath:
        pendingClip = false;
        break;
      case OPS.setFillRGBColor:
        state.fillHidden = isWhiteOrTransparent(args);
        break;
      case OPS.setFillTransparent:
        state.fillHidden = true;
        break;
      case OPS.setFillColorN:
        state.fillHidden = false;
        break;
      case OPS.setStrokeRGBColor:
        state.strokeHidden = isWhiteOrTransparent(args);
        break;
      case OPS.setStrokeTransparent:
        state.strokeHidden = true;
        break;
      case OPS.setStrokeColorN:
        state.strokeHidden = false;
        break;
      case OPS.setGState: {
        const pairs = args?.[0];
        if (Array.isArray(pairs)) {
          for (const entry of pairs) {
            if (!Array.isArray(entry) || entry.length < 2) continue;
            if (entry[0] === 'ca' && typeof entry[1] === 'number') state.fillAlpha = entry[1];
            else if (entry[0] === 'CA' && typeof entry[1] === 'number') state.strokeAlpha = entry[1];
          }
        }
        break;
      }
      case OPS.constructPath: {
        const paintOp = args?.[0] as number | undefined;
        const rect = toRect(args?.[2]);
        const pathBox = rect ? boxUnder(pdfjs, Util.transform(viewport, state.ctm) as Matrix, rect) : null;
        if (pendingClip) {
          if (pathBox && state.clip) state.clip = intersectBox(state.clip, pathBox);
          pendingClip = false;
        }
        if (!pathBox || paintOp === OPS.endPath) break;
        const fills =
          paintOp === OPS.fill ||
          paintOp === OPS.eoFill ||
          paintOp === OPS.fillStroke ||
          paintOp === OPS.eoFillStroke ||
          paintOp === OPS.closeFillStroke ||
          paintOp === OPS.closeEOFillStroke;
        const strokes =
          paintOp === OPS.stroke ||
          paintOp === OPS.closeStroke ||
          paintOp === OPS.fillStroke ||
          paintOp === OPS.eoFillStroke ||
          paintOp === OPS.closeFillStroke ||
          paintOp === OPS.closeEOFillStroke;
        const fillVisible = fills && !state.fillHidden && state.fillAlpha > 0.01;
        const strokeVisible = strokes && !state.strokeHidden && state.strokeAlpha > 0.01;
        if (!fillVisible && !strokeVisible) break;
        pushVisible(pathBox, false);
        break;
      }
      case OPS.paintImageXObject:
      case OPS.paintInlineImageXObject:
      case OPS.paintImageMaskXObject:
      case OPS.paintImageXObjectRepeat:
        if (state.fillAlpha > 0.01) {
          pushVisible(boxUnder(pdfjs, Util.transform(viewport, state.ctm) as Matrix, [0, 0, 1, 1]), true);
        }
        break;
    }
  }
  return boxes;
}

export async function extractPage(pdfjs: PdfjsApi, page: PDFPageProxy): Promise<PageData> {
  const viewport = page.getViewport({ scale: 1 });
  const transform = viewport.transform as Matrix;
  const pageBox: BBox = [0, 0, viewport.width, viewport.height];
  const [{ runs, rotatedLabels }, graphics] = await Promise.all([
    extractRuns(pdfjs, page, transform, pageBox),
    extractGraphics(pdfjs, page, transform, pageBox),
  ]);
  return {
    index: page.pageNumber - 1,
    width: viewport.width,
    height: viewport.height,
    runs,
    graphics: rotatedLabels.length ? [...graphics, ...rotatedLabels] : graphics,
  };
}
