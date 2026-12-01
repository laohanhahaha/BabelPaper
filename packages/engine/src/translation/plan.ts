/**
 * The sentence plan of a translation revision.
 *
 * Sentence ids, source ranges and protected objects are fixed by the engine
 * before any model call and stored with the revision, so a resumed or
 * repaired request asks for exactly the sentences still missing.
 */

import type { Block, GlossaryEntry, Inline, NodeId, Span } from '@babelpaper/core';
import { splitSentences } from '../analysis/sentences';
import { findProtected, protectRange, TOKEN_RE } from './protect';

export interface PlannedSentence {
  id: string;
  /** Range of `Block.sourceText`. */
  range: Span;
  /** Source text with protected objects replaced by tokens. */
  source: string;
  tokens: string[];
}

export interface TranslationPlan {
  version: 1;
  sentences: PlannedSentence[];
  /** Token -> the inline it stands for. */
  objects: Record<string, Inline>;
}

/** True when a sentence holds nothing to translate besides tokens and punctuation, e.g. a caption's "⟦F1⟧." */
function onlyTokens(source: string): boolean {
  return source.replace(TOKEN_RE, '').replace(/[\s.:|,;]/g, '') === '';
}

export function planBlock(block: Block, resolveFigure: (label: string) => NodeId | null, glossary: readonly GlossaryEntry[] = []): TranslationPlan {
  const text = block.sourceText;
  const matches = findProtected(text, resolveFigure, block.kind === 'caption' ? block.captionOf : undefined, glossary);
  const whole = block.kind === 'heading' || block.kind === 'title';
  let ranges: Span[] = whole ? [[0, text.length]] : splitSentences(text);
  if (ranges.length === 0) ranges = [[0, text.length]];

  // Fold sentences that are only a reference (a caption's "Figure 2.") into the next one.
  const merged: Span[] = [];
  let carry: number | null = null;
  for (const range of ranges) {
    const start: number = carry ?? range[0];
    if (onlyTokens(protectRange(text, range, matches).source) && range !== ranges[ranges.length - 1]) {
      carry = start;
      continue;
    }
    merged.push([start, range[1]]);
    carry = null;
  }

  const objects: Record<string, Inline> = {};
  for (const match of matches) objects[match.token] = match.inline;
  return {
    version: 1,
    sentences: merged.map((range, i) => ({ id: `s${i}`, range, ...protectRange(text, range, matches) })),
    objects,
  };
}

/** Groups sentences into requests of bounded size, keeping order. */
export function chunkSentences(sentences: readonly PlannedSentence[], maxChars: number): PlannedSentence[][] {
  const chunks: PlannedSentence[][] = [];
  let current: PlannedSentence[] = [];
  let size = 0;
  for (const sentence of sentences) {
    if (current.length > 0 && size + sentence.source.length > maxChars) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    current.push(sentence);
    size += sentence.source.length;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}
