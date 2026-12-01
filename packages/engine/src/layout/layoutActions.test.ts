import { describe, expect, it } from 'vitest';
import type { Block } from '@babelpaper/core';
import { applyLayoutActions } from './layoutActions';
import { makeTargetInput, validateTargetPlan } from './targetPlan';
function fixture() {
  const blocks: Block[] = ['heading', 'figure', 'paragraph', 'caption'].map((kind, i) => ({ id: `block-${i}`, kind: kind as Block['kind'],
    pageIndex: 0, order: i, bbox: [20, 20 + i * 40, 200, 50 + i * 40], sourceText: `text-${i}`, lines: [], fontSize: 10 }));
  const inputs = new Map((['faithful', 'reading'] as const).map(mode => [`0:${mode}`, makeTargetInput({ docId: 'd', pageIndex: 0, mode, width: 300, height: 400, blocks, translations: [] })]));
  const plans = new Map([...inputs].map(([key, input]) => [key, validateTargetPlan('{"rules":[{"nodeId":"block-2","gapBefore":4}]}', input, 'fake', 'fake')]));
  const compile = (actions: unknown, scope: Set<string> | null = null) => applyLayoutActions(actions, inputs, plans, new Map(blocks.map(block => [block.id, block])), scope, 'fake', 'fake');
  return { blocks, inputs, plans, compile };
}
describe('agent layout actions', () => {
  it('moves and binds a caption in reading view while preserving unrelated rules and source data', () => {
    const f = fixture(); const before = JSON.stringify([...f.plans]); const original = JSON.stringify(f.blocks);
    const result = f.compile([{ action: 'move_after', pageIndex: 0, mode: 'reading', nodeId: 'block-3', anchorId: 'block-1' },
      { action: 'keep_with_next', pageIndex: 0, mode: 'reading', nodeId: 'block-1', anchorId: 'block-3' }]);
    expect(result[0]).toMatchObject({ readingOrder: ['block-0', 'block-1', 'block-3', 'block-2'], rules: [{ nodeId: 'block-2', gapBefore: 4 }, { nodeId: 'block-1', keepWithNext: 'block-3' }] });
    expect(JSON.stringify([...f.plans])).toBe(before); expect(JSON.stringify(f.blocks)).toBe(original);
  });
  it('rejects the whole batch if a later action violates legibility or edits protected graphics', () => {
    const f = fixture(); const before = JSON.stringify([...f.plans]);
    for (const nodeId of ['block-0', 'block-1']) expect(() => f.compile([
      { action: 'set_spacing', pageIndex: 0, mode: 'reading', nodeId: 'block-3', gapBefore: 8 },
      { action: 'set_typography', pageIndex: 0, mode: 'reading', nodeId, preferredFontScale: .4 },
    ])).toThrow();
    expect(JSON.stringify([...f.plans])).toBe(before);
  });
  it('enforces same-page anchors, edit scope and reading-only moves', () => {
    const f = fixture(); const move = { action: 'move_before', pageIndex: 0, mode: 'reading', nodeId: 'block-3', anchorId: 'block-1' };
    expect(() => f.compile([move], new Set(['block-0']))).toThrow('范围');
    expect(() => f.compile([{ ...move, mode: 'faithful' }])).toThrow('阅读模式');
    expect(() => f.compile([{ ...move, anchorId: 'other-page' }])).toThrow('同页');
    expect(f.compile([move], new Set(['block-3']))[0]!.readingOrder).toEqual(['block-0', 'block-3', 'block-1', 'block-2']);
  });
  it('rejects incomplete, duplicate or foreign-node permutations and validates bindings in target order', () => {
    const f = fixture(); const input = f.inputs.get('0:reading')!;
    for (const readingOrder of [['block-0'], ['block-0', 'block-1', 'block-1', 'block-3'], ['block-0', 'block-1', 'block-2', 'foreign']]) {
      expect(() => validateTargetPlan(JSON.stringify({ rules: [], readingOrder }), input, 'fake', 'fake')).toThrow();
    }
    expect(() => validateTargetPlan(JSON.stringify({ rules: [], readingOrder: f.blocks.map(b => b.id) }), f.inputs.get('0:faithful')!, 'fake', 'fake')).toThrow();
    expect(validateTargetPlan(JSON.stringify({ readingOrder: ['block-0', 'block-1', 'block-3', 'block-2'], rules: [{ nodeId: 'block-1', keepWithNext: 'block-3' }] }), input, 'fake', 'fake').rules).toHaveLength(1);
  });
});
