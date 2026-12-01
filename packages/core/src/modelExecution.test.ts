import { describe, expect, it } from 'vitest';
import {
  ALL_REASONING_EFFORTS,
  DEFAULT_MODEL_EXECUTION_LIMITS,
  clampEffortToPreset,
  inferModelCapabilities,
  normalizeContextWindowTokens,
  normalizeModelExecutionLimits,
  reasoningForTask,
} from './modelExecution';
describe('model execution policy', () => {
  it('starts routine tasks low, raises only complex or failing repairs, and respects fixed choices and ceilings', () => {
    const limits = normalizeModelExecutionLimits({ translationReasoningEffort: 'high', reviewReasoningEffort: 'high' });
    expect(reasoningForTask(limits, 'translation')).toBe('low');
    expect(reasoningForTask(limits, 'scan')).toBe('low');
    expect(reasoningForTask(limits, 'complex-repair')).toBe('medium');
    expect(reasoningForTask(limits, 'complex-repair', true)).toBe('high');
    expect(reasoningForTask(normalizeModelExecutionLimits({ reviewReasoningEffort: 'low' }), 'complex-repair', true)).toBe('low');
    expect(reasoningForTask(normalizeModelExecutionLimits({ reasoningPolicy: 'fixed', reviewReasoningEffort: 'high' }), 'scan')).toBe('high');
    expect(limits.reviewMaxOutputTokens).toBe(64000);
  });
  it('defaults every phase to low, including complex repairs and error escalation', () => {
    const limits = normalizeModelExecutionLimits();
    expect(limits).toMatchObject({ translationReasoningEffort: 'low', reviewReasoningEffort: 'low' });
    for (const task of ['translation', 'scan', 'repair', 'verify', 'complex-repair'] as const) {
      expect(reasoningForTask(limits, task)).toBe('low');
      expect(reasoningForTask(limits, task, true)).toBe('low');
    }
  });
  it('migrates old profiles and rejects non-finite or excessive limits without disabling cancellation bounds', () => {
    expect(normalizeModelExecutionLimits()).toEqual(DEFAULT_MODEL_EXECUTION_LIMITS);
    expect(normalizeModelExecutionLimits({ requestTimeoutMs: Infinity, reviewMaxTurns: -1, reviewTimeoutMs: Number.MAX_VALUE })).toMatchObject({
      requestTimeoutMs: 1800000, reviewMaxTurns: 10, reviewTimeoutMs: 28800000,
    });
  });
  it('bounds provider output budgets and preserves an explicitly smaller context', () => {
    expect(normalizeContextWindowTokens()).toBe(1048576);
    expect(normalizeContextWindowTokens(500000)).toBe(500000);
    expect(normalizeContextWindowTokens(Infinity)).toBe(1048576);
    expect(normalizeContextWindowTokens(2000000)).toBe(1048576);
    expect(normalizeModelExecutionLimits({ translationMaxOutputTokens: 1000000, reviewMaxOutputTokens: NaN, reviewMaxScreenshots: 64 })).toMatchObject({
      translationMaxOutputTokens: 393216, reviewMaxOutputTokens: 64000, reviewMaxScreenshots: 60,
      translationReasoningEffort: 'low', reviewReasoningEffort: 'low',
    });
  });

  it('preserves extended 6-tier reasoning efforts in execution limits', () => {
    const limits = normalizeModelExecutionLimits({
      reasoningPolicy: 'fixed',
      translationReasoningEffort: 'xhigh',
      reviewReasoningEffort: 'off',
    });
    expect(reasoningForTask(limits, 'translation')).toBe('xhigh');
    expect(reasoningForTask(limits, 'scan')).toBe('off');
  });

  it('clamps canonical reasoning tiers safely to each model effort preset', () => {
    for (const tier of ALL_REASONING_EFFORTS) {
      expect(clampEffortToPreset(tier, 'none')).toBeNull();
      expect(clampEffortToPreset(tier, 'off-xhigh')).toBe(tier);
    }
    expect(clampEffortToPreset('xhigh', 'low-high')).toBe('high');
    expect(clampEffortToPreset('off', 'low-high')).toBe('low');
    expect(clampEffortToPreset('minimal', 'low-high')).toBe('low');
    expect(clampEffortToPreset('medium', 'low-high')).toBe('medium');
    expect(clampEffortToPreset('medium', 'off-low-high')).toBe('low');
    expect(clampEffortToPreset('xhigh', 'off-low-high')).toBe('high');
    expect(clampEffortToPreset('off', 'low-xhigh')).toBe('low');
  });

  it('infers sensible local capabilities across OpenAI, Anthropic, Gemini, DeepSeek, and StepFun', () => {
    expect(inferModelCapabilities('openai', 'gpt-6.2-astra')).toEqual({
      effortPreset: 'off-xhigh',
      contextWindowTokens: 272_000,
      supportsServiceTier: true,
    });
    expect(inferModelCapabilities('openai', 'o3')).toEqual({
      effortPreset: 'low-xhigh',
      contextWindowTokens: 200_000,
      supportsServiceTier: true,
    });
    expect(inferModelCapabilities('openai', 'gpt-4.1')).toEqual({
      effortPreset: 'none',
      contextWindowTokens: 128_000,
      supportsServiceTier: true,
    });
    expect(inferModelCapabilities('anthropic', 'claude-sonnet-5-5').effortPreset).toBe('off-xhigh');
    expect(inferModelCapabilities('gemini', 'gemini-2.5-pro')).toEqual({
      effortPreset: 'low-high',
      contextWindowTokens: 1_048_576,
      supportsServiceTier: false,
    });
    expect(inferModelCapabilities('gemini', 'gemini-2.5-flash').effortPreset).toBe('off-high');
    expect(inferModelCapabilities('deepseek', 'deepseek-flash').effortPreset).toBe('off-low-high');
    expect(inferModelCapabilities('stepfun', 'step-5-preview').effortPreset).toBe('low-high');
  });
});
