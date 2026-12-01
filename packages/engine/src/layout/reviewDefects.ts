import type { Message, Tool, ToolCall } from '@earendil-works/pi-ai';
import { VISUAL_BLOCK_KINDS, mapSpan, reasoningForTask, segmentsText, targetPlanKey,
  type Block, type DocumentSnapshot, type EvidenceRequest, type RenderedEvidence, type Segment, type VisualReviewReport } from '@babelpaper/core';
import { hashOf, nowIso } from '../util';
import { reviewBatch, type BatchReviewCandidate, type BatchReviewDeps } from './reviewBatch';
import { validateTargetPlan } from './targetPlan';
import { layoutChangedNodes } from './layoutActions';
import { inspectCoverage } from './coverage';
import { REVIEW_PROMPT_VERSION, SCAN_SYSTEM } from './reviewPrompts';
import { reviewLimits } from './reviewBudget';

const kinds = ['translation', 'layout', 'continuation', 'source-structure', 'table-structure', 'protected-object'] as const;
type Defect = { nodeIds: string[]; mode: 'faithful' | 'reading'; kind: typeof kinds[number]; description: string };
const unsupported = new Set<string>(['table-structure', 'protected-object']);
const semanticDefect = (kind: string) => ['translation', 'continuation', 'source-structure'].includes(kind);
const string = { type: 'string' };
const scanTools: Tool[] = [
  { name: 'finish_scan', description: 'Return concrete model-detected defects with stable node IDs. An empty array adds no model findings; independent coverage issues still remain. Do not propose edits during scanning.',
    parameters: { type: 'object', properties: { summary: string, defects: { type: 'array', maxItems: 32, items: { type: 'object',
      properties: { nodeIds: { type: 'array', minItems: 1, maxItems: 12, items: string }, mode: { type: 'string', enum: ['faithful', 'reading'] },
        kind: { type: 'string', enum: [...kinds] }, description: string }, required: ['nodeIds', 'mode', 'kind', 'description'], additionalProperties: false } } },
      required: ['summary', 'defects'], additionalProperties: false } },
  { name: 'get_page_context', description: 'Read exact source/target text on a neighbouring parsed page. These are read-only observations.',
    parameters: { type: 'object', properties: { pageIndex: { type: 'integer' } }, required: ['pageIndex'], additionalProperties: false } },
  { name: 'render_page', description: 'Inspect a page, or request nodeIds for a current high-detail crop including neighbours. Full pages are already supplied.',
    parameters: { type: 'object', properties: { pageIndex: { type: 'integer' }, mode: { type: 'string', enum: ['source', 'faithful', 'reading'] },
      nodeIds: { type: 'array', minItems: 1, maxItems: 12, items: string } }, required: ['pageIndex', 'mode'], additionalProperties: false } },
];

