/**
 * Window bounds persistence and CLI `.pdf` argument extraction for Electron main.
 * Pure helpers (`clampWindowBounds`, `extractPdfArg`) are unit-tested without Electron.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export interface WindowBoundsState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized?: boolean;
}

export interface DisplayWorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const DEFAULT_WINDOW_WIDTH = 1480;
export const DEFAULT_WINDOW_HEIGHT = 920;
export const MIN_WINDOW_WIDTH = 960;
export const MIN_WINDOW_HEIGHT = 600;

export function clampWindowBounds(
  saved: Partial<WindowBoundsState> | null | undefined,
  displays: readonly DisplayWorkArea[],
): WindowBoundsState {
  const rawW = typeof saved?.width === 'number' && Number.isFinite(saved.width) ? Math.round(saved.width) : DEFAULT_WINDOW_WIDTH;
  const rawH = typeof saved?.height === 'number' && Number.isFinite(saved.height) ? Math.round(saved.height) : DEFAULT_WINDOW_HEIGHT;
  const width = Math.max(MIN_WINDOW_WIDTH, rawW);
  const height = Math.max(MIN_WINDOW_HEIGHT, rawH);
  const maximized = Boolean(saved?.maximized);

  if (displays.length === 0) {
    return { width, height, maximized };
  }

  const hasCoords =
    typeof saved?.x === 'number' &&
    Number.isFinite(saved.x) &&
    typeof saved?.y === 'number' &&
    Number.isFinite(saved.y);

  if (hasCoords) {
    const x = Math.round(saved.x!);
    const y = Math.round(saved.y!);
    // Require at least 120×60 px of the window header/body to remain visible on some connected display.
    const matched = displays.find((d) => {
      const overlapX = Math.min(x + width, d.x + d.width) - Math.max(x, d.x);
      const overlapY = Math.min(y + height, d.y + d.height) - Math.max(y, d.y);
      return overlapX >= 120 && overlapY >= 60 && y >= d.y - 40;
    });
    if (matched) {
      const clampedW = Math.min(width, Math.max(MIN_WINDOW_WIDTH, matched.width));
      const clampedH = Math.min(height, Math.max(MIN_WINDOW_HEIGHT, matched.height));
      const clampedX = Math.max(matched.x, Math.min(x, matched.x + matched.width - Math.min(clampedW, 200)));
      const clampedY = Math.max(matched.y, Math.min(y, matched.y + matched.height - Math.min(clampedH, 120)));
      return { x: clampedX, y: clampedY, width: clampedW, height: clampedH, maximized };
    }
  }

  const primary = displays[0]!;
  const fittedW = Math.min(width, Math.max(MIN_WINDOW_WIDTH, primary.width));
  const fittedH = Math.min(height, Math.max(MIN_WINDOW_HEIGHT, primary.height));
  return {
    x: primary.x + Math.max(0, Math.round((primary.width - fittedW) / 2)),
    y: primary.y + Math.max(0, Math.round((primary.height - fittedH) / 2)),
    width: fittedW,
    height: fittedH,
    maximized,
  };
}

export function loadWindowState(filePath: string): Partial<WindowBoundsState> | null {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<WindowBoundsState>;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function saveWindowState(filePath: string, state: WindowBoundsState): void {
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, JSON.stringify(state, null, 2), 'utf8');
  } catch {
    // Non-fatal: window bounds persistence must never block app quit.
  }
}

/** Extracts the first `.pdf` path argument from an Electron/OS argv list, ignoring flags. */
export function extractPdfArg(argv: readonly string[], cwd?: string): string | null {
  for (let i = 1; i < argv.length; i++) {
    const raw = argv[i]?.trim();
    if (!raw || raw.startsWith('-')) continue;
    const unquoted = raw.replace(/^"(.*)"$/, '$1');
    if (unquoted.toLowerCase().endsWith('.pdf')) {
      return cwd ? resolve(cwd, unquoted) : resolve(unquoted);
    }
  }
  return null;
}
