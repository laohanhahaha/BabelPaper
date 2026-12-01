/**
 * Annotations are stored once, anchored to a block and a character span on
 * the side where they were created. The other side is derived through
 * segment alignment.
 */

import type { NodeId, Segment, Span } from './ast';
import { segmentText } from './ast';

export type Side = 'source' | 'target';

export type AnnotationKind = 'highlight' | 'underline' | 'note';

export type AnnotationColor = 'yellow' | 'green' | 'blue' | 'pink';

export interface Annotation {
  id: string;
  kind: AnnotationKind;
  color: AnnotationColor;
  side: Side;
  nodeId: NodeId;
  /** Character span on `side`; null anchors the whole block. */
  span: Span | null;
  note?: string;
  /** Text covered at creation time, for lists and exports. */
  quote: string;
  createdAt: string;
  /** Stable source-sentence anchor for annotations created on a translation. */
  sourceSpan?: Span | null;
  /** Translation at creation/reanchoring, never a screen coordinate. */
  revisionId?: string;
  reanchored?: boolean;
}

/** How precisely a span could be carried over to the other side. */
export type MappingPrecision = 'exact' | 'sentence' | 'block';

export interface MappedSpan {
  span: Span | null;
  precision: MappingPrecision;
}

/** Target-text range of each segment, in order. */
export function segmentTargetRanges(segments: readonly Segment[]): Span[] {
  const ranges: Span[] = [];
  let offset = 0;
  for (const segment of segments) {
    const length = segmentText(segment).length;
    ranges.push([offset, offset + length]);
    offset += length;
  }
  return ranges;
}

function overlaps(a: Span, b: Span): boolean {
  return a[0] < b[1] && b[0] < a[1];
}

function union(spans: readonly Span[]): Span | null {
  if (spans.length === 0) return null;
  let start = Infinity;
  let end = -Infinity;
  for (const [s, e] of spans) {
    start = Math.min(start, s);
    end = Math.max(end, e);
  }
  return [start, end];
}

/**
 * Carries a span from one side of a block to the other. Without word
 * alignment the best available precision is the covering sentences.
 */
export function mapSpan(
  span: Span | null,
  from: Side,
  segments: readonly Segment[],
): MappedSpan {
  if (span === null) return { span: null, precision: 'block' };
  const targetRanges = segmentTargetRanges(segments);
  const hits: Span[] = [];
  segments.forEach((segment, i) => {
    const source = segment.sourceRange;
    const target = targetRanges[i];
    if (!source || !target) return;
    const [mine, theirs] = from === 'source' ? [source, target] : [target, source];
    if (overlaps(mine, span)) hits.push(theirs);
  });
  const mapped = union(hits);
  return mapped ? { span: mapped, precision: 'sentence' } : { span: null, precision: 'block' };
}

/** Span of an annotation as displayed on `side`. */
export function annotationSpanOn(
  annotation: Annotation,
  side: Side,
  segments: readonly Segment[],
): MappedSpan {
  if (annotation.side === side) {
    return { span: annotation.span, precision: annotation.span ? (annotation.reanchored ? 'sentence' : 'exact') : 'block' };
  }
  if (side === 'source' && annotation.sourceSpan !== undefined) {
    return { span: annotation.sourceSpan, precision: annotation.sourceSpan ? 'sentence' : 'block' };
  }
  return mapSpan(annotation.span, annotation.side, segments);
}

/** Index of the segment containing a target offset, or -1. */
export function segmentAtTargetOffset(segments: readonly Segment[], offset: number): number {
  const ranges = segmentTargetRanges(segments);
  return ranges.findIndex(([s, e]) => offset >= s && offset < e);
}
