/**
 * Shared interaction for translated text: hover linking, citation/figure
 * popovers and navigation, click-to-inspect, and annotation painting.
 */

import { useLayoutEffect, type MouseEvent, type RefObject } from 'react';
import {
  annotationSpanOn,
  mapSpan,
  segmentAtTargetOffset,
  segmentsText,
  type Block,
  type NodeId,
  type Segment,
} from '@babelpaper/core';
import { useAnnotationStore } from '../../store/annotationStore';
import { useDocumentStore } from '../../store/documentStore';
import { useUiStore } from '../../store/uiStore';
import { setBlockHighlights, setSelectionHighlight, type HighlightRange } from '../../controllers/highlights';
import { goto } from '../../controllers/navigation';
import { usePopoverStore } from '../../controllers/popover';
import { offsetAtPoint, rangeForOffsets } from '../../controllers/textOffsets';

export function useTargetHighlights(nodeId: NodeId, segments: readonly Segment[], rootRef: RefObject<HTMLElement | null>): void {
  const annotations = useAnnotationStore((s) => s.annotations);
  const syncedSourceSelection = useUiStore((s) => {
    if (s.selectionPreview?.side === 'source' && s.selectionPreview.nodeId === nodeId) return s.selectionPreview;
    if (s.selection?.side === 'source' && s.selection.nodeId === nodeId) return s.selection;
    return null;
  });

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const totalLen = segmentsText(segments).length;
    const ranges: HighlightRange[] = [];
    for (const annotation of annotations) {
      if (annotation.nodeId !== nodeId) continue;
      const mapped = annotationSpanOn(annotation, 'target', segments);
      const effectiveSpan = mapped.span ?? (totalLen > 0 ? ([0, totalLen] as const) : null);
      const range = effectiveSpan ? rangeForOffsets(root, effectiveSpan[0], effectiveSpan[1]) : null;
      if (range) ranges.push({ range, kind: annotation.kind, color: annotation.color, precision: mapped.precision });
    }
    setBlockHighlights(nodeId, ranges);
  }, [annotations, nodeId, segments, rootRef]);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root || !syncedSourceSelection) {
      setSelectionHighlight(nodeId, null);
      return;
    }
    const totalLen = segmentsText(segments).length;
    if (totalLen === 0) {
      setSelectionHighlight(nodeId, null);
      return;
    }
    const mapped = mapSpan(syncedSourceSelection.span, 'source', segments);
    const effectiveSpan = mapped.span ?? ([0, totalLen] as const);
    const range = rangeForOffsets(root, effectiveSpan[0], effectiveSpan[1]);
    setSelectionHighlight(nodeId, range);
  }, [syncedSourceSelection, nodeId, segments, rootRef]);

  useLayoutEffect(
    () => () => {
      setBlockHighlights(nodeId, []);
      setSelectionHighlight(nodeId, null);
    },
    [nodeId],
  );
}

/** Opens the reference entry for a citation key. */
export function gotoCitation(keys: string[]): void {
  const { references } = useDocumentStore.getState();
  const entry = references.find((r) => r.key === keys[0]);
  if (entry) goto(entry.nodeId);
}

export function targetTextHandlers(block: Block, segments: readonly Segment[]) {
  const ui = useUiStore.getState;
  const popover = usePopoverStore.getState;

  return {
    onMouseOver(event: MouseEvent) {
      const el = event.target as HTMLElement;
      const seg = el.closest<HTMLElement>('.seg');
      ui().setHover({ nodeId: block.id, segment: seg ? Number(seg.dataset.seg) : null, side: 'target' });
      const cite = el.closest<HTMLElement>('.cite');
      const figref = el.closest<HTMLElement>('.figref');
      if (cite) popover().show({ kind: 'citation', keys: (cite.dataset.keys ?? '').split(',').filter(Boolean) }, cite);
      else if (figref) popover().show({ kind: 'figure', target: figref.dataset.target || null, display: figref.textContent ?? '' }, figref);
    },
    onMouseOut(event: MouseEvent) {
      const el = event.target as HTMLElement;
      if (el.closest('.cite, .figref')) popover().hideSoon();
    },
    onMouseLeave() {
      ui().setHover(null);
    },
    onClick(event: MouseEvent) {
      const el = event.target as HTMLElement;
      const cite = el.closest<HTMLElement>('.cite');
      if (cite) return gotoCitation((cite.dataset.keys ?? '').split(','));
      const figref = el.closest<HTMLElement>('.figref');
      if (figref?.dataset.target) return goto(figref.dataset.target);
      if (!window.getSelection()?.isCollapsed) return;
      const hit = offsetAtPoint(event.clientX, event.clientY);
      if (!hit) return;
      inspectAt(block.id, 'target', hit.offset, segments);
    },
  };
}

/**
 * Click on text without selecting: open the annotation under the caret, or
 * show translation details for the sentence.
 */
export function inspectAt(nodeId: NodeId, side: 'source' | 'target', offset: number, segments: readonly Segment[]): void {
  const { annotations, setEditing } = useAnnotationStore.getState();
  const hit = annotations.find((a) => {
    if (a.nodeId !== nodeId) return false;
    const mapped = annotationSpanOn(a, side, segments);
    return mapped.span && offset >= mapped.span[0] && offset < mapped.span[1];
  });
  const ui = useUiStore.getState();
  if (hit) {
    setEditing(hit.id);
    ui.set({ rightOpen: true, rightTab: 'annotations' });
    return;
  }
  const index =
    side === 'target'
      ? segmentAtTargetOffset(segments, offset)
      : segments.findIndex((s) => s.sourceRange && offset >= s.sourceRange[0] && offset < s.sourceRange[1]);
  if (index < 0) return;
  ui.set({ active: { nodeId, segment: segments[index]!.index }, rightOpen: true, rightTab: 'details' });
}
