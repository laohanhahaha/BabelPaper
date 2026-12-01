/**
 * Protected inline objects.
 *
 * Citations and figure/table references are replaced by opaque tokens such
 * as `⟦C1⟧` before the text reaches the model. The model may move a token
 * but must copy it exactly once; the engine rebuilds the structured inline
 * from its own record, never from what the model wrote.
 */

import type { GlossaryEntry, Inline, NodeId, Span } from '@babelpaper/core';

export const TOKEN_RE = /⟦([A-Z])(\d+)⟧/g;

const CITATION_RE = /\[(\d+(?:\s*[-–,]\s*\d+)*)\]/g;
const FIGREF_RE = /\b(Fig(?:ure)?s?\.?|Table|Tab\.)\s*(\d+)/g;
const NUMBER_RE = /[−-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?:%|‰)?/g;

export interface ProtectedMatch {
  token: string;
  range: Span;
  inline: Inline;
}

function citationKeys(body: string): string[] {
  return body.split(/\s*,\s*/).flatMap((part) => {
    const range = /^(\d+)\s*[-–]\s*(\d+)$/.exec(part);
    if (!range) return [part.trim()];
    const out: string[] = [];
    for (let k = Number(range[1]); k <= Number(range[2]) && out.length < 50; k++) out.push(String(k));
    return out;
  });
}

/** Display text of a figure/table reference in the target language (zh-CN). */
export function figureRefDisplay(kind: string, number: string): string {
  return /^tab/i.test(kind) ? `表 ${number}` : `图 ${number}`;
}

export function figureLabel(kind: string, number: string): string {
  return `${/^tab/i.test(kind) ? 'Table' : 'Figure'} ${number}`;
}

/**
 * Finds the objects to protect in `text`, in order and without overlap.
 * `resolveFigure` maps "Figure 3" to the block it names; `captionOf` is the
 * visual a caption's leading "Figure 3." refers to.
 */
export function findProtected(
  text: string,
  resolveFigure: (label: string) => NodeId | null,
  captionOf?: NodeId,
  glossary: readonly GlossaryEntry[] = [],
): ProtectedMatch[] {
  const found: Array<Omit<ProtectedMatch, 'token'>> = [];
  for (const m of text.matchAll(CITATION_RE)) {
    found.push({
      range: [m.index!, m.index! + m[0].length],
      inline: { type: 'citation', keys: citationKeys(m[1]!), display: m[0] },
    });
  }
  for (const m of text.matchAll(FIGREF_RE)) {
    const label = figureLabel(m[1]!, m[2]!);
    const target = m.index === 0 && captionOf ? captionOf : resolveFigure(label);
    found.push({
      range: [m.index!, m.index! + m[0].length],
      inline: { type: 'figureRef', target, display: figureRefDisplay(m[1]!, m[2]!) },
    });
  }
  // Prefer the longest matching term, but never cover a citation/figure token.
  for (const entry of [...glossary].sort((a, b) => b.source.length - a.source.length)) {
    const escaped = entry.source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(escaped, 'gi');
    for (const m of text.matchAll(re)) {
      const start = m.index!;
      const end = start + m[0].length;
      if (/\w/.test(m[0][0]!) && start > 0 && /\w/.test(text[start - 1]!)) continue;
      if (/\w/.test(m[0].at(-1)!) && /\w/.test(text[end] ?? '')) continue;
      if (found.some((f) => f.range[0] < end && start < f.range[1])) continue;
      found.push({ range: [start, end], inline: { type: 'term', text: entry.target, source: m[0] } });
    }
  }
  // Scientific values and identifiers must survive even in an incomplete
  // sentence split by a page boundary. Restore the original spelling locally.
  for (const m of text.matchAll(NUMBER_RE)) {
    const start = m.index!; const end = start + m[0].length;
    if (found.some((f) => f.range[0] < end && start < f.range[1])) continue;
    found.push({ range: [start, end], inline: { type: 'text', text: m[0] } });
  }
  found.sort((a, b) => a.range[0] - b.range[0]);
  const kept: ProtectedMatch[] = [];
  let end = 0;
  let citations = 0;
  let figures = 0;
  let terms = 0;
  let numbers = 0;
  for (const match of found) {
    if (match.range[0] < end) continue;
    const token = match.inline.type === 'citation' ? `⟦C${++citations}⟧` : match.inline.type === 'term' ? `⟦T${++terms}⟧` : match.inline.type === 'text' ? `⟦N${++numbers}⟧` : `⟦F${++figures}⟧`;
    kept.push({ ...match, token });
    end = match.range[1];
  }
  return kept;
}

/** `text[range]` with every protected match fully inside the range replaced by its token. */
export function protectRange(text: string, range: Span, matches: readonly ProtectedMatch[]): { source: string; tokens: string[] } {
  let source = '';
  const tokens: string[] = [];
  let cursor = range[0];
  for (const match of matches) {
    if (match.range[0] < range[0] || match.range[1] > range[1]) continue;
    source += text.slice(cursor, match.range[0]) + match.token;
    tokens.push(match.token);
    cursor = match.range[1];
  }
  source += text.slice(cursor, range[1]);
  return { source, tokens };
}

export function tokensIn(text: string): string[] {
  return [...text.matchAll(TOKEN_RE)].map((m) => m[0]);
}

const DUP_FIG_PREFIX_RE = /((?:^|[，。；：、（）()【】[\]\s如见在从由与和及按据将把]))图\s*$/;
const DUP_TAB_PREFIX_RE = /((?:^|[，。；：、（）()【】[\]\s如见在从由与和及按据将把]))表\s*$/;

/** Splits model output at tokens and rebuilds structured inlines from the engine's records. */
export function restoreInlines(target: string, objects: Readonly<Record<string, Inline>>): Inline[] {
  const inlines: Inline[] = [];
  let cursor = 0;
  const pushText = (text: string) => {
    if (!text) return;
    const last = inlines[inlines.length - 1];
    if (last?.type === 'text') last.text += text;
    else inlines.push({ type: 'text', text });
  };
  for (const m of target.matchAll(TOKEN_RE)) {
    pushText(target.slice(cursor, m.index));
    const object = objects[m[0]];
    if (object) {
      // Avoid duplicate "如图 图 1" / "如表 表 2" when the model writes the noun
      // before a figureRef token that already renders "图 N" / "表 N".
      if (object.type === 'figureRef') {
        const last = inlines[inlines.length - 1];
        if (last?.type === 'text') {
          if (object.display.startsWith('图 ')) last.text = last.text.replace(DUP_FIG_PREFIX_RE, '$1');
          else if (object.display.startsWith('表 ')) last.text = last.text.replace(DUP_TAB_PREFIX_RE, '$1');
          if (!last.text) inlines.pop();
        }
      }
      inlines.push(structuredClone(object));
    } else pushText(m[0]);
    cursor = m.index! + m[0].length;
  }
  pushText(target.slice(cursor));
  return inlines;
}
