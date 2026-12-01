/**
 * Cross-pane navigation (outline, citations, figure references, annotation
 * list). The active view registers a handle; jumps are recorded so
 * Alt+← can return.
 */

import type { NodeId } from '@babelpaper/core';
import { prioritizeDocPage } from '../platform';
import { useDocumentStore } from '../store/documentStore';
import { useUiStore } from '../store/uiStore';

export interface ViewHandle {
  /** Scrolls both panes so the node is in view; returns false if it is unknown. */
  scrollToNode(nodeId: NodeId): boolean;
  /** Scrolls directly to a 0-based page index (works instantly even before that page is analyzed). */
  scrollToPage?(pageIndex: number): boolean;
  getPosition(): number;
  setPosition(position: number): void;
}

let handle: ViewHandle | null = null;
const history: number[] = [];
let pendingPageJump: number | null = null;

export function registerView(view: ViewHandle | null): void {
  handle = view;
  history.length = 0;
  if (view && pendingPageJump !== null) {
    const page = pendingPageJump;
    pendingPageJump = null;
    requestAnimationFrame(() => {
      if (handle?.scrollToPage) handle.scrollToPage(page);
    });
  }
}

export function goto(nodeId: NodeId): void {
  const ui = useUiStore.getState();
  if (ui.workspaceMode === 'agent') ui.set({ workspaceMode: 'split' });
  // Support native PDF outline entries (`native-p<pageIndex>-<idx>`) before a page is analyzed.
  const nativeMatch = /^native-p(\d+)-/.exec(nodeId);
  if (nativeMatch) {
    gotoPage(Number(nativeMatch[1]));
    return;
  }
  if (!handle) {
    const block = useDocumentStore.getState().blocks[nodeId];
    if (block) gotoPage(block.pageIndex);
    return;
  }
  const before = handle.getPosition();
  if (!handle.scrollToNode(nodeId)) {
    const block = useDocumentStore.getState().blocks[nodeId];
    if (block) gotoPage(block.pageIndex);
    return;
  }
  history.push(before);
  if (history.length > 50) history.shift();
  useUiStore.getState().flashNode(nodeId);
}

/** Smoothly jumps to any 0-based page index, prioritizing on-demand analysis for ultra-long manuals. */
export function gotoPage(pageIndex: number): void {
  const state = useDocumentStore.getState();
  const maxPage = Math.max(0, state.pages.length - 1);
  const clamped = Math.max(0, Math.min(maxPage, Math.trunc(pageIndex)));
  if (state.doc) void prioritizeDocPage(state.doc.docId, clamped);
  const ui = useUiStore.getState();
  ui.set({ currentPage: clamped, ...(ui.workspaceMode === 'agent' ? { workspaceMode: 'split' } : {}) });
  if (!handle?.scrollToPage) {
    pendingPageJump = clamped;
    return;
  }
  const before = handle.getPosition();
  if (handle.scrollToPage(clamped)) {
    history.push(before);
    if (history.length > 50) history.shift();
  } else {
    pendingPageJump = clamped;
  }
}

export function goBack(): boolean {
  const position = history.pop();
  if (position === undefined || !handle) return false;
  handle.setPosition(position);
  return true;
}

/** Reading position carried across a layout-mode switch. */
let pendingAnchor: NodeId | null = null;

export function rememberAnchor(nodeId: NodeId | null): void {
  pendingAnchor = nodeId;
}

/** Restores (once) the position remembered by the previous view. */
export function restoreAnchor(): void {
  const nodeId = pendingAnchor;
  pendingAnchor = null;
  if (nodeId && handle) handle.scrollToNode(nodeId);
}
