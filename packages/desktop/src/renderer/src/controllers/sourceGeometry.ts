/** Geometry of source text on the original page, from per-line character positions. */

import type { BBox, Block, Segment, SourceLine, Span } from '@babelpaper/core';

function lineCharX(line: SourceLine): number[] {
  if (line.charX && line.charX.length === line.text.length + 1) return line.charX;
  const [x0, , x1] = line.bbox;
  const n = Math.max(line.text.length, 1);
  return Array.from({ length: line.text.length + 1 }, (_, i) => x0 + ((x1 - x0) * i) / n);
}

/** Character offset in `block.sourceText` nearest to page point (x, y), or null for visual blocks. */
export function sourceOffsetAt(block: Block, x: number, y: number): number | null {
  if (block.lines.length === 0) return null;
  let line = block.lines[0]!;
  let best = Infinity;
  for (const candidate of block.lines) {
    const [, top, , bottom] = candidate.bbox;
    const distance = y < top ? top - y : y > bottom ? y - bottom : 0;
    if (distance < best) {
      best = distance;
      line = candidate;
    }
  }
  const xs = lineCharX(line);
  let index = 0;
  while (index < line.text.length && x > (xs[index]! + xs[index + 1]!) / 2) index++;
  return line.offset + index;
}

/** Rectangles (page points) covering `span` of the block's source text, one per line. */
export function sourceSpanRects(block: Block, span: Span | null): BBox[] {
  if (span === null) return [block.bbox];
  const [start, end] = span;
  const rects: BBox[] = [];
  for (const line of block.lines) {
    const lineStart = line.offset;
    const lineEnd = line.offset + line.text.length;
    if (end <= lineStart || start >= lineEnd) continue;
    const xs = lineCharX(line);
    const a = Math.max(start, lineStart) - lineStart;
    const b = Math.min(end, lineEnd) - lineStart;
    rects.push([xs[a]!, line.bbox[1], xs[b]!, line.bbox[3]]);
  }
  return rects;
}

/** Index of the translation segment whose source range contains `offset`, or -1. */
export function segmentAtSourceOffset(segments: readonly Segment[], offset: number): number {
  return segments.findIndex((s) => s.sourceRange && offset >= s.sourceRange[0] && offset < s.sourceRange[1]);
}

/** Smallest block whose box contains (x, y), with a little tolerance. */
export function blockAt<T extends Block>(blocks: readonly T[], x: number, y: number, pad = 2): T | null {
  let found: T | null = null;
  let area = Infinity;
  for (const block of blocks) {
    const [x0, y0, x1, y1] = block.bbox;
    if (x < x0 - pad || x > x1 + pad || y < y0 - pad || y > y1 + pad) continue;
    const a = (x1 - x0) * (y1 - y0);
    if (a < area) {
      area = a;
      found = block;
    }
  }
  return found;
}
