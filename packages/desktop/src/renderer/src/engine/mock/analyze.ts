/**
 * Heuristic page analysis for the mock engine.
 *
 * Turns raw text runs and graphics boxes from a born-digital PDF page into
 * AST blocks: columns, paragraphs, headings, captions, figures/tables,
 * equations, footnotes and bibliography entries. It is deliberately simple;
 * the real engine replaces it with native parsing plus a VLM pass.
 *
 * All coordinates are page points with a top-left origin.
 */

import type { BBox, Block, BlockKind, ReferenceEntry, SourceLine } from '@babelpaper/core';

export interface TextRun {
  str: string;
  x0: number;
  x1: number;
  baseline: number;
  size: number;
  font: string;
}

export interface GraphicBox {
  bbox: BBox;
  image: boolean;
}

export interface PageData {
  index: number;
  width: number;
  height: number;
  runs: TextRun[];
  graphics: GraphicBox[];
}

/** State carried from page to page while analysing a document in order. */
export interface AnalysisState {
  nextOrder: number;
  inReferences: boolean;
  references: ReferenceEntry[];
}

export function createAnalysisState(): AnalysisState {
  return { nextOrder: 0, inReferences: false, references: [] };
}

type Column = 'left' | 'right' | 'full';

interface Line {
  text: string;
  /** Left edge of each character plus the right edge of the last one. */
  charX: number[];
  x0: number;
  x1: number;
  top: number;
  bottom: number;
  size: number;
  font: string;
  column: Column;
  consumed: boolean;
  /** Starts a figure/table caption (not merely a body line beginning with "Fig. 3."). */
  caption: boolean;
}

interface DraftBlock {
  kind: BlockKind;
  lines: Line[];
  bbox: BBox;
  column: Column;
  level?: number;
  label?: string;
  /** Index into `visuals` this caption belongs to. */
  captionOfVisual?: number;
  refKey?: string;
}

const CAPTION_RE = /^(Figure|Fig\.|Table|Tab\.)\s*(\d+)\s*[.:|]/i;
const NUMBERED_HEADING_RE = /^((\d+(\.\d+)*)\.?|[A-Z]\.|[A-Z](\.\d+)+\.?|[IVX]+\.)\s+\S/;
const UNNUMBERED_HEADINGS = new Set([
  'abstract',
  'references',
  'bibliography',
  'acknowledgements',
  'acknowledgments',
  'acknowledgement',
  'appendix',
  'conclusion',
  'conclusions',
  'introduction',
  'related work',
]);
const REFERENCE_HEADINGS = new Set(['references', 'bibliography']);
const REF_ENTRY_RE = /^\[(\d+)\]/;
const EQUATION_NUMBER_RE = /\(\d{1,3}[a-z]?\)\s*$/;

// ---------------------------------------------------------------- geometry

function union(a: BBox, b: BBox): BBox {
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
}

function unionAll(boxes: readonly BBox[]): BBox {
  return boxes.reduce(union);
}

function width(b: BBox): number {
  return b[2] - b[0];
}

function height(b: BBox): number {
  return b[3] - b[1];
}

function horizontalOverlap(a: BBox, b: BBox): number {
  return Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
}

function intersects(a: BBox, b: BBox, pad = 0): boolean {
  return a[0] - pad <= b[2] && b[0] - pad <= a[2] && a[1] - pad <= b[3] && b[1] - pad <= a[3];
}

function containsCenter(outer: BBox, inner: BBox, pad = 2): boolean {
  const cx = (inner[0] + inner[2]) / 2;
  const cy = (inner[1] + inner[3]) / 2;
  return cx >= outer[0] - pad && cx <= outer[2] + pad && cy >= outer[1] - pad && cy <= outer[3] + pad;
}

