/** Floating cards for citation and figure-reference hovers. */

import { create } from 'zustand';
import type { NodeId } from '@babelpaper/core';

export type PopoverContent =
  | { kind: 'citation'; keys: string[] }
  | { kind: 'figure'; target: NodeId | null; display: string };

export interface PopoverState {
  content: PopoverContent | null;
  /** Viewport rect of the hovered element. */
  rect: { left: number; top: number; bottom: number; width: number } | null;
  show(content: PopoverContent, element: Element): void;
  hideSoon(): void;
  keep(): void;
  hide(): void;
}

let hideTimer = 0;

export const usePopoverStore = create<PopoverState>((set) => ({
  content: null,
  rect: null,
  show(content, element) {
    window.clearTimeout(hideTimer);
    const r = element.getBoundingClientRect();
    set({ content, rect: { left: r.left, top: r.top, bottom: r.bottom, width: r.width } });
  },
  hideSoon() {
    window.clearTimeout(hideTimer);
    hideTimer = window.setTimeout(() => set({ content: null, rect: null }), 180);
  },
  keep() {
    window.clearTimeout(hideTimer);
  },
  hide() {
    window.clearTimeout(hideTimer);
    set({ content: null, rect: null });
  },
}));
