import { describe, expect, it } from 'vitest';
import type { Block } from '@babelpaper/core';
import { makeTargetInput, targetPrompt, validateTargetPlan } from './targetPlan';
import { assessSourcePage, validateSourceRepair } from './sourceQuality';

const blocks: Block[] = [
  { id: 'h', kind: 'heading', pageIndex: 0, bbox: [30, 50, 300, 70], order: 0, sourceText: 'Introduction', lines: [], fontSize: 12 },
  { id: 'p', kind: 'paragraph', pageIndex: 0, bbox: [30, 80, 300, 180], order: 1, sourceText: 'Native text.', lines: [], fontSize: 10 },
  { id: 'f', kind: 'figure', pageIndex: 0, bbox: [30, 200, 300, 400], order: 2, sourceText: '', lines: [], fontSize: 10 },
];
const input = makeTargetInput({ docId: 'd', pageIndex: 0, mode: 'faithful', width: 600, height: 800, blocks,
  translations: [{ nodeId: 'h', revisionId: 'r1', text: '引言' }, { nodeId: 'p', revisionId: 'r2', text: '原生文本。' }] });

describe('layout validation', () => {
  it('uses compact layout metrics and resolves aliases to stable IDs before validating adjacency', () => {
    const prompt = JSON.parse(targetPrompt(input));
    expect(prompt.blocks[1]).toMatchObject({ nodeId: 'n1', sourceChars: blocks[1]!.sourceText.length, targetChars: 5 });
    expect(prompt.blocks[1].source).toBeUndefined(); expect(prompt.blocks[1].target).toBeUndefined();
    const plan = validateTargetPlan('{"rules":[{"nodeId":"n0","keepWithNext":"n1"}]}', input, 'fake', 'fake');
    expect(plan.rules[0]).toEqual({ nodeId: 'h', keepWithNext: 'p' });
    expect(() => validateTargetPlan('{"rules":[{"nodeId":"n1","keepWithNext":"n0"}]}', input, 'fake', 'fake')).toThrow();
    expect(() => validateTargetPlan('{"rules":[{"nodeId":"n99"}]}', input, 'fake', 'fake')).toThrow();
  });
  it('rejects geometry injection, unreadable scales and cyclic/backwards grouping', () => {
    for (const rule of [
      { nodeId: 'p', preferredFontScale: .5 }, { nodeId: 'p', minFontScale: 1.1 },
      { nodeId: 'p', lineHeight: 0 }, { nodeId: 'p', gapBefore: -1 },
      { nodeId: 'p', x: 300 }, { nodeId: 'f', preferredFontScale: 1 },
      { nodeId: 'p', keepWithNext: 'h' }, { nodeId: 'p', overflow: 'hide' },
    ]) expect(() => validateTargetPlan(JSON.stringify({ rules: [rule] }), input, 'fake', 'fake')).toThrow();
    expect(validateTargetPlan(JSON.stringify({ rules: [{ nodeId: 'h', keepWithNext: 'p' }] }), input, 'fake', 'fake').rules).toHaveLength(1);
  });
  it('rejects source transcription and loss of protected regions', () => {
    const raw = { readingOrder: ['h', 'p', 'f'], kinds: [], captionLinks: [] };
    expect(validateSourceRepair(JSON.stringify(raw), blocks).map((b) => b.sourceText)).toEqual(blocks.map((b) => b.sourceText));
    expect(() => validateSourceRepair(JSON.stringify({ ...raw, readingOrder: ['h', 'p', 'p'] }), blocks)).toThrow();
    expect(() => validateSourceRepair(JSON.stringify({ ...raw, kinds: [{ nodeId: 'f', kind: 'paragraph' }] }), blocks)).toThrow();
    expect(() => validateSourceRepair(JSON.stringify({ ...raw, text: 'invented' }), blocks)).toThrow();
  });
  it('marks pages without native text unsupported instead of invoking transcription', () => {
    expect(assessSourcePage({ index: 0, width: 600, height: 800 }, [blocks[2]!]).state).toBe('unsupported');
    expect(assessSourcePage({ index: 0, width: 600, height: 800 }, blocks).state).toBe('heuristic');
  });
});