function lineBox(line: Line): BBox {
  return [line.x0, line.top, line.x1, line.bottom];
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

// ------------------------------------------------------------------ lines

/** Groups runs into visual lines, splitting at column gutters and table cell gaps. */
export function buildLines(runs: readonly TextRun[]): Line[] {
  // Whitespace runs are dropped: PDFs often emit one spanning a whole table
  // gap, which would glue cells into a single wide "body" line. Word spaces
  // are restored from geometry in `pushLine`.
  const visible = runs.filter((r) => r.str.trim().length > 0 && r.x1 >= r.x0);
  const sorted = [...visible].sort((a, b) => a.baseline - b.baseline || a.x0 - b.x0);

  // Cluster by baseline. The reference baseline follows the largest run so
  // superscripts and subscripts join the line they decorate.
  const clusters: { ref: number; refSize: number; runs: TextRun[] }[] = [];
  for (const run of sorted) {
    const cluster = clusters.find(
      (c) => Math.abs(c.ref - run.baseline) <= 0.5 * Math.max(c.refSize, run.size),
    );
    if (cluster) {
      cluster.runs.push(run);
      if (run.size > cluster.refSize && run.str.trim()) {
        cluster.ref = run.baseline;
        cluster.refSize = run.size;
      }
    } else {
      clusters.push({ ref: run.baseline, refSize: run.str.trim() ? run.size : 0, runs: [run] });
    }
  }

  const lines: Line[] = [];
  for (const cluster of clusters) {
    const inX = cluster.runs.sort((a, b) => a.x0 - b.x0);
    let current: TextRun[] = [];
    for (const run of inX) {
      const prev = current[current.length - 1];
      const size = Math.max(cluster.refSize, run.size, 1);
      if (prev && run.x0 - prev.x1 > Math.max(size, 8)) {
        pushLine(lines, current);
        current = [];
      }
      current.push(run);
    }
    pushLine(lines, current);
  }
  return lines.sort((a, b) => a.top - b.top || a.x0 - b.x0);
}

function pushLine(out: Line[], runs: TextRun[]): void {
  const chars: { ch: string; left: number; right: number }[] = [];
  let prev: TextRun | undefined;
  for (const run of runs) {
    if (prev && run.x0 - prev.x1 > 0.15 * run.size) {
      chars.push({ ch: ' ', left: prev.x1, right: run.x0 });
    }
    const step = (run.x1 - run.x0) / Math.max(run.str.length, 1);
    [...run.str].forEach((ch, i) => {
      chars.push({ ch: /\s/.test(ch) ? ' ' : ch, left: run.x0 + i * step, right: run.x0 + (i + 1) * step });
    });
    prev = run;
  }

  // Collapse whitespace and trim, keeping geometry aligned with characters.
  const kept: typeof chars = [];
  for (const c of chars) {
    if (c.ch === ' ' && (kept.length === 0 || kept[kept.length - 1]!.ch === ' ')) continue;
    kept.push(c);
  }
  while (kept.length > 0 && kept[kept.length - 1]!.ch === ' ') kept.pop();
  if (kept.length === 0) return;

  const textRuns = runs.filter((r) => r.str.trim());
  const dominant = textRuns.reduce((best, r) => (r.str.length > best.str.length ? r : best), textRuns[0]!);
  out.push({
    text: kept.map((c) => c.ch).join(''),
    charX: [...kept.map((c) => c.left), kept[kept.length - 1]!.right],
    x0: kept[0]!.left,
    x1: kept[kept.length - 1]!.right,
    top: Math.min(...textRuns.map((r) => r.baseline - r.size * 0.8)),
    bottom: Math.max(...textRuns.map((r) => r.baseline + r.size * 0.22)),
    size: dominant.size,
    font: dominant.font,
    column: 'full',
    consumed: false,
    caption: false,
  });
}

// ---------------------------------------------------------------- columns

interface PageLayout {
  twoColumn: boolean;
  contentLeft: number;
  contentRight: number;
  mid: number;
  bodySize: number;
  bodyFont: string;
}

function detectLayout(lines: Line[]): PageLayout {
  const sizeWeight = new Map<number, number>();
  const fontWeight = new Map<string, number>();
  for (const line of lines) {
    const size = Math.round(line.size * 2) / 2;
    sizeWeight.set(size, (sizeWeight.get(size) ?? 0) + line.text.length);
    fontWeight.set(line.font, (fontWeight.get(line.font) ?? 0) + line.text.length);
  }
  const top = <K>(m: Map<K, number>, fallback: K): K =>
    [...m.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? fallback;
  const bodySize = top(sizeWeight, 10);
  const bodyFont = top(fontWeight, '');

  const body = lines.filter((l) => Math.abs(l.size - bodySize) < 1 && l.text.length > 20);
  const extent = lines.filter((l) => l.text.length > 3);
  const contentLeft = Math.min(...(extent.length ? extent : lines).map((l) => l.x0));
  const contentRight = Math.max(...(extent.length ? extent : lines).map((l) => l.x1));
  const mid = (contentLeft + contentRight) / 2;
  const contentWidth = contentRight - contentLeft;

  // Two columns: body lines are narrow and almost none cross the gutter.
  // A column may be filled by a figure, so only one side needs body text.
  const narrow = body.filter((l) => l.x1 - l.x0 < 0.6 * contentWidth);
  const crossing = body.filter((l) => l.x0 < mid - 10 && l.x1 > mid + 10).length;
  const sideCount = Math.max(
    narrow.filter((l) => l.x1 < mid + 5).length,
    narrow.filter((l) => l.x0 > mid - 5).length,
  );
  const twoColumn = sideCount >= 4 && crossing <= 0.2 * body.length;

  return { twoColumn, contentLeft, contentRight, mid, bodySize, bodyFont };
}

function columnOf(box: BBox, layout: PageLayout): Column {
  if (!layout.twoColumn) return 'full';
  if (box[0] < layout.mid - 10 && box[2] > layout.mid + 10) return 'full';
  return (box[0] + box[2]) / 2 < layout.mid ? 'left' : 'right';
}

/**
 * A line matching "Figure 3." is a caption only when it starts a new block;
 * body sentences such as "...from Table 2 and / Fig. 4. First, ..." do not.
 * Only a full-width body line without final punctuation counts as "the
 * sentence continues" — short lines above are usually labels inside a figure.
 */
function markCaptions(lines: Line[], layout: PageLayout): void {
  for (const line of lines) {
    if (!CAPTION_RE.test(line.text)) continue;
    const prev = lines
      .filter(
        (l) =>
          l !== line &&
          l.column === line.column &&
          l.bottom <= line.top + 1 &&
          line.top - l.bottom < 0.6 * line.size &&
          horizontalOverlap(lineBox(l), lineBox(line)) > 0,
      )
      .sort((a, b) => b.bottom - a.bottom)[0];
    const continuesSentence = !!prev && isBodyLine(prev, layout) && !/[.:!?]$/.test(prev.text.trim());
    line.caption = !continuesSentence;
  }
}

function columnSpan(column: Column, layout: PageLayout): [number, number] {
  switch (column) {
    case 'left':
      return [layout.contentLeft, layout.mid];
    case 'right':
      return [layout.mid, layout.contentRight];
    case 'full':
      return [layout.contentLeft, layout.contentRight];
  }
}

// --------------------------------------------------------------- graphics

/** Merges nearby drawing boxes into clusters (union-find over a sweep). */
export function clusterGraphics(graphics: readonly GraphicBox[], page: { width: number; height: number }, gap = 6): GraphicBox[] {
  const boxes = graphics.filter((g) => {
    const w = width(g.bbox);
    const h = height(g.bbox);
    if (!Number.isFinite(w) || !Number.isFinite(h)) return false;
    if (w > 0.9 * page.width && h > 0.9 * page.height) return false; // page background
    return w > 0.5 || h > 0.5;
  });
  const parent = boxes.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]!]!;
      i = parent[i]!;
    }
    return i;
  };
  const order = boxes.map((_, i) => i).sort((a, b) => boxes[a]!.bbox[0] - boxes[b]!.bbox[0]);
  for (let oi = 0; oi < order.length; oi++) {
    const i = order[oi]!;
    const a = boxes[i]!.bbox;
    for (let oj = oi + 1; oj < order.length; oj++) {
      const j = order[oj]!;
      const b = boxes[j]!.bbox;
      if (b[0] > a[2] + gap) break;
      if (intersects(a, b, gap)) parent[find(i)] = find(j);
    }
  }
  const groups = new Map<number, GraphicBox>();
  boxes.forEach((box, i) => {
    const root = find(i);
    const existing = groups.get(root);
    groups.set(
      root,
      existing ? { bbox: union(existing.bbox, box.bbox), image: existing.image || box.image } : { ...box },
    );
  });
  return [...groups.values()];
}

