/**
 * Document AST shared by the renderer and the engine.
 *
 * Coordinates are PDF points with a top-left origin (y grows downward),
 * i.e. already converted from raw PDF space. The UI renders one point
 * as one CSS pixel at 100% zoom.
 */

export type NodeId = string;

/** [x0, y0, x1, y1] in page points, top-left origin. */
export type BBox = readonly [number, number, number, number];

/** Half-open character range [start, end) within a block's text. */
export type Span = readonly [number, number];

export interface DocumentInfo {
  docId: string;
  title: string;
  pageCount: number;
  sourceLang: string;
  targetLang: string;
}

export interface PageInfo {
  index: number;
  width: number;
  height: number;
}

export type BlockKind =
  | 'title'
  | 'authors'
  | 'heading'
  | 'paragraph'
  | 'caption'
  | 'figure'
  | 'table'
  | 'equation'
  | 'footnote'
  | 'reference'
  | 'header'
  | 'footer';

/** Block kinds whose content is reused as an image region instead of translated text. */
export const VISUAL_BLOCK_KINDS: ReadonlySet<BlockKind> = new Set(['figure', 'table', 'equation']);

/** Block kinds kept in the source language by default. */
export const UNTRANSLATED_BLOCK_KINDS: ReadonlySet<BlockKind> = new Set([
  'figure',
  'table',
  'equation',
  'authors',
  'reference',
  'header',
  'footer',
]);

export function isTranslatable(kind: BlockKind): boolean {
  return !UNTRANSLATED_BLOCK_KINDS.has(kind);
}

/** One visual line of source text; used for selection and highlight geometry. */
export interface SourceLine {
  bbox: BBox;
  /** Offset of the line's first character within `Block.sourceText`. */
  offset: number;
  text: string;
  /** x of every character boundary (`text.length + 1` entries); linear across `bbox` when absent. */
  charX?: number[];
}

export interface Block {
  id: NodeId;
  kind: BlockKind;
  pageIndex: number;
  bbox: BBox;
  /** Position in global reading order, 0-based and dense. */
  order: number;
  /** Plain source text (lines joined by single spaces); empty for visual blocks. */
  sourceText: string;
  lines: SourceLine[];
  /** Dominant source font size in points. */
  fontSize: number;
  /** Heading depth (1 = section) for `heading` blocks. */
  level?: number;
  /** For captions: the figure/table block this caption belongs to. */
  captionOf?: NodeId;
  /** Display label such as "Figure 3" or "Table 1" for figures, tables and their captions. */
  label?: string;
}

/**
 * Inline content of translated text. Citations and cross references are
 * structured nodes so the LLM never rewrites them.
 */
export type Inline =
  | { type: 'text'; text: string }
  | { type: 'citation'; keys: string[]; display: string }
  | { type: 'figureRef'; target: NodeId | null; display: string }
  | { type: 'term'; text: string; source: string };

export type BlockState = 'pending' | 'translating' | 'committed' | 'failed';

/** A translated sentence (or other unit committed at once). */
export interface Segment {
  index: number;
  /** Engine-assigned sentence id, stable across retries of the same source revision. */
  sentenceId?: string;
  inlines: Inline[];
  /** Range of `Block.sourceText` this segment translates. */
  sourceRange?: Span;
}

export interface OutlineEntry {
  nodeId: NodeId;
  title: string;
  level: number;
  pageIndex: number;
}

/** One bibliography entry, addressable by citation keys such as "12" or "vaswani2017". */
export interface ReferenceEntry {
  key: string;
  nodeId: NodeId;
  text: string;
}

export function inlineText(inline: Inline): string {
  switch (inline.type) {
    case 'text':
    case 'term':
      return inline.text;
    case 'citation':
    case 'figureRef':
      return inline.display;
  }
}

export function segmentText(segment: Segment): string {
  return segment.inlines.map(inlineText).join('');
}

export function segmentsText(segments: readonly Segment[]): string {
  return segments.map(segmentText).join('');
}
