import { isTranslatable, VISUAL_BLOCK_KINDS, type Block } from '@babelpaper/core';

export const repairableKinds = ['title', 'heading', 'paragraph', 'caption', 'footnote'] as const;

/** Metadata-only edits. Never allow a repair to hide text by making it untranslated. */
export function patchStructure(raw: unknown, blocks: Map<string, Block>, allowed: Set<string>): Block[] {
  if (!Array.isArray(raw) || raw.length > allowed.size) throw new Error('结构修改数组无效');
  const seen = new Set<string>();
  return raw.map(change => {
    if (!change || typeof change !== 'object' || Object.keys(change).some(key => !['nodeId', 'kind', 'level', 'captionOf'].includes(key))) throw new Error('结构修改仅允许 nodeId、kind、level、captionOf');
    const block = blocks.get(change.nodeId);
    if (!block || !allowed.has(block.id) || seen.has(block.id) || VISUAL_BLOCK_KINDS.has(block.kind) ||
      !repairableKinds.includes(change.kind)) throw new Error('结构修改须指向本任务文字块，且不能隐藏文字或改变图表公式');
    seen.add(block.id);
    if (change.level !== undefined && (change.kind !== 'heading' || !Number.isInteger(change.level) || change.level < 1 || change.level > 6)) throw new Error('标题层级须为 1–6');
    const next: Block = { ...block, kind: change.kind };
    delete next.level; delete next.captionOf;
    if (next.kind === 'heading') next.level = change.level ?? block.level ?? 1;
    if (next.kind === 'caption') {
      const id = change.captionOf ?? block.captionOf;
      const visual = blocks.get(id);
      if (!visual || visual.pageIndex !== block.pageIndex || !['figure', 'table'].includes(visual.kind)) throw new Error('图注须关联同页真实图表节点');
      next.captionOf = id;
    } else if (change.captionOf !== undefined) throw new Error('只有图注可以设置图表关联');
    if (!isTranslatable(next.kind)) throw new Error('修复后必须保留可翻译内容');
    return next;
  });
}