// ---------------------------------------------------------------- visuals

function isHeadingLine(line: Line, layout: PageLayout): boolean {
  const text = line.text.trim();
  if (text.length > 80) return false;
  const lower = text.toLowerCase().replace(/[.:]$/, '');
  const emphasised = line.size > layout.bodySize + 0.5 || line.font !== layout.bodyFont;
  if (UNNUMBERED_HEADINGS.has(lower)) return line.size >= layout.bodySize - 0.5 && emphasised;
  if (!NUMBERED_HEADING_RE.test(text)) return false;
  // A heading has a title in words after its number; table cells like
  // "1.0 · 1020" or "28.4 41.8" share the numeric prefix but not this.
  if (!/[A-Za-z]{3,}/.test(text.replace(/^\S+\s+/, ''))) return false;
  // Numbered list items and wrapped body lines share the pattern; headings
  // stand out and do not run into the next line.
  return emphasised && line.size >= layout.bodySize - 0.5 && !/[.,;-]$/.test(text) && !/^\d{3,}/.test(text);
}

/** A line of running text: nearly fills its column at body size. */
function isBodyLine(line: Line, layout: PageLayout): boolean {
  const [left, right] = columnSpan(line.column, layout);
  return (
    line.x1 - line.x0 >= 0.7 * (right - left) &&
    Math.abs(line.size - layout.bodySize) < 0.8 &&
    /[a-z]{3,}/.test(line.text)
  );
}

