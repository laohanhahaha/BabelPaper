import { describe, expect, it } from 'vitest';
import type { Annotation } from './annotation';
import { annotationSpanOn, mapSpan, segmentAtTargetOffset, segmentTargetRanges } from './annotation';
import type { Segment } from './ast';

// Source: "First one. Second [3] here."  (0..10 and 11..27)
const segments: Segment[] = [
  { index: 0, inlines: [{ type: 'text', text: '第一句。' }], sourceRange: [0, 10] },
  {
    index: 1,
    inlines: [
      { type: 'text', text: '第二' },
      { type: 'citation', keys: ['3'], display: '[3]' },
      { type: 'text', text: '句。' },
    ],
    sourceRange: [11, 27],
  },
];

describe('segmentTargetRanges', () => {
  it('accumulates rendered lengths including inline nodes', () => {
    expect(segmentTargetRanges(segments)).toEqual([
      [0, 4],
      [4, 11],
    ]);
  });
});

describe('mapSpan', () => {
  it('maps a source span to the covering target sentence', () => {
    expect(mapSpan([12, 15], 'source', segments)).toEqual({ span: [4, 11], precision: 'sentence' });
  });

  it('maps a target span spanning two sentences to their union', () => {
    expect(mapSpan([2, 6], 'target', segments)).toEqual({ span: [0, 27], precision: 'sentence' });
  });

  it('falls back to block precision without alignment data', () => {
    const bare: Segment[] = [{ index: 0, inlines: [{ type: 'text', text: '无' }] }];
    expect(mapSpan([0, 1], 'source', bare)).toEqual({ span: null, precision: 'block' });
  });

  it('treats a span between sentences as unmapped', () => {
    expect(mapSpan([10, 11], 'source', segments)).toEqual({ span: null, precision: 'block' });
  });
});

describe('annotationSpanOn', () => {
  const annotation: Annotation = {
    id: 'a',
    kind: 'highlight',
    color: 'yellow',
    side: 'source',
    nodeId: 'b',
    span: [0, 5],
    quote: 'First',
    createdAt: '',
  };

  it('is exact on the side it was created', () => {
    expect(annotationSpanOn(annotation, 'source', segments)).toEqual({ span: [0, 5], precision: 'exact' });
  });

  it('is derived on the other side', () => {
    expect(annotationSpanOn(annotation, 'target', segments)).toEqual({ span: [0, 4], precision: 'sentence' });
  });
});

describe('segmentAtTargetOffset', () => {
  it('finds the segment containing an offset', () => {
    expect(segmentAtTargetOffset(segments, 0)).toBe(0);
    expect(segmentAtTargetOffset(segments, 5)).toBe(1);
    expect(segmentAtTargetOffset(segments, 11)).toBe(-1);
  });
});
