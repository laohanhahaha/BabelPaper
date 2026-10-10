/**
 * Pulls raw text runs and graphics boxes out of a pdf.js page, in page
 * points with a top-left origin.
 */

import { OPS, Util } from 'pdfjs-dist';
import type { PDFPageProxy } from 'pdfjs-dist';
import type { TextItem } from 'pdfjs-dist/types/src/display/api';
import type { BBox } from '@babelpaper/core';
import type { GraphicBox, PageData, TextRun } from './analyze';

type Matrix = [number, number, number, number, number, number];

const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

function boxUnder(matrix: Matrix, rect: [number, number, number, number]): BBox {
  const out: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
  Util.axialAlignedBoundingBox(rect, matrix, out);
  return out;
}

async function extractRuns(page: PDFPageProxy, viewport: Matrix): Promise<TextRun[]> {
  const content = await page.getTextContent();
  const runs: TextRun[] = [];
  for (const item of content.items) {
    if (!('str' in item)) continue;
    const text = item as TextItem;
    if (text.str.length === 0) continue;
    const [, , c, d, e, f] = text.transform as Matrix;
    // Only horizontal text is analysed; rotated labels inside figures are skipped.
    if (Math.abs(text.transform[1]) > 1e-3 || Math.abs(c) > 1e-3) continue;
    const size = Math.hypot(c, d);
    const point = [e, f];
    Util.applyTransform(point, viewport);
    const [x0, baseline] = point as [number, number];
    runs.push({ str: text.str, x0, x1: x0 + text.width, baseline, size, font: text.fontName });
  }
  return runs;
}

async function extractGraphics(page: PDFPageProxy, viewport: Matrix): Promise<GraphicBox[]> {
  const ops = await page.getOperatorList();
  const boxes: GraphicBox[] = [];
  const stack: Matrix[] = [];
  let ctm: Matrix = IDENTITY;
  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i];
    const args = ops.argsArray[i];
    switch (fn) {
      case OPS.save:
        stack.push(ctm);
        break;
      case OPS.restore:
        ctm = stack.pop() ?? ctm;
        break;
      case OPS.transform:
        ctm = Util.transform(ctm, args) as Matrix;
        break;
      case OPS.paintFormXObjectBegin:
        stack.push(ctm);
        if (Array.isArray(args[0])) ctm = Util.transform(ctm, args[0]) as Matrix;
        break;
      case OPS.paintFormXObjectEnd:
        ctm = stack.pop() ?? ctm;
        break;
      case OPS.constructPath: {
        const minMax = args[2] as number[] | null | undefined;
        if (!minMax || minMax.length < 4) break;
        const rect: [number, number, number, number] = [minMax[0]!, minMax[1]!, minMax[2]!, minMax[3]!];
        boxes.push({ bbox: boxUnder(Util.transform(viewport, ctm) as Matrix, rect), image: false });
        break;
      }
      case OPS.paintImageXObject:
      case OPS.paintInlineImageXObject:
      case OPS.paintImageMaskXObject:
      case OPS.paintImageXObjectRepeat:
        boxes.push({ bbox: boxUnder(Util.transform(viewport, ctm) as Matrix, [0, 0, 1, 1]), image: true });
        break;
    }
  }
  return boxes;
}

export async function extractPage(page: PDFPageProxy): Promise<PageData> {
  const viewport = page.getViewport({ scale: 1 });
  const transform = viewport.transform as Matrix;
  const [runs, graphics] = await Promise.all([extractRuns(page, transform), extractGraphics(page, transform)]);
  return {
    index: page.pageNumber - 1,
    width: viewport.width,
    height: viewport.height,
    runs,
    graphics,
  };
}