/**
 * Grows a figure/table region away from its caption, absorbing graphics and
 * short non-body lines until a gap, a body-text line, another caption or an
 * already claimed region stops it.
 */
function growRegion(
  caption: BBox,
  direction: 'up' | 'down',
  column: Column,
  clusters: GraphicBox[],
  lines: Line[],
  claimed: readonly BBox[],
  layout: PageLayout,
): { bbox: BBox; graphics: number; lines: Line[]; gap: number } | null {
  const span = columnSpan(column, layout);
  const spanBox: BBox = [span[0] - 4, 0, span[1] + 4, 0];
  const inSpan = (b: BBox) => horizontalOverlap(spanBox, b) >= 0.5 * Math.max(width(b), 1);
  // A line crossing the gutter belongs to full-width content, not to a column figure.
  const lineInColumn = (l: Line) => (column === 'full' || l.column === column) && inSpan(lineBox(l));
  const maxGap = 2.4 * layout.bodySize;

  type Item = { bbox: BBox; line?: Line; graphic?: GraphicBox };
  const items: Item[] = [
    ...clusters.filter((g) => inSpan(g.bbox)).map((g) => ({ bbox: g.bbox, graphic: g })),
    ...lines.filter((l) => !l.consumed && lineInColumn(l)).map((l) => ({ bbox: lineBox(l), line: l })),
  ].filter((it) => (direction === 'up' ? it.bbox[3] <= caption[1] + 2 : it.bbox[1] >= caption[3] - 2));

  items.sort((a, b) => (direction === 'up' ? b.bbox[3] - a.bbox[3] : a.bbox[1] - b.bbox[1]));

  let edge = direction === 'up' ? caption[1] : caption[3];
  let bbox: BBox | null = null;
  let graphics = 0;
  let firstGap = Infinity;
  const taken: Line[] = [];
  for (const item of items) {
    const gap = direction === 'up' ? edge - item.bbox[3] : item.bbox[1] - edge;
    if (gap > maxGap) break;
    if (claimed.some((c) => intersects(c, item.bbox, -1))) break;
    if (item.line && (isBodyLine(item.line, layout) || isHeadingLine(item.line, layout) || item.line.caption)) {
      // Body text inside an already found region (e.g. a legend) is fine; anything else ends it.
      if (!bbox || !containsCenter(bbox, item.bbox)) break;
    }
    if (!bbox) firstGap = Math.max(0, gap);
    bbox = bbox ? union(bbox, item.bbox) : item.bbox;
    if (item.graphic) graphics += 1;
    if (item.line) taken.push(item.line);
    edge = direction === 'up' ? Math.min(edge, item.bbox[1]) : Math.max(edge, item.bbox[3]);
  }
  return bbox ? { bbox, graphics, lines: taken, gap: firstGap } : null;
}

interface Visual {
  kind: 'figure' | 'table';
  bbox: BBox;
  column: Column;
  label?: string;
  captionLine?: Line;
}

/**
 * The caption line plus the tightly spaced lines that continue its paragraph.
 * Continuations share the caption's left edge (or centre, for centred
 * captions); table rows right below a caption do not.
 */
