/**
 * Ligature normalization and bad-glyph / corrupted-font-encoding diagnostics
 * for born-digital vs scanned/broken-CID academic PDFs.
 */

import type { Block } from '@babelpaper/core';

const LIGATURE_MAP: Record<string, string> = {
  '\uFB00': 'ff',
  '\uFB01': 'fi',
  '\uFB02': 'fl',
  '\uFB03': 'ffi',
  '\uFB04': 'ffl',
  '\uFB05': 'st',
  '\uFB06': 'st',
};

const LIGATURE_RE = /[\uFB00-\uFB06]/g;
const INVISIBLE_NOISE_RE = /[\u200B-\u200D\uFEFF\u00AD]/g;

/**
 * Normalizes Unicode presentation ligatures (`ﬁ`, `ﬂ`, `ﬀ`, `ﬃ`, `ﬄ`) and strips
 * zero-width / soft-hyphen artifacts while preserving line text offsets cleanly
 * when applied at raw pdf.js run extraction time.
 */
export function normalizePdfGlyphText(raw: string): string {
  if (!raw) return raw;
  return raw
    .replace(LIGATURE_RE, (ch) => LIGATURE_MAP[ch] ?? ch)
    .replace(INVISIBLE_NOISE_RE, '')
    .replace(/\u00A0/g, ' ');
}

export interface GlyphHealthReport {
  totalChars: number;
  badGlyphs: number;
  puaGlyphs: number;
  replacementGlyphs: number;
  controlGlyphs: number;
  badRatio: number;
  corrupted: boolean;
}

/**
 * Counts broken-encoding glyphs (`\uFFFD`, Private Use Area U+E000..U+F8FF,
 * non-whitespace ASCII control codes) inside a single text string.
 */
export function inspectTextGlyphHealth(text: string): GlyphHealthReport {
  let totalChars = 0;
  let puaGlyphs = 0;
  let replacementGlyphs = 0;
  let controlGlyphs = 0;

  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 32) {
      if (code !== 9 && code !== 10 && code !== 13 && code !== 32) {
        controlGlyphs++;
        totalChars++;
      }
      continue;
    }
    totalChars++;
    if (code === 0xfffd) {
      replacementGlyphs++;
    } else if (code >= 0xe000 && code <= 0xf8ff) {
      puaGlyphs++;
    }
  }

  const badGlyphs = puaGlyphs + replacementGlyphs + controlGlyphs;
  const badRatio = totalChars > 0 ? badGlyphs / totalChars : 0;
  const corrupted = badGlyphs >= 6 && badRatio >= 0.08;

  return {
    totalChars,
    badGlyphs,
    puaGlyphs,
    replacementGlyphs,
    controlGlyphs,
    badRatio,
    corrupted,
  };
}

/**
 * Aggregates glyph-encoding corruption across all text blocks on a page so
 * pages with broken Type3/CID math fonts (e.g. StarNet's 442 bad glyphs) are
 * surfaced cleanly as candidates for VLM on-demand transcription instead of
 * feeding garbled text into translation.
 */
export function inspectPageGlyphHealth(blocks: readonly Block[]): GlyphHealthReport {
  const joined = blocks
    .filter((b) => b.sourceText.trim().length > 0)
    .map((b) => b.sourceText)
    .join('\n');
  const report = inspectTextGlyphHealth(joined);
  return {
    ...report,
    corrupted: report.badGlyphs >= 12 && report.badRatio >= 0.06,
  };
}
