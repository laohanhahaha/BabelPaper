/**
 * Anchor-based scroll synchronisation for the faithful layout.
 *
 * Each page gets a monotone piecewise-linear map from source y to target y
 * built from block edges. A scroll position is converted to (page, y),
 * mapped, and converted back on the other pane. Gaps between pages map
 * proportionally.
 */

import type { Block } from '@babelpaper/core';
import type { PageLayout } from './faithful';

export type Keypoints = Array<readonly [number, number]>;

export const PAGE_GAP = 16;
export const PANE_PADDING = 24;

const keypointCache = new WeakMap<PageLayout, { blocks: readonly Block[]; sourceHeight: number; points: Keypoints }>();

/** Monotone source→target keypoints for one page. */
export function pageKeypoints(
  sourceHeight: number,
  blocks: readonly Block[],
  layout: PageLayout,
): Keypoints {
  const cached = keypointCache.get(layout);
  if (cached?.blocks === blocks && cached.sourceHeight === sourceHeight) return cached.points;
  const raw: Array<[number, number]> = [[0, 0]];
  for (const block of blocks) {
    const placed = layout.byId.get(block.id);
    if (!placed) continue;
    raw.push([block.bbox[1], placed.y]);
    raw.push([block.bbox[3], placed.y + placed.height]);
  }
  raw.push([sourceHeight, layout.height]);
  raw.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  // Enforce monotonicity: a target y never goes back up as source y grows.
  const points: Array<[number, number]> = [];
  let maxTarget = 0;
  for (const [s, t] of raw) {
    maxTarget = Math.max(maxTarget, t);
    const last = points[points.length - 1];
    if (last && Math.abs(last[0] - s) < 1e-6) last[1] = Math.max(last[1], maxTarget);
    else points.push([s, maxTarget]);
  }
  keypointCache.set(layout, { blocks, sourceHeight, points });
  return points;
}

/** Evaluates a monotone piecewise-linear map; `inverse` maps target→source. */
export function mapY(points: Keypoints, y: number, inverse = false): number {
  const from = inverse ? 1 : 0;
  const to = inverse ? 0 : 1;
  if (points.length === 0) return y;
  if (y <= points[0]![from]) return points[0]![to];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!;
    const b = points[i]!;
    if (y <= b[from]) {
      const span = b[from] - a[from];
      const t = span > 1e-6 ? (y - a[from]) / span : 0;
      return a[to] + t * (b[to] - a[to]);
    }
  }
  return points[points.length - 1]![to];
}

/** Top offset (CSS px) of each page in a pane, plus the total content height. */
export function pageOffsets(heights: readonly number[], zoom: number): { offsets: number[]; total: number } {
  const offsets: number[] = [];
  let y = PANE_PADDING;
  for (const h of heights) {
    offsets.push(y);
    y += h * zoom + PAGE_GAP;
  }
  return { offsets, total: y - PAGE_GAP + PANE_PADDING };
}

/** Converts a pane y (CSS px) into a page index and a y in page points. */
export function locate(
  y: number,
  offsets: readonly number[],
  heights: readonly number[],
  zoom: number,
): { page: number; y: number } {
  let low = 0;
  let high = offsets.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (offsets[mid]! <= y) low = mid + 1;
    else high = mid;
  }
  const page = Math.max(0, low - 1);
  return { page, y: (y - (offsets[page] ?? 0)) / zoom };
}

export interface PaneGeometry {
  offsets: number[];
  heights: number[];
}

/**
 * Maps a scroll anchor from one pane to the other.
 * `keypoints[i]` maps source page i to target page i.
 */
export function mapAnchor(
  anchorY: number,
  from: PaneGeometry,
  to: PaneGeometry,
  keypoints: readonly Keypoints[],
  zoom: number,
  direction: 'sourceToTarget' | 'targetToSource',
): number {
  const { page, y } = locate(anchorY, from.offsets, from.heights, zoom);
  const fromH = from.heights[page] ?? 0;
  const toH = to.heights[page] ?? 0;
  let mapped: number;
  if (y > fromH) {
    // Inside the inter-page gap: keep the same distance below the page.
    mapped = toH + (y - fromH);
  } else {
    const points = keypoints[page];
    mapped = points ? mapY(points, y, direction === 'targetToSource') : (y / Math.max(fromH, 1)) * toH;
  }
  return (to.offsets[page] ?? 0) + mapped * zoom;
}