function captionExtent(captionLine: Line, lines: readonly Line[]): Line[] {
  const block = [captionLine];
  const centre = (l: Line) => (l.x0 + l.x1) / 2;
  const aligned = (l: Line) =>
    Math.abs(l.x0 - captionLine.x0) < 1.5 * captionLine.size ||
    Math.abs(centre(l) - centre(captionLine)) < captionLine.size;
  let last = captionLine;
  for (;;) {
    const next = lines
      .filter(
        (l) =>
          !block.includes(l) &&
          !l.caption &&
          aligned(l) &&
          l.column === captionLine.column &&
          l.top >= last.bottom - 1 &&
          l.top - last.bottom < 0.6 * last.size &&
          Math.abs(l.size - captionLine.size) < 0.8,
      )
      .sort((a, b) => a.top - b.top)[0];
    if (!next) return block;
    block.push(next);
    last = next;
  }
}

function detectVisuals(lines: Line[], graphics: GraphicBox[], page: PageData, layout: PageLayout): Visual[] {
  const clusters = clusterGraphics(graphics, page);
  const visuals: Visual[] = [];
  const claim = (bbox: BBox, taken: Line[]) => {
    for (const line of taken) line.consumed = true;
    for (const line of lines) if (!line.consumed && containsCenter(bbox, lineBox(line))) line.consumed = true;
  };

  // Figures first: their captions sit below them almost universally, so they
  // anchor regions that table captions must not steal.
  const captionLines = lines
    .filter((l) => l.caption)
    .sort((a, b) => Number(/^tab/i.test(a.text)) - Number(/^tab/i.test(b.text)));
  const maxGap = 2.4 * layout.bodySize;

  /** True when another caption sits right beyond the region's far edge, i.e. the region is probably its. */
  const ownedByOther = (self: Line, region: BBox, direction: 'up' | 'down') =>
    lines.some((l) => {
      if (!l.caption || l === self || l.consumed) return false;
      const box = lineBox(l);
      if (horizontalOverlap(box, region) <= 0) return false;
      return direction === 'up'
        ? box[3] <= region[1] + 2 && region[1] - box[3] < maxGap
        : box[1] >= region[3] - 2 && box[1] - region[3] < maxGap;
    });

  for (const captionLine of captionLines) {
    const match = CAPTION_RE.exec(captionLine.text)!;
    const isTable = /^tab/i.test(match[1]!);
    const label = `${isTable ? 'Table' : 'Figure'} ${match[2]}`;
    const box = lineBox(captionLine);
    const captionBlock = captionExtent(captionLine, lines);
    const blockBox = unionAll(captionBlock.map(lineBox));
    // The caption's own continuation lines are neither figure content nor obstacles.
    const others = lines.filter((l) => !captionBlock.includes(l));
    const claimed = visuals.map((v) => v.bbox);
    const up = growRegion(box, 'up', captionLine.column, clusters, others, claimed, layout);
    const down = growRegion(blockBox, 'down', captionLine.column, clusters, others, claimed, layout);
    // Drawings beat text-only tables; then a region not bordered by another
    // caption; then the side hugging the caption; then convention.
    const tier = (r: typeof up) => (!r || height(r.bbox) < 12 ? 0 : r.graphics > 0 ? 2 : r.lines.length >= 3 && isTable ? 1 : 0);
    const rank = (r: typeof up, dir: 'up' | 'down'): number[] =>
      !r ? [0, 0, -Infinity] : [tier(r), ownedByOther(captionLine, r.bbox, dir) ? 0 : 1, -r.gap];
    const [firstDir, secondDir] = isTable ? (['down', 'up'] as const) : (['up', 'down'] as const);
    const first = firstDir === 'up' ? up : down;
    const second = secondDir === 'up' ? up : down;
    const a = rank(first, firstDir);
    const b = rank(second, secondDir);
    let best = first;
    for (let i = 0; i < a.length; i++) {
      if (i === 2 ? b[i]! > a[i]! + 2 : b[i]! > a[i]!) {
        best = second;
        break;
      }
      if (i === 2 ? a[i]! + 2 >= b[i]! : a[i]! > b[i]!) break;
    }
    if (!best || tier(best) === 0) continue;
    claim(best.bbox, best.lines);
    visuals.push({ kind: isTable ? 'table' : 'figure', bbox: best.bbox, column: columnOf(best.bbox, layout), label, captionLine });
  }

  // Large drawings without a recognised caption.
  for (const cluster of clusters) {
    const b = cluster.bbox;
    if (width(b) < 60 || height(b) < 40) continue;
    if (visuals.some((v) => intersects(v.bbox, b))) continue;
    const covered = lines.filter((l) => !l.consumed && containsCenter(b, lineBox(l)));
    // A box drawn behind a long passage of body text is decoration, not a figure.
    if (covered.filter((l) => isBodyLine(l, layout)).length > 3) continue;
    claim(b, covered);
    visuals.push({ kind: 'figure', bbox: b, column: columnOf(b, layout) });
  }
  return visuals;
}

