import type { Message, Tool, ToolCall, ToolResultMessage } from '@earendil-works/pi-ai';
import { isTranslatable, VISUAL_BLOCK_KINDS, mapSpan, segmentsText, reasoningForTask, targetPlanKey,
  type Block, type DocumentSnapshot, type EvidenceRequest, type RenderedEvidence, type Segment, type TargetLayoutPlan,
  type VisualReviewReport } from '@babelpaper/core';
import { checkSentence } from '../translation/validate';
import { hashOf, nowIso } from '../util';
import { validateTargetPlan, type TargetPlanInput } from './targetPlan';
import type { VisualReviewDeps } from './visualReview';
import { planBlock, type TranslationPlan } from '../translation/plan';
import { patchStructure, repairableKinds } from './structurePatch';
import { REVIEW_PROMPT_VERSION, repairSystem } from './reviewPrompts';
import { reviewLimits } from './reviewBudget';
import { applyLayoutActions, layoutChangedNodes } from './layoutActions';


const integer = { type: 'integer' }; const string = { type: 'string' };
const modeSchema = { type: 'string', enum: ['faithful', 'reading'] };
const ruleSchema = { type: 'object', properties: { nodeId: string, preferredFontScale: { type: 'number', minimum: .85, maximum: 1.1 }, minFontScale: { type: 'number', minimum: .85, maximum: 1.1 },
  lineHeight: { type: 'number', minimum: 1.2, maximum: 1.6 }, gapBefore: { type: 'number', minimum: 0, maximum: 16 }, overflow: { type: 'string', enum: ['shrink', 'expand'] }, keepWithNext: string }, required: ['nodeId'], additionalProperties: false };
const tool = (name: string, description: string, properties: object, required: string[] = []): Tool => ({ name, description,
  parameters: { type: 'object', properties, required, additionalProperties: false } as Tool['parameters'] });
const tools: Tool[] = [
  tool('get_page_context', 'Read current sentences, protected sources and notes; pageIndices batches multiple pages. Initial assigned-page contexts are already supplied.',
    { pageIndex: integer, pageIndices: { type: 'array', items: integer, maxItems: 10 } }),
  tool('render_page', 'View the latest source or target page/crop. Repeated images return their existing evidence ID. Crop coordinates are image pixels when regionEvidenceId is supplied.',
    { pageIndex: integer, mode: { type: 'string', enum: ['source', 'faithful', 'reading'] }, regionEvidenceId: string,
      region: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4 }, scale: { type: 'number', minimum: 1, maximum: 2 } }, ['pageIndex', 'mode']),
  tool('propose_revision', 'Atomically batch translations, structure and layout changes. Include every missing sentence when reclassifying omitted text. Preserve protected placeholders. Returns affected screenshots automatically; inspect them next turn before finishing.',
    { translations: { type: 'array', items: { type: 'object', properties: { nodeId: string, sentences: { type: 'array', minItems: 1,
      items: { type: 'object', properties: { sentenceId: string, target: string }, required: ['sentenceId', 'target'], additionalProperties: false } } }, required: ['nodeId', 'sentences'], additionalProperties: false } },
      structure: { type: 'array', items: { type: 'object', properties: { nodeId: string, kind: { type: 'string', enum: [...repairableKinds] },
        level: { type: 'integer', minimum: 1, maximum: 6 }, captionOf: string }, required: ['nodeId', 'kind'], additionalProperties: false } },
      layouts: { type: 'array', items: { type: 'object', properties: { pageIndex: integer, mode: modeSchema,
        rules: { type: 'array', items: ruleSchema }, readingOrder: { type: 'array', items: string } }, required: ['pageIndex', 'mode', 'rules'], additionalProperties: false } } }),
  tool('apply_layout_actions', 'Execute layout actions atomically, preserving unrelated rules. move_before/move_after changes same-page reading order only. keep_with_next binds adjacent blocks; set_typography/set_spacing/reset_block changes a block rule. Source text and anchors remain intact. Inspect returned candidate evidence next turn.',
    { actions: { type: 'array', minItems: 1, maxItems: 32, items: { type: 'object', properties: {
      action: { type: 'string', enum: ['move_before', 'move_after', 'set_typography', 'set_spacing', 'keep_with_next', 'reset_block'] },
      pageIndex: integer, mode: modeSchema, nodeId: string, anchorId: string,
      preferredFontScale: { type: 'number', minimum: .85, maximum: 1.1 }, minFontScale: { type: 'number', minimum: .85, maximum: 1.1 },
      lineHeight: { type: 'number', minimum: 1.2, maximum: 1.6 }, gapBefore: { type: 'number', minimum: 0, maximum: 16 },
      overflow: { type: 'string', enum: ['shrink', 'expand'] } }, required: ['action', 'pageIndex', 'mode', 'nodeId'], additionalProperties: false } } }, ['actions']),
  tool('get_layout_diagnostics', 'Read measured layout problems and order for a target view, reusing current evidence. Measurements do not certify semantic quality.', { pageIndex: integer, mode: modeSchema }, ['pageIndex', 'mode']),
  tool('undo_revision', 'Undo the last private candidate edit, including text, structure and layout together. Inspect returned evidence next turn. Live content stays unchanged.', {}),
  tool('render_candidate', 'Render only changed/unseen assigned target views. Optional pageIndex/mode selects a view. Usually unnecessary: propose_revision returns these images automatically.', { pageIndex: integer, mode: modeSchema }),
  tool('finish_review', 'Finish all assigned views after checking the latest supplied screenshots. Unchanged views require no extra rendering. Use findings for page-specific unresolved issues.',
    { summary: string, unresolved: { type: 'array', items: string }, findings: { type: 'array', items: { type: 'object', properties: {
      pageIndex: integer, mode: modeSchema, unresolved: { type: 'array', items: string } }, required: ['pageIndex', 'mode', 'unresolved'], additionalProperties: false } } }, ['summary', 'unresolved']),
];

