import { describe, expect, it } from 'vitest';
import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai';
import { segmentsText, type Block, type DocumentSnapshot } from '@babelpaper/core';
import { reviewDefects } from '../src/layout/reviewDefects';
import type { BatchReviewDeps } from '../src/layout/reviewBatch';
import { makeTargetInput } from '../src/layout/targetPlan';
import { planBlock } from '../src/translation/plan';
import { checkSentence } from '../src/translation/validate';

const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0 };
function reply(name: string, args: object): AssistantMessage {
  return { role: 'assistant', api: 'openai-completions', provider: 'fake', model: 'offline', timestamp: Date.now(), stopReason: 'toolUse',
    content: [{ type: 'toolCall', id: crypto.randomUUID(), name, arguments: args as ToolCall['arguments'] }],
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
}
function fixture(defects: object[]) {
  const blocks: Block[] = Array.from({ length: 8 }, (_, i) => ({ id: `n${i}`, pageIndex: Math.floor(i / 4), order: i,
    kind: 'paragraph', bbox: [20, 20 + (i % 4) * 60, 250, 60 + (i % 4) * 60], fontSize: 10, lines: [], sourceText: `A useful method works well.` }));
  const plans = new Map(blocks.map(b => [b.id, planBlock(b, () => null)]));
  const translations = Object.fromEntries(blocks.map(b => [b.id, { state: 'committed' as const, activeRevisionId: `r${b.id}`, segments: plans.get(b.id)!.sentences.map((s, i) => {
    const checked = checkSentence(plans.get(b.id)!, s, i, '这个方法有效。'); if (!checked.ok) throw new Error(checked.problem); return checked.segment;
  }) }]));
  const snapshot: DocumentSnapshot = { seq: 1, doc: { docId: 'd', title: 'offline', pageCount: 2, sourceLang: 'en', targetLang: 'zh-CN' },
    pages: [0, 1].map(index => ({ index, width: 300, height: 400 })), pageBlocks: [blocks.slice(0, 4), blocks.slice(4)], analyzed: true,
    outline: [], references: [], translations, annotations: [], glossary: [], targetLayouts: [], pageQualities: [null, null], usage: { inputTokens: 0, outputTokens: 0 } };
  const inputs = [0, 1].flatMap(pageIndex => (['faithful', 'reading'] as const).map(mode => makeTargetInput({ docId: 'd', pageIndex, mode, width: 300, height: 400,
    blocks: snapshot.pageBlocks[pageIndex]!, translations: snapshot.pageBlocks[pageIndex]!.map(b => ({ nodeId: b.id, revisionId: `r${b.id}`, text: segmentsText(translations[b.id]!.segments) })) })));
  const requests: Parameters<BatchReviewDeps['call']>[0][] = [];
  const captures: Parameters<BatchReviewDeps['render']>[1][] = [];
  const deps: BatchReviewDeps = { inputs, snapshot, plans, provider: 'fake', model: 'offline', signal: new AbortController().signal, progress() {},
    render: async (_snapshot, request) => { captures.push(request); return { data: 'aGVsbG8=', mimeType: 'image/png', width: 600, height: 800,
      nodes: [], diagnostics: [], geometry: snapshot.pageBlocks[request.pageIndex]!.map(b => ({ nodeId: b.id, rect: b.bbox })) }; },
    call: async request => { requests.push(structuredClone(request)); const task = JSON.parse(request.messages![0]!.content as string);
      const round = request.messages!.filter(m => m.role === 'assistant').length;
      const assistant = task.phase === 'scan' ? reply('finish_scan', { summary: 'offline scan', defects }) : round === 0
        ? reply('propose_revision', { translations: task.focus.nodeIds.map((nodeId: string) => ({ nodeId, sentences: [{ sentenceId: 's0', target: '修复后的句子。' }] })) })
        : reply('finish_review', { summary: 'candidate checked', unresolved: [] });
      return { stopReason: 'stop', assistant, ...usage }; } };
  return { deps, requests, captures };
}
const issue = (nodeId: string, kind = 'translation') => ({ nodeIds: [nodeId], mode: 'faithful', kind, description: `Defect at ${nodeId}` });

describe('defect-driven review workflow', () => {
  it('queues measured geometry failures despite an empty model scan and refuses to certify a cosmetic edit that leaves them present', async () => {
    const f = fixture([]); const render = f.deps.render;
    f.deps.render = async (state, request) => ({ ...await render(state, request), layoutDiagnostics: request.pageIndex === 0 && request.mode === 'reading'
      ? [{ code: 'horizontal-overflow', nodeIds: ['n0'], message: 'Still 12 units outside the text box.', measurements: { overflow: 12 } }] : [] });
    f.deps.call = async request => {
      f.requests.push(structuredClone(request)); const task = JSON.parse(request.messages![0]!.content as string);
      const first = !request.messages!.some(message => message.role === 'assistant');
      const assistant = task.phase === 'scan' ? reply('finish_scan', { summary: 'no model findings', defects: [] }) : first
        ? reply('apply_layout_actions', { actions: [{ action: 'set_spacing', pageIndex: 0, mode: 'reading', nodeId: 'n0', gapBefore: 8 }] })
        : reply('finish_review', { summary: 'model claims fixed', unresolved: [] });
      return { stopReason: 'stop', assistant, ...usage };
    };
    const result = await reviewDefects(f.deps);
    expect(f.requests).toHaveLength(3);
    const report = result.reports.find(report => report.pageIndex === 0 && report.mode === 'reading')!;
    expect(report.defects).toMatchObject([{ nodeIds: ['n0'], kind: 'layout', status: 'unresolved' }]);
    expect(report.unresolved.join(' ')).toContain('horizontal-overflow');
  });
  it('shares a tighter runner cap across scan and repair and discloses the actual remaining calls', async () => {
    const f = fixture([issue('n0'), issue('n4')]); f.deps.maxModelCalls = 3;
    const call = f.deps.call; const remaining: number[] = [];
    f.deps.call = request => { remaining.push(JSON.parse(request.messages!.at(-1)!.content as string).modelCallsRemaining); return call(request); };
    const result = await reviewDefects(f.deps);
    expect(f.requests).toHaveLength(3); expect(remaining).toEqual([3, 2, 1]);
    expect(result.segments.has('n0')).toBe(true); expect(result.segments.has('n4')).toBe(false);
    expect(result.reports.find(report => report.pageIndex === 1)!.defects![0]!.status).toBe('unresolved');
  });
  it('finishes clean views after a single low-effort scan without a repair conversation', async () => {
    const f = fixture([]); const result = await reviewDefects(f.deps);
    expect(f.requests).toHaveLength(1); expect(f.captures).toHaveLength(6); expect(result.reports).toHaveLength(4);
    expect(f.requests[0]).toMatchObject({ reasoningEffort: 'low', maxOutputTokens: 64000 });
    expect(result.reports.every(r => r.workflow === 'defect-v3' && !r.unresolved.length)).toBe(true);
    const initial = JSON.parse(f.requests[0]!.messages![0]!.content as string);
    expect(initial.currentPage.blocks[0].sentences).toBeUndefined();
  });
  it('builds local context, automatically verifies only affected views and preserves unrelated blocks', async () => {
    const f = fixture([issue('n0')]); const original = JSON.stringify(f.deps.snapshot);
    const result = await reviewDefects(f.deps);
    expect(f.requests).toHaveLength(3); expect(result.segments.size).toBe(1);
    expect(JSON.stringify(f.deps.snapshot)).toBe(original);
    const repair = JSON.parse(f.requests[1]!.messages![0]!.content as string);
    expect(repair.currentPage.blocks.map((b: { nodeId: string }) => b.nodeId)).toEqual(['n0', 'n1']);
    expect(repair.assignedViews).toHaveLength(2); expect(repair.currentPage.blocks[1].sentenceEditable).toBe(false);
    expect(f.captures.slice(6).every(c => c.pageIndex === 0 && c.nodeIds?.includes('n0'))).toBe(true);
    expect(f.captures.slice(6).every(c => !!c.referenceGeometry)).toBe(true);
    expect(result.reports.find(r => r.pageIndex === 0)!.defects![0]!.status).toBe('repaired');
    expect(result.reports.filter(r => r.pageIndex === 1).every(r => !r.changedNodes.length)).toBe(true);
  });
  it('records unsupported protected-object/table repairs without paid repair attempts', async () => {
    const f = fixture([issue('n0', 'protected-object'), issue('n4', 'table-structure')]);
    const result = await reviewDefects(f.deps);
    expect(f.requests).toHaveLength(1); expect(result.segments.size).toBe(0);
    expect(result.reports.flatMap(r => r.defects ?? []).every(d => d.status === 'unsupported')).toBe(true);
    expect(result.reports.find(r => r.pageIndex === 1 && r.mode === 'faithful')!.unresolved[0]).toContain('结构修复');
  });
  it('finds an omitted abstract even when the model scan is empty, then repairs structure and translation together', async () => {
    const f = fixture([]);
    const block = f.deps.snapshot.pageBlocks[0]![0]!;
    block.kind = 'authors'; block.sourceText = 'Abstract. We present a useful method.';
    delete f.deps.snapshot.translations.n0; f.deps.plans.delete('n0');
    const original = JSON.stringify(f.deps.snapshot);
    f.deps.call = async request => {
      f.requests.push(structuredClone(request));
      const task = JSON.parse(request.messages![0]!.content as string);
      const round = request.messages!.filter(m => m.role === 'assistant').length;
      const assistant = task.phase === 'scan' ? reply('finish_scan', { summary: 'nothing found', defects: [] }) : round === 0
        ? reply('propose_revision', { structure: [{ nodeId: 'n0', kind: 'paragraph' }], translations: [{ nodeId: 'n0',
          sentences: task.currentPage.blocks[0].sentences.map((s: { id: string }) => ({ sentenceId: s.id, target: '摘要译文。' })) }] })
        : reply('finish_review', { summary: 'checked', unresolved: [] });
      return { stopReason: 'stop', assistant, ...usage };
    };
    const result = await reviewDefects(f.deps);
    expect(result.blocks).toMatchObject([{ id: 'n0', kind: 'paragraph', sourceText: block.sourceText, bbox: block.bbox }]);
    expect(result.segments.get('n0')).toHaveLength(result.translationPlans!.get('n0')!.sentences.length);
    expect(result.reports.filter(r => r.pageIndex === 0).every(r => r.defects?.[0]?.status === 'repaired')).toBe(true);
    expect(JSON.stringify(f.deps.snapshot)).toBe(original);
    expect(f.requests).toHaveLength(3);
  });
  it('keeps independent coverage issues unresolved when a model claims no problems and supplies no repair', async () => {
    const f = fixture([]); f.deps.snapshot.pageBlocks[0]![0]!.kind = 'authors';
    f.deps.snapshot.pageBlocks[0]![0]!.sourceText = 'Abstract. This method is useful.';
    delete f.deps.snapshot.translations.n0; f.deps.plans.delete('n0');
    f.deps.call = async request => ({ stopReason: 'stop', ...usage, assistant: JSON.parse(request.messages![0]!.content as string).phase === 'scan'
      ? reply('finish_scan', { summary: 'no problems', defects: [] }) : reply('finish_review', { summary: 'no problems', unresolved: [] }) });
    const result = await reviewDefects(f.deps);
    expect(result.reports.filter(r => r.pageIndex === 0).every(r => r.unresolved.length > 0)).toBe(true);
    expect(result.blocks).toHaveLength(0); expect(result.segments.size).toBe(0);
  });
  it('keeps independent same-page repairs local and preserves earlier verified changes', async () => {
    const f = fixture([issue('n0'), issue('n2')]);
    const result = await reviewDefects(f.deps);
    expect(f.requests).toHaveLength(5); expect([...result.segments.keys()].sort()).toEqual(['n0', 'n2']);
    const starts = f.requests.filter(request => JSON.parse(request.messages![0]!.content as string).phase === 'repair'
      && !request.messages!.some(message => message.role === 'assistant'));
    expect(starts.map(request => JSON.parse(request.messages![0]!.content as string).focus.nodeIds)).toEqual([['n0'], ['n2']]);
  });
  it('rejects repeated ineffective proposals and raises reasoning only for the failing repair', async () => {
    const f = fixture([issue('n0')]); const originalCall = f.deps.call; const efforts: string[] = []; let rounds = 0;
    f.deps.limits = { reviewReasoningEffort: 'high' };
    f.deps.call = async request => {
      if (JSON.parse(request.messages![0]!.content as string).phase === 'scan') return originalCall(request);
      efforts.push(request.reasoningEffort!); rounds++;
      return { stopReason: 'stop', ...usage, assistant: rounds <= 2
        ? reply('propose_revision', { layouts: [{ pageIndex: 0, mode: 'faithful', rules: [{ nodeId: 'n0', lineHeight: 9 }] }] })
        : reply('finish_review', { summary: 'repair blocked', unresolved: ['unable to repair'] }) };
    };
    const result = await reviewDefects(f.deps);
    expect(efforts).toEqual(['low', 'low', 'medium']); expect(result.segments.size).toBe(0);
    expect(result.reports.find(r => r.pageIndex === 0)!.defects![0]!.status).toBe('unresolved');
  });
  it('retains a failed task as unresolved while another independent task succeeds', async () => {
    const f = fixture([issue('n0'), issue('n4')]); const originalCall = f.deps.call;
    f.deps.call = async request => {
      const task = JSON.parse(request.messages![0]!.content as string);
      if (task.phase === 'repair' && task.pageIndex === 0) return { stopReason: 'length', ...usage };
      return originalCall(request);
    };
    const result = await reviewDefects(f.deps);
    expect(result.segments.has('n0')).toBe(false); expect(result.segments.has('n4')).toBe(true);
    expect(result.reports.find(r => r.pageIndex === 0)!.defects![0]!.status).toBe('unresolved');
    expect(result.reports.find(r => r.pageIndex === 1)!.defects![0]!.status).toBe('repaired');
  });
  it('groups a cross-page continuation in one repair and starts that task at medium effort', async () => {
    const f = fixture([{ ...issue('n3', 'continuation'), nodeIds: ['n3', 'n4'] }]);
    f.deps.limits = { reviewReasoningEffort: 'high' };
    const result = await reviewDefects(f.deps);
    expect(f.requests).toHaveLength(3); expect(result.segments.size).toBe(2);
    expect(f.requests[0]!.reasoningEffort).toBe('low'); expect(f.requests[1]!.reasoningEffort).toBe('medium');
    const task = JSON.parse(f.requests[1]!.messages![0]!.content as string);
    expect(task.assignedViews).toHaveLength(4);
  });
  it('rejects edits outside the local task even if they name a valid nearby node', async () => {
    const f = fixture([issue('n0')]); const originalCall = f.deps.call; let injected = false;
    f.deps.call = async request => {
      const task = JSON.parse(request.messages![0]!.content as string);
      if (task.phase === 'repair' && !injected) { injected = true;
        return { stopReason: 'stop', ...usage, assistant: reply('propose_revision', { translations: [{ nodeId: 'n2', sentences: [{ sentenceId: 's0', target: '越界。' }] }] }) };
      }
      return originalCall(request);
    };
    const result = await reviewDefects(f.deps);
    expect(result.segments.has('n2')).toBe(false);
    expect(result.reports.find(r => r.pageIndex === 0)!.defects![0]!.status).toBe('unresolved');
  });
  it('cancels during candidate rendering without publishing any repair', async () => {
    const f = fixture([issue('n0')]); const original = JSON.stringify(f.deps.snapshot); const controller = new AbortController();
    f.deps.signal = controller.signal; const render = f.deps.render;
    f.deps.render = async (state, request) => { const image = await render(state, request);
      if (segmentsText(state.translations.n0!.segments).includes('修复后')) controller.abort(); return image; };
    await expect(reviewDefects(f.deps)).rejects.toThrow('取消');
    expect(JSON.stringify(f.deps.snapshot)).toBe(original);
  });
  it('propagates quota failures instead of converting them into completed quality reports', async () => {
    const f = fixture([issue('n0')]); const originalCall = f.deps.call;
    f.deps.call = async request => {
      if (JSON.parse(request.messages![0]!.content as string).phase === 'repair') throw { error: { code: 'quota', message: 'exhausted' } };
      return originalCall(request);
    };
    await expect(reviewDefects(f.deps)).rejects.toMatchObject({ error: { code: 'quota' } });
  });
});