// ----------------------------------------------------------------- blocks

/**
 * Line building splits at any wide gap so table cells stay apart; justified
 * text and spaced author lists also produce wide gaps. Once tables are
 * claimed, re-join fragments on the same baseline within a column.
 */
function mergeFragments(lines: Line[], layout: PageLayout): Line[] {
  const free = lines.filter((l) => !l.consumed).sort((a, b) => a.top - b.top || a.x0 - b.x0);
  const removed = new Set<Line>();
  for (const left of free) {
    if (removed.has(left)) continue;
    for (;;) {
      const right = free
        .filter(
          (r) =>
            r !== left &&
            !removed.has(r) &&
            !r.caption &&
            r.column === left.column &&
            r.x0 >= left.x1 - 0.5 &&
            r.x0 - left.x1 < 3 * Math.max(left.size, r.size) &&
            Math.abs(r.bottom - left.bottom) < 0.35 * left.size &&
            Math.abs(r.size - left.size) < 0.6 * layout.bodySize,
        )
        .sort((a, b) => a.x0 - b.x0)[0];
      if (!right) break;
      left.charX = [...left.charX.slice(0, -1), left.x1, ...right.charX];
      left.text = `${left.text} ${right.text}`;
      left.x1 = right.x1;
      left.top = Math.min(left.top, right.top);
      left.bottom = Math.max(left.bottom, right.bottom);
      removed.add(right);
    }
  }
  return lines.filter((l) => !removed.has(l));
}

function groupBlocks(lines: Line[], layout: PageLayout, state: AnalysisState): DraftBlock[] {
  const drafts: DraftBlock[] = [];
  for (const column of ['full', 'left', 'right'] as const) {
    const colLines = lines.filter((l) => !l.consumed && l.column === column).sort((a, b) => a.top - b.top);
    if (colLines.length === 0) continue;
    const colLeft = median(colLines.filter((l) => l.text.length > 20).map((l) => l.x0)) || colLines[0]!.x0;
    const colRight = median(colLines.filter((l) => l.text.length > 20).map((l) => l.x1)) || colLines[0]!.x1;

    let current: Line[] = [];
    let currentIsHeading = false;
    const flush = () => {
      if (current.length > 0) drafts.push(makeDraft(current, column, currentIsHeading));
      current = [];
      currentIsHeading = false;
    };

    for (const line of colLines) {
      const prev = current[current.length - 1];
      const heading = isHeadingLine(line, layout);
      const startsRef = state.inReferences && REF_ENTRY_RE.test(line.text);
      let split = !prev || heading || currentIsHeading || line.caption || startsRef;
      if (prev && !split) {
        const gap = line.top - prev.bottom;
        const indented = line.x0 > colLeft + 0.8 * line.size && prev.x0 <= colLeft + 0.5 * line.size;
        const prevShort = prev.x1 < colRight - 3 * line.size;
        const inRefEntry = state.inReferences && current.length > 0 && REF_ENTRY_RE.test(current[0]!.text);
        split =
          gap > 0.6 * Math.max(line.size, prev.size) ||
          Math.abs(line.size - prev.size) > 0.8 ||
          (!inRefEntry && (indented || prevShort));
      }
      if (split) flush();
      current.push(line);
      if (heading) {
        currentIsHeading = true;
        const lower = line.text.trim().toLowerCase().replace(/[.:]$/, '');
        if (REFERENCE_HEADINGS.has(lower)) state.inReferences = true;
        else if (state.inReferences && NUMBERED_HEADING_RE.test(line.text)) state.inReferences = false;
      }
    }
    flush();

    function makeDraft(blockLines: Line[], col: Column, isHeading: boolean): DraftBlock {
      const bbox = unionAll(blockLines.map(lineBox));
      const draft: DraftBlock = { kind: isHeading ? 'heading' : 'paragraph', lines: blockLines, bbox, column: col };
      if (isHeading) {
        const numbering = /^(\d+(?:\.\d+)*|[A-Z](?:\.\d+)*)\.?\s/.exec(blockLines[0]!.text.trim());
        draft.level = numbering ? numbering[1]!.split('.').length : 1;
        return draft;
      }
      const first = blockLines[0]!;
      const caption = first.caption ? CAPTION_RE.exec(first.text) : null;
      if (caption) {
        draft.kind = 'caption';
        draft.label = `${/^tab/i.test(caption[1]!) ? 'Table' : 'Figure'} ${caption[2]}`;
      } else if (state.inReferences) {
        draft.kind = 'reference';
        draft.refKey = REF_ENTRY_RE.exec(first.text)?.[1];
      }
      return draft;
    }
  }
  return drafts;
}

