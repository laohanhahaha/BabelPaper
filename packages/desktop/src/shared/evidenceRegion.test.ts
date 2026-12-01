import { describe, expect, it } from 'vitest';
import { nodeEvidenceRegion } from './evidenceRegion';
import type { EvidenceNodeGeometry } from '@babelpaper/core';
const nodes: EvidenceNodeGeometry[] = Array.from({ length: 6 }, (_, i) => ({ nodeId: `n${i}`, rect: [10, 50 + i * 100, 200, 100 + i * 100] }));
describe('local evidence coverage', () => {
  it('includes immediate neighbours with padding without capturing unaffected distant blocks', () => {
    expect(nodeEvidenceRegion(nodes, ['n2'], 300, 800, nodes)).toEqual([0, 130, 220, 420]);
  });
  it('expands verification to downstream reflow and falls back to full page for missing geometry', () => {
    const shifted = nodes.map((node, i) => i === 5 ? { ...node, rect: [10, 650, 200, 700] as const } : node);
    expect(nodeEvidenceRegion(shifted, ['n2'], 300, 800, nodes)).toEqual([0, 130, 220, 720]);
    expect(nodeEvidenceRegion(nodes.slice(0, 5), ['n2'], 300, 800, nodes)).toEqual([0, 0, 300, 800]);
  });
  it('rejects unknown node identities instead of silently cropping the wrong location', () => {
    expect(() => nodeEvidenceRegion(nodes, ['missing'], 300, 800)).toThrow('节点不存在');
  });
});
