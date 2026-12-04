/** View state that is not part of the document: zoom, modes, hover, selection, panels. */

import { create } from 'zustand';
import type { NodeId, Side, Span } from '@babelpaper/core';

export type LayoutMode = 'faithful' | 'reading';
export type ViewMode = 'split' | 'target' | 'source';
export type WorkspaceMode = 'reader' | 'split' | 'agent';
export type LeftTab = 'workspace' | 'outline' | 'pages';
export type RightTab = 'overview' | 'annotations' | 'details' | 'references' | 'glossary';
export type SettingsTab = 'appearance' | 'models' | 'search' | 'memory' | 'translation' | 'library' | 'shortcuts';

export const ZOOM_STEPS = [0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];

function clampZoom(zoom: number): number {
  return Math.min(3, Math.max(0.4, Math.round(zoom * 100) / 100));
}

export interface HoverTarget {
  nodeId: NodeId;
  /** Translation segment under the pointer, when known. */
  segment: number | null;
  side: Side;
}

/** A text selection, always within a single block. */
export interface TextSelection {
  side: Side;
  nodeId: NodeId;
  span: Span;
  text: string;
  /** Viewport position for the floating toolbar. */
  anchor: { x: number; y: number };
}

/** Lightweight live selection span updated while dragging so the opposite pane mirrors coverage in real time. */
export interface SelectionPreview {
  side: Side;
  nodeId: NodeId;
  span: Span;
}

/** The segment shown in the details panel. */
export interface ActiveSegment {
  nodeId: NodeId;
  segment: number;
}

export interface UiState {
  zoom: number;
  /** Zoom follows the pane width until the user zooms explicitly. */
  fitWidth: boolean;
  layoutMode: LayoutMode;
  viewMode: ViewMode;
  workspaceMode: WorkspaceMode;
  /** Whether the floating Liquid Crystal Agent capsule is morphed open into a sheet (in reader mode). */
  agentSheetOpen: boolean;
  splitRatio: number;
  syncScroll: boolean;
  leftOpen: boolean;
  leftTab: LeftTab;
  rightOpen: boolean;
  rightTab: RightTab;
  settingsOpen: boolean;
  settingsTab: SettingsTab;
  searchOpen: boolean;
  hover: HoverTarget | null;
  selection: TextSelection | null;
  selectionPreview: SelectionPreview | null;
  active: ActiveSegment | null;
  /** Node to flash after navigation; the nonce restarts the animation. */
  flash: { nodeId: NodeId; nonce: number } | null;
  /** Index of the page at the top of the source pane, for the status bar. */
  currentPage: number;

  setZoom(zoom: number): void;
  zoomBy(direction: 1 | -1): void;
  /** Applies a zoom computed from the pane width, if fit-to-width is on. */
  applyFitZoom(zoom: number): void;
  set(partial: Partial<UiState>): void;
  setHover(hover: HoverTarget | null): void;
  setSelectionPreview(preview: SelectionPreview | null): void;
  flashNode(nodeId: NodeId): void;
}

export const useUiStore = create<UiState>((set, get) => ({
  zoom: 1,
  fitWidth: true,
  layoutMode: 'reading',
  viewMode: 'split',
  workspaceMode: 'reader',
  agentSheetOpen: false,
  splitRatio: 0.58,
  syncScroll: true,
  leftOpen: false,
  leftTab: 'workspace',
  rightOpen: false,
  rightTab: 'overview',
  settingsOpen: false,
  settingsTab: 'appearance',
  searchOpen: false,
  hover: null,
  selection: null,
  selectionPreview: null,
  active: null,
  flash: null,
  currentPage: 0,

  setZoom(zoom) {
    set({ zoom: clampZoom(zoom), fitWidth: false });
  },

  zoomBy(direction) {
    const { zoom } = get();
    const next =
      direction > 0 ? ZOOM_STEPS.find((z) => z > zoom + 0.001) : [...ZOOM_STEPS].reverse().find((z) => z < zoom - 0.001);
    if (next) set({ zoom: next, fitWidth: false });
  },

  applyFitZoom(zoom) {
    if (!get().fitWidth) return;
    const next = clampZoom(zoom);
    if (Math.abs(next - get().zoom) > 0.005) set({ zoom: next });
  },

  set(partial) {
    set(partial);
  },

  setHover(hover) {
    const prev = get().hover;
    if (prev?.nodeId === hover?.nodeId && prev?.segment === hover?.segment && prev?.side === hover?.side) return;
    set({ hover });
  },

  setSelectionPreview(preview) {
    const prev = get().selectionPreview;
    if (
      prev?.side === preview?.side &&
      prev?.nodeId === preview?.nodeId &&
      prev?.span[0] === preview?.span[0] &&
      prev?.span[1] === preview?.span[1]
    ) {
      return;
    }
    set({ selectionPreview: preview });
  },

  flashNode(nodeId) {
    set({ flash: { nodeId, nonce: Date.now() } });
  },
}));
