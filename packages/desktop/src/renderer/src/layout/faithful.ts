/**
 * Faithful ("原版") layout: every block keeps its original position on a
 * page of the original size. Translated text is fitted into the source
 * box by shrinking the font down to MIN_SCALE; whatever still overflows
 * pushes the blocks below it (in overlapping columns) down, and the page
 * grows to make room.
 *
 * Pure apart from the injected `measure` function, so it is unit-tested
 * with a fake measurer.
 */

import { isTranslatable, segmentsText, type BBox, type Block, type NodeId, type PageInfo, type TargetLayoutPlan, type TargetLayoutRule } from '@babelpaper/core';
import type { Translation } from '../store/documentStore';
import type { TextStyle } from './textMeasure';

/** Lowest font scale used before letting a block overflow. */
export const MIN_SCALE = 0.85;
const SCALE_STEP = 0.05;
/** Chinese characters per English source character, used before a translation arrives. */
export const CJK_RATIO = 0.55;

export type BlockRender = 'text' | 'region';

export interface BlockLayout {
  id: NodeId;
  /** Position on the target page in points. */
  x: number;
  y: number;
  width: number;
  /** Original box height. */
  boxHeight: number;
  /** Height actually occupied (≥ boxHeight when overflowing). */
  height: number;
  /** How the block is drawn: translated text, or a crop of the original page. */
  render: BlockRender;
  fontSize: number;
  lineHeight: number;
  /** Font size frozen while streaming so text does not jump. */
  provisional: boolean;
}

export interface PageLayout {
  pageIndex: number;
  width: number;
  /** Height of the target page in points (≥ source page height). */
  height: number;
  blocks: BlockLayout[];
  byId: Map<NodeId, BlockLayout>;
}

export type Measure = (text: string, style: TextStyle) => number;

export function styleFor(block: Block): Pick<TextStyle, 'bold' | 'serif'> {
  return {
    bold: block.kind === 'title' || block.kind === 'heading',
    serif: !(block.kind === 'title' || block.kind === 'heading'),
  };
}

/** Line pitch of the source block relative to its font size, clamped to a readable CJK range. */
export function lineHeightFor(block: Block): number {
  const pitches: number[] = [];
  for (let i = 1; i < block.lines.length; i++) {
    const pitch = block.lines[i]!.bbox[1] - block.lines[i - 1]!.bbox[1];
    if (pitch > 0) pitches.push(pitch);
  }
  pitches.sort((a, b) => a - b);
  const pitch = pitches.length ? pitches[Math.floor(pitches.length / 2)]! : block.fontSize * 1.25;
  return Math.min(1.6, Math.max(1.2, pitch / block.fontSize));
}

/**
 * Text used for sizing. Until a block is committed the expected length is
 * padded in, so the font size chosen at the first segment survives the rest
 * of the stream.
 */
export function sizingText(block: Block, translation: Translation | undefined): { text: string; provisional: boolean } {
  const actual = translation ? segmentsText(translation.segments) : '';
  if (translation?.state === 'committed' || translation?.activeRevisionId) return { text: actual, provisional: false };
  const expected = Math.ceil(block.sourceText.length * CJK_RATIO);
  return { text: actual + '中'.repeat(Math.max(0, expected - actual.length)), provisional: true };
}

export function fitBlock(
  block: Block,
  text: string,
  measure: Measure,
  rule?: TargetLayoutRule,
): { fontSize: number; lineHeight: number; height: number } {
  const width = block.bbox[2] - block.bbox[0];
  const boxHeight = block.bbox[3] - block.bbox[1];
  const lineHeight = rule?.lineHeight ?? lineHeightFor(block);
  const base = block.fontSize;
  const style = styleFor(block);
  let last = { fontSize: base, lineHeight, height: boxHeight };
  const preferred = rule?.preferredFontScale ?? 1;
  const minimum = rule?.overflow === 'expand' ? preferred : (rule?.minFontScale ?? MIN_SCALE);
  for (let scale = preferred; scale >= minimum - 1e-6; scale = Math.max(minimum, scale - SCALE_STEP)) {
    const fontSize = base * scale;
    const height = measure(text, { width, fontSize, lineHeight, ...style });
    last = { fontSize, lineHeight, height: Math.max(height, boxHeight) };
    // Half a line of slack avoids unnecessary font shrinking from CSS leading,
    // while keeping the truthful measured height so blocks below do not overlap.
    if (height <= boxHeight + 0.5 * fontSize * lineHeight) return last;
    if (scale === minimum) break;
  }
  return last;
}

/** Fits are per block and segment-array identity; an unchanged neighbour is never remeasured. */
const fits = new WeakMap<Block, { segments: Translation['segments'] | undefined; committed: boolean; rule?: TargetLayoutRule; epoch: number; measure: Measure; fit: ReturnType<typeof fitBlock> }>();

export function clearBlockMeasurements(): void { measurementEpoch++; }
let measurementEpoch = 0;

