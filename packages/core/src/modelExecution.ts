export type ModelReasoningEffort = 'low' | 'medium' | 'high';
// DeepSeek Flash's /models catalog reports 1,048,576; drivers clamp to provider limits.
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 1_048_576;
// Application ceiling; each driver also clamps requests to its model's limit.
export const MAX_MODEL_OUTPUT_TOKENS = 393_216;

export function normalizeContextWindowTokens(value?: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.round(Math.max(32_000, Math.min(DEFAULT_CONTEXT_WINDOW_TOKENS, value))) : DEFAULT_CONTEXT_WINDOW_TOKENS;
}

/** Application policy, configurable per model profile; not vendor TPS assumptions. */
export interface ModelExecutionLimits {
  reasoningPolicy: 'adaptive' | 'fixed';
  requestTimeoutMs: number;
  reviewMaxTurns: number;
  reviewTimeoutMs: number;
  reviewMaxScreenshots: number;
  reviewMaxImageBytes: number;
  translationMaxOutputTokens: number;
  reviewMaxOutputTokens: number;
  translationReasoningEffort: ModelReasoningEffort;
  reviewReasoningEffort: ModelReasoningEffort;
}

export const DEFAULT_MODEL_EXECUTION_LIMITS: Readonly<ModelExecutionLimits> = {
  reasoningPolicy: 'adaptive',
  requestTimeoutMs: 1_800_000,
  reviewMaxTurns: 100,
  reviewTimeoutMs: 28_800_000,
  reviewMaxScreenshots: 60,
  reviewMaxImageBytes: 128 * 1024 * 1024,
  translationMaxOutputTokens: 64_000,
  reviewMaxOutputTokens: 64_000,
  translationReasoningEffort: 'low',
  reviewReasoningEffort: 'low',
};

export function normalizeModelExecutionLimits(value?: Partial<ModelExecutionLimits> | null): ModelExecutionLimits {
  const bounded = (n: number | undefined, fallback: number, min: number, max: number) =>
    typeof n === 'number' && Number.isFinite(n) ? Math.round(Math.max(min, Math.min(max, n))) : fallback;
  const d = DEFAULT_MODEL_EXECUTION_LIMITS;
  const effort = (v: ModelReasoningEffort | undefined, fallback: ModelReasoningEffort) =>
    v === 'low' || v === 'medium' || v === 'high' ? v : fallback;
  return {
    reasoningPolicy: value?.reasoningPolicy === 'fixed' ? 'fixed' : 'adaptive',
    requestTimeoutMs: bounded(value?.requestTimeoutMs, d.requestTimeoutMs, 30_000, 1_800_000),
    reviewMaxTurns: bounded(value?.reviewMaxTurns, d.reviewMaxTurns, 10, 100),
    reviewTimeoutMs: bounded(value?.reviewTimeoutMs, d.reviewTimeoutMs, 900_000, 28_800_000),
    reviewMaxScreenshots: bounded(value?.reviewMaxScreenshots, d.reviewMaxScreenshots, 12, 60),
    reviewMaxImageBytes: bounded(value?.reviewMaxImageBytes, d.reviewMaxImageBytes, 16 * 1024 * 1024, 128 * 1024 * 1024),
    translationMaxOutputTokens: bounded(value?.translationMaxOutputTokens, d.translationMaxOutputTokens, 1024, MAX_MODEL_OUTPUT_TOKENS),
    reviewMaxOutputTokens: bounded(value?.reviewMaxOutputTokens, d.reviewMaxOutputTokens, 1024, MAX_MODEL_OUTPUT_TOKENS),
    translationReasoningEffort: effort(value?.translationReasoningEffort, d.translationReasoningEffort),
    reviewReasoningEffort: effort(value?.reviewReasoningEffort, d.reviewReasoningEffort),
  };
}

/** Profile efforts are ceilings in adaptive mode; fixed mode preserves exact user choices. */
export function reasoningForTask(limits: ModelExecutionLimits, task: 'translation' | 'scan' | 'repair' | 'verify' | 'complex-repair', escalated = false): ModelReasoningEffort {
  const ceiling = task === 'translation' ? limits.translationReasoningEffort : limits.reviewReasoningEffort;
  if (limits.reasoningPolicy === 'fixed') return ceiling;
  const levels: ModelReasoningEffort[] = ['low', 'medium', 'high'];
  const desired = task === 'complex-repair' ? (escalated ? 2 : 1) : escalated ? 1 : 0;
  return levels[Math.min(desired, levels.indexOf(ceiling))]!;
}
