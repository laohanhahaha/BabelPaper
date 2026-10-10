import { describe, expect, it } from 'vitest';
import type { Block, PageInfo } from '@babelpaper/core';
import type { Translation } from '../store/documentStore';
import { fitBlock, layoutFaithfulPage, sizingText, type Measure } from './faithful';
import { mapAnchor, mapY, pageKeypoints, pageOffsets } from './scrollSync';

/** Fake measurer: 1em per character, wraps at width. */
const measure: Measure = (text, style) => {
  const perLine = Math.max(1, Math.floor(style.width / style.fontSize));
  return Math.ceil(text.length / perLine) * style.fontSize * style.lineHeight;
};

function block(id: string, bbox: [number, number, number, number], text: string, extra: Partial<Block> = {}): Block {
  return {
    id,
    kind: 'paragraph',
    pageIndex: 0,
    bbox,
    order: 0,
    sourceText: text,
    lines: [],
    fontSize: 10,
    ...extra,
  };
}

const committed = (text: string): Translation => ({
  state: 'committed',
  segments: [{ index: 0, inlines: [{ type: 'text', text }] }],
});

const page: PageInfo = { index: 0, width: 600, height: 800 };

describe('sizingText', () => {
  it('pads streaming text to the expected length', () => {
    const b = block('a', [0, 0, 100, 100], 'x'.repeat(100));
    const partial: Translation = { state: 'translating', segments: [{ index: 0, inlines: [{ type: 'text', text: '你好' }] }] };
    const expected = Math.ceil(100 * 0.55);
    expect(sizingText(b, partial)).toEqual({ text: '你好' + '中'.repeat(expected - 2), provisional: true });
  });

  it('uses the real text once committed', () => {
    const b = block('a', [0, 0, 100, 100], 'x'.repeat(100));
    expect(sizingText(b, committed('你好'))).toEqual({ text: '你好', provisional: false });
  });
});

describe('fitBlock', () => {
  it('keeps the original size when the text fits', () => {
    // 100pt wide at 10pt = 10 chars/line; 30 chars = 3 lines = 37.5pt
    const fit = fitBlock(block('a', [0, 0, 100, 40], ''), '中'.repeat(30), measure);
    expect(fit.fontSize).toBe(10);
    expect(fit.height).toBe(40);
  });

  it('shrinks the font before overflowing', () => {
    // 44 chars in a 100×46 box: 10pt → 5 lines = 62.5 (too tall); 9pt → 11/line, 4 lines = 45 (fits)
    const fit = fitBlock(block('a', [0, 0, 100, 46], ''), '中'.repeat(44), measure);
    expect(fit.fontSize).toBeCloseTo(9);
    expect(fit.height).toBe(46);
  });

  it('overflows at the minimum scale when shrinking is not enough', () => {
    const fit = fitBlock(block('a', [0, 0, 100, 20], ''), '中'.repeat(200), measure);
    expect(fit.fontSize).toBeCloseTo(8.5);
    expect(fit.height).toBeGreaterThan(20);
  });
});

describe('layoutFaithfulPage', () => {
  it('pushes down blocks below an overflowing block in the same column only', () => {
    const blocks = [
      block('left-top', [50, 100, 290, 120], 'x'),
      block('left-below', [50, 130, 290, 200], 'x'),
      block('right', [310, 130, 550, 200], 'x'),
    ];
    const translations = {
      'left-top': committed('中'.repeat(200)),
      'left-below': committed('中'),
      right: committed('中'),
    };
    const layout = layoutFaithfulPage(page, blocks, translations, measure);
    const top = layout.byId.get('left-top')!;
    const overflow = top.height - top.boxHeight;
    expect(overflow).toBeGreaterThan(0);
    expect(layout.byId.get('left-below')!.y).toBeCloseTo(130 + overflow);
    expect(layout.byId.get('right')!.y).toBe(130);
    expect(layout.height).toBeCloseTo(800 + overflow);
  });

  it('places untranslated blocks as regions at their original box', () => {
    const fig = block('fig', [100, 100, 500, 300], '', { kind: 'figure' });
    const layout = layoutFaithfulPage(page, [fig], {}, measure);
    expect(layout.byId.get('fig')).toMatchObject({ render: 'region', x: 100, y: 100, height: 200 });
  });
});

describe('scroll mapping', () => {
  it('builds monotone keypoints and maps both ways', () => {
    const blocks = [block('a', [0, 100, 100, 200], 'x'), block('b', [0, 300, 100, 400], 'x')];
    const layout = layoutFaithfulPage(page, blocks, { a: committed('中'.repeat(400)), b: committed('中') }, measure);
    const points = pageKeypoints(800, blocks, layout);
    for (let i = 1; i < points.length; i++) {
      expect(points[i]![0]).toBeGreaterThanOrEqual(points[i - 1]![0]);
      expect(points[i]![1]).toBeGreaterThanOrEqual(points[i - 1]![1]);
    }
    const shiftedB = layout.byId.get('b')!.y;
    expect(mapY(points, 300)).toBeCloseTo(shiftedB);
    expect(mapY(points, shiftedB, true)).toBeCloseTo(300);
  });

  it('maps an anchor between panes with different page heights', () => {
    const zoom = 1;
    const source = { heights: [800, 800], offsets: pageOffsets([800, 800], zoom).offsets };
    const target = { heights: [900, 800], offsets: pageOffsets([900, 800], zoom).offsets };
    const identity = [
      [
        [0, 0],
        [800, 900],
      ],
      [
        [0, 0],
        [800, 800],
      ],
    ] as const;
    // Top of page 2 in the source maps to the top of page 2 in the target.
    const mapped = mapAnchor(source.offsets[1]!, source, target, identity as never, zoom, 'sourceToTarget');
    expect(mapped).toBeCloseTo(target.offsets[1]!);
    // Middle of page 1 maps to the middle of the taller target page.
    expect(mapAnchor(source.offsets[0]! + 400, source, target, identity as never, zoom, 'sourceToTarget')).toBeCloseTo(
      target.offsets[0]! + 450,
    );
  });
});
