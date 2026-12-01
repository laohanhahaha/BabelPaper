import { isTranslatable, segmentsText, type Block, type DocumentSnapshot } from '@babelpaper/core';
import type { TranslationPlan } from '../translation/plan';

export interface CoverageIssue {
  nodeId: string;
  kind: 'source-structure' | 'translation';
  description: string;
}

/** Suspicion only: names, bibliographies and visual regions are not language errors. */
export function suspiciousPreservedText(block: Block): boolean {
  if (!['authors', 'header', 'footer'].includes(block.kind)) return false;
  const text = block.sourceText.trim();
  return /^(?:abstract\b[\s.:—–-]|key\s*words\s*[:：])/i.test(text) ||
    (text.length > 350 && (text.match(/[.!?](?:\s|$)/g)?.length ?? 0) >= 2 &&
      (text.match(/\b(?:the|this|we|our|is|are|which|that)\b/gi)?.length ?? 0) >= 4);
}

/** Coverage diagnostics never assert semantic equivalence or replace visual review. */
export function inspectCoverage(snapshot: DocumentSnapshot, plans: Map<string, TranslationPlan>, pages: Set<number>): CoverageIssue[] {
  const issues: CoverageIssue[] = [];
  for (const block of snapshot.pageBlocks.flatMap(page => page ?? [])) {
    if (!pages.has(block.pageIndex)) continue;
    if (suspiciousPreservedText(block)) {
      issues.push({ nodeId: block.id, kind: 'source-structure', description: '疑似正文被归为保留原文的块：请核对分类，必要时重分类并补译。' });
      continue;
    }
    if (!isTranslatable(block.kind) || !block.sourceText.trim()) continue;
    const segments = snapshot.translations[block.id]?.segments ?? [];
    const plan = plans.get(block.id);
    if (!segments.length || (plan && plan.sentences.some(sentence => !segments.some(segment => segment.sentenceId === sentence.id)))) {
      issues.push({ nodeId: block.id, kind: 'translation', description: '原文块存在未覆盖的句子，需要补齐译文；不能仅凭截图结束审核。' });
      continue;
    }
    const target = segmentsText(segments);
    // Conservative English -> Chinese check. Short names, formulae and other language pairs are excluded.
    if (/^en\b/i.test(snapshot.doc.sourceLang) && /^zh\b/i.test(snapshot.doc.targetLang) &&
      (block.sourceText.match(/[A-Za-z]/g)?.length ?? 0) >= 80 && !/[\u3400-\u9fff]/.test(target) &&
      (target.match(/[A-Za-z]/g)?.length ?? 0) >= 60) {
      issues.push({ nodeId: block.id, kind: 'translation', description: '应译成中文的长段落仍为英文，请核对是否整段漏译。' });
    }
  }
  return issues;
}
