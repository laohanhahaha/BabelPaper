/**
 * Interaction layer over original-page pixels. Selection, hover and
 * annotations are computed from the AST's per-character geometry, so the
 * offsets are the same ones the engine and the target pane use.
 */

import { memo, useCallback, useRef, useState, type MouseEvent, type ReactElement } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  annotationSpanOn,
  mapSpan,
  type BBox,
  type Block,
  type Segment,
  type Span,
} from '@babelpaper/core';
import { useAnnotationStore } from '../store/annotationStore';
import { useDocumentStore } from '../store/documentStore';
import { useUiStore } from '../store/uiStore';
import { blockAt, segmentAtSourceOffset, sourceOffsetAt, sourceSpanRects } from '../controllers/sourceGeometry';
import { gotoCitation, inspectAt } from './blocks/targetText';

const EMPTY_SEGMENTS: Segment[] = [];
const CITATION_RE = /\[(\d+(?:\s*[-–,]\s*\d+)*)\]/g;

function citationAt(text: string, offset: number): string[] | null {
  for (const m of text.matchAll(CITATION_RE)) {
    if (offset >= m.index! && offset < m.index! + m[0].length) return m[1]!.split(/\s*[,–-]\s*/);
  }
  return null;
}

interface Props {
  blocks: readonly Block[];
  /** Page-point origin of this overlay (page top-left, or a block's corner in reading mode). */
  origin: readonly [number, number];
  width: number;
  height: number;
  zoom: number;
}

interface Drag {
  block: Block;
  start: number;
  end: number;
}