function classify(drafts: DraftBlock[], page: PageData, layout: PageLayout): void {
  const contentWidth = layout.contentRight - layout.contentLeft;
  for (const d of drafts) {
    if (d.kind !== 'paragraph') continue;
    const text = d.lines.map((l) => l.text).join(' ');
    const size = d.lines[0]!.size;
    if (d.lines.length <= 2 && (d.bbox[3] < 0.07 * page.height || d.bbox[1] > 0.9 * page.height) && text.length < 120) {
      d.kind = d.bbox[1] > page.height / 2 ? 'footer' : 'header';
    } else if (
      d.lines.length <= 4 &&
      EQUATION_NUMBER_RE.test(d.lines[d.lines.length - 1]!.text) &&
      width(d.bbox) < 0.9 * (d.column === 'full' ? contentWidth : contentWidth / 2)
    ) {
      d.kind = 'equation';
    } else if (size < layout.bodySize * 0.9 && d.bbox[1] > 0.7 * page.height) {
      d.kind = 'footnote';
    }
  }

  if (page.index !== 0) return;
  // Front matter: the largest text near the top is the title; what sits
  // between it and the first heading is the author block.
  const candidates = drafts.filter((d) => d.kind === 'paragraph' && d.bbox[1] < 0.4 * page.height);
  const title = candidates.reduce<DraftBlock | null>(
    (best, d) => (!best || d.lines[0]!.size > best.lines[0]!.size ? d : best),
    null,
  );
  if (!title || title.lines[0]!.size < layout.bodySize * 1.3) return;
  title.kind = 'title';
  const firstHeading = drafts
    .filter((d) => d.kind === 'heading' && d.bbox[1] > title.bbox[1])
    .reduce((top, d) => Math.min(top, d.bbox[1]), page.height);
  for (const d of drafts) {
    if (d.kind === 'paragraph' && d.bbox[1] > title.bbox[3] - 1 && d.bbox[3] <= firstHeading + 1) d.kind = 'authors';
  }
}

// ------------------------------------------------------------ reading order

/**
 * Display equations are typeset with a wide gap before the "(3)" number, so
 * line building splits them. Re-join the number with the formula on its row.
 */
function mergeEquationNumbers(drafts: DraftBlock[]): DraftBlock[] {
  const numberOnly = /^\(\d{1,3}[a-z]?\)$/;
  const removed = new Set<DraftBlock>();
  for (const num of drafts) {
    if (num.lines.length !== 1 || !numberOnly.test(num.lines[0]!.text.trim())) continue;
    const rowOverlap = (d: DraftBlock) =>
      Math.min(d.bbox[3], num.bbox[3]) - Math.max(d.bbox[1], num.bbox[1]);
    const formula = drafts
      .filter((d) => d !== num && !removed.has(d) && d.column === num.column && d.bbox[2] <= num.bbox[0] + 1)
      .filter((d) => rowOverlap(d) >= 0.5 * height(num.bbox))
      .sort((a, b) => b.bbox[2] - a.bbox[2])[0];
    if (!formula) continue;
    formula.lines = [...formula.lines, ...num.lines].sort((a, b) => a.top - b.top || a.x0 - b.x0);
    formula.bbox = union(formula.bbox, num.bbox);
    formula.kind = 'equation';
    removed.add(num);
  }
  return drafts.filter((d) => !removed.has(d));
}

