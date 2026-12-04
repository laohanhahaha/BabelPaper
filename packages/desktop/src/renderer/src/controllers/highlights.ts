/**
 * Paints annotations on translated text with the CSS Custom Highlight API,
 * so highlights never touch the text DOM and survive streaming updates.
 *
 * Each mounted text block registers its ranges under its node id; the
 * registry is flushed into `CSS.highlights` once per frame.
 */

import type { AnnotationColor, AnnotationKind, MappingPrecision } from '@babelpaper/core';

export interface HighlightRange {
  range: Range;
  kind: AnnotationKind;
  color: AnnotationColor;
  precision: MappingPrecision;
}

const registry = new Map<string, HighlightRange[]>();
const selectionRegistry = new Map<string, Range>();
let scheduled = 0;

export function highlightName(kind: AnnotationKind, color: AnnotationColor, precision: MappingPrecision): string {
  const style = kind === 'underline' ? 'ul' : 'hl';
  return `${style}-${color}${precision === 'exact' ? '' : '-approx'}`;
}

function flush(): void {
  scheduled = 0;
  const highlights = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights;
  const HighlightCtor = (window as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
  if (!highlights || !HighlightCtor) return;
  const groups = new Map<string, Range[]>();
  for (const ranges of registry.values()) {
    for (const r of ranges) {
      const name = highlightName(r.kind, r.color, r.precision);
      const list = groups.get(name) ?? [];
      list.push(r.range);
      groups.set(name, list);
    }
  }
  for (const key of [...highlights.keys()]) {
    if (/^(hl|ul)-/.test(key) && !groups.has(key)) highlights.delete(key);
  }
  for (const [name, ranges] of groups) highlights.set(name, new HighlightCtor(...ranges));

  const selRanges = [...selectionRegistry.values()];
  if (selRanges.length > 0) highlights.set('sel-sync', new HighlightCtor(...selRanges));
  else highlights.delete('sel-sync');
}

function schedule(): void {
  if (!scheduled) scheduled = requestAnimationFrame(flush);
}

export function setBlockHighlights(nodeId: string, ranges: HighlightRange[]): void {
  if (ranges.length === 0) {
    if (!registry.delete(nodeId)) return;
  } else {
    registry.set(nodeId, ranges);
  }
  schedule();
}

export function setSelectionHighlight(nodeId: string, range: Range | null): void {
  if (!range) {
    if (!selectionRegistry.delete(nodeId)) return;
  } else {
    selectionRegistry.set(nodeId, range);
  }
  schedule();
}

export function clearAllHighlights(): void {
  registry.clear();
  selectionRegistry.clear();
  schedule();
}
