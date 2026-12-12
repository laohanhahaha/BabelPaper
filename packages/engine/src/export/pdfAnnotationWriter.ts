/**
 * ISO 32000-1 standard PDF Annotation write-back exporter.
 *
 * Uses `pdfjs-dist`'s native incremental PDF editor (`annotationStorage` +
 * `saveDocument()`) so original PDF vector graphics, embedded fonts, bookmarks,
 * and cross-reference streams (`/XRef` / `/ObjStm`) remain 100% intact while
 * embedding standard `/Highlight` + `/Popup` + UTF-16BE `/Contents` annotations
 * readable in Zotero, Adobe Acrobat, macOS Preview, Chrome, Edge, and Firefox.
 */

import {
  annotationSpanOn,
  segmentText,
  type Annotation,
  type AnnotationColor,
  type Block,
  type Segment,
  type Span,
} from '@babelpaper/core';
import { assetDirs, loadPdfjs } from '../pdf/source';

const COLOR_RGB: Record<AnnotationColor, [number, number, number]> = {
  yellow: [255, 226, 85],
  green: [122, 224, 148],
  blue: [120, 190, 255],
  pink: [255, 148, 194],
};

export interface AnnotatedPdfExportInput {
  pdfBytes: Uint8Array;
  annotations: readonly Annotation[];
  blocks: Readonly<Record<string, Block>>;
  translations?: Readonly<Record<string, { segments: readonly Segment[] }>>;
  password?: string;
}

/**
 * Computes top-left-origin `[x0, y0, x1, y1]` line rectangles for an annotation
 * anchored to `block` on the source PDF page.
 */
export function resolveSourceHighlightBoxes(
  annotation: Annotation,
  block: Block,
  segments?: readonly Segment[],
): Array<[number, number, number, number]> {
  let span: Span | null = null;
  if (annotation.side === 'source') {
    span = annotation.span;
  } else if (segments && segments.length > 0) {
    span = annotationSpanOn(annotation, 'source', segments).span;
  } else if (annotation.sourceSpan) {
    span = annotation.sourceSpan;
  }

  if (!span || block.lines.length === 0) {
    const [bx0, by0, bx1, by1] = block.bbox;
    return bx1 > bx0 && by1 > by0 ? [[bx0, by0, bx1, by1]] : [];
  }

  const [sStart, sEnd] = span;
  const boxes: Array<[number, number, number, number]> = [];

  for (const line of block.lines) {
    const lineStart = line.offset;
    const lineEnd = line.offset + line.text.length;
    if (lineEnd <= sStart || lineStart >= sEnd) continue;

    const localStart = Math.max(0, sStart - lineStart);
    const localEnd = Math.min(line.text.length, sEnd - lineStart);
    const [lx0, ly0, lx1, ly1] = line.bbox;
    if (lx1 <= lx0 || ly1 <= ly0) continue;

    let x0 = lx0;
    let x1 = lx1;
    if (line.charX && line.charX.length >= line.text.length + 1) {
      x0 = line.charX[localStart] ?? lx0;
      x1 = line.charX[localEnd] ?? lx1;
    } else if (line.text.length > 0) {
      const width = lx1 - lx0;
      x0 = lx0 + (localStart / line.text.length) * width;
      x1 = lx0 + (localEnd / line.text.length) * width;
    }

    if (x1 - x0 < 2) x1 = Math.min(lx1, x0 + 4);
    boxes.push([x0, ly0, x1, ly1]);
  }

  if (boxes.length === 0) {
    const [bx0, by0, bx1, by1] = block.bbox;
    if (bx1 > bx0 && by1 > by0) boxes.push([bx0, by0, bx1, by1]);
  }
  return boxes;
}

function buildPopupComment(
  annotation: Annotation,
  segments?: readonly Segment[],
): string {
  const parts: string[] = [];
  if (annotation.note?.trim()) {
    parts.push(annotation.note.trim());
  }
  if (segments && segments.length > 0) {
    const targetText = segments.map(segmentText).join('').trim();
    const mapped = annotationSpanOn(annotation, 'target', segments);
    const snippet = mapped.span ? targetText.slice(mapped.span[0], mapped.span[1]).trim() : '';
    if (snippet) {
      parts.push(`译文：${snippet}`);
    }
  }
  if (parts.length === 0 && annotation.kind === 'underline') {
    parts.push(`[下划线] ${annotation.quote}`);
  }
  return parts.join('\n');
}

