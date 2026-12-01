import { describe, expect, it } from 'vitest';
import type { Block } from '@babelpaper/core';
import { segmentText } from '@babelpaper/core';
import { SegmentStreamDecoder } from './decoder';
import { planBlock } from './plan';
import { restoreInlines } from './protect';
import { checkSentence } from './validate';

function block(sourceText: string, extra: Partial<Block> = {}): Block {
  return { id: 'b', kind: 'paragraph', pageIndex: 0, bbox: [0, 0, 1, 1], order: 0, sourceText, lines: [], fontSize: 10, ...extra };
}

describe('planBlock', () => {
  it('rejects numeric omissions in an unfinished sentence at a page boundary', () => {
    const plan = planBlock(block('Our ensemble has 3.57% top-5 error on the'), () => null);
    expect(checkSentence(plan, plan.sentences[0]!, 0, '我们的集成模型在').ok).toBe(false);
    expect(plan.sentences[0]!.source).toContain('⟦N1⟧');
    const checked = checkSentence(plan, plan.sentences[0]!, 0, '我们的集成模型的top⟦N2⟧错误率为⟦N1⟧，在');
    expect(checked.ok).toBe(true);
    if (checked.ok) expect(segmentText(checked.segment)).toContain('3.57%');
  });
  it('protects model numbers and scientific quantities without changing reference tokens', () => {
    const plan = planBlock(block('VGG-19 uses 3.6 billion FLOPs at 1e-3 [19] (Fig. 3).'), () => null);
    expect(plan.objects['⟦C1⟧']).toMatchObject({ type: 'citation', keys: ['19'] });
    expect(plan.objects['⟦F1⟧']).toMatchObject({ type: 'figureRef', display: '图 3' });
    expect(plan.objects['⟦N1⟧']).toEqual({ type: 'text', text: '-19' });
    expect(plan.objects['⟦N2⟧']).toEqual({ type: 'text', text: '3.6' });
    expect(plan.objects['⟦N3⟧']).toEqual({ type: 'text', text: '1e-3' });
  });
  it('protects longest terminology at word boundaries without covering references', () => {
    const plan = planBlock(block('Deep neural networks work [1]. Deep networks differ from networksABC.'), () => null, [
      { id: 'g1', source: 'networks', target: '网络' }, { id: 'g2', source: 'deep neural networks', target: '深度神经网络' },
      { id: 'g3', source: '[1]', target: '错误引用' },
    ]);
    expect(plan.sentences[0]!.source).toBe('⟦T1⟧ work ⟦C1⟧.');
    expect(plan.sentences[1]!.source).toBe('Deep ⟦T2⟧ differ from networksABC.');
    expect(plan.objects['⟦T1⟧']).toEqual({ type: 'term', source: 'Deep neural networks', text: '深度神经网络' });
    expect(checkSentence(plan, plan.sentences[0]!, 0, '⟦T1⟧有效⟦C1⟧。').ok).toBe(true);
    expect(checkSentence(plan, plan.sentences[0]!, 0, '网络有效⟦C1⟧。').ok).toBe(false);
  });
  it('protects citations and figure references with tokens', () => {
    const plan = planBlock(block('Deep nets [22, 21] work (see Fig. 2). They are deep [3-5].'), (l) => (l === 'Figure 2' ? 'fig2' : null));
    expect(plan.sentences.map((s) => s.source)).toEqual(['Deep nets ⟦C1⟧ work (see ⟦F1⟧).', 'They are deep ⟦C2⟧.']);
    expect(plan.objects['⟦C1⟧']).toEqual({ type: 'citation', keys: ['22', '21'], display: '[22, 21]' });
    expect(plan.objects['⟦C2⟧']).toEqual({ type: 'citation', keys: ['3', '4', '5'], display: '[3-5]' });
    expect(plan.objects['⟦F1⟧']).toEqual({ type: 'figureRef', target: 'fig2', display: '图 2' });
  });

  it("links a caption's own label to its figure and folds it into the first sentence", () => {
    const plan = planBlock(block('Figure 2. Residual learning. A block.', { kind: 'caption', captionOf: 'v1' }), () => null);
    expect(plan.sentences.map((s) => s.source)).toEqual(['⟦F1⟧. Residual learning.', 'A block.']);
    expect(plan.objects['⟦F1⟧']).toMatchObject({ target: 'v1' });
  });

  it('keeps headings whole', () => {
    const plan = planBlock(block('3.1. Residual Learning. Overview', { kind: 'heading' }), () => null);
    expect(plan.sentences).toHaveLength(1);
  });
});