/** Scan once, then drain a conflict-grouped defect queue with fresh, local repair contexts. */
export async function reviewDefects(deps: BatchReviewDeps): Promise<BatchReviewCandidate> {
  const limits = reviewLimits(deps.limits, deps.maxModelCalls);
  const pages = [...new Set(deps.inputs.map(input => input.pageIndex))];
  const semanticPages = new Set(deps.inputs.filter(input => input.mode === 'faithful').map(input => input.pageIndex));
  const coverage = inspectCoverage(deps.snapshot, deps.plans, semanticPages);
  const blocks = new Map(deps.snapshot.pageBlocks.flatMap(page => page ?? []).map(block => [block.id, block]));
  const byKey = new Map(deps.inputs.map(input => [targetPlanKey(input.pageIndex, input.mode), input]));
  const evidence: VisualReviewReport['evidence'] = [];
  const images = new Map<string, RenderedEvidence>();
  const latestImages = new Map<string, RenderedEvidence>();
  const scanEvidence = new Map<string, string>();
  let calls = 0;
  let screenshotCount = 0;
  let screenshotBytes = 0;
  const call: BatchReviewDeps['call'] = async request => {
    if (deps.signal.aborted) throw new Error('视觉检查已取消');
    if (calls >= limits.reviewMaxTurns) throw new Error('本批审校达到交互上限');
    const phase = JSON.parse(request.messages![0]!.content as string).phase as 'scan' | 'repair';
    deps.progress(++calls, phase);
    return deps.call(request);
  };
  // Images and bytes are accounted across scan and repair conversations, including cached retransmissions.
  const render: BatchReviewDeps['render'] = async (snapshot, request) => {
    if (deps.signal.aborted) throw new Error('视觉检查已取消');
    if (screenshotCount >= limits.reviewMaxScreenshots) throw new Error('本批审校截图预算已达到');
    const key = `${request.pageIndex}:${request.mode}`;
    const reference = images.get(key);
    const result = snapshot === deps.snapshot && !request.nodeIds && !request.region && !request.scale && reference
      ? reference : await deps.render(snapshot, { ...request, ...(request.nodeIds && reference?.geometry ? { referenceGeometry: reference.geometry } : {}) });
    if (deps.signal.aborted) throw new Error('视觉检查已取消');
    const bytes = Math.ceil(result.data.length * .75);
    if (screenshotBytes + bytes > limits.reviewMaxImageBytes) throw new Error('本批审校图片大小预算已达到');
    screenshotCount++; screenshotBytes += bytes;
    latestImages.set(key, result);
    if (!request.nodeIds && !request.region && snapshot === deps.snapshot) images.set(key, result);
    evidence.push({ pageIndex: request.pageIndex, mode: request.mode, candidate: snapshot !== deps.snapshot });
    return result;
  };
  function context(pageIndex: number) {
    if (!Number.isSafeInteger(pageIndex) || !deps.snapshot.pages[pageIndex] || !deps.snapshot.pageBlocks[pageIndex]) throw new Error('页码不存在或未解析');
    return { pageIndex, blocks: deps.snapshot.pageBlocks[pageIndex]!.map(block => ({ nodeId: block.id, kind: block.kind,
      source: block.sourceText, target: segmentsText(deps.snapshot.translations[block.id]?.segments ?? []),
      editable: semanticPages.has(pageIndex) && deps.plans.has(block.id) })),
      annotations: deps.snapshot.annotations.filter(note => blocks.get(note.nodeId)?.pageIndex === pageIndex) };
  }
  async function capture(request: EvidenceRequest): Promise<Extract<Message, { role: 'user' }>['content']> {
    context(request.pageIndex);
    if (!['source', 'faithful', 'reading'].includes(request.mode)) throw new Error('截图模式无效');
    if (request.nodeIds && (!Array.isArray(request.nodeIds) || !request.nodeIds.length || request.nodeIds.length > 12
      || request.nodeIds.some(id => blocks.get(id)?.pageIndex !== request.pageIndex))) throw new Error('截图节点不属于指定页面');
    const key = hashOf({ ...request, nodeIds: request.nodeIds?.slice().sort() });
    const previous = scanEvidence.get(key);
    if (previous) return [{ type: 'text', text: JSON.stringify({ evidenceId: previous, reused: true, instruction: 'This image is already present earlier in the scan conversation.' }) }];
    const image = await render(deps.snapshot, request);
    const evidenceId = `scan-${scanEvidence.size + 1}`; scanEvidence.set(key, evidenceId);
    return [{ type: 'text', text: JSON.stringify({ evidenceId, ...request, width: image.width, height: image.height,
      nodes: image.nodes, coordinates: image.coordinates, diagnostics: image.diagnostics, layoutDiagnostics: image.layoutDiagnostics }) }, { type: 'image', data: image.data, mimeType: image.mimeType }];
  }
  const messages: Message[] = [{ role: 'user', timestamp: Date.now(), content: JSON.stringify({ task: 'visualReview', workflow: 'defect-v3', phase: 'scan',
    promptVersion: REVIEW_PROMPT_VERSION,
    assignedViews: deps.inputs.map(input => ({ pageIndex: input.pageIndex, mode: input.mode })), semanticPages: [...semanticPages],
    pageIndex: pages[0], mode: deps.inputs[0]!.mode, coverageIssues: coverage, currentPage: context(pages[0]!), batchPages: pages.slice(1).map(context), glossary: deps.snapshot.glossary }) }];
  for (const pageIndex of pages) {
    if (semanticPages.has(pageIndex)) messages.push({ role: 'user', timestamp: Date.now(), content: await capture({ pageIndex, mode: 'source' }) });
    for (const input of deps.inputs.filter(input => input.pageIndex === pageIndex)) messages.push({ role: 'user', timestamp: Date.now(), content: await capture({ pageIndex, mode: input.mode }) });
  }
  let scan: { summary: string; defects: Defect[] } | undefined;
  for (let turn = 0; turn < Math.min(6, limits.reviewMaxTurns) && !scan; turn++) {
    messages.push({ role: 'user', timestamp: Date.now(), content: JSON.stringify({ taskControl: 'scan',
      modelCallsRemaining: Math.min(6 - turn, limits.reviewMaxTurns - calls),
      nextAction: 'Use existing evidence to finish_scan when ready; inspect more only for a specific unresolved detail.' }) });
    const result = await call({ system: SCAN_SYSTEM, user: 'visualReview', messages, tools: scanTools,
      maxOutputTokens: limits.reviewMaxOutputTokens, reasoningEffort: reasoningForTask(limits, 'scan'), timeoutMs: limits.requestTimeoutMs });
    if (deps.signal.aborted) throw new Error('视觉检查已取消');
    if (result.stopReason !== 'stop' || !result.assistant) throw new Error(result.error?.message ?? '扫描未完整返回');
    messages.push(result.assistant);
    const toolCalls = result.assistant.content.filter((part): part is ToolCall => part.type === 'toolCall');
    if (!toolCalls.length) { messages.push({ role: 'user', timestamp: Date.now(), content: 'Use finish_scan with summary and defects, or an inspection tool. Do not return prose only.' }); continue; }
    for (const tool of toolCalls) {
      let content: Exclude<Awaited<ReturnType<typeof capture>>, string>; let isError = false;
      try {
        if (toolCalls.length > 4) throw new Error('每次最多调用 4 个工具；本组未执行');
        if (scan) throw new Error('扫描已结束');
        const a = tool.arguments as Record<string, any>;
        if (!a || typeof a !== 'object' || Array.isArray(a) || JSON.stringify(a).length > 64000) throw new Error('工具参数无效');
        if (tool.name === 'get_page_context') content = [{ type: 'text', text: JSON.stringify(context(a.pageIndex)) }];
        else if (tool.name === 'render_page') content = await capture({ pageIndex: a.pageIndex, mode: a.mode, nodeIds: a.nodeIds }) as typeof content;
        else if (tool.name === 'finish_scan') {
          if (typeof a.summary !== 'string' || !a.summary.trim() || a.summary.length > 2000 || !Array.isArray(a.defects) || a.defects.length > 32) throw new Error('扫描须包含 summary 和最多 32 项 defects');
          const defects: Defect[] = [];
          for (const d of a.defects) {
            if (!d || !kinds.includes(d.kind) || !['faithful', 'reading'].includes(d.mode) || typeof d.description !== 'string' || !d.description.trim()
              || d.description.length > 2000 || !Array.isArray(d.nodeIds) || !d.nodeIds.length || d.nodeIds.length > 12
              || d.nodeIds.some((id: string) => !blocks.has(id) || !byKey.has(targetPlanKey(blocks.get(id)!.pageIndex, d.mode)))) throw new Error('缺陷须引用本批已分配页面/模式的真实节点');
            if (semanticDefect(d.kind) && (d.mode !== 'faithful' || d.nodeIds.some((id: string) => !semanticPages.has(blocks.get(id)!.pageIndex)))) throw new Error('语义或结构缺陷只能指向本批 faithful 页面');
            const value: Defect = { nodeIds: [...new Set<string>(d.nodeIds)], mode: d.mode, kind: d.kind, description: d.description };
            if (!defects.some(old => hashOf(old) === hashOf(value))) defects.push(value);
          }
          scan = { summary: a.summary, defects }; content = [{ type: 'text', text: 'Scan recorded; harness will prepare local repair tasks.' }];
        } else throw new Error('扫描阶段只提供 finish_scan、get_page_context 和 render_page');
      } catch (error) { isError = true; content = [{ type: 'text', text: JSON.stringify({ code: 'scan_tool_error',
        message: error instanceof Error ? error.message : String(error),
        nextAction: 'Correct only the invalid field using supplied node IDs and assigned views. finish_scan needs summary and defects; semantic/structure findings use faithful. Existing images remain available.' }) }]; }
      messages.push({ role: 'toolResult', toolCallId: tool.id, toolName: tool.name, content, isError, timestamp: Date.now() });
    }
  }
  if (!scan) throw new Error('扫描未收敛，未将页面标记为已完成');
  for (const issue of coverage) if (!scan.defects.some(defect => defect.kind === issue.kind && defect.nodeIds.includes(issue.nodeId))) {
    scan.defects.push({ nodeIds: [issue.nodeId], mode: 'faithful', kind: issue.kind, description: issue.description });
  }
  // Exact geometry failures must not disappear merely because a weak scan misses them.
  for (const input of deps.inputs) for (const issue of latestImages.get(targetPlanKey(input.pageIndex, input.mode))?.layoutDiagnostics ?? []) {
    const nodeIds = [...new Set(issue.nodeIds)];
    if (!nodeIds.length || nodeIds.some(id => blocks.get(id)?.pageIndex !== input.pageIndex)) continue;
    if (!scan.defects.some(defect => defect.kind === 'layout' && defect.mode === input.mode && nodeIds.every(id => defect.nodeIds.includes(id)))) {
      scan.defects.push({ nodeIds, mode: input.mode, kind: 'layout', description: `Measured ${issue.code}: ${issue.message}` });
    }
  }
  let state = deps.snapshot;
  const sentencePlans = new Map(deps.plans);
  const allBlockChanges = new Map<string, Block>();
  const allSegments = new Map<string, Segment[]>();
  const allPlans = new Map(deps.inputs.map(input => [targetPlanKey(input.pageIndex, input.mode),
    validateTargetPlan(JSON.stringify(state.targetLayouts.find(plan => plan.pageIndex === input.pageIndex && plan.mode === input.mode) ?? { rules: [] }), input, deps.provider, deps.model)]));
  const outcomes = new Map<Defect, { status: 'repaired' | 'unresolved' | 'unsupported'; reason: string }>();
  const queue: Defect[][] = [];
  for (const defect of scan.defects) {
    const semantic = semanticDefect(defect.kind);
    if (unsupported.has(defect.kind) || (semantic && defect.nodeIds.some(id => VISUAL_BLOCK_KINDS.has(blocks.get(id)!.kind)))) {
      outcomes.set(defect, { status: 'unsupported', reason: `${defect.description}（当前工具不支持此结构修复）` }); continue;
    }
    // Merge shared-node/continuation tasks. Other local tasks use the latest candidate sequentially.
    const affected = new Set(defect.nodeIds);
    const overlapping = queue.filter(group => group.some(d => d.nodeIds.some(id => affected.has(id))));
    // Small metadata repairs on the same page share one proposal and visual check.
    // This avoids a separate conversation for an abstract and its keywords.
    if (!overlapping.length && defect.kind === 'source-structure') {
      const pageIndex = blocks.get(defect.nodeIds[0]!)!.pageIndex;
      const related = queue.find(group => {
        const ids = [...new Set([...defect.nodeIds, ...group.flatMap(d => d.nodeIds)])];
        return group.every(d => d.kind === 'source-structure') && ids.length <= 4 &&
          ids.every(id => blocks.get(id)!.pageIndex === pageIndex) && ids.reduce((n, id) => n + blocks.get(id)!.sourceText.length, 0) <= 6000;
      });
      if (related) overlapping.push(related);
    }
    const merged = [defect, ...overlapping.flat()];
    for (const group of overlapping) queue.splice(queue.indexOf(group), 1);
    queue.push(merged);
  }
  for (const group of queue) {
    if (deps.signal.aborted) throw new Error('视觉检查已取消');
    const nodeIds = [...new Set(group.flatMap(d => d.nodeIds))];
    const repairInputs = deps.inputs.filter(input => group.some(d => d.nodeIds.some(id => blocks.get(id)!.pageIndex === input.pageIndex)
      && (semanticDefect(d.kind) || d.mode === input.mode))).map(input => ({ ...input, blocks: input.blocks.map(block => allBlockChanges.get(block.id) ?? block) }));
    try {
      if (calls >= limits.reviewMaxTurns - 1) throw new Error('本批剩余交互预算不足，保留待修复缺陷');
      const repaired = await reviewBatch({ ...deps, inputs: repairInputs, snapshot: state, plans: sentencePlans, render, call, progress() {},
        focus: { nodeIds, issues: group.map(d => d.description), complex: group.some(d => d.kind === 'continuation'), maxTurns: Math.min(6, limits.reviewMaxTurns - calls) } });
      if (deps.signal.aborted) throw new Error('视觉检查已取消');
      const changedNodes = new Set([...repaired.segments.keys(), ...(repaired.blocks ?? []).map(block => block.id)]);
      for (const plan of repaired.plans) {
        for (const id of layoutChangedNodes(allPlans.get(targetPlanKey(plan.pageIndex, plan.mode)), plan, deps.inputs.find(input => input.pageIndex === plan.pageIndex && input.mode === plan.mode)!.blocks)) changedNodes.add(id);
        const oldRules = allPlans.get(targetPlanKey(plan.pageIndex, plan.mode))!.rules;
        for (const rule of [...oldRules, ...plan.rules]) {
          if (JSON.stringify(oldRules.find(old => old.nodeId === rule.nodeId)) !== JSON.stringify(plan.rules.find(current => current.nodeId === rule.nodeId))) changedNodes.add(rule.nodeId);
        }
      }
      const unresolved = repaired.reports.flatMap(report => report.unresolved);
      for (const defect of group) {
        const changed = defect.nodeIds.some(id => changedNodes.has(id));
        const measuredRemaining = defect.kind === 'layout' ? [...new Set(defect.nodeIds.map(id => blocks.get(id)!.pageIndex))]
          .flatMap(page => latestImages.get(targetPlanKey(page, defect.mode))?.layoutDiagnostics ?? [])
          .filter(issue => issue.nodeIds.some(id => defect.nodeIds.includes(id))) : [];
        outcomes.set(defect, { status: changed && !unresolved.length && !measuredRemaining.length ? 'repaired' : 'unresolved',
          reason: unresolved.length ? [...new Set(unresolved)].join('; ') : measuredRemaining.length ? measuredRemaining.map(issue => `${issue.code}: ${issue.message}`).join('; ')
            : changed ? '' : '未产生有效修改，保留待确认缺陷' });
      }
      for (const [id, value] of repaired.segments) allSegments.set(id, value);
      for (const block of repaired.blocks ?? []) allBlockChanges.set(block.id, block);
      for (const [id, plan] of repaired.translationPlans ?? []) sentencePlans.set(id, plan);
      for (const plan of repaired.plans) allPlans.set(targetPlanKey(plan.pageIndex, plan.mode), plan);
      const translations = { ...state.translations };
      for (const [id, value] of repaired.segments) translations[id] = { ...translations[id]!, state: 'committed', segments: value };
      state = { ...state, translations, pageBlocks: state.pageBlocks.map(page => page?.map(block => allBlockChanges.get(block.id) ?? block) ?? null), targetLayouts: [...state.targetLayouts.filter(plan => !allPlans.has(targetPlanKey(plan.pageIndex, plan.mode))), ...allPlans.values()],
        annotations: state.annotations.map(note => note.side === 'target' && repaired.segments.has(note.nodeId)
          ? { ...note, span: mapSpan(note.sourceSpan ?? null, 'source', repaired.segments.get(note.nodeId)!).span, reanchored: true } : note) };
    } catch (error) {
      // Authentication/quota and cancellation remain session-level failures, never successful reports.
      const code = (error as { error?: { code?: string }; code?: string }).error?.code ?? (error as { code?: string }).code;
      if (deps.signal.aborted || code === 'auth' || code === 'quota') throw error;
      for (const defect of group) outcomes.set(defect, { status: 'unresolved', reason: String(error) });
    }
  }
  const batchId = hashOf([deps.inputs.map(input => input.layoutInputHash), nowIso(), 'defect-v3']);
  const remainingCoverage = inspectCoverage(state, sentencePlans, semanticPages);
  for (const issue of remainingCoverage) for (const defect of scan.defects.filter(defect => defect.nodeIds.includes(issue.nodeId))) {
    if (outcomes.get(defect)?.status === 'repaired') outcomes.set(defect, { status: 'unresolved', reason: issue.description });
  }
  return { plans: [...allPlans.values()], segments: allSegments, blocks: [...allBlockChanges.values()], translationPlans: new Map([...allSegments.keys()].map(id => [id, sentencePlans.get(id)!])), reports: deps.inputs.map(input => {
    const defects = scan!.defects.filter(d => d.nodeIds.some(id => blocks.get(id)!.pageIndex === input.pageIndex)
      && (semanticDefect(d.kind) || d.mode === input.mode));
    return { pageIndex: input.pageIndex, mode: input.mode, inputHash: input.layoutInputHash, summary: scan!.summary,
      unresolved: defects.filter(d => outcomes.get(d)!.status !== 'repaired').map(d => `${d.description}: ${outcomes.get(d)!.reason}`),
      defects: defects.map(d => ({ nodeIds: d.nodeIds, kind: d.kind, description: d.description, status: outcomes.get(d)!.status })),
      evidence, changedNodes: [...new Set([...allSegments.keys(), ...allBlockChanges.keys()])].filter(id => blocks.get(id)!.pageIndex === input.pageIndex), completedAt: nowIso(),
      workflow: 'defect-v3', batchId, rounds: calls, coveredPages: pages, semanticReviewed: semanticPages.has(input.pageIndex) };
  }) };
}
