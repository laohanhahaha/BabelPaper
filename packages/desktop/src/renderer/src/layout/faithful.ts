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

import { isTranslatable, segmentsText, type BBox, type Block, type NodeId, type PageInfo } from '@babelpaper/core';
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
  if (translation?.state === 'committed') return { text: actual, provisional: false };
  const expected = Math.ceil(block.sourceText.length * CJK_RATIO);
  return { text: actual + '中'.repeat(Math.max(0, expected - actual.length)), provisional: true };
}

export function fitBlock(
  block: Block,
  text: string,
  measure: Measure,
): { fontSize: number; lineHeight: number; height: number } {
  const width = block.bbox[2] - block.bbox[0];
  const boxHeight = block.bbox[3] - block.bbox[1];
  const lineHeight = lineHeightFor(block);
  const base = block.fontSize;
  const style = styleFor(block);
  let last = { fontSize: base, lineHeight, height: boxHeight };
  for (let scale = 1; scale >= MIN_SCALE - 1e-6; scale -= SCALE_STEP) {
    const fontSize = base * scale;
    const height = measure(text, { width, fontSize, lineHeight, ...style });
    last = { fontSize, lineHeight, height: Math.max(height, boxHeight) };
    // Half a line of slack: the source box is measured glyph-to-glyph, CSS line boxes include leading.
    if (height <= boxHeight + 0.5 * fontSize * lineHeight) return { fontSize, lineHeight, height: boxHeight };
  }
  return last;
}

function overlapsHorizontally(a: BBox, b: BBox): boolean {
  return Math.min(a[2], b[2]) - Math.max(a[0], b[0]) > 2;
}

export function layoutFaithfulPage(
  page: PageInfo,
  blocks: readonly Block[],
  translations: Readonly<Record<NodeId, Translation>>,
  measure: Measure,
): PageLayout {
  const sized = blocks.map((block) => {
    const boxHeight = block.bbox[3] - block.bbox[1];
    if (!isTranslatable(block.kind)) {
      return { block, render: 'region' as const, fontSize: block.fontSize, lineHeight: 1.25, height: boxHeight, provisional: false };
    }
    const { text, provisional } = sizingText(block, translations[block.id]);
    const fit = fitBlock(block, text, measure);
    return { block, render: 'text' as const, ...fit, provisional };
  });

  // Push-down: a block moves by the largest (shift + overflow) of any block
  // above it that shares horizontal extent.
  const byTop = [...sized].sort((a, b) => a.block.bbox[1] - b.block.bbox[1]);
  const shift = new Map<NodeId, number>();
  for (const item of byTop) {
    let s = 0;
    for (const above of byTop) {
      if (above === item) break;
      if (above.block.bbox[3] > item.block.bbox[1] + 2) continue;
      if (!overlapsHorizontally(above.block.bbox, item.block.bbox)) continue;
      const overflow = above.height - (above.block.bbox[3] - above.block.bbox[1]);
      s = Math.max(s, (shift.get(above.block.id) ?? 0) + overflow);
    }
    shift.set(item.block.id, s);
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