export const SourceOverlay = memo(function SourceOverlay({ blocks, origin, width, height, zoom }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const [cursor, setCursor] = useState<'text' | 'pointer' | 'default'>('default');
  const hover = useUiStore((s) => (s.hover && blocks.some((b) => b.id === s.hover!.nodeId) ? s.hover : null));
  const active = useUiStore((s) => (s.active && blocks.some((b) => b.id === s.active!.nodeId) ? s.active : null));
  const selection = useUiStore((s) =>
    s.selection && blocks.some((b) => b.id === s.selection!.nodeId) ? s.selection : null,
  );
  const selectionPreview = useUiStore((s) =>
    s.selectionPreview?.side === 'target' && blocks.some((b) => b.id === s.selectionPreview!.nodeId)
      ? s.selectionPreview
      : null,
  );
  const annotations = useAnnotationStore((s) => s.annotations);
  // Only mapped highlights need translation updates. Background sentences
  // otherwise rerendered every mounted source overlay in the document.
  const mappedIds = new Set([
    hover?.nodeId,
    active?.nodeId,
    selection?.side === 'target' ? selection.nodeId : undefined,
    selectionPreview?.nodeId,
    ...annotations.filter((a) => a.side === 'target' && blocks.some((b) => b.id === a.nodeId)).map((a) => a.nodeId),
  ]);
  useDocumentStore(useShallow((s) => Object.fromEntries(
    [...mappedIds].filter((id): id is string => !!id).map((id) => [id, s.translations[id]]))));

  const toPage = useCallback(
    (event: MouseEvent): [number, number] => {
      const rect = ref.current!.getBoundingClientRect();
      return [(event.clientX - rect.left) / zoom + origin[0], (event.clientY - rect.top) / zoom + origin[1]];
    },
    [zoom, origin],
  );

  const segmentsOf = (block: Block) => useDocumentStore.getState().translations[block.id]?.segments ?? EMPTY_SEGMENTS;

  const onMouseMove = (event: MouseEvent) => {
    if (dragRef.current) return; // handled by the window listener while dragging
    const [x, y] = toPage(event);
    const block = blockAt(blocks, x, y);
    if (!block) {
      useUiStore.getState().setHover(null);
      setCursor('default');
      return;
    }
    const offset = sourceOffsetAt(block, x, y);
    const segment = offset === null ? -1 : segmentAtSourceOffset(segmentsOf(block), offset);
    useUiStore.getState().setHover({
      nodeId: block.id,
      segment: segment >= 0 ? segmentsOf(block)[segment]!.index : null,
      side: 'source',
    });
    setCursor(offset === null ? 'default' : citationAt(block.sourceText, offset) ? 'pointer' : 'text');
  };

  const onMouseDown = (event: MouseEvent) => {
    if (event.button !== 0) return;
    const [x, y] = toPage(event);
    const block = blockAt(blocks, x, y);
    const offset = block ? sourceOffsetAt(block, x, y) : null;
    useUiStore.getState().set({ selection: null, selectionPreview: null });
    window.getSelection()?.removeAllRanges();
    if (!block || offset === null) return;
    event.preventDefault();
    const start: Drag = { block, start: offset, end: offset };
    dragRef.current = start;
    setDrag(start);

    // Track on the window so the drag continues outside the block and page.
    const onMove = (e: globalThis.MouseEvent) => {
      const current = dragRef.current;
      if (!current || !ref.current) return;
      const rect = ref.current.getBoundingClientRect();
      const px = (e.clientX - rect.left) / zoom + origin[0];
      const py = (e.clientY - rect.top) / zoom + origin[1];
      const end = sourceOffsetAt(current.block, px, py);
      if (end !== null && end !== current.end) {
        dragRef.current = { ...current, end };
        setDrag(dragRef.current);
        const s0 = Math.min(current.start, end);
        const s1 = Math.max(current.start, end);
        useUiStore.getState().setSelectionPreview(
          s1 - s0 >= 1 ? { side: 'source', nodeId: current.block.id, span: [s0, s1] } : null,
        );
      }
    };
    const onUp = (e: globalThis.MouseEvent) => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      onMove(e);
      const current = dragRef.current;
      dragRef.current = null;
      setDrag(null);
      useUiStore.getState().setSelectionPreview(null);
      if (current) finishDrag(current, e);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const finishDrag = (current: Drag, event: { clientX: number; clientY: number }) => {
    const { block } = current;
    const start = Math.min(current.start, current.end);
    const end = Math.max(current.start, current.end);
    if (end - start < 1) {
      const keys = citationAt(block.sourceText, start);
      if (keys) return gotoCitation(keys);
      inspectAt(block.id, 'source', start, segmentsOf(block));
      return;
    }
    let anchor = { x: event.clientX, y: event.clientY };
    const overlayRect = ref.current?.getBoundingClientRect();
    const spanRects = sourceSpanRects(block, [start, end]);
    if (overlayRect && spanRects.length > 0) {
      const topRect = spanRects[0]!;
      const minX = Math.min(...spanRects.map((r) => r[0]));
      const maxX = Math.max(...spanRects.map((r) => r[2]));
      anchor = {
        x: overlayRect.left + (((minX + maxX) / 2) - origin[0]) * zoom,
        y: overlayRect.top + (topRect[1] - origin[1]) * zoom,
      };
    }
    useUiStore.getState().set({
      active: null,
      selectionPreview: null,
      selection: {
        side: 'source',
        nodeId: block.id,
        span: [start, end],
        text: block.sourceText.slice(start, end),
        anchor,
      },
    });
  };

  const rect = (b: BBox, key: string, className: string) => (
    <rect
      key={key}
      className={className}
      x={(b[0] - origin[0]) * zoom}
      y={(b[1] - origin[1]) * zoom}
      width={Math.max(0, (b[2] - b[0]) * zoom)}
      height={Math.max(0, (b[3] - b[1]) * zoom)}
    />
  );

  const shapes: ReactElement[] = [];
  for (const annotation of annotations) {
    const block = blocks.find((b) => b.id === annotation.nodeId);
    if (!block) continue;
    const mapped = annotationSpanOn(annotation, 'source', segmentsOf(block));
    const approx = mapped.precision !== 'exact' ? ' approx' : '';
    sourceSpanRects(block, mapped.span).forEach((r, i) => {
      if (annotation.kind === 'underline') {
        shapes.push(rect([r[0], r[3] - 0.9, r[2], r[3] + 0.3], `${annotation.id}-${i}`, `src-ul c-${annotation.color}${approx}`));
      } else {
        shapes.push(rect(r, `${annotation.id}-${i}`, `src-hl c-${annotation.color}${approx}`));
      }
    });
  }

  const hoveredBlock = hover ? blocks.find((b) => b.id === hover.nodeId) : undefined;
  if (hoveredBlock) {
    shapes.push(rect(hoveredBlock.bbox, 'hover-block', 'src-hover-block'));
    const segment = hover!.segment !== null ? segmentsOf(hoveredBlock).find((s) => s.index === hover!.segment) : undefined;
    if (segment?.sourceRange) {
      sourceSpanRects(hoveredBlock, segment.sourceRange).forEach((r, i) => shapes.push(rect(r, `hover-seg-${i}`, 'src-hover-seg')));
    }
  }
  const activeBlock = active ? blocks.find((b) => b.id === active.nodeId) : undefined;
  const activeSegment = activeBlock ? segmentsOf(activeBlock).find((s) => s.index === active!.segment) : undefined;
  if (activeBlock && activeSegment?.sourceRange) {
    sourceSpanRects(activeBlock, activeSegment.sourceRange).forEach((r, i) => shapes.push(rect(r, `active-${i}`, 'src-active-seg')));
  }

  let selectionSpan: { block: Block; span: Span | null; synced: boolean } | null = null;
  if (drag && drag.start !== drag.end) {
    selectionSpan = {
      block: drag.block,
      span: [Math.min(drag.start, drag.end), Math.max(drag.start, drag.end)],
      synced: false,
    };
  } else if (selection?.side === 'source') {
    const block = blocks.find((b) => b.id === selection.nodeId);
    if (block) selectionSpan = { block, span: selection.span, synced: false };
  } else {
    const counterpart = selectionPreview ?? (selection?.side === 'target' ? selection : null);
    if (counterpart) {
      const block = blocks.find((b) => b.id === counterpart.nodeId);
      if (block) {
        const mapped = mapSpan(counterpart.span, 'target', segmentsOf(block));
        selectionSpan = { block, span: mapped.span, synced: true };
      }
    }
  }
  if (selectionSpan) {
    const cls = selectionSpan.synced ? 'src-selection synced' : 'src-selection';
    sourceSpanRects(selectionSpan.block, selectionSpan.span).forEach((r, i) => shapes.push(rect(r, `sel-${i}`, cls)));
  }

  return (
    <div
      ref={ref}
      className="source-overlay"
      style={{ width: width * zoom, height: height * zoom, cursor }}
      onMouseMove={onMouseMove}
      onMouseDown={onMouseDown}
      onMouseLeave={() => {
        if (!dragRef.current) useUiStore.getState().setHover(null);
      }}
    >
      <svg width={width * zoom} height={height * zoom}>
        {shapes}
      </svg>
    </div>
  );
});
