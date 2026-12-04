export type ModelReasoningEffort = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

export type ModelEffortPreset =
  | 'none'
  | 'off-low-high'
  | 'low-high'
  | 'off-high'
  | 'low-xhigh'
  | 'off-xhigh';

export type ModelServiceTier = 'default' | 'priority' | 'flex';

export const ALL_REASONING_EFFORTS: readonly ModelReasoningEffort[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
];

export const EFFORT_PRESET_LEVELS: Record<ModelEffortPreset, readonly ModelReasoningEffort[]> = {
  none: [],
  'off-low-high': ['off', 'low', 'high'],
  'low-high': ['low', 'medium', 'high'],
  'off-high': ['off', 'low', 'medium', 'high'],
  'low-xhigh': ['low', 'medium', 'high', 'xhigh'],
  'off-xhigh': ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'],
};

export const EFFORT_LABELS: Record<ModelReasoningEffort, string> = {
  off: '关闭',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: 'Max',
};

export const EFFORT_PRESET_LABELS: Record<ModelEffortPreset, string> = {
  none: '标准（无思考档位）',
  'off-low-high': 'off · low · high（3 档）',
  'low-high': 'low → high（3 档）',
  'off-high': 'off → high（4 档）',
  'low-xhigh': 'low → Max（4 档）',
  'off-xhigh': 'off → Max（6 档）',
};

export interface InferredModelCapabilities {
  effortPreset: ModelEffortPreset;
  contextWindowTokens: number;
  supportsServiceTier: boolean;
}

export function isModelReasoningEffort(value: unknown): value is ModelReasoningEffort {
  return typeof value === 'string' && (ALL_REASONING_EFFORTS as readonly string[]).includes(value);
}

export function isModelEffortPreset(value: unknown): value is ModelEffortPreset {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(EFFORT_PRESET_LEVELS, value);
}

/** Clamps a canonical reasoning tier to the closest legal tier supported by a model's preset. */
export function clampEffortToPreset(
  effort: ModelReasoningEffort,
  preset: ModelEffortPreset,
): ModelReasoningEffort | null {
  const levels = EFFORT_PRESET_LEVELS[preset];
  if (levels.length === 0) return null;
  if (levels.includes(effort)) return effort;
  const targetRank = ALL_REASONING_EFFORTS.indexOf(effort);
  let best = levels[0]!;
  let bestDist = Infinity;
  for (const candidate of levels) {
    const rank = ALL_REASONING_EFFORTS.indexOf(candidate);
    const dist = Math.abs(rank - targetRank);
    // On tie, prefer the lower/safer tier unless target is above the highest tier.
    if (dist < bestDist || (dist === bestDist && rank < ALL_REASONING_EFFORTS.indexOf(best))) {
      best = candidate;
      bestDist = dist;
    }
  }
  return best;
}

/**
 * Local heuristic capability catalog used to auto-prefill fetched model entries
 * (because standard `/v1/models` endpoints only return model IDs).
 */
export function inferModelCapabilities(provider: string, modelId: string): InferredModelCapabilities {
  const p = provider.toLowerCase();
  const id = modelId.trim().toLowerCase();

  if (p === 'stepfun' || /step-5/.test(id)) {
    return { effortPreset: 'low-high', contextWindowTokens: 1_024_000, supportsServiceTier: false };
  }
  if (/deepseek-(?:v[\d.]+-)?flash/.test(id)) {
    return { effortPreset: 'off-low-high', contextWindowTokens: 1_048_576, supportsServiceTier: false };
  }
  if (p === 'deepseek' || /deepseek-(reasoner|r1)/.test(id)) {
    return { effortPreset: 'off-low-high', contextWindowTokens: 128_000, supportsServiceTier: false };
  }
  if (/gemini-2\.5-pro|gemini-3/.test(id)) {
    return { effortPreset: 'low-high', contextWindowTokens: 1_048_576, supportsServiceTier: false };
  }
  if (/gemini-2\.5-flash/.test(id)) {
    return { effortPreset: 'off-high', contextWindowTokens: 1_048_576, supportsServiceTier: false };
  }
  if (p === 'gemini' || /^gemini-/.test(id)) {
    return { effortPreset: 'none', contextWindowTokens: 1_048_576, supportsServiceTier: false };
  }
  if (/claude-(opus|sonnet)-(4|5)|claude-3[.-]7/.test(id)) {
    return { effortPreset: 'off-xhigh', contextWindowTokens: 200_000, supportsServiceTier: true };
  }
  if (/claude-haiku/.test(id)) {
    return { effortPreset: 'off-high', contextWindowTokens: 200_000, supportsServiceTier: false };
  }
  if (/^gpt-(5|6)/.test(id)) {
    return {
      effortPreset: 'off-xhigh',
      contextWindowTokens: /^gpt-6/.test(id) ? 272_000 : 400_000,
      supportsServiceTier: true,
    };
  }
  if (/^o(1|3|4)(-|$)/.test(id)) {
    return { effortPreset: 'low-xhigh', contextWindowTokens: 200_000, supportsServiceTier: true };
  }
  if (/gpt-4o|gpt-4\.1|gpt-4-turbo|gpt-3\.5|deepseek-chat|qwen.*instruct|llama/.test(id)) {
    return { effortPreset: 'none', contextWindowTokens: 128_000, supportsServiceTier: p === 'openai' };
  }
  if (p === 'openai') {
    return { effortPreset: 'off-xhigh', contextWindowTokens: 272_000, supportsServiceTier: true };
  }
  if (p === 'anthropic') {
    return { effortPreset: 'off-high', contextWindowTokens: 200_000, supportsServiceTier: true };
  }
  return { effortPreset: 'low-high', contextWindowTokens: 128_000, supportsServiceTier: false };
}

// DeepSeek Flash's /models catalog reports 1,048,576; drivers clamp to provider limits.
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 1_048_576;
// Application ceiling; each driver also clamps requests to its model's limit.
export const MAX_MODEL_OUTPUT_TOKENS = 393_216;

export function normalizeContextWindowTokens(value?: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.round(Math.max(32_000, Math.min(DEFAULT_CONTEXT_WINDOW_TOKENS, value)))
    : DEFAULT_CONTEXT_WINDOW_TOKENS;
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
    isModelReasoningEffort(v) ? v : fallback;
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
export function reasoningForTask(
  limits: ModelExecutionLimits,
  task: 'translation' | 'scan' | 'repair' | 'verify' | 'complex-repair',
  escalated = false,
): ModelReasoningEffort {
  const ceiling = task === 'translation' ? limits.translationReasoningEffort : limits.reviewReasoningEffort;
  if (limits.reasoningPolicy === 'fixed') return ceiling;
  const ceilingRank = ALL_REASONING_EFFORTS.indexOf(ceiling);
  const desired: ModelReasoningEffort =
    task === 'complex-repair' ? (escalated ? 'high' : 'medium') : escalated ? 'medium' : 'low';
  const desiredRank = ALL_REASONING_EFFORTS.indexOf(desired);
  return ALL_REASONING_EFFORTS[Math.min(desiredRank, ceilingRank)]!;
}
