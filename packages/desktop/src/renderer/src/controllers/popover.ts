/** Floating cards for citation and figure-reference hovers. */

import { create } from 'zustand';
import type { NodeId } from '@babelpaper/core';
import { scrollQuietIn } from './interaction';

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
let showTimer = 0;

export const usePopoverStore = create<PopoverState>((set) => ({
  content: null,
  rect: null,
  show(content, element) {
    window.clearTimeout(hideTimer);
    window.clearTimeout(showTimer);
    if (scrollQuietIn() > 0) return;
    showTimer = window.setTimeout(() => {
      if (!element.isConnected || scrollQuietIn() > 0) return;
      const r = element.getBoundingClientRect();
      set({ content, rect: { left: r.left, top: r.top, bottom: r.bottom, width: r.width } });
    }, 250);
  },
  hideSoon() {
    window.clearTimeout(showTimer);
    window.clearTimeout(hideTimer);
    hideTimer = window.setTimeout(() => set({ content: null, rect: null }), 180);
  },
  keep() {
    window.clearTimeout(hideTimer);
  },
  hide() {
    window.clearTimeout(showTimer);
    window.clearTimeout(hideTimer);
    set({ content: null, rect: null });
  },
}));
