import { describe, expect, it } from 'vitest';
import type { Block } from '@babelpaper/core';
import { segmentsText } from '@babelpaper/core';
import { mockTranslate, splitSentences } from './fakeTranslate';

function block(sourceText: string, extra: Partial<Block> = {}): Block {
  return {
    id: 'p0-b0',
    kind: 'paragraph',
    pageIndex: 0,
    bbox: [0, 0, 100, 100],
    order: 0,
    sourceText,
    lines: [],
    fontSize: 10,
    ...extra,
  };
}

describe('splitSentences', () => {
  it('splits on sentence ends but not on abbreviations', () => {
    const text = 'As shown in Fig. 3, it works. We use e.g. ResNet. Done!';
    const spans = splitSentences(text).map(([s, e]) => text.slice(s, e));
    expect(spans).toEqual(['As shown in Fig. 3, it works.', 'We use e.g. ResNet.', 'Done!']);
  });

  it('covers the text without overlap', () => {
    const text = 'One. Two. Three.';
    const spans = splitSentences(text);
    for (let i = 1; i < spans.length; i++) expect(spans[i]![0]).toBeGreaterThan(spans[i - 1]![1]);
    expect(spans[spans.length - 1]![1]).toBe(text.length);
  });
});

describe('mockTranslate', () => {
  it('keeps citations as structured inlines', () => {
    const segments = mockTranslate(block('Deep networks [22, 21] work well. They are deep [3-5].'), () => null);
    const citations = segments.flatMap((s) => s.inlines).filter((i) => i.type === 'citation');
    expect(citations.map((c) => c.type === 'citation' && c.keys)).toEqual([
      ['22', '21'],
      ['3', '4', '5'],
    ]);
  });

  it('links figure references', () => {
    const segments = mockTranslate(block('See Fig. 2 for details.'), (label) => (label === 'Figure 2' ? 'fig2' : null));
    const ref = segments[0]!.inlines.find((i) => i.type === 'figureRef');
    expect(ref).toEqual({ type: 'figureRef', target: 'fig2', display: '图 2' });
  });

  it('is deterministic', () => {
    const b = block('A sentence about residual learning. Another one.');
    expect(segmentsText(mockTranslate(b, () => null))).toBe(segmentsText(mockTranslate(b, () => null)));
  });

  it('translates known headings and keeps numbering', () => {
    const segments = mockTranslate(block('1. Introduction', { kind: 'heading' }), () => null);
    expect(segmentsText(segments)).toBe('1. 引言');
  });

  it('turns a caption prefix into a figure reference', () => {
    const segments = mockTranslate(
      block('Figure 2. Residual learning: a building block.', { kind: 'caption', label: 'Figure 2', captionOf: 'f' }),
      () => null,
    );
    expect(segments[0]!.inlines[0]).toEqual({ type: 'figureRef', target: 'f', display: '图 2' });
  });
});
