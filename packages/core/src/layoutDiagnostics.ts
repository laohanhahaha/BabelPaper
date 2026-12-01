import type { BBox, Block } from './ast';
import type { EvidenceNodeGeometry, LayoutDiagnostic } from './visualReview';

const overlap = (a: BBox, b: BBox) => [Math.min(a[2], b[2]) - Math.max(a[0], b[0]), Math.min(a[3], b[3]) - Math.max(a[1], b[1])];

/** Pure geometry checks over actual rendered boxes. These cannot certify semantics. */
export function diagnoseLayout(geometry: EvidenceNodeGeometry[], blocks: Block[], width: number, height: number, mode: 'faithful' | 'reading'): LayoutDiagnostic[] {
  const result: LayoutDiagnostic[] = [];
  const byId = new Map(blocks.map(block => [block.id, block]));
  const nodes = geometry.filter(node => byId.has(node.nodeId)).slice().sort((a, b) => a.rect[1] - b.rect[1]);
  for (const [index, node] of nodes.entries()) {
    const r = node.rect;
    if (r[0] < -2 || r[1] < -2 || r[2] > width + 2 || r[3] > height + 2) result.push({ code: 'outside-page', nodeIds: [node.nodeId], message: 'Rendered block extends outside the page.',
      measurements: { left: r[0], top: r[1], right: r[2], bottom: r[3], pageWidth: width, pageHeight: height } });
    for (let j = index + 1; j < nodes.length && nodes[j]!.rect[1] < r[3] - 2; j++) {
      const other = nodes[j]!; const [x, y] = overlap(r, other.rect);
      if (x! <= 2 || y! <= 2) continue;
      const original = overlap(byId.get(node.nodeId)!.bbox, byId.get(other.nodeId)!.bbox);
      // Preserve intentional source-region nesting (e.g. labels inside a figure).
      if (mode === 'faithful' && original.every(value => value > 2)) continue;
      result.push({ code: 'overlap', nodeIds: [node.nodeId, other.nodeId], message: 'Rendered blocks overlap.', measurements: { width: x!, height: y! } });
    }
    const block = byId.get(node.nodeId)!;
    if (mode === 'reading' && block.kind === 'caption' && block.captionOf) {
      const figure = nodes.findIndex(other => other.nodeId === block.captionOf);
      if (figure >= 0 && Math.abs(figure - index) > 1) result.push({ code: 'detached-caption', nodeIds: [block.id, block.captionOf],
        message: 'Other content separates the caption from its associated visual.', measurements: { interveningBlocks: Math.abs(figure - index) - 1 } });
    }
  }
  return result;
}
