import { normalizeModelExecutionLimits, type ModelExecutionLimits } from '@babelpaper/core';
import { IMAGE_INPUT_ALLOWANCE_TOKENS } from '../providers/tokens';

/** Leave room for source/target previews, a candidate revision, text and output. */
export function contextPageLimit(contextWindowTokens: number, maxOutputTokens: number): number {
  return Math.max(1, Math.floor((contextWindowTokens - maxOutputTokens - 32000) / (8 * IMAGE_INPUT_ALLOWANCE_TOKENS)));
}

/** An embedding runner may impose a tighter cap than the interactive settings UI. */
export function reviewLimits(value?: Partial<ModelExecutionLimits>, maxModelCalls?: number): ModelExecutionLimits {
  const limits = normalizeModelExecutionLimits(value);
  if (maxModelCalls !== undefined) {
    if (!Number.isSafeInteger(maxModelCalls) || maxModelCalls < 1) throw new Error('审校调用上限须为正整数');
    limits.reviewMaxTurns = Math.min(limits.reviewMaxTurns, maxModelCalls);
  }
  return limits;
}
