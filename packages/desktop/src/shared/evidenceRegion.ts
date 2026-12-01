import type { BBox, EvidenceNodeGeometry } from '@babelpaper/core';

/** Include neighbours and every moved/resized node; reflow cannot hide outside a local crop. */
export function nodeEvidenceRegion(nodes: EvidenceNodeGeometry[], requested: string[], width: number, height: number,
  reference?: EvidenceNodeGeometry[]): BBox {
  if (!requested.length || requested.some(id => !nodes.some(node => node.nodeId === id))) throw new Error('局部截图节点不存在');
  const selected = new Set(requested);
  const old = new Map(reference?.map(node => [node.nodeId, node.rect]));
  nodes.forEach((node, index) => {
    if (requested.includes(node.nodeId)) {
      if (nodes[index - 1]) selected.add(nodes[index - 1]!.nodeId);
      if (nodes[index + 1]) selected.add(nodes[index + 1]!.nodeId);
    }
    const before = old.get(node.nodeId);
    if (reference && (!before || node.rect.some((n, i) => Math.abs(n - before[i]!) > 1))) selected.add(node.nodeId);
  });
  if (reference?.some(node => !nodes.some(current => current.nodeId === node.nodeId))) return [0, 0, width, height];
  const rects = nodes.filter(node => selected.has(node.nodeId)).map(node => node.rect);
  return [Math.max(0, Math.min(...rects.map(r => r[0])) - 20), Math.max(0, Math.min(...rects.map(r => r[1])) - 20),
    Math.min(width, Math.max(...rects.map(r => r[2])) + 20), Math.min(height, Math.max(...rects.map(r => r[3])) + 20)];
}