describe('checkSentence', () => {
  const plan = planBlock(block('Nets [1] work. Fine.'), () => null);
  const first = plan.sentences[0]!;

  it('rebuilds structured inlines from engine records', () => {
    const check = checkSentence(plan, first, 0, '网络 ⟦C1⟧ 有效。');
    expect(check.ok).toBe(true);
    if (check.ok) {
      expect(check.segment.inlines).toEqual([
        { type: 'text', text: '网络 ' },
        { type: 'citation', keys: ['1'], display: '[1]' },
        { type: 'text', text: ' 有效。' },
      ]);
      expect(check.segment.sentenceId).toBe('s0');
      expect(segmentText(check.segment)).toBe('网络 [1] 有效。');
    }
  });

  it('rejects dropped, duplicated and invented tokens', () => {
    expect(checkSentence(plan, first, 0, '网络有效。').ok).toBe(false);
    expect(checkSentence(plan, first, 0, '⟦C1⟧ 网络 ⟦C1⟧').ok).toBe(false);
    expect(checkSentence(plan, first, 0, '⟦C1⟧ ⟦C9⟧').ok).toBe(false);
    expect(checkSentence(plan, first, 0, '   ').ok).toBe(false);
  });

  it('treats unknown tokens in output as text when restoring', () => {
    expect(restoreInlines('a ⟦X1⟧', {})).toEqual([{ type: 'text', text: 'a ⟦X1⟧' }]);
  });

  it('deduplicates redundant 图/表 prefixes before figureRef tokens while keeping compound nouns', () => {
    const figObj = { '⟦F1⟧': { type: 'figureRef' as const, target: 'p0-b1', display: '图 1' } };
    const tabObj = { '⟦F1⟧': { type: 'figureRef' as const, target: 'p0-b2', display: '表 2' } };
    expect(restoreInlines('如图 ⟦F1⟧所示', figObj)).toEqual([
      { type: 'text', text: '如' },
      { type: 'figureRef', target: 'p0-b1', display: '图 1' },
      { type: 'text', text: '所示' },
    ]);
    expect(restoreInlines('如表 ⟦F1⟧所示', tabObj)).toEqual([
      { type: 'text', text: '如' },
      { type: 'figureRef', target: 'p0-b2', display: '表 2' },
      { type: 'text', text: '所示' },
    ]);
    expect(restoreInlines('流程图 ⟦F1⟧展示了结构', figObj)).toEqual([
      { type: 'text', text: '流程图 ' },
      { type: 'figureRef', target: 'p0-b1', display: '图 1' },
      { type: 'text', text: '展示了结构' },
    ]);
  });

  it('rejects sentences with duplicated figure numbers after token restoration', () => {
    const block = {
      id: 'p0-b0',
      kind: 'paragraph' as const,
      pageIndex: 0,
      bbox: [0, 0, 200, 30] as [number, number, number, number],
      order: 0,
      sourceText: 'As shown in Figure 1, the method works.',
      lines: [],
      fontSize: 10,
    };
    const plan = planBlock(block, (label) => (label === 'Figure 1' ? 'p0-b1' : null));
    const s = plan.sentences[0]!;
    expect(checkSentence(plan, s, 0, '如图 1 ⟦F1⟧ 所示，该方法有效。').ok).toBe(false);
    expect(checkSentence(plan, s, 0, '如图 ⟦F1⟧所示，该方法有效。').ok).toBe(true);
  });
});

describe('SegmentStreamDecoder', () => {
  it('emits records only for complete lines, across arbitrary chunking', () => {
    const output = '{"kind":"segment","sentenceId":"s0","target":"你好"}\n{"kind":"segment","sentenceId":"s1","target":"世界"}\n';
    for (let size = 1; size <= 9; size++) {
      const decoder = new SegmentStreamDecoder();
      const ids: string[] = [];
      for (let i = 0; i < output.length; i += size) ids.push(...decoder.push(output.slice(i, i + size)).records.map((r) => r.sentenceId));
      ids.push(...decoder.end().records.map((r) => r.sentenceId));
      expect(ids).toEqual(['s0', 's1']);
    }
  });

  it('flushes a last line without newline and reports garbage', () => {
    const decoder = new SegmentStreamDecoder();
    const a = decoder.push('```json\nnot json\n{"sentenceId":"s0","target":"x"}');
    expect(a.records).toEqual([]);
    expect(a.errors).toHaveLength(1);
    expect(decoder.end().records).toEqual([{ sentenceId: 's0', target: 'x' }]);
  });

  it('drops over-long lines without buffering them', () => {
    const decoder = new SegmentStreamDecoder(20);
    const result = decoder.push('x'.repeat(50));
    expect(result.errors).toHaveLength(1);
    expect(decoder.push('yyy\n{"sentenceId":"s1","target":"ok"}\n').records).toEqual([{ sentenceId: 's1', target: 'ok' }]);
  });
});