function cachedFit(block: Block, translation: Translation | undefined, measure: Measure, rule?: TargetLayoutRule) {
  const committed = translation?.state === 'committed' || !!translation?.activeRevisionId;
  // Pending text has no final line breaks to measure. Estimate its reservation
  // without forcing browser layout while original pages are first mounted.
  const fitter = committed ? measure : estimateTextHeight;
  const hit = fits.get(block);
  // Provisional geometry is based on expected length and is frozen throughout streaming.
  if (hit && hit.committed === committed && (!committed || hit.segments === translation?.segments) &&
    hit.rule === rule && hit.epoch === measurementEpoch && hit.measure === fitter) {
    if (!committed) {
      const length = translation ? segmentsText(translation.segments).length : 0;
      const expected = Math.ceil(block.sourceText.length * CJK_RATIO);
      if (length > expected) {
        const chars = Math.max(1, Math.floor((block.bbox[2] - block.bbox[0]) / hit.fit.fontSize));
        return { ...hit.fit, height: Math.max(hit.fit.height, Math.ceil(length / chars) * hit.fit.fontSize * hit.fit.lineHeight) };
      }
    }
    return hit.fit;
  }
  const text = committed ? segmentsText(translation!.segments) : '中'.repeat(Math.ceil(block.sourceText.length * CJK_RATIO));
  const fit = fitBlock(block, text, fitter, rule);
  fits.set(block, { segments: translation?.segments, committed, rule, epoch: measurementEpoch, measure: fitter, fit });
  return fit;
}

/** Offscreen geometry estimate. Actual browser font measurement happens on mount. */
export const estimateTextHeight: Measure = (text, style) =>
  Math.ceil(text.length / Math.max(1, Math.floor(style.width / style.fontSize))) * style.fontSize * style.lineHeight;

function overlapsHorizontally(a: BBox, b: BBox): boolean {
  return Math.min(a[2], b[2]) - Math.max(a[0], b[0]) > 2;
}

export function layoutFaithfulPage(
  page: PageInfo,
  blocks: readonly Block[],
  translations: Readonly<Record<NodeId, Translation>>,
  measure: Measure,
  plan?: TargetLayoutPlan,
): PageLayout {
  const rules = new Map(plan?.rules.map((r) => [r.nodeId, r]));
  const sized = blocks.map((block) => {
    const boxHeight = block.bbox[3] - block.bbox[1];
    if (!isTranslatable(block.kind)) {
      return { block, render: 'region' as const, fontSize: block.fontSize, lineHeight: 1.25, height: boxHeight, provisional: false };
    }
    const provisional = translations[block.id]?.state !== 'committed' && !translations[block.id]?.activeRevisionId;
    const fit = cachedFit(block, translations[block.id], measure, rules.get(block.id));
    return { block, render: 'text' as const, ...fit, provisional };
  });

  // Push-down: a block moves by the largest (shift + overflow) of any block
  // above it that shares horizontal extent, and resolves any residual vertical
  // overlap from source coordinates so rendered blocks never collide.
  const byTop = [...sized].sort((a, b) => a.block.bbox[1] - b.block.bbox[1] || a.block.order - b.block.order);
  const shift = new Map<NodeId, number>();
  for (const item of byTop) {
    let s = 0;
    for (const above of byTop) {
      if (above === item) break;
      if (!overlapsHorizontally(above.block.bbox, item.block.bbox)) continue;
      const aboveShift = shift.get(above.block.id) ?? 0;
      const aboveBoxHeight = above.block.bbox[3] - above.block.bbox[1];
      if (above.block.bbox[3] <= item.block.bbox[1] + 2) {
        const overflow = above.height - aboveBoxHeight;
        s = Math.max(s, aboveShift + overflow);
      } else {
        const abovePlacedBottom = above.block.bbox[1] + aboveShift + above.height;
        s = Math.max(s, abovePlacedBottom + 2 - item.block.bbox[1]);
      }
    }
    shift.set(item.block.id, s);
    const ownRule = rules.get(item.block.id);
    // Extra gaps propagate through the same columns as overflow. A kept pair
    // gets its extra gap before the pair, never between its two members.
    const preceding = byTop.find((b) => rules.get(b.block.id)?.keepWithNext === item.block.id);
    if (!preceding) shift.set(item.block.id, s + (ownRule?.gapBefore ?? 0));
  }

  let extra = 0;
  const layouts: BlockLayout[] = sized.map((item) => {
    const s = shift.get(item.block.id) ?? 0;
    const boxHeight = item.block.bbox[3] - item.block.bbox[1];
    extra = Math.max(extra, s + item.height - boxHeight);
    return {
      id: item.block.id,
      x: item.block.bbox[0],
      y: item.block.bbox[1] + s,
      width: item.block.bbox[2] - item.block.bbox[0],
      boxHeight,
      height: item.height,
      render: item.render,
      fontSize: item.fontSize,
      lineHeight: item.lineHeight,
      provisional: item.provisional,
    };
  });

  return {
    pageIndex: page.index,
    width: page.width,
    height: page.height + extra,
    blocks: layouts,
    byId: new Map(layouts.map((l) => [l.id, l])),
  };
}

/** Layout for a page whose blocks are not known yet. */
export function emptyPageLayout(page: PageInfo): PageLayout {
  return { pageIndex: page.index, width: page.width, height: page.height, blocks: [], byId: new Map() };
}
