import type { NodeId } from './ast';

export type TargetLayoutMode = 'faithful' | 'reading';

/** Advice only. The local renderer measures text and computes every coordinate. */
export interface TargetLayoutRule {
  nodeId: NodeId;
  preferredFontScale?: number;
  minFontScale?: number;
  lineHeight?: number;
  gapBefore?: number;
  overflow?: 'shrink' | 'expand';
  keepWithNext?: NodeId;
}

export interface TargetLayoutPlan {
  planVersion: 1;
  docId: string;
  pageIndex: number;
  mode: TargetLayoutMode;
  sourceRevisionHash: string;
  translationRevisionHash: string;
  translationRevisions: Record<NodeId, string>;
  layoutInputHash: string;
  provider: string;
  model: string;
  rules: TargetLayoutRule[];
  /** Reading-view order only. Source blocks, anchors and source-page identity stay unchanged. */
  readingOrder?: NodeId[];
}

/** Ignore stale/incomplete persisted orders rather than dropping source content. */
export function readingOrderFor<T extends { id: NodeId }>(blocks: T[], plan?: Pick<TargetLayoutPlan, 'readingOrder'>): T[] {
  const order = plan?.readingOrder;
  if (!order || order.length !== blocks.length || new Set(order).size !== blocks.length) return blocks;
  const byId = new Map(blocks.map(block => [block.id, block]));
  if (order.some(id => !byId.has(id))) return blocks;
  return order.map(id => byId.get(id)!);
}

/** Group already ordered visible rows for rendering/printing without changing their identity. */
export function readingGroupsFor<T extends { id: NodeId }>(blocks: T[], plan?: Pick<TargetLayoutPlan, 'rules'>): T[][] {
  const bindings = new Map(plan?.rules.map(rule => [rule.nodeId, rule.keepWithNext]));
  const groups: T[][] = [];
  for (const block of blocks) {
    const last = groups.at(-1);
    if (last && bindings.get(last.at(-1)!.id) === block.id) last.push(block);
    else groups.push([block]);
  }
  return groups;
}

export function targetPlanKey(pageIndex: number, mode: TargetLayoutMode): string {
  return `${pageIndex}:${mode}`;
}
