/**
 * Per-document reading position & view preference persistence (LRU capped).
 * Reopening a 1,000+ page manual or switching back from another document
 * restores the exact page, zoom, and layout mode automatically.
 */

import type { LayoutMode } from '../store/uiStore';

export interface SavedReadingProgress {
  pageIndex: number;
  zoom: number;
  fitWidth: boolean;
  layoutMode: LayoutMode;
  updatedAt: number;
}

const STORAGE_KEY = 'babelpaper:reading-progress:v1';
const MAX_ENTRIES = 200;

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

function readMap(storage: StorageLike | null): Record<string, SavedReadingProgress> {
  if (!storage) return {};
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, SavedReadingProgress>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeMap(storage: StorageLike | null, map: Record<string, SavedReadingProgress>): void {
  if (!storage) return;
  try {
    const entries = Object.entries(map);
    if (entries.length > MAX_ENTRIES) {
      entries.sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0));
      const trimmed: Record<string, SavedReadingProgress> = {};
      for (const [k, v] of entries.slice(0, MAX_ENTRIES)) trimmed[k] = v;
      storage.setItem(STORAGE_KEY, JSON.stringify(trimmed));
      return;
    }
    storage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Quota or private mode error — non-fatal.
  }
}

export function loadReadingProgress(
  docId: string | null | undefined,
  storage: StorageLike | null = defaultStorage(),
): SavedReadingProgress | null {
  if (!docId) return null;
  const entry = readMap(storage)[docId];
  if (!entry || typeof entry.pageIndex !== 'number' || !Number.isFinite(entry.pageIndex)) return null;
  const layoutMode: LayoutMode = entry.layoutMode === 'faithful' ? 'faithful' : 'reading';
  const zoom = typeof entry.zoom === 'number' && Number.isFinite(entry.zoom) ? Math.min(3, Math.max(0.4, entry.zoom)) : 1;
  return {
    pageIndex: Math.max(0, Math.trunc(entry.pageIndex)),
    zoom,
    fitWidth: typeof entry.fitWidth === 'boolean' ? entry.fitWidth : true,
    layoutMode,
    updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : 0,
  };
}

export function saveReadingProgress(
  docId: string | null | undefined,
  progress: Omit<SavedReadingProgress, 'updatedAt'>,
  storage: StorageLike | null = defaultStorage(),
): void {
  if (!docId) return;
  const map = readMap(storage);
  map[docId] = {
    pageIndex: Math.max(0, Math.trunc(progress.pageIndex)),
    zoom: Math.min(3, Math.max(0.4, Math.round(progress.zoom * 100) / 100)),
    fitWidth: Boolean(progress.fitWidth),
    layoutMode: progress.layoutMode === 'faithful' ? 'faithful' : 'reading',
    updatedAt: Date.now(),
  };
  writeMap(storage, map);
}

export function clearReadingProgress(
  docId: string | null | undefined,
  storage: StorageLike | null = defaultStorage(),
): void {
  if (!docId) return;
  const map = readMap(storage);
  if (!(docId in map)) return;
  delete map[docId];
  writeMap(storage, map);
}