function readingOrder<T extends { bbox: BBox; column: Column }>(items: T[]): T[] {
  const full = items.filter((i) => i.column === 'full').sort((a, b) => a.bbox[1] - b.bbox[1]);
  const sided = items.filter((i) => i.column !== 'full');
  const out: T[] = [];
  const emitBand = (from: number, to: number) => {
    const band = sided.filter((i) => i.bbox[1] >= from && i.bbox[1] < to);
    out.push(...band.filter((i) => i.column === 'left').sort((a, b) => a.bbox[1] - b.bbox[1]));
    out.push(...band.filter((i) => i.column === 'right').sort((a, b) => a.bbox[1] - b.bbox[1]));
  };
  let from = -Infinity;
  for (const f of full) {
    emitBand(from, f.bbox[1]);
    out.push(f);
    from = f.bbox[1];
  }
  emitBand(from, Infinity);
  return out;
}

// -------------------------------------------------------------------- main

function toSourceLines(lines: Line[]): { text: string; sourceLines: SourceLine[] } {
  let text = '';
  const sourceLines: SourceLine[] = [];
  lines.forEach((line, i) => {
    if (i > 0) {
      // Keep hyphenation visible but join words split across lines.
      text += /[A-Za-z]-$/.test(lines[i - 1]!.text) ? '' : ' ';
    }
    sourceLines.push({ bbox: lineBox(line), offset: text.length, text: line.text, charX: line.charX });
    text += line.text;
  });
  return { text, sourceLines };
}

export function analyzePage(page: PageData, state: AnalysisState): Block[] {
  const lines = buildLines(page.runs);
  if (lines.length === 0 && page.graphics.length === 0) return [];
  const layout = detectLayout(lines);
  for (const line of lines) line.column = columnOf(lineBox(line), layout);
  markCaptions(lines, layout);

  const visuals = lines.length > 0 ? detectVisuals(lines, page.graphics, page, layout) : [];
  const drafts = mergeEquationNumbers(groupBlocks(mergeFragments(lines, layout), layout, state));
  classify(drafts, page, layout);

  // Captions recognised during visual detection point at their visual.
  for (const draft of drafts) {
    if (draft.kind !== 'caption') continue;
    const index = visuals.findIndex((v) => v.captionLine && draft.lines.includes(v.captionLine));
    if (index >= 0) draft.captionOfVisual = index;
  }

  type Item = { bbox: BBox; column: Column; draft?: DraftBlock; visual?: Visual; visualIndex?: number };
  const items: Item[] = [
    ...drafts.map((draft) => ({ bbox: draft.bbox, column: draft.column, draft })),
    ...visuals.map((visual, visualIndex) => ({ bbox: visual.bbox, column: visual.column, visual, visualIndex })),
  ];
  const ordered = readingOrder(items);

  const visualIds = new Map<number, string>();
  ordered.forEach((item, i) => {
    if (item.visual) visualIds.set(item.visualIndex!, `p${page.index}-b${i}`);
  });

  return ordered.map((item, i): Block => {
    const id = `p${page.index}-b${i}`;
    const order = state.nextOrder++;
    if (item.visual) {
      return {
        id,
        kind: item.visual.kind,
        pageIndex: page.index,
        bbox: item.visual.bbox,
        order,
        sourceText: '',
        lines: [],
        fontSize: layout.bodySize,
        label: item.visual.label,
      };
    }
    const draft = item.draft!;
    const { text, sourceLines } = toSourceLines(draft.lines);
    if (draft.kind === 'reference') {
      const key = draft.refKey ?? String(state.references.length + 1);
      state.references.push({ key, nodeId: id, text });
    }
    return {
      id,
      kind: draft.kind,
      pageIndex: page.index,
      bbox: draft.bbox,
      order,
      sourceText: text,
      lines: sourceLines,
      fontSize: median(draft.lines.map((l) => l.size)),
      level: draft.level,
      label: draft.label,
      captionOf: draft.captionOfVisual !== undefined ? visualIds.get(draft.captionOfVisual) : undefined,
    };
  });
}
