import { describe, expect, it } from 'vitest';
import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai';
import { segmentsText, type Block, type DocumentSnapshot } from '@babelpaper/core';
import { reviewBatch, type BatchReviewDeps } from '../src/layout/reviewBatch';
import { makeTargetInput } from '../src/layout/targetPlan';
import { planBlock } from '../src/translation/plan';
import { checkSentence } from '../src/translation/validate';
import { fakeTranslation } from '../src/providers/FakeModelDriver';

type Action = [string, object];
function response(actions: Action[]): AssistantMessage {
  return { role: 'assistant', api: 'openai-completions', provider: 'fake', model: 'test', timestamp: Date.now(), stopReason: 'toolUse',
    content: actions.map(([name, args], index) => ({ type: 'toolCall', id: `t${index}-${crypto.randomUUID()}`, name, arguments: args as ToolCall['arguments'] })),
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
}
const finish: Action = ['finish_review', { summary: 'checked together', unresolved: [] }];
function fixture(actions: Action[][]) {
  const blocks: Block[] = [0, 1].map(pageIndex => ({ id: `n${pageIndex}`, pageIndex, order: pageIndex, kind: 'paragraph', bbox: [20, 20, 200, 80],
    fontSize: 10, lines: [], sourceText: pageIndex === 0 ? 'We propose a method. Results improve by 2% [1]. It works.' : 'The improvement is 3% [2].' }));
  const plans = new Map(blocks.map(block => [block.id, planBlock(block, () => null)]));
  const translations = Object.fromEntries(blocks.map(block => {
    const plan = plans.get(block.id)!;
    const segments = plan.sentences.map((sentence, index) => {
      const checked = checkSentence(plan, sentence, index, fakeTranslation(sentence.source));
      if (!checked.ok) throw new Error(checked.problem); return checked.segment;
    });
    return [block.id, { state: 'committed' as const, activeRevisionId: `r${block.id}`, revisionId: `r${block.id}`, segments }];
  }));
  const snapshot: DocumentSnapshot = { seq: 1, doc: { docId: 'd', title: 'batch', pageCount: 2, sourceLang: 'en', targetLang: 'zh-CN' },
    pages: blocks.map(block => ({ index: block.pageIndex, width: 300, height: 400 })), pageBlocks: blocks.map(block => [block]), analyzed: true,
    outline: [], references: [], translations, annotations: [], glossary: [], targetLayouts: [], pageQualities: [null, null], usage: { inputTokens: 0, outputTokens: 0 } };
  const inputs = blocks.flatMap(block => (['faithful', 'reading'] as const).map(mode => makeTargetInput({ docId: 'd', pageIndex: block.pageIndex,
    mode, width: 300, height: 400, blocks: [block], translations: [{ nodeId: block.id, revisionId: `r${block.id}`, text: segmentsText(translations[block.id]!.segments) }] })));
  const captures: Array<{ snapshot: DocumentSnapshot; request: Parameters<BatchReviewDeps['render']>[1] }> = [];
  const requests: Parameters<BatchReviewDeps['call']>[0][] = []; let calls = 0;
  const deps: BatchReviewDeps = { inputs, snapshot, plans, provider: 'fake', model: 'test', signal: new AbortController().signal, progress() {},
    render: async (snapshot, request) => { captures.push({ snapshot, request }); return { data: 'aGVsbG8=', mimeType: 'image/png', width: 600, height: 800,
      nodes: [], diagnostics: [], coordinates: { pageOriginInImage: [30, 60], pixelsPerPageUnit: [2, 2], pageSize: [300, 400] } }; },
    call: async request => { requests.push(request); return { stopReason: 'stop', assistant: response(actions[calls++] ?? [finish]), inputTokens: 1, outputTokens: 1, cacheReadTokens: 0 }; } };
  return { deps, captures, requests, get calls() { return calls; } };
}

describe('multi-page combined visual review', () => {
  it('executes intent layout edits and reuses current measured evidence instead of taking another screenshot', async () => {
    const f = fixture([[['apply_layout_actions', { actions: [{ action: 'set_spacing', pageIndex: 0, mode: 'reading', nodeId: 'n0', gapBefore: 8 }] }]],
      [['get_layout_diagnostics', { pageIndex: 0, mode: 'reading' }], finish]]);
    const render = f.deps.render;
    f.deps.render = async (state, request) => ({ ...await render(state, request), layoutDiagnostics: [{ code: 'horizontal-overflow', nodeIds: ['n0'], message: 'measured', measurements: { overflow: 5 } }] });
    const result = await reviewBatch(f.deps);
    expect(result.plans.find(plan => plan.pageIndex === 0 && plan.mode === 'reading')!.rules).toEqual([{ nodeId: 'n0', gapBefore: 8 }]);
    expect(f.captures).toHaveLength(7);
    const returned = f.requests[1]!.messages!.find(message => message.role === 'toolResult' && message.toolName === 'get_layout_diagnostics');
    if (returned?.role !== 'toolResult' || returned.content[0]?.type !== 'text') throw new Error('diagnostics missing');
    expect(JSON.parse(returned.content[0].text)).toMatchObject({ version: 1, layoutDiagnostics: [{ nodeIds: ['n0'], measurements: { overflow: 5 } }] });
    expect(result.reports.find(report => report.pageIndex === 0 && report.mode === 'reading')!.changedNodes).toEqual(['n0']);
  });
  it('undoes text, structure and layout together and requires another response to inspect the restored candidate', async () => {
    const f = fixture([[['propose_revision', { structure: [{ nodeId: 'n0', kind: 'heading', level: 2 }],
      translations: [{ nodeId: 'n0', sentences: [{ sentenceId: 's0', target: '我们提出一种方法。' }] }],
      layouts: [{ pageIndex: 0, mode: 'reading', rules: [{ nodeId: 'n0', gapBefore: 8 }] }] }]], [['undo_revision', {}], finish], [finish]]);
    const before = JSON.stringify(f.deps.snapshot);
    const result = await reviewBatch(f.deps);
    expect(f.calls).toBe(3); expect(result.segments.size).toBe(0); expect(result.blocks).toEqual([]);
    expect(result.plans.every(plan => !plan.rules.length)).toBe(true);
    expect(result.reports.every(report => !report.changedNodes.length)).toBe(true);
    expect(f.requests[2]!.messages!.some(message => message.role === 'toolResult' && message.toolName === 'finish_review' && message.isError)).toBe(true);
    expect(f.captures).toHaveLength(10); expect(JSON.stringify(f.deps.snapshot)).toBe(before);
  });
  it('keeps the last accepted candidate intact if a later layout action fails validation', async () => {
    const f = fixture([[['apply_layout_actions', { actions: [{ action: 'set_spacing', pageIndex: 0, mode: 'reading', nodeId: 'n0', gapBefore: 8 }] }]],
      [['apply_layout_actions', { actions: [{ action: 'set_spacing', pageIndex: 0, mode: 'reading', nodeId: 'n0', gapBefore: 12 },
        { action: 'set_typography', pageIndex: 1, mode: 'reading', nodeId: 'n1', preferredFontScale: .1 }] }]], [finish]]);
    const result = await reviewBatch(f.deps);
    expect(result.plans.find(plan => plan.pageIndex === 0 && plan.mode === 'reading')!.rules[0]!.gapBefore).toBe(8);
    expect(result.plans.find(plan => plan.pageIndex === 1 && plan.mode === 'reading')!.rules).toEqual([]);
    expect(f.captures).toHaveLength(7);
  });
  it('reports a retained candidate after render failure so the model can recover without repeating the edit', async () => {
    const f = fixture([[['propose_revision', { structure: [{ nodeId: 'n0', kind: 'heading', level: 1 }] }]], [['render_candidate', {}]], [finish]]);
    f.deps.focus = { nodeIds: ['n0'], issues: ['wrong heading type'], complex: false, maxTurns: 3 };
    const render = f.deps.render; let failed = false;
    f.deps.render = async (state, request) => {
      if (!failed && state.pageBlocks[0]![0]!.kind === 'heading') { failed = true; throw new Error('temporary screenshot failure'); }
      return render(state, request);
    };
    const controls: number[] = []; const call = f.deps.call;
    f.deps.call = request => {
      const last = request.messages!.at(-1)!;
      controls.push(JSON.parse(last.content as string).modelCallsRemaining);
      return call(request);
    };
    const result = await reviewBatch(f.deps);
    expect(controls).toEqual([3, 2, 1]); expect(f.calls).toBe(3);
    expect(result.blocks).toMatchObject([{ id: 'n0', kind: 'heading' }]);
    const error = f.requests[1]!.messages!.find(message => message.role === 'toolResult' && message.isError);
    if (error?.role !== 'toolResult' || error.content[0]?.type !== 'text') throw new Error('error feedback absent');
    expect(JSON.parse(error.content[0].text)).toMatchObject({ code: 'candidate_render_error', candidateUpdated: true });
    expect(f.deps.snapshot.pageBlocks[0]![0]!.kind).toBe('paragraph');
  });
  it('rejects structure-only reclassification of omitted text without committing a partial candidate', async () => {
    const f = fixture([[['propose_revision', { structure: [{ nodeId: 'n0', kind: 'paragraph' }] }]], [finish]]);
    f.deps.snapshot.pageBlocks[0]![0]!.kind = 'authors';
    delete f.deps.snapshot.translations.n0; f.deps.plans.delete('n0');
    const result = await reviewBatch(f.deps);
    expect(result.blocks).toHaveLength(0); expect(result.segments.size).toBe(0);
    expect(f.requests[1]!.messages!.some(m => m.role === 'toolResult' && m.isError)).toBe(true);
    expect(f.captures.every(c => c.snapshot.pageBlocks[0]![0]!.kind === 'authors')).toBe(true);
  });
  it('rejects hiding text and attempts to rewrite the source through structure patches', async () => {
    const f = fixture([
      [['propose_revision', { structure: [{ nodeId: 'n0', kind: 'footer' }] }]],
      [['propose_revision', { structure: [{ nodeId: 'n0', kind: 'paragraph', sourceText: 'changed' }] }]], [finish],
    ]);
    const result = await reviewBatch(f.deps);
    expect(result.blocks).toHaveLength(0); expect(result.segments.size).toBe(0);
  });
  it('rejects an entire structure-and-translation proposal when another block loses a protected token', async () => {
    const f = fixture([]); const plan = f.deps.plans.get('n0')!;
    f.deps.snapshot.pageBlocks[0]![0]!.kind = 'authors'; delete f.deps.snapshot.translations.n0; f.deps.plans.delete('n0');
    let round = 0;
    f.deps.call = async () => ({ stopReason: 'stop', inputTokens: 1, outputTokens: 1, cacheReadTokens: 0,
      assistant: response(round++ === 0 ? [['propose_revision', { structure: [{ nodeId: 'n0', kind: 'paragraph' }], translations: [
        { nodeId: 'n0', sentences: plan.sentences.map(s => ({ sentenceId: s.id, target: fakeTranslation(s.source) })) },
        { nodeId: 'n1', sentences: [{ sentenceId: 's0', target: '丢失了原文数字和引用。' }] },
      ] }]] : [finish]) });
    const result = await reviewBatch(f.deps);
    expect(result.blocks).toHaveLength(0); expect(result.segments.size).toBe(0);
    expect(f.captures.every(c => c.snapshot.pageBlocks[0]![0]!.kind === 'authors')).toBe(true);
  });
  it('cancels a structural candidate during rendering without mutating the input snapshot', async () => {
    const f = fixture([[['propose_revision', { structure: [{ nodeId: 'n0', kind: 'heading', level: 1 }] }]], [finish]]);
    const controller = new AbortController(); f.deps.signal = controller.signal;
    const before = JSON.stringify(f.deps.snapshot); const render = f.deps.render;
    f.deps.render = async (state, request) => { const image = await render(state, request);
      if (state.pageBlocks[0]![0]!.kind === 'heading') controller.abort(); return image; };
    await expect(reviewBatch(f.deps)).rejects.toThrow('取消');
    expect(JSON.stringify(f.deps.snapshot)).toBe(before);
  });
  it('changes heading metadata without retranslating and requires new screenshots of both modes', async () => {
    const f = fixture([[['propose_revision', { structure: [{ nodeId: 'n0', kind: 'heading', level: 2 }] }]], [finish]]);
    const result = await reviewBatch(f.deps);
    expect(result.blocks).toMatchObject([{ id: 'n0', kind: 'heading', level: 2 }]);
    expect(result.segments.size).toBe(0);
    expect(result.reports.filter(report => report.pageIndex === 0).every(report => report.changedNodes.includes('n0'))).toBe(true);
    const changed = f.captures.filter(c => c.snapshot.pageBlocks[0]![0]!.kind === 'heading');
    expect(changed.map(c => c.request.mode).sort()).toEqual(['faithful', 'reading']);
  });
  it('completes a missing sentence while preserving existing protected segments', async () => {
    const f = fixture([[['propose_revision', { translations: [{ nodeId: 'n0', sentences: [{ sentenceId: 's2', target: '它有效。' }] }] }]], [finish]]);
    const before = f.deps.snapshot.translations.n0!.segments.slice(0, 2);
    f.deps.snapshot.translations.n0!.segments = before;
    const result = await reviewBatch(f.deps);
    expect(result.segments.get('n0')).toHaveLength(3);
    expect(result.segments.get('n0')!.slice(0, 2)).toEqual(before);
  });
  it('updates a corrected caption association in both the rendered inline and persisted protected plan', async () => {
    const f = fixture([[['propose_revision', { structure: [{ nodeId: 'n0', kind: 'caption', captionOf: 'new-figure' }] }]], [finish]]);
    const block = f.deps.snapshot.pageBlocks[0]![0]!;
    Object.assign(block, { kind: 'caption', captionOf: 'old-figure', sourceText: 'Figure 1. A useful result.' });
    f.deps.snapshot.pageBlocks[0]!.push({ ...block, id: 'new-figure', kind: 'figure', sourceText: '', order: 2 });
    const plan = planBlock(block, () => 'old-figure'); f.deps.plans.set('n0', plan);
    f.deps.snapshot.translations.n0!.segments = plan.sentences.map((sentence, index) => {
      const checked = checkSentence(plan, sentence, index, fakeTranslation(sentence.source));
      if (!checked.ok) throw new Error(checked.problem); return checked.segment;
    });
    const result = await reviewBatch(f.deps);
    expect(result.segments.get('n0')!.flatMap(segment => segment.inlines).find(inline => inline.type === 'figureRef')).toMatchObject({ target: 'new-figure' });
    expect(Object.values(result.translationPlans!.get('n0')!.objects).find(inline => inline.type === 'figureRef')).toMatchObject({ target: 'new-figure' });
  });
  it('recovers a prose-only response using existing evidence without discarding the conversation', async () => {
    const f = fixture([[], [finish]]);
    const result = await reviewBatch(f.deps);
    expect(f.calls).toBe(2); expect(f.captures).toHaveLength(6); expect(result.reports).toHaveLength(4);
    const feedback = f.requests[1]!.messages!.find(message => message.role === 'user'
      && typeof message.content === 'string' && message.content.includes('review_protocol_error'));
    expect(feedback).toBeDefined(); expect(result.segments.size).toBe(0);
  });
  it('rejects an oversized tool group before any changes and lets the model submit a smaller group', async () => {
    const proposal: Action = ['propose_revision', { layouts: [{ pageIndex: 0, mode: 'faithful', rules: [{ nodeId: 'n0', lineHeight: 1.5 }] }] }];
    const f = fixture([[proposal, proposal, proposal, proposal, finish], [finish]]);
    const result = await reviewBatch(f.deps);
    expect(f.calls).toBe(2); expect(f.captures).toHaveLength(6); expect(result.plans.every(plan => !plan.rules.length)).toBe(true);
    const errors = f.requests[1]!.messages!.filter(message => message.role === 'toolResult' && message.isError);
    expect(errors).toHaveLength(5);
    expect(errors.every(message => message.role === 'toolResult' && message.content.some(part => part.type === 'text'
      && JSON.parse(part.text).executed === false))).toBe(true);
  });
  it('bounds repeated protocol failures and never publishes partial edits', async () => {
    const f = fixture([[], [], []]); const before = JSON.stringify(f.deps.snapshot);
    await expect(reviewBatch(f.deps)).rejects.toThrow('连续 3 次');
    expect(f.calls).toBe(3); expect(f.captures).toHaveLength(6); expect(JSON.stringify(f.deps.snapshot)).toBe(before);
  });
  it('returns actionable feedback for unsafe rules while retaining atomic rejection', async () => {
    const f = fixture([[['propose_revision', { layouts: [{ pageIndex: 0, mode: 'faithful', rules: [{ nodeId: 'n0', lineHeight: 9 }] }] }]], [finish]]);
    const result = await reviewBatch(f.deps);
    const error = f.requests[1]!.messages!.find(message => message.role === 'toolResult' && message.isError);
    if (error?.role !== 'toolResult' || error.content[0]?.type !== 'text') throw new Error('error result missing');
    const feedback = JSON.parse(error.content[0].text);
    expect(feedback.code).toBe('review_tool_error'); expect(feedback.message).toContain('可读性边界');
    expect(feedback.nextAction).toContain('layout bounds'); expect(result.plans.every(plan => !plan.rules.length)).toBe(true);
  });
  it('makes editability and unsupported repairs explicit when only reading layout is assigned', async () => {
    const f = fixture([[finish]]);
    f.deps.inputs = f.deps.inputs.filter(input => input.pageIndex === 1 && input.mode === 'reading');
    await reviewBatch(f.deps);
    const initial = f.requests[0]!.messages![0]!;
    if (initial.role !== 'user' || typeof initial.content !== 'string') throw new Error('initial context missing');
    const context = JSON.parse(initial.content);
    expect(context.currentPage.blocks[0].sentenceEditable).toBe(false);
    expect(context.capabilities.sourceReclassification).toBe(false);
    expect(context.capabilities.tableRestructuring).toBe(false);
    expect(context.capabilities.layoutBounds.fontScale).toEqual([.85, 1.1]);
  });
  it('finishes unchanged pages in both modes in one model turn and renders each source once', async () => {
    const f = fixture([[finish]]); const before = JSON.stringify(f.deps.snapshot);
    const result = await reviewBatch(f.deps);
    expect(f.calls).toBe(1); expect(result.reports).toHaveLength(4); expect(result.plans).toHaveLength(4);
    expect(f.captures).toHaveLength(6); expect(f.captures.filter(c => c.request.mode === 'source')).toHaveLength(2);
    expect(result.reports.every(report => report.rounds === 1 && report.workflow === 'batch-v2')).toBe(true);
    expect(new Set(result.reports.map(report => report.batchId)).size).toBe(1);
    expect(JSON.stringify(f.deps.snapshot)).toBe(before);
  });
  it('patches sentences across pages atomically and automatically returns both affected views for the next turn', async () => {
    const f = fixture([]); const n0 = f.deps.plans.get('n0')!; const n1 = f.deps.plans.get('n1')!;
    const edit: Action = ['propose_revision', { translations: [
      { nodeId: 'n0', sentences: [{ sentenceId: 's1', target: `修订：${fakeTranslation(n0.sentences[1]!.source)}` }] },
      { nodeId: 'n1', sentences: [{ sentenceId: 's0', target: `续接：${fakeTranslation(n1.sentences[0]!.source)}` }] }],
      layouts: [{ pageIndex: 1, mode: 'reading', rules: [{ nodeId: 'n1', lineHeight: 1.45 }] }] }];
    let call = 0; const original = f.deps.call;
    f.deps.call = request => { const action = call++ === 0 ? edit : finish;
      return Promise.resolve(original({ ...request })).then(result => ({ ...result, assistant: response([action]) })); };
    const before = JSON.stringify(f.deps.snapshot);
    const result = await reviewBatch(f.deps);
    expect(f.calls).toBe(2); expect(f.captures).toHaveLength(10); expect(result.segments.size).toBe(2);
    expect(result.segments.get('n0')![0]).toEqual(f.deps.snapshot.translations.n0!.segments[0]);
    expect(result.segments.get('n0')![2]).toEqual(f.deps.snapshot.translations.n0!.segments[2]);
    expect(segmentsText(result.segments.get('n0')!)).toContain('2%');
    expect(result.plans.find(plan => plan.pageIndex === 1 && plan.mode === 'reading')!.rules).toHaveLength(1);
    const toolResult = f.requests[1]!.messages!.find(message => message.role === 'toolResult' && message.toolName === 'propose_revision');
    if (toolResult?.role !== 'toolResult') throw new Error('proposal result missing');
    expect(toolResult.content.filter(part => part.type === 'image')).toHaveLength(4);
    expect(JSON.stringify(f.deps.snapshot)).toBe(before);
  });
  it('rejects an invalid cross-page patch without retaining any of its valid edits', async () => {
    const f = fixture([[['propose_revision', { translations: [{ nodeId: 'n0', sentences: [{ sentenceId: 's0', target: '改进方法。' }] },
      { nodeId: 'n1', sentences: [{ sentenceId: 's0', target: '丢失受保护数字。' }] }] }]], [finish]]);
    const result = await reviewBatch(f.deps);
    expect(result.segments.size).toBe(0); expect(f.captures).toHaveLength(6);
    expect(f.requests[1]!.messages!.some(message => message.role === 'toolResult' && message.isError)).toBe(true);
  });
  it('reuses full-page evidence without another image or renderer call', async () => {
    const f = fixture([[['render_page', { pageIndex: 0, mode: 'source' }], ['render_page', { pageIndex: 0, mode: 'source', scale: 1.5 }], finish]]);
    const result = await reviewBatch(f.deps);
    expect(f.captures).toHaveLength(6); expect(result.reports[0]!.evidence).toHaveLength(6); expect(f.calls).toBe(1);
  });
  it('cannot finish in the same turn that a changed candidate was rendered', async () => {
    const f = fixture([[['propose_revision', { layouts: [{ pageIndex: 0, mode: 'faithful', rules: [{ nodeId: 'n0', lineHeight: 1.5 }] }] }], finish], [finish]]);
    await reviewBatch(f.deps);
    expect(f.calls).toBe(2); expect(f.captures).toHaveLength(7);
    expect(f.requests[1]!.messages!.some(message => message.role === 'toolResult' && message.isError)).toBe(true);
  });
  it('does not redo semantics or permit text edits for a cached semantic page needing only reading layout review', async () => {
    const f = fixture([[['propose_revision', { translations: [{ nodeId: 'n1', sentences: [{ sentenceId: 's0', target: '不应修改。' }] }] }]], [finish]]);
    f.deps.inputs = f.deps.inputs.filter(input => input.pageIndex === 1 && input.mode === 'reading');
    const result = await reviewBatch(f.deps);
    expect(f.captures).toHaveLength(1); expect(result.segments.size).toBe(0); expect(result.reports[0]!.semanticReviewed).toBe(false);
  });
  it('cancels a batch while rendering changed candidates without publishing any live edits', async () => {
    const controller = new AbortController();
    const f = fixture([[['propose_revision', { layouts: [{ pageIndex: 0, mode: 'faithful', rules: [{ nodeId: 'n0', lineHeight: 1.5 }] }] }]]]);
    f.deps.signal = controller.signal;
    const original = f.deps.render; const before = JSON.stringify(f.deps.snapshot);
    f.deps.render = async (snapshot, request) => { const result = await original(snapshot, request); if (f.captures.length > 6) controller.abort(); return result; };
    await expect(reviewBatch(f.deps)).rejects.toThrow('取消'); expect(JSON.stringify(f.deps.snapshot)).toBe(before);
  });
  it('rejects an unsafe layout without retaining a valid text patch from the same proposal', async () => {
    const f = fixture([[['propose_revision', { translations: [{ nodeId: 'n0', sentences: [{ sentenceId: 's0', target: '改进方法。' }] }],
      layouts: [{ pageIndex: 0, mode: 'faithful', rules: [{ nodeId: 'n0', preferredFontScale: .2 }] }] }]], [finish]]);
    const result = await reviewBatch(f.deps);
    expect(result.segments.size).toBe(0); expect(result.plans.every(plan => plan.rules.length === 0)).toBe(true);
    expect(f.captures).toHaveLength(6);
  });
  it('rejects crops tied to an earlier candidate version', async () => {
    const f = fixture([[['propose_revision', { layouts: [{ pageIndex: 0, mode: 'faithful', rules: [{ nodeId: 'n0', lineHeight: 1.5 }] }] }]],
      [['render_page', { pageIndex: 0, mode: 'faithful', regionEvidenceId: 'e2', region: [70, 100, 130, 160] }]], [finish]]);
    await reviewBatch(f.deps);
    expect(f.captures).toHaveLength(7);
    expect(f.requests[2]!.messages!.some(message => message.role === 'toolResult' && message.isError)).toBe(true);
  });
});
