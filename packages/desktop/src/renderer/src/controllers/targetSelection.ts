/**
 * Target-side text selection: turns a native DOM selection inside one
 * translated block into (nodeId, span). Selections crossing blocks are
 * clamped to the block where they started.
 *
 * Also drives live selection preview (`selectionchange`) so the original PDF
 * pane mirrors coverage in real time as the user drags across translated text.
 */

import { useEffect } from 'react';
import { segmentsText, type NodeId, type Span } from '@babelpaper/core';
import { useDocumentStore } from '../store/documentStore';
import { useUiStore } from '../store/uiStore';
import { TEXT_ROOT_SELECTOR, textOffset } from './textOffsets';

export interface TargetDomSelection {
  nodeId: NodeId;
  span: Span;
  text: string;
  anchor: { x: number; y: number } | null;
}

export function readTargetSelectionFromDom(): TargetDomSelection | null {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const anchorEl =
    selection.anchorNode?.nodeType === Node.TEXT_NODE
      ? selection.anchorNode.parentElement
      : (selection.anchorNode as Element | null);
  const focusEl =
    selection.focusNode?.nodeType === Node.TEXT_NODE
      ? selection.focusNode.parentElement
      : (selection.focusNode as Element | null);
  const root = anchorEl?.closest(TEXT_ROOT_SELECTOR);
  if (!root || !selection.anchorNode) return null;
  const nodeId = root.getAttribute('data-text-root');
  if (!nodeId) return null;
  const segments = useDocumentStore.getState().translations[nodeId]?.segments ?? [];
  const fullText = segmentsText(segments);
  const length = fullText.length;
  if (length === 0) return null;

  const a = textOffset(root, selection.anchorNode, selection.anchorOffset);
  let b: number;
  if (focusEl && root.contains(focusEl) && selection.focusNode) {
    b = textOffset(root, selection.focusNode, selection.focusOffset);
  } else if (selection.focusNode) {
    // Focus left the block: extend to the block edge in the drag direction.
    const forward = selection.anchorNode.compareDocumentPosition(selection.focusNode) & Node.DOCUMENT_POSITION_FOLLOWING;
    b = forward ? length : 0;
  } else {
    b = a;
  }
  const start = Math.max(0, Math.min(a, b));
  const end = Math.min(length, Math.max(a, b));
  if (end - start < 1) return null;

  let anchor: { x: number; y: number } | null = null;
  try {
    const rect = selection.getRangeAt(0).getBoundingClientRect();
    if (rect.width > 0 || rect.height > 0) {
      anchor = { x: rect.left + rect.width / 2, y: rect.top };
    }
  } catch {
    anchor = null;
  }

  return {
    nodeId,
    span: [start, end],
    text: fullText.slice(start, end),
    anchor,
  };
}

export function captureTargetSelection(event?: { clientX: number; clientY: number }): void {
  const domSel = readTargetSelectionFromDom();
  if (!domSel) return;
  const anchor = domSel.anchor ?? (event ? { x: event.clientX, y: event.clientY } : null);
  if (!anchor) return;
  useUiStore.getState().set({
    active: null,
    selectionPreview: null,
    selection: {
      side: 'target',
      nodeId: domSel.nodeId,
      span: domSel.span,
      text: domSel.text,
      anchor,
    },
  });
}

/**
 * Keeps left-pane synchronized coverage live while dragging in the target pane,
 * and ensures mouseup slightly outside the target pane still opens the toolbar.
 */
export function useTargetSelectionSync(): void {
  useEffect(() => {
    const onSelectionChange = () => {
      const ui = useUiStore.getState();
      const domSel = readTargetSelectionFromDom();
      if (domSel) {
        ui.setSelectionPreview({ side: 'target', nodeId: domSel.nodeId, span: domSel.span });
      } else if (ui.selectionPreview?.side === 'target') {
        ui.setSelectionPreview(null);
      }
    };

    const onMouseUp = (e: MouseEvent) => {
      const target = e.target as Element | null;
      if (target?.closest('.selection-toolbar')) return;
      const domSel = readTargetSelectionFromDom();
      if (!domSel) return;
      const cur = useUiStore.getState().selection;
      if (
        cur?.side === 'target' &&
        cur.nodeId === domSel.nodeId &&
        cur.span[0] === domSel.span[0] &&
        cur.span[1] === domSel.span[1]
      ) {
        return;
      }
      captureTargetSelection(e);
    };

    document.addEventListener('selectionchange', onSelectionChange);
    window.addEventListener('mouseup', onMouseUp);
    return () => {
      document.removeEventListener('selectionchange', onSelectionChange);
      window.removeEventListener('mouseup', onMouseUp);
    };
  }, []);
}