/**
 * Writes BabelPaper highlights, underlines, and notes back into a copy of the
 * original PDF as standard ISO 32000-1 `/Highlight` + `/Popup` annotations.
 */
export async function exportAnnotatedPdfBytes(
  input: AnnotatedPdfExportInput,
): Promise<{ pdfBytes: Uint8Array; writtenCount: number }> {
  if (input.annotations.length === 0) {
    return { pdfBytes: input.pdfBytes.slice(), writtenCount: 0 };
  }

  const pdfjs = await loadPdfjs();
  const doc = await pdfjs.getDocument({
    data: input.pdfBytes.slice(),
    ...(input.password ? { password: input.password } : {}),
    cMapPacked: true,
    verbosity: 0,
    ...assetDirs(),
  }).promise;

  try {
    const pageHeights = new Map<number, { viewX0: number; viewY0: number; height: number; rotation: number }>();
    let editorSeq = 0;

    for (const ann of input.annotations) {
      const block = input.blocks[ann.nodeId];
      if (!block) continue;
      if (block.pageIndex < 0 || block.pageIndex >= doc.numPages) continue;

      let pageGeom = pageHeights.get(block.pageIndex);
      if (!pageGeom) {
        const page = await doc.getPage(block.pageIndex + 1);
        const vp = page.getViewport({ scale: 1 });
        const [vx0 = 0, vy0 = 0] = page.view;
        pageGeom = { viewX0: vx0, viewY0: vy0, height: vp.height, rotation: page.rotate || 0 };
        pageHeights.set(block.pageIndex, pageGeom);
        page.cleanup();
      }

      const segments = input.translations?.[ann.nodeId]?.segments;
      const topBoxes = resolveSourceHighlightBoxes(ann, block, segments);
      if (topBoxes.length === 0) continue;

      const quadPoints: number[] = [];
      const outlines: number[][] = [];
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;

      for (const [tx0, ty0, tx1, ty1] of topBoxes) {
        // Convert top-left AST points to bottom-left raw PDF page coordinates.
        const px0 = pageGeom.viewX0 + tx0;
        const px1 = pageGeom.viewX0 + tx1;
        let pyTop = pageGeom.viewY0 + (pageGeom.height - ty0);
        let pyBot = pageGeom.viewY0 + (pageGeom.height - ty1);

        if (ann.kind === 'underline') {
          // Render underline as a crisp thin bar along the baseline so PDF viewers highlight the exact underline strip.
          pyTop = Math.min(pyTop, pyBot + 2.2);
        }

        minX = Math.min(minX, px0);
        minY = Math.min(minY, pyBot);
        maxX = Math.max(maxX, px1);
        maxY = Math.max(maxY, pyTop);

        // ISO 32000-1 QuadPoints order taken by pdf.js HighlightAnnotation:
        // [xL, yTop, xR, yTop, xL, yBot, xR, yBot]
        quadPoints.push(px0, pyTop, px1, pyTop, px0, pyBot, px1, pyBot);
        outlines.push([px0, pyTop, px1, pyTop, px1, pyBot, px0, pyBot]);
      }

      const comment = buildPopupComment(ann, segments);
      const color = COLOR_RGB[ann.color] ?? COLOR_RGB.yellow;
      const opacity = ann.kind === 'underline' ? 0.85 : 0.38;
      const rect: [number, number, number, number] = [minX, minY, maxX, maxY];

      doc.annotationStorage.setValue(`pdfjs_internal_editor_${editorSeq++}`, {
        annotationType: pdfjs.AnnotationEditorType.HIGHLIGHT,
        color,
        opacity,
        thickness: 12,
        quadPoints,
        outlines,
        pageIndex: block.pageIndex,
        rect,
        rotation: pageGeom.rotation,
        user: 'BabelPaper',
        ...(comment
          ? {
              popup: {
                contents: comment,
                rect: [maxX, Math.max(0, minY - 80), maxX + 180, maxY],
              },
            }
          : {}),
      });
    }

    if (editorSeq === 0) {
      return { pdfBytes: input.pdfBytes.slice(), writtenCount: 0 };
    }

    const saved = await doc.saveDocument();
    return { pdfBytes: new Uint8Array(saved), writtenCount: editorSeq };
  } finally {
    await doc.loadingTask.destroy();
  }
}
