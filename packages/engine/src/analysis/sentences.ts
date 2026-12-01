/**
 * Sentence segmentation of English source text.
 *
 * Sentences are the unit the engine asks the model for and commits, so the
 * split must be deterministic for a given source revision.
 */

import type { Span } from '@babelpaper/core';

/** Splits source text into sentence ranges, ignoring dots in "Fig. 3", "e.g.", "et al." and decimals. */
export function splitSentences(text: string): Span[] {
  const spans: Span[] = [];
  const boundary = /([.!?])(\s+)(?=[A-Z(\[“"])/g;
  let start = 0;
  let match: RegExpExecArray | null;
  while ((match = boundary.exec(text))) {
    const before = text.slice(Math.max(0, match.index - 6), match.index + 1);
    if (/(Fig|Figs|Eq|Eqn|Sec|Tab|al|e\.g|i\.e|vs|cf|resp|approx|No)\.$/i.test(before)) continue;
    if (/\b[A-Z]\.$/.test(before)) continue; // initials
    const end = match.index + 1;
    spans.push([start, end]);
    start = end + match[2]!.length;
  }
  if (start < text.length) spans.push([start, text.length]);
  return spans.filter(([s, e]) => text.slice(s, e).trim().length > 0);
}
