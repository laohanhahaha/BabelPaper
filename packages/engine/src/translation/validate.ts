/**
 * Validation of one decoded sentence before it may be committed.
 */

import type { Segment } from '@babelpaper/core';
import type { PlannedSentence, TranslationPlan } from './plan';
import { restoreInlines, tokensIn } from './protect';

export type SentenceCheck = { ok: true; segment: Segment } | { ok: false; problem: string };

function multiset(tokens: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
  return counts;
}

export function checkSentence(plan: TranslationPlan, sentence: PlannedSentence, index: number, target: string): SentenceCheck {
  const text = target.trim();
  if (!text) return { ok: false, problem: `${sentence.id}: empty translation` };

  const expected = multiset(sentence.tokens);
  const actual = multiset(tokensIn(text));
  const missing = [...expected].filter(([token, n]) => (actual.get(token) ?? 0) < n).map(([token]) => token);
  const extra = [...actual].filter(([token, n]) => n > (expected.get(token) ?? 0)).map(([token]) => token);
  if (missing.length || extra.length) {
    const parts = [
      missing.length ? `dropped ${missing.join(' ')}` : '',
      extra.length ? `added or repeated ${extra.join(' ')}` : '',
    ].filter(Boolean);
    return { ok: false, problem: `${sentence.id}: ${parts.join('; ')}; each source token must appear exactly once` };
  }

  const inlines = restoreInlines(text, plan.objects);
  const rendered = inlines
    .map((inline) =>
      inline.type === 'text' || inline.type === 'term' ? inline.text : inline.display,
    )
    .join('');
  if (
    /(?:图\s*\d+\s*图\s*\d+|表\s*\d+\s*表\s*\d+|(?:^|[，。；：、（）()\s如见在从由与和及])(?:图\s*图\s*\d+|表\s*表\s*\d+)|\b(?:Figure|Fig\.?)\s+(?:Figure|Fig\.?|图)\s*\d+|\b(?:Table|Tab\.?)\s+(?:Table|Tab\.?|表)\s*\d+)/i.test(
      rendered,
    )
  ) {
    return { ok: false, problem: `${sentence.id}: duplicated figure/table reference after token restoration` };
  }

  return {
    ok: true,
    segment: {
      index,
      sentenceId: sentence.id,
      inlines,
      sourceRange: sentence.range,
    },
  };
}
