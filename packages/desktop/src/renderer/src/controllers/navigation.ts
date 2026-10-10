/**
 * Cross-pane navigation (outline, citations, figure references, annotation
 * list). The active view registers a handle; jumps are recorded so
 * Alt+← can return.
 */

import type { NodeId } from '@babelpaper/core';
import { useUiStore } from '../store/uiStore';

export interface ViewHandle {
  /** Scrolls both panes so the node is in view; returns false if it is unknown. */
  scrollToNode(nodeId: NodeId): boolean;
  getPosition(): number;
  setPosition(position: number): void;
}

let handle: ViewHandle | null = null;
const history: number[] = [];

export function registerView(view: ViewHandle | null): void {
  handle = view;
  history.length = 0;
}

export function goto(nodeId: NodeId): void {
  if (!handle) return;
  const before = handle.getPosition();
  if (!handle.scrollToNode(nodeId)) return;
  history.push(before);
  if (history.length > 50) history.shift();
  useUiStore.getState().flashNode(nodeId);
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
