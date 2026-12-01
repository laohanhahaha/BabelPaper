import { isTranslatable, readingOrderFor, targetPlanKey, type Block, type TargetLayoutPlan, type TargetLayoutRule } from '@babelpaper/core';
import { validateTargetPlan, type TargetPlanInput } from './targetPlan';

export interface LayoutAction {
  action: 'move_before' | 'move_after' | 'set_typography' | 'set_spacing' | 'keep_with_next' | 'reset_block';
  pageIndex: number;
  mode: 'faithful' | 'reading';
  nodeId: string;
  anchorId?: string;
  preferredFontScale?: number;
  minFontScale?: number;
  lineHeight?: number;
  gapBefore?: number;
  overflow?: 'shrink' | 'expand';
}

/** Compile small semantic actions into validated plans; never mutates the supplied plans. */
export function applyLayoutActions(raw: unknown, inputs: Map<string, TargetPlanInput>, plans: Map<string, TargetLayoutPlan>,
  blocks: Map<string, Block>, editable: Set<string> | null, provider: string, model: string): TargetLayoutPlan[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > 32) throw new Error('布局动作须为 1–32 项');
  const next = new Map(plans); const touched = new Set<string>();
  for (const value of raw) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('布局动作格式无效');
    const a = value as LayoutAction;
    const allowed = new Set(['action', 'pageIndex', 'mode', 'nodeId', ...({ move_before: ['anchorId'], move_after: ['anchorId'], keep_with_next: ['anchorId'],
      set_typography: ['preferredFontScale', 'minFontScale', 'lineHeight', 'overflow'], set_spacing: ['gapBefore'], reset_block: [] }[a.action] ?? [])]);
    if (Object.keys(value).some(key => !allowed.has(key))) throw new Error('布局动作包含不适用的参数');
    const key = targetPlanKey(a.pageIndex, a.mode); const input = inputs.get(key); const plan = next.get(key);
    if (!Number.isSafeInteger(a.pageIndex) || !input || !plan || !input.blocks.some(block => block.id === a.nodeId)
      || editable && !editable.has(a.nodeId)) throw new Error('布局动作超出可编辑页面或节点范围');
    const currentBlocks = input.blocks.map(block => blocks.get(block.id) ?? block);
    let order = readingOrderFor(currentBlocks, plan).map(block => block.id);
    let rules = plan.rules.map(rule => ({ ...rule }));
    const rule = { ...rules.find(rule => rule.nodeId === a.nodeId), nodeId: a.nodeId } as TargetLayoutRule;
    if (a.action === 'move_before' || a.action === 'move_after') {
      if (a.mode !== 'reading') throw new Error('块移动仅支持阅读模式，本轮不改变原版坐标或跨页分页');
      if (!a.anchorId || a.anchorId === a.nodeId || !order.includes(a.anchorId)) throw new Error('移动锚点须为同页的另一个节点');
      order = order.filter(id => id !== a.nodeId);
      order.splice(order.indexOf(a.anchorId) + (a.action === 'move_after' ? 1 : 0), 0, a.nodeId);
      // Existing keep bindings must not be silently discarded by a move.
    } else if (a.action === 'reset_block') {
      rules = rules.filter(rule => rule.nodeId !== a.nodeId);
    } else {
      if (a.action === 'set_typography') {
        if (!isTranslatable(blocks.get(a.nodeId)!.kind)) throw new Error('图表与公式不能修改文字样式');
        if (['preferredFontScale', 'minFontScale', 'lineHeight', 'overflow'].every(key => !(key in a))) throw new Error('请提供至少一个文字样式参数');
        for (const field of ['preferredFontScale', 'minFontScale', 'lineHeight', 'overflow'] as const) if (a[field] !== undefined) Object.assign(rule, { [field]: a[field] });
      } else if (a.action === 'set_spacing') {
        if (a.gapBefore === undefined) throw new Error('请提供 gapBefore');
        rule.gapBefore = a.gapBefore;
      } else if (a.action === 'keep_with_next') {
        if (!a.anchorId || order[order.indexOf(a.nodeId) + 1] !== a.anchorId) throw new Error('绑定对象必须紧随当前块；可先调整阅读顺序');
        rule.keepWithNext = a.anchorId;
      } else throw new Error('未知布局动作');
      rules = [...rules.filter(existing => existing.nodeId !== a.nodeId), rule];
    }
    next.set(key, validateTargetPlan(JSON.stringify({ rules, ...(a.mode === 'reading' ? { readingOrder: order } : {}) }),
      { ...input, blocks: currentBlocks }, provider, model));
    touched.add(key);
  }
  return [...touched].map(key => next.get(key)!);
}

export function layoutChangedNodes(before: TargetLayoutPlan | undefined, after: TargetLayoutPlan, blocks: Block[]): string[] {
  const oldOrder = readingOrderFor(blocks, before).map(block => block.id);
  const newOrder = readingOrderFor(blocks, after).map(block => block.id);
  return blocks.filter(block => oldOrder.indexOf(block.id) !== newOrder.indexOf(block.id)
    || JSON.stringify(before?.rules.find(rule => rule.nodeId === block.id)) !== JSON.stringify(after.rules.find(rule => rule.nodeId === block.id))).map(block => block.id);
}
