import { describe, expect, it } from 'vitest';
import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai';
import { segmentsText, type Block, type DocumentSnapshot } from '@babelpaper/core';
import { reviewPage, type VisualReviewDeps } from '../src/layout/visualReview';
import { makeTargetInput } from '../src/layout/targetPlan';
import { planBlock } from '../src/translation/plan';
import { checkSentence } from '../src/translation/validate';
import { fakeTranslation } from '../src/providers/FakeModelDriver';

export function assistant(name: string, args: object): AssistantMessage {
  return { role: 'assistant', api: 'openai-completions', provider: 'fake', model: 'test', timestamp: Date.now(), stopReason: 'toolUse',
    content: [{ type: 'toolCall', id: crypto.randomUUID(), name, arguments: args } as ToolCall],
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
}
function fixture(actions: Array<[string, object]>, overrides: Partial<VisualReviewDeps> = {}) {
  const block: Block = { id: 'n1', pageIndex: 0, order: 0, kind: 'paragraph', bbox: [20, 20, 200, 80], fontSize: 10, lines: [], sourceText: 'Results improve by 2% [1].' };
  const second = { ...block, id: 'n2', pageIndex: 1, order: 1, sourceText: 'The improvement continues.' };
  const plans = new Map([block, second].map((b) => [b.id, planBlock(b, () => null)]));
  const plan = plans.get('n1')!;
  const checked = checkSentence(plan, plan.sentences[0]!, 0, fakeTranslation(plan.sentences[0]!.source));
  if (!checked.ok) throw new Error(checked.problem);
  const snapshot: DocumentSnapshot = { seq: 1, doc: { docId: 'd', title: 't', pageCount: 2, sourceLang: 'en', targetLang: 'zh-CN' },
    pages: [0, 1].map((index) => ({ index, width: 300, height: 400 })), pageBlocks: [[block], [second]], analyzed: true, outline: [], references: [],
    translations: { n1: { state: 'committed', activeRevisionId: 'r1', revisionId: 'r1', segments: [checked.segment] } },
    annotations: [{ id: 'a1', kind: 'note', color: 'yellow', nodeId: 'n1', side: 'target', quote: 'old', note: '优化句子', span: [0, 1], sourceSpan: [0, 25], createdAt: 'now' }],
    glossary: [], targetLayouts: [], pageQualities: [null, null], usage: { inputTokens: 0, outputTokens: 0 } };
  const input = makeTargetInput({ docId: 'd', pageIndex: 0, mode: 'faithful', width: 300, height: 400, blocks: [block], translations: [{ nodeId: 'n1', revisionId: 'r1', text: segmentsText([checked.segment]) }] });
  const rendered: Array<{ snapshot: DocumentSnapshot; pageIndex: number }> = [];
  const errors: string[] = []; let calls = 0;
  const deps: VisualReviewDeps = { input, snapshot, plans, provider: 'fake', model: 'test', signal: new AbortController().signal, progress() {},
    render: async (state, request) => { rendered.push({ snapshot: state, pageIndex: request.pageIndex }); return { data: 'aGVsbG8=', mimeType: 'image/png', width: 300, height: 400, nodes: [], diagnostics: [] }; },
    call: async (request) => {
      for (const m of request.messages ?? []) if (m.role === 'toolResult' && m.isError) errors.push(m.content.filter((c) => c.type === 'text').map((c) => c.text).join(''));
      const [name, args] = actions[calls++] ?? ['finish_review', { summary: 'done', unresolved: [] }];
      return { stopReason: 'stop', assistant: assistant(name, args), inputTokens: 1, outputTokens: 1, cacheReadTokens: 0 };
    }, ...overrides };
  return { deps, rendered, errors, get calls() { return calls; }, plan };
}

describe('bounded visual review', () => {
  it('uses the configured review output and reasoning budget on every tool turn', async () => {
    const f = fixture([['render_candidate', {}], ['finish_review', { summary: 'checked', unresolved: [] }]], {
      limits: { reviewMaxOutputTokens: 64000, reviewReasoningEffort: 'high' },
    });
    const original = f.deps.call;
    const budgets: Array<{ maxOutputTokens: number; reasoningEffort?: string }> = [];
    f.deps.call = request => { budgets.push(request); return original(request); };
    await reviewPage(f.deps);
    expect(budgets).toHaveLength(2);
    expect(budgets.every(b => b.maxOutputTokens === 64000 && b.reasoningEffort === 'high')).toBe(true);
  });
  it('requires viewing the latest candidate in an earlier turn, even for an unchanged page', async () => {
    const f = fixture([['finish_review', { summary: 'too early', unresolved: [] }], ['render_candidate', {}], ['finish_review', { summary: 'checked', unresolved: ['small text uncertain'] }]]);
    const result = await reviewPage(f.deps);
    expect(f.errors.join()).toContain('下一轮');
    expect(result.report.summary).toBe('checked'); expect(result.report.unresolved).toEqual(['small text uncertain']);
    expect(result.report.evidence).toHaveLength(3); expect(result.segments.size).toBe(0);
  });
  it('reads adjacent pages, renders a protected candidate and keeps live state unchanged', async () => {
    const f = fixture([]);
    const target = `改善：${fakeTranslation(f.plan.sentences[0]!.source)}`;
    const actions: Array<[string, object]> = [['get_page_context', { pageIndex: 1 }], ['render_page', { pageIndex: 1, mode: 'source', region: [20, 20, 200, 80], scale: 2 }],
      ['propose_revision', { rules: [{ nodeId: 'n1', lineHeight: 1.5 }], translations: [{ nodeId: 'n1', sentences: [{ sentenceId: 's0', target }] }] }],
      ['render_candidate', {}], ['finish_review', { summary: 'revised', unresolved: [] }]];
    let call = 0; f.deps.call = async () => ({ stopReason: 'stop', assistant: assistant(...actions[call++]!), inputTokens: 1, outputTokens: 1, cacheReadTokens: 0 });
    const before = JSON.stringify(f.deps.snapshot);
    const result = await reviewPage(f.deps);
    expect(result.segments.size).toBe(1); expect(segmentsText(result.segments.get('n1')!)).toContain('2%');
    expect(result.segments.get('n1')![0]!.sourceRange).toEqual(f.plan.sentences[0]!.range);
    expect(f.rendered.some((r) => r.pageIndex === 1)).toBe(true);
    expect(f.rendered.at(-1)!.snapshot.annotations[0]!.reanchored).toBe(true);
    expect(JSON.stringify(f.deps.snapshot)).toBe(before);
  });
  it('rejects dropped protected tokens and unsafe layout rules without changing a candidate', async () => {
    const f = fixture([['propose_revision', { rules: [], translations: [{ nodeId: 'n1', sentences: [{ sentenceId: 's0', target: 'Improved' }] }] }],
      ['propose_revision', { rules: [{ nodeId: 'n1', preferredFontScale: .2 }], translations: [] }], ['render_candidate', {}]]);
    const result = await reviewPage(f.deps);
    expect(f.errors.join()).toContain('dropped'); expect(f.errors.join()).toContain('可读性'); expect(result.segments.size).toBe(0); expect(result.plan.rules).toEqual([]);
  });
  it('rejects out-of-document screenshot requests and stops an endless tool loop', async () => {
    const f = fixture(Array.from({ length: 10 }, () => ['render_page', { pageIndex: 99, mode: 'source' }]), { limits: { reviewMaxTurns: 10 } });
    await expect(reviewPage(f.deps)).rejects.toThrow('轮数');
    expect(f.rendered).toHaveLength(2); expect(f.calls).toBe(10); expect(f.errors.join()).toContain('页码');
  });
  it('allows a slow-model recipe to finish after the old ten-turn limit and passes its request deadline', async () => {
    const actions: Array<[string, object]> = [...Array.from({ length: 12 }, (): [string, object] => ['get_page_context', { pageIndex: 0 }]),
      ['render_candidate', {}], ['finish_review', { summary: 'checked after twelve context rounds', unresolved: [] }]];
    const deadlines: number[] = [];
    const f = fixture(actions, { limits: { requestTimeoutMs: 900000, reviewMaxTurns: 40 } });
    const originalCall = f.deps.call;
    f.deps.call = async request => { deadlines.push(request.timeoutMs!); return originalCall(request); };
    const result = await reviewPage(f.deps);
    expect(f.calls).toBe(14); expect(result.report.summary).toContain('twelve');
    expect(deadlines.every(ms => ms === 900000)).toBe(true);
  });
  it('identifies every invalid block in a rejected multi-block proposal and keeps it atomic', async () => {
    const f = fixture([['propose_revision', { rules: [], translations: ['n1', 'n-extra'].map(nodeId => ({ nodeId, sentences: [{ sentenceId: 's0', target: 'Improved' }] })) }], ['render_candidate', {}]]);
    const first = f.deps.snapshot.pageBlocks[0]![0]!;
    const second = { ...first, id: 'n-extra', order: 1 };
    f.deps.snapshot.pageBlocks[0]!.push(second);
    f.deps.plans.set(second.id, planBlock(second, () => null));
    f.deps.snapshot.translations[second.id] = { ...f.deps.snapshot.translations.n1! };
    f.deps.input = makeTargetInput({ docId: 'd', pageIndex: 0, mode: 'faithful', width: 300, height: 400, blocks: [first, second],
      translations: [first, second].map(b => ({ nodeId: b.id, revisionId: 'r1', text: segmentsText(f.deps.snapshot.translations[b.id]!.segments) })) });
    const result = await reviewPage(f.deps);
    expect(f.errors[0]).toContain('n1/s0'); expect(f.errors[0]).toContain('n-extra/s0');
    expect(f.errors[0]).toContain('protected source:'); expect(result.segments.size).toBe(0);
  });
  it('never finishes after a change whose image the model has not examined', async () => {
    const f = fixture([['render_candidate', {}], ['propose_revision', { rules: [], translations: [] }], ['finish_review', { summary: 'stale', unresolved: [] }],
      ['render_candidate', {}], ['finish_review', { summary: 'fresh', unresolved: [] }]]);
    const result = await reviewPage(f.deps); expect(result.report.summary).toBe('fresh'); expect(f.errors.join()).toContain('最新候选');
  });
  it('returns no candidate when cancellation arrives while a screenshot is running', async () => {
    const controller = new AbortController();
    const f = fixture([], { signal: controller.signal, render: async () => { controller.abort(); return { data: 'x', mimeType: 'image/png', width: 1, height: 1, nodes: [], diagnostics: [] }; } });
    await expect(reviewPage(f.deps)).rejects.toThrow('取消'); expect(f.calls).toBe(0);
  });

  it('converts screenshot pixel crops through the chosen evidence coordinate map', async () => {
    const requests: any[] = [];
    const f = fixture([['render_page', { pageIndex: 0, mode: 'source', regionEvidenceId: 'e1', region: [70, 100, 130, 160], scale: 2 }], ['render_candidate', {}]],
      { render: async (_state, request) => { requests.push(request); return { data: 'aGVsbG8=', mimeType: 'image/png', width: 600, height: 900, nodes: [], diagnostics: [],
        coordinates: { pageOriginInImage: [30, 60], pixelsPerPageUnit: [2, 2], pageSize: [300, 400] } }; } });
    await reviewPage(f.deps);
    expect(requests[2].region).toEqual([20, 20, 50, 50]); expect(requests[2].scale).toBe(2);
  });
});
