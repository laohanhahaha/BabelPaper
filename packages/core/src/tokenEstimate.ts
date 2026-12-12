/**
 * Fast, dependency-free token & character workload estimator for full-document
 * or batch translation confirmation dialogs.
 */

import type { ModelReasoningEffort } from './modelExecution';

export interface UntranslatedBlockSample {
  pageIndex: number;
  sourceText: string;
}

export interface TranslationWorkloadEstimate {
  totalPages: number;
  analyzedPages: number;
  /** True when the document has unanalyzed lazy pages (>40p manuals) and totals are proportionally extrapolated. */
  extrapolated: boolean;
  remainingPages: number;
  remainingBlocks: number;
  sourceChars: number;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  estimatedTotalTokens: number;
}

function estimateRawTextTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjk++;
    } else {
      other++;
    }
  }
  return Math.ceil(cjk / 1.5 + other / 3.8);
}

const EFFORT_OUTPUT_MULTIPLIER: Record<ModelReasoningEffort, number> = {
  off: 1.15,
  minimal: 1.2,
  low: 1.35,
  medium: 1.85,
  high: 2.5,
  xhigh: 3.4,
};

export function estimateTranslationWorkload(input: {
  totalPages: number;
  analyzedPages: number;
  untranslatedBlocks: readonly UntranslatedBlockSample[];
  reasoningEffort?: ModelReasoningEffort;
}): TranslationWorkloadEstimate {
  const totalPages = Math.max(0, input.totalPages);
  const analyzedPages = Math.max(0, Math.min(totalPages, input.analyzedPages));
  const extrapolated = totalPages > 0 && analyzedPages > 0 && analyzedPages < totalPages;
  const scale = extrapolated ? totalPages / analyzedPages : 1;

  const touchedPages = new Set<number>();
  let rawChars = 0;
  let rawTextTokens = 0;
  for (const b of input.untranslatedBlocks) {
    const txt = b.sourceText.trim();
    if (!txt) continue;
    touchedPages.add(b.pageIndex);
    rawChars += txt.length;
    rawTextTokens += estimateRawTextTokens(txt);
  }

  const sampledBlocks = input.untranslatedBlocks.length;
  const remainingBlocks = Math.round(sampledBlocks * scale);
  const remainingPages = Math.min(totalPages, Math.round(touchedPages.size * scale));
  const sourceChars = Math.round(rawChars * scale);
  const scaledTextTokens = Math.round(rawTextTokens * scale);

  // System prompt + JSON segment framing + glossary/context amortization (~180 input tokens per block).
  const framingInputTokens = remainingBlocks * 180;
  const estimatedInputTokens = scaledTextTokens + framingInputTokens;

  // Structured JSON output + optional reasoning chain budget multiplier.
  const effort = input.reasoningEffort ?? 'medium';
  const mult = EFFORT_OUTPUT_MULTIPLIER[effort] ?? 1.85;
  const estimatedOutputTokens = Math.round(scaledTextTokens * mult + remainingBlocks * 45);

  return {
    totalPages,
    analyzedPages,
    extrapolated,
    remainingPages,
    remainingBlocks,
    sourceChars,
    estimatedInputTokens,
    estimatedOutputTokens,
    estimatedTotalTokens: estimatedInputTokens + estimatedOutputTokens,
  };
}

export function formatCompactCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(2)}k`;
  return String(Math.round(n));
}
