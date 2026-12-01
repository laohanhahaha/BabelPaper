import { describe, expect, it } from 'vitest';
import { DEFAULT_MODEL_EXECUTION_LIMITS, normalizeModelExecutionLimits, normalizeContextWindowTokens, reasoningForTask } from './modelExecution';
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
});
