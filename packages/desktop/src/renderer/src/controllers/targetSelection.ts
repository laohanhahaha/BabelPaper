/**
 * Target-side text selection: turns a native DOM selection inside one
 * translated block into (nodeId, span). Selections crossing blocks are
 * clamped to the block where they started.
 */

import { segmentsText } from '@babelpaper/core';
import { useDocumentStore } from '../store/documentStore';
import { useUiStore } from '../store/uiStore';
import { TEXT_ROOT_SELECTOR, textOffset } from './textOffsets';

export function captureTargetSelection(event: { clientX: number; clientY: number }): void {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return;
  const anchorEl = selection.anchorNode?.nodeType === Node.TEXT_NODE ? selection.anchorNode.parentElement : (selection.anchorNode as Element | null);
  const focusEl = selection.focusNode?.nodeType === Node.TEXT_NODE ? selection.focusNode.parentElement : (selection.focusNode as Element | null);
  const root = anchorEl?.closest(TEXT_ROOT_SELECTOR);
  if (!root || !selection.anchorNode) return;
  const nodeId = root.getAttribute('data-text-root')!;
  const segments = useDocumentStore.getState().translations[nodeId]?.segments ?? [];
  const length = segmentsText(segments).length;

  const a = textOffset(root, selection.anchorNode, selection.anchorOffset);
  let b: number;
  if (focusEl && root.contains(focusEl) && selection.focusNode) {
    b = textOffset(root, selection.focusNode, selection.focusOffset);
  } else {
    // Focus left the block: extend to the block edge in the drag direction.
    const forward = selection.anchorNode.compareDocumentPosition(selection.focusNode!) & Node.DOCUMENT_POSITION_FOLLOWING;
    b = forward ? length : 0;
  }
  const start = Math.max(0, Math.min(a, b));
  const end = Math.min(length, Math.max(a, b));
  if (end - start < 1) return;
  useUiStore.getState().set({
    selection: {
      side: 'target',
      nodeId,
      span: [start, end],
      text: segmentsText(segments).slice(start, end),
      anchor: { x: event.clientX, y: event.clientY },
    },
  });
}