export interface BatchReviewDeps extends Omit<VisualReviewDeps, 'input'> {
  inputs: TargetPlanInput[];
  focus?: { nodeIds: string[]; issues: string[]; complex: boolean; maxTurns: number };
}
export interface BatchReviewCandidate {
  plans: TargetLayoutPlan[]; segments: Map<string, Segment[]>; reports: VisualReviewReport[];
  blocks?: Block[]; translationPlans?: Map<string, TranslationPlan>;
}

/** One conversation for multiple pages and both views; all live writes remain in the session transaction. */
export async function reviewBatch(deps: BatchReviewDeps): Promise<BatchReviewCandidate> {
  const { inputs, snapshot, signal } = deps;
  if (!inputs.length || new Set(inputs.map(i => i.pageIndex)).size > 10) throw new Error('审校批次须包含 1–10 页');
  const byKey = new Map(inputs.map(input => [targetPlanKey(input.pageIndex, input.mode), input]));
  if (byKey.size !== inputs.length) throw new Error('审校页面/模式重复');
  const semanticPages = new Set(inputs.filter(input => input.mode === 'faithful').map(input => input.pageIndex));
  const editableNodes = deps.focus ? new Set(deps.focus.nodeIds) : null;
  const allBlocks = new Map(snapshot.pageBlocks.flatMap(page => page ?? []).map(block => [block.id, block]));
  const blockChanges = new Map<string, Block>();
  const sentencePlans = new Map(deps.plans);
  const structureAllowed = new Set([...allBlocks.values()].filter(block => semanticPages.has(block.pageIndex) &&
    (!editableNodes || editableNodes.has(block.id)) && !VISUAL_BLOCK_KINDS.has(block.kind)).map(block => block.id));
  // Expose protected sentence plans for omitted text before the model edits it.
  for (const id of structureAllowed) if (!sentencePlans.has(id)) sentencePlans.set(id,
    planBlock(allBlocks.get(id)!, label => [...allBlocks.values()].find(block => block.label === label && ['figure', 'table'].includes(block.kind))?.id ?? null, snapshot.glossary));
  const limits = reviewLimits(deps.limits, deps.maxModelCalls);
  const plans = new Map(inputs.map(input => { const key = targetPlanKey(input.pageIndex, input.mode);
    const existing = snapshot.targetLayouts.find(p => p.pageIndex === input.pageIndex && p.mode === input.mode);
    return [key, validateTargetPlan(JSON.stringify(existing ?? { rules: [] }), input, deps.provider, deps.model)] as const; }));
  const initialPlans = new Map(plans);
  const history: Array<{ plans: Map<string, TargetLayoutPlan>; segments: Map<string, Segment[]>; blocks: Map<string, Block>; sentencePlans: Map<string, TranslationPlan> }> = [];
  const versions = new Map(inputs.map(input => [targetPlanKey(input.pageIndex, input.mode), 0]));
  const viewed = new Map<string, { version: number; turn: number }>();
  const segments = new Map<string, Segment[]>();
  const evidence: VisualReviewReport['evidence'] = [];
  const refs: Array<{ request: EvidenceRequest; image: RenderedEvidence; version: number; id: string }> = [];
  const cache = new Map<string, number>();
  let bytes = 0; let images = 0; let turn = -1;
  const pages = [...new Set(inputs.map(input => input.pageIndex))].sort((a, b) => a - b);
  const batchId = hashOf([inputs.map(input => input.layoutInputHash), nowIso()]);
  let invalidResponses = 0;
  let toolErrors = 0;
  const proposals = new Set<string>();
  const nextActions: Record<string, string> = {
    get_page_context: 'Use pageIndex or 1–10 pageIndices from the parsed document.',
    render_page: 'Use a valid page/mode and region. For pixel crops use a current evidenceId matching that page/mode; fetch current evidence if stale.',
    propose_revision: 'Use IDs and protected sentence plans already supplied and obey layout bounds. Correct the reported fields; a reclassified block needs all missing translations in the same proposal. Keep each source token unchanged. No part of a validation-rejected proposal was applied. Unsupported repairs belong in findings.',
    apply_layout_actions: 'Use assigned page/mode and real node IDs. Only reading mode supports same-page moves; anchorId must be another same-page node. Preserve adjacent keep bindings or explicitly reset their rules. Validation rejects the entire action batch.',
    get_layout_diagnostics: 'Use an assigned target pageIndex/mode. Geometry measurements are not proof of meaning.',
    undo_revision: 'Undo requires an accepted candidate edit. Inspect its returned evidence next turn.',
    render_candidate: 'Use an assigned page/mode, or omit both to view changed candidates. Automatic proposal images usually already suffice.',
    finish_review: 'Inspect any returned latest candidate images, then finish in a later response. Supply summary and unresolved arrays; use findings for page-specific issues.',
  };

  function context(pageIndex: number, full = false) {
    if (!Number.isSafeInteger(pageIndex) || !snapshot.pages[pageIndex] || !snapshot.pageBlocks[pageIndex]) throw new Error('页码不存在或尚未解析');
    return { pageIndex, previousPage: pageIndex > 0 ? pageIndex - 1 : null, nextPage: pageIndex + 1 < snapshot.pages.length ? pageIndex + 1 : null,
      blocks: snapshot.pageBlocks[pageIndex]!.filter((block, index, blocks) => full || !editableNodes || editableNodes.has(block.id)
        || [blocks[index - 1], blocks[index + 1]].some(neighbour => neighbour && editableNodes.has(neighbour.id))).map(original => { const block = blockChanges.get(original.id) ?? original; return ({ nodeId: block.id, kind: block.kind, bbox: block.bbox, source: block.sourceText,
        level: block.level, captionOf: block.captionOf, structureEditable: structureAllowed.has(block.id),
        sentenceEditable: (!editableNodes || editableNodes.has(block.id)) && semanticPages.has(pageIndex) && !!sentencePlans.get(block.id)?.sentences.length && isTranslatable(block.kind),
        target: segmentsText(segments.get(block.id) ?? snapshot.translations[block.id]?.segments ?? []),
        sentences: (!editableNodes || editableNodes.has(block.id)) ? sentencePlans.get(block.id)?.sentences.map(sentence => ({ ...sentence,
          target: segmentsText((segments.get(block.id) ?? snapshot.translations[block.id]?.segments ?? []).filter(s => s.sentenceId === sentence.id)) })) : undefined }); }),
      layouts: [...plans.values()].filter(plan => plan.pageIndex === pageIndex).map(plan => ({ mode: plan.mode, rules: plan.rules, readingOrder: plan.readingOrder })),
      annotations: snapshot.annotations.filter(note => snapshot.pageBlocks[pageIndex]!.some(block => block.id === note.nodeId)) };
  }
  function candidateSnapshot(): DocumentSnapshot {
    const translations = { ...snapshot.translations };
    for (const [id, value] of segments) translations[id] = { ...translations[id]!, segments: value, state: 'committed' };
    return { ...snapshot, translations, pageBlocks: snapshot.pageBlocks.map(page => page?.map(block => blockChanges.get(block.id) ?? block) ?? null), annotations: snapshot.annotations.map(note => note.side === 'target' && segments.has(note.nodeId)
      ? { ...note, span: mapSpan(note.sourceSpan ?? null, 'source', segments.get(note.nodeId)!).span, reanchored: true } : note),
      targetLayouts: [...snapshot.targetLayouts.filter(plan => !byKey.has(targetPlanKey(plan.pageIndex, plan.mode))), ...plans.values()] };
  }
  async function render(request: EvidenceRequest): Promise<ToolResultMessage['content']> {
    context(request.pageIndex);
    if (!['source', 'faithful', 'reading'].includes(request.mode)) throw new Error('截图模式无效');
    if (request.scale !== undefined && (!Number.isFinite(request.scale) || request.scale < 1 || request.scale > 2)) throw new Error('截图比例须为 1–2');
    if (request.region && (request.region.length !== 4 || request.region.some(n => !Number.isFinite(n)) || request.region[0] < 0 || request.region[1] < 0
      || request.region[2] <= request.region[0] || request.region[3] <= request.region[1])) throw new Error('截图区域无效');
    const key = targetPlanKey(request.pageIndex, request.mode as TargetPlanInput['mode']);
    const version = request.mode === 'source' ? 0 : versions.get(key) ?? 0;
    const cacheKey = hashOf([{ ...request, scale: request.scale ?? 1.5 }, version]);
    const cached = cache.get(cacheKey);
    if (cached !== undefined) return [{ type: 'text', text: JSON.stringify({ evidenceId: refs[cached]!.id, request, version,
      reused: true, instruction: 'This exact image is already supplied earlier in this conversation.' }) }];
    if (images >= limits.reviewMaxScreenshots) throw new Error('截图预算已达到，请结束检查');
    let image: RenderedEvidence;
    try { image = await deps.render(candidateSnapshot(), request); }
    catch (error) { throw new Error(`第 ${request.pageIndex + 1} 页 ${request.mode} 截图失败：${error instanceof Error ? error.message : String(error)}`); }
    if (signal.aborted) throw new Error('视觉检查已取消');
    const size = Math.ceil(image.data.length * .75);
    if (!image.data || bytes + size > limits.reviewMaxImageBytes) throw new Error('截图输入大小达到上限');
    images++; bytes += size;
    const id = `e${refs.length + 1}`;
    cache.set(cacheKey, refs.length); refs.push({ request, image, version, id });
    evidence.push({ pageIndex: request.pageIndex, mode: request.mode, candidate: version > 0 });
    if (!request.region && byKey.has(key)) viewed.set(key, { version, turn });
    return [{ type: 'text', text: JSON.stringify({ evidenceId: id, ...request, version, candidate: version > 0,
      width: image.width, height: image.height, nodes: image.nodes, diagnostics: image.diagnostics, layoutDiagnostics: image.layoutDiagnostics, coordinates: image.coordinates }) },
      { type: 'image', data: image.data, mimeType: image.mimeType }];
  }
  async function renderChanged(): Promise<ToolResultMessage['content']> {
    const content: ToolResultMessage['content'] = [];
    for (const input of inputs) { const key = targetPlanKey(input.pageIndex, input.mode);
      if (viewed.get(key)?.version !== versions.get(key)) content.push(...await render(assignedRequest(input.pageIndex, input.mode))); }
    return content.length ? content : [{ type: 'text', text: 'Current assigned views already have evidence at the required scope; no duplicate images needed.' }];
  }
  function assignedRequest(pageIndex: number, mode: EvidenceRequest['mode']): EvidenceRequest {
    const nodeIds = deps.focus?.nodeIds.filter(id => snapshot.pageBlocks[pageIndex]?.some(block => block.id === id));
    return { pageIndex, mode, ...(nodeIds?.length ? { nodeIds, scale: 1.5 } : {}) };
  }

  const messages: Message[] = [{ role: 'user', timestamp: Date.now(), content: JSON.stringify({ task: 'visualReview', workflow: deps.focus ? 'defect-v3' : 'batch-v2',
    phase: deps.focus ? 'repair' : 'review', focus: deps.focus, promptVersion: REVIEW_PROMPT_VERSION,
    pageIndex: inputs[0]!.pageIndex, mode: inputs[0]!.mode, pages: snapshot.pages.length, assignedViews: inputs.map(i => ({ pageIndex: i.pageIndex, mode: i.mode })),
    semanticPages: [...semanticPages], capabilities: { sentencePatches: true, pageModeLayoutRules: true, contextFromOtherPages: true,
      sourceReclassification: structureAllowed.size > 0, captionAssociation: structureAllowed.size > 0, missingSentenceTranslation: semanticPages.size > 0, protectedObjectRepair: false, blockReordering: false,
      readingViewReordering: inputs.some(input => input.mode === 'reading'), layoutActions: true, candidateUndo: true, measuredLayoutDiagnostics: true, tableRestructuring: false, freePagination: false,
      layoutBounds: { fontScale: [.85, 1.1], lineHeight: [1.2, 1.6], gapBefore: [0, 16],
        constraints: 'minFontScale <= preferredFontScale (defaults .85 and 1); keepWithNext only the immediately following block; non-translatable regions allow only gapBefore/keepWithNext.' } },
    outline: snapshot.outline, glossary: snapshot.glossary, currentPage: context(inputs[0]!.pageIndex),
    batchPages: pages.filter(page => page !== inputs[0]!.pageIndex).map(page => context(page)), limits: { turns: deps.focus?.maxTurns ?? limits.reviewMaxTurns, screenshots: limits.reviewMaxScreenshots } }) }];
  for (const pageIndex of pages) {
    if (semanticPages.has(pageIndex)) messages.push({ role: 'user', timestamp: Date.now(), content: await render(assignedRequest(pageIndex, 'source')) });
    for (const input of inputs.filter(i => i.pageIndex === pageIndex)) messages.push({ role: 'user', timestamp: Date.now(), content: await render(assignedRequest(pageIndex, input.mode)) });
  }

  for (turn = 0; turn < Math.min(limits.reviewMaxTurns, deps.focus?.maxTurns ?? limits.reviewMaxTurns); turn++) {
    if (signal.aborted) throw new Error('视觉检查已取消');
    deps.progress(turn + 1);
    messages.push({ role: 'user', timestamp: Date.now(), content: JSON.stringify({ taskControl: deps.focus ? 'repair' : 'review',
      modelCallsRemaining: Math.min(limits.reviewMaxTurns, deps.focus?.maxTurns ?? limits.reviewMaxTurns) - turn,
      candidateNeedsInspection: inputs.some(input => { const key = targetPlanKey(input.pageIndex, input.mode); const view = viewed.get(key);
        return !view || view.version !== versions.get(key) || view.turn === turn - 1 && versions.get(key)! > 0; }),
      nextAction: 'Inspect supplied candidate evidence and finish if resolved; use findings for remaining issues. Reserve a later response to verify any new edit.' }) });
    const result = await deps.call({ system: repairSystem(!!deps.focus), user: 'visualReview', messages, tools,
      maxOutputTokens: limits.reviewMaxOutputTokens, reasoningEffort: deps.focus
        ? reasoningForTask(limits, deps.focus.complex ? 'complex-repair' : 'repair', toolErrors >= 2) : limits.reviewReasoningEffort, timeoutMs: limits.requestTimeoutMs });
    if (signal.aborted) throw new Error('视觉检查已取消');
    if (result.stopReason !== 'stop' || !result.assistant) throw new Error(result.error?.message ?? '模型未返回完整工具响应');
    messages.push(result.assistant);
    const calls = result.assistant.content.filter((part): part is ToolCall => part.type === 'toolCall');
    if (!calls.length || calls.length > 4) {
      invalidResponses++;
      const feedback = JSON.stringify({ code: 'review_protocol_error', executed: false,
        message: `Expected 1–4 tool calls, received ${calls.length}.`,
        nextAction: calls.length ? 'Batch related changes in one propose_revision and send at most 4 calls. None of these calls was executed.'
          : 'Call a supplied tool directly. If the supplied screenshots are adequate, call finish_review with summary and unresolved: []; otherwise inspect or revise.',
        permittedTools: tools.map(tool => tool.name) });
      for (const call of calls) messages.push({ role: 'toolResult', toolCallId: call.id, toolName: call.name,
        content: [{ type: 'text', text: feedback }], isError: true, timestamp: Date.now() });
      if (!calls.length) messages.push({ role: 'user', content: feedback, timestamp: Date.now() });
      if (invalidResponses >= 3) throw new Error('审校连续 3 次未遵循工具协议，现有内容已保留');
      continue;
    }
    invalidResponses = 0;
    let finished: { summary: string; unresolved: string[]; findings: Array<{ pageIndex: number; mode: string; unresolved: string[] }> } | null = null;
    for (const call of calls) {
      let content: ToolResultMessage['content']; let isError = false; let candidateUpdated = false;
      try {
        if (finished) throw new Error('检查已结束');
        if (JSON.stringify(call.arguments).length > 128000) throw new Error('工具参数过大');
        if (!call.arguments || typeof call.arguments !== 'object' || Array.isArray(call.arguments)) throw new Error('工具参数须为对象');
        const a = call.arguments as Record<string, any>;
        if (call.name === 'get_page_context') {
          const indices = a.pageIndices ?? [a.pageIndex];
          if (!Array.isArray(indices) || !indices.length || indices.length > 10) throw new Error('上下文页码数组无效');
          content = [{ type: 'text', text: JSON.stringify(indices.length === 1 ? context(indices[0], true) : indices.map(page => context(page, true))) }];
        } else if (call.name === 'render_page') {
          const request: EvidenceRequest = { pageIndex: a.pageIndex, mode: a.mode, region: a.region, scale: a.scale };
          if (a.regionEvidenceId !== undefined) {
            const ref = refs.find(ref => ref.id === a.regionEvidenceId);
            const current = a.mode === 'source' ? 0 : versions.get(targetPlanKey(a.pageIndex, a.mode)) ?? 0;
            if (!ref || !request.region || ref.request.pageIndex !== request.pageIndex || ref.request.mode !== request.mode || ref.version !== current || !ref.image.coordinates) throw new Error('裁剪证据或候选版本不匹配');
            if (request.region.length !== 4 || request.region.some(n => typeof n !== 'number' || !Number.isFinite(n))) throw new Error('裁剪像素区域无效');
            const c = ref.image.coordinates;
            request.region = request.region.map((n, i) => Math.max(0, (n - c.pageOriginInImage[i % 2]!) / c.pixelsPerPageUnit[i % 2]!)) as unknown as EvidenceRequest['region'];
          }
          content = await render(request);
        } else if (call.name === 'get_layout_diagnostics') {
          const key = targetPlanKey(a.pageIndex, a.mode);
          if (!byKey.has(key)) throw new Error('仅检查已分配的目标页面和模式');
          const ref = [...refs].reverse().find(ref => ref.request.pageIndex === a.pageIndex && ref.request.mode === a.mode && ref.version === versions.get(key));
          if (!ref) await render(assignedRequest(a.pageIndex, a.mode));
          const current = ref ?? refs.at(-1)!;
          content = [{ type: 'text', text: JSON.stringify({ evidenceId: current.id, version: current.version,
            layoutDiagnostics: current.image.layoutDiagnostics ?? [], diagnostics: current.image.diagnostics,
            geometry: current.image.geometry, readingOrder: plans.get(key)?.readingOrder ?? byKey.get(key)!.blocks.map(block => block.id),
            note: 'No measured findings does not certify translation or document quality.' }) }];
        } else if (call.name === 'undo_revision') {
          const previous = history.pop();
          if (!previous) throw new Error('没有可撤销的候选修改');
          const changed = inputs.filter(input => { const key = targetPlanKey(input.pageIndex, input.mode);
            return layoutChangedNodes(previous.plans.get(key), plans.get(key)!, input.blocks).length || input.blocks.some(block =>
              JSON.stringify(previous.segments.get(block.id)) !== JSON.stringify(segments.get(block.id)) || JSON.stringify(previous.blocks.get(block.id)) !== JSON.stringify(blockChanges.get(block.id))); });
          plans.clear(); for (const entry of previous.plans) plans.set(...entry);
          segments.clear(); for (const entry of previous.segments) segments.set(...entry);
          blockChanges.clear(); for (const entry of previous.blocks) blockChanges.set(...entry);
          sentencePlans.clear(); for (const entry of previous.sentencePlans) sentencePlans.set(...entry);
          proposals.clear(); // Explicit undo permits deliberately retrying a former action from the restored state.
          for (const input of changed) { const key = targetPlanKey(input.pageIndex, input.mode); versions.set(key, versions.get(key)! + 1); }
          candidateUpdated = changed.length > 0;
          content = [{ type: 'text', text: JSON.stringify({ undone: true, remainingUndoSteps: history.length }) }, ...await renderChanged()];
        } else if (call.name === 'propose_revision' || call.name === 'apply_layout_actions') {
          if (call.name === 'apply_layout_actions' && Object.keys(a).some(key => key !== 'actions')) throw new Error('布局动作调用仅接受 actions');
          const fingerprint = hashOf(call.arguments);
          if (deps.focus && proposals.has(fingerprint)) throw new Error('相同提案已尝试，未产生新的进展；请改变方案或在 findings 中记录未解决原因');
          proposals.add(fingerprint);
          const edits = a.translations ?? []; const layouts = call.name === 'apply_layout_actions'
            ? applyLayoutActions(a.actions, byKey, plans, new Map([...allBlocks, ...blockChanges]), editableNodes, deps.provider, deps.model)
            : a.layouts ?? (a.rules ? [{ pageIndex: inputs[0]!.pageIndex, mode: inputs[0]!.mode, rules: a.rules }] : []);
          if (!Array.isArray(edits) || !Array.isArray(layouts) || edits.length > sentencePlans.size || layouts.length > inputs.length) throw new Error('修改数组无效');
          const nextBlocks = new Map(blockChanges);
          const nextSentencePlans = new Map(sentencePlans);
          const nextSegments = new Map(segments); const nextPlans = new Map(plans);
          for (const block of patchStructure(a.structure ?? [], new Map([...allBlocks, ...blockChanges]), structureAllowed)) {
            const original = allBlocks.get(block.id)!;
            if (block.kind === original.kind && block.level === original.level && block.captionOf === original.captionOf) nextBlocks.delete(block.id);
            else nextBlocks.set(block.id, block);
            // The leading caption reference and its persisted protected object must
            // point at the corrected visual, not a stale association in the old plan.
            if (block.kind === 'caption') {
              const plan = sentencePlans.get(block.id)!;
              const objects = { ...plan.objects };
              const displays = new Set<string>();
              for (const [token, inline] of Object.entries(objects)) if (inline.type === 'figureRef' && plan.sentences[0]?.range[0] === 0 && plan.sentences[0].source.trimStart().startsWith(token)) {
                objects[token] = { ...inline, target: block.captionOf! }; displays.add(inline.display);
              }
              nextSentencePlans.set(block.id, { ...plan, objects });
              const existing = nextSegments.get(block.id) ?? snapshot.translations[block.id]?.segments;
              if (existing) {
                const values = existing.map(segment => ({ ...segment, inlines: segment.inlines.map(inline => inline.type === 'figureRef' && displays.has(inline.display)
                  ? { ...inline, target: block.captionOf! } : inline) }));
                if (JSON.stringify(values) !== JSON.stringify(snapshot.translations[block.id]?.segments)) nextSegments.set(block.id, values);
                else nextSegments.delete(block.id);
              }
            }
          }
          const seen = new Set<string>(); const errors: string[] = [];
          for (const edit of edits) {
            const id = edit?.nodeId; const original = nextSentencePlans.get(id);
            const block = nextBlocks.get(id) ?? allBlocks.get(id);
            if (!original || !block || !isTranslatable(block.kind) || !semanticPages.has(block.pageIndex) || seen.has(id) || (editableNodes && !editableNodes.has(id))) throw new Error('译文节点未知、重复、未重分类或不属于本批次语义检查范围');
            seen.add(id);
            if (!Array.isArray(edit.sentences) || !edit.sentences.length || edit.sentences.length > original.sentences.length) throw new Error('句子修改数组无效');
            const existing = nextSegments.get(id) ?? snapshot.translations[id]?.segments ?? [];
            const values = original.sentences.map(sentence => existing.find(segment => segment.sentenceId === sentence.id));
            const sentenceIds = new Set<string>();
            for (const patch of edit.sentences) {
              const index = original.sentences.findIndex(sentence => sentence.id === patch?.sentenceId);
              if (index < 0 || sentenceIds.has(patch.sentenceId) || typeof patch.target !== 'string' || patch.target.length > 32000) throw new Error('句子编号或内容无效');
              sentenceIds.add(patch.sentenceId);
              const checked = checkSentence(original, original.sentences[index]!, index, patch.target);
              if (!checked.ok) errors.push(`${id}/${patch.sentenceId}: ${checked.problem}; protected source: ${original.sentences[index]!.source}`);
              else values[index] = checked.segment;
            }
            if (values.some(value => !value)) errors.push(`${id}: 必须在同一次提案中补齐全部缺失句子`);
            else if (JSON.stringify(values) === JSON.stringify(snapshot.translations[id]?.segments)) nextSegments.delete(id); else nextSegments.set(id, values as Segment[]);
          }
          for (const [id] of nextBlocks) {
            const values = nextSegments.get(id) ?? snapshot.translations[id]?.segments ?? [];
            if (sentencePlans.get(id)!.sentences.some(sentence => !values.some(segment => segment.sentenceId === sentence.id))) errors.push(`${id}: 重分类必须同时补齐译文`);
          }
          if (errors.length) throw new Error(`Entire proposal rejected:\n${errors.join('\n')}`);
          const seenLayouts = new Set<string>();
          for (const layout of layouts) {
            const key = targetPlanKey(layout.pageIndex, layout.mode); const input = byKey.get(key);
            if (!Number.isSafeInteger(layout.pageIndex) || !input || seenLayouts.has(key)) throw new Error('排版页面/模式未知或重复');
            if (editableNodes && call.name !== 'apply_layout_actions' && (!Array.isArray(layout.rules) || layout.rules.some((rule: { nodeId: string }) => !editableNodes.has(rule.nodeId)))) throw new Error('排版修改超出缺陷任务范围');
            const rules = editableNodes && call.name !== 'apply_layout_actions' ? [...nextPlans.get(key)!.rules.filter(rule => !editableNodes.has(rule.nodeId)), ...layout.rules] : layout.rules;
            const readingOrder = layout.readingOrder ?? nextPlans.get(key)?.readingOrder;
            if (editableNodes && readingOrder && call.name !== 'apply_layout_actions') {
              const oldOrder = nextPlans.get(key)?.readingOrder ?? input.blocks.map(block => block.id);
              if (readingOrder.some((id: string, index: number) => oldOrder[index] !== id && !editableNodes.has(id))) throw new Error('阅读顺序修改超出缺陷任务范围');
            }
            seenLayouts.add(key); nextPlans.set(key, validateTargetPlan(JSON.stringify({ rules, readingOrder }), { ...input, blocks: input.blocks.map(block => nextBlocks.get(block.id) ?? block) }, deps.provider, deps.model));
          }
          const changed = new Set<string>();
          for (const input of inputs) { const key = targetPlanKey(input.pageIndex, input.mode);
            const textChanged = input.blocks.some(block => JSON.stringify(nextSegments.get(block.id)) !== JSON.stringify(segments.get(block.id)) ||
              JSON.stringify(nextBlocks.get(block.id) ?? block) !== JSON.stringify(blockChanges.get(block.id) ?? block));
            if (textChanged || layoutChangedNodes(plans.get(key), nextPlans.get(key)!, input.blocks).length) changed.add(key); }
          if (deps.focus && !changed.size) throw new Error('提案与当前候选相同，未产生修改；请结束并记录仍未解决的问题，或提交不同的有效修复');
          if (changed.size) {
            history.push({ plans: new Map(plans), segments: new Map(segments), blocks: new Map(blockChanges), sentencePlans: new Map(sentencePlans) });
            if (history.length > 20) history.shift();
          }
          segments.clear(); for (const entry of nextSegments) segments.set(...entry);
          blockChanges.clear(); for (const entry of nextBlocks) blockChanges.set(...entry);
          sentencePlans.clear(); for (const entry of nextSentencePlans) sentencePlans.set(...entry);
          plans.clear(); for (const entry of nextPlans) plans.set(...entry);
          for (const key of changed) versions.set(key, versions.get(key)! + 1);
          candidateUpdated = changed.size > 0;
          content = [{ type: 'text', text: JSON.stringify({ changedNodes: [...new Set([...segments.keys(), ...blockChanges.keys(), ...inputs.flatMap(input => layoutChangedNodes(initialPlans.get(targetPlanKey(input.pageIndex, input.mode)), plans.get(targetPlanKey(input.pageIndex, input.mode))!, input.blocks))])], changedViews: [...changed],
            instruction: 'Affected candidate images follow; these may be node crops with neighbours and displaced content. Examine them next turn; request a larger view only if needed.' }) }, ...await renderChanged()];
        } else if (call.name === 'render_candidate') {
          content = a.pageIndex === undefined ? await renderChanged() : await render({ pageIndex: a.pageIndex, mode: a.mode ?? inputs[0]!.mode });
        } else if (call.name === 'finish_review') {
          for (const input of inputs) { const key = targetPlanKey(input.pageIndex, input.mode); const view = viewed.get(key);
            if (!view || view.version !== versions.get(key) || view.turn >= turn) throw new Error('须在下一轮查看所有最新候选，检查未完成'); }
          const validIssues = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 30 && v.every(s => typeof s === 'string' && s.length <= 2000);
          if (typeof a.summary !== 'string' || !a.summary.trim() || a.summary.length > 2000 || !validIssues(a.unresolved)) throw new Error('检查结论格式无效');
          const findings = a.findings ?? [];
          if (!Array.isArray(findings) || findings.length > inputs.length || findings.some(f => !byKey.has(targetPlanKey(f.pageIndex, f.mode)) || !validIssues(f.unresolved))) throw new Error('页面问题数组无效');
          finished = { summary: a.summary, unresolved: a.unresolved, findings };
          content = [{ type: 'text', text: 'Batch accepted for revision-fenced local validation.' }];
        } else throw new Error('未知检查工具');
      } catch (error) { toolErrors++; isError = true; content = [{ type: 'text', text: JSON.stringify({ code: candidateUpdated ? 'candidate_render_error' : 'review_tool_error', candidateUpdated,
        message: error instanceof Error ? error.message : String(error),
        nextAction: candidateUpdated ? 'The private candidate changed but its screenshots are incomplete. Use render_candidate to view it; do not repeat the proposal. Live content is unchanged.'
          : nextActions[call.name] ?? `Use a supplied tool: ${tools.map(tool => tool.name).join(', ')}.` }) }]; }
      messages.push({ role: 'toolResult', toolCallId: call.id, toolName: call.name, content, isError, timestamp: Date.now() });
    }
    if (finished) return { plans: [...plans.values()], segments, blocks: [...blockChanges.values()], translationPlans: new Map([...segments.keys()].map(id => [id, sentencePlans.get(id)!])), reports: inputs.map(input => ({ pageIndex: input.pageIndex, mode: input.mode,
      inputHash: input.layoutInputHash, summary: finished!.summary, unresolved: [...finished!.unresolved,
        ...finished!.findings.filter(f => f.pageIndex === input.pageIndex && f.mode === input.mode).flatMap(f => f.unresolved)],
      evidence, changedNodes: [...new Set([...segments.keys(), ...blockChanges.keys(), ...layoutChangedNodes(initialPlans.get(targetPlanKey(input.pageIndex, input.mode)), plans.get(targetPlanKey(input.pageIndex, input.mode))!, input.blocks)])].filter(id => input.blocks.some(block => block.id === id)), completedAt: nowIso(),
      workflow: 'batch-v2', batchId, rounds: turn + 1, coveredPages: pages, semanticReviewed: semanticPages.has(input.pageIndex) })) };
  }
  throw new Error('视觉检查达到轮数上限，现有内容已保留');
}
