import { describe, expect, it } from 'vitest';
import { diagnoseLayout } from './layoutDiagnostics';
import { readingOrderFor, readingGroupsFor } from './targetLayout';
import type { Block, BBox } from './ast';
const block = (id: string, bbox: BBox, kind: Block['kind'] = 'paragraph', captionOf?: string): Block => ({ id, kind, bbox, captionOf,
  pageIndex: 0, order: 0, sourceText: id, lines: [], fontSize: 10 });

describe('reading order and measured diagnostics', () => {
  it('keeps chained rows together without joining text or dropping unbound rows', () => {
    const blocks = [{ id: 'heading' }, { id: 'paragraph' }, { id: 'figure' }, { id: 'caption' }];
    expect(readingGroupsFor(blocks, { rules: [{ nodeId: 'heading', keepWithNext: 'paragraph' }, { nodeId: 'figure', keepWithNext: 'caption' }] })).toEqual([blocks.slice(0, 2), blocks.slice(2)]);
    expect(readingGroupsFor(blocks, { rules: [{ nodeId: 'heading', keepWithNext: 'figure' }] })).toEqual(blocks.map(block => [block]));
  });
  it('preserves every block and identity when applying a valid order, and falls back for stale orders', () => {
    const blocks = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    expect(readingOrderFor(blocks, { readingOrder: ['c', 'a', 'b'] })).toEqual([blocks[2], blocks[0], blocks[1]]);
    for (const readingOrder of [['a'], ['a', 'a', 'b'], ['a', 'b', 'unknown']]) expect(readingOrderFor(blocks, { readingOrder })).toBe(blocks);
    expect(readingOrderFor(blocks)).toBe(blocks);
  });
  it('reports introduced overlap and outside-page geometry without counting adjacent boxes as overlapping', () => {
    const blocks = [block('a', [0, 0, 50, 20]), block('b', [0, 30, 50, 50]), block('c', [0, 60, 50, 80])];
    const result = diagnoseLayout([{ nodeId: 'a', rect: [0, 0, 50, 40] }, { nodeId: 'b', rect: [0, 30, 50, 50] },
      { nodeId: 'c', rect: [0, 50, 50, 120] }], blocks, 100, 100, 'faithful');
    expect(result).toMatchObject([{ code: 'overlap', nodeIds: ['a', 'b'], measurements: { width: 50, height: 10 } }, { code: 'outside-page', nodeIds: ['c'] }]);
  });
  it('does not diagnose intentional source figure nesting as a new faithful overlap', () => {
    const blocks = [block('figure', [0, 0, 100, 100], 'figure'), block('label', [10, 10, 30, 20])];
    expect(diagnoseLayout(blocks.map(b => ({ nodeId: b.id, rect: b.bbox })), blocks, 100, 100, 'faithful')).toEqual([]);
  });
  it('reports a separated caption and clears that finding after the real row order changes', () => {
    const blocks = [block('figure', [0, 0, 100, 40], 'figure'), block('body', [0, 45, 100, 60]), block('caption', [0, 65, 100, 80], 'caption', 'figure')];
    expect(diagnoseLayout(blocks.map(b => ({ nodeId: b.id, rect: b.bbox })), blocks, 100, 100, 'reading')).toMatchObject([{ code: 'detached-caption', nodeIds: ['caption', 'figure'] }]);
    expect(diagnoseLayout([{ nodeId: 'figure', rect: [0, 0, 100, 40] }, { nodeId: 'caption', rect: [0, 40, 100, 60] },
      { nodeId: 'body', rect: [0, 60, 100, 80] }], blocks, 100, 100, 'reading')).toEqual([]);
  });
});
