import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  clampWindowBounds,
  extractPdfArg,
  loadWindowState,
  saveWindowState,
} from './windowState';

describe('windowState', () => {
  const primary = { x: 0, y: 0, width: 1920, height: 1040 };
  const secondary = { x: 1920, y: 0, width: 2560, height: 1400 };

  it('centers default bounds on primary display when no saved state exists', () => {
    const out = clampWindowBounds(null, [primary]);
    expect(out.width).toBe(DEFAULT_WINDOW_WIDTH);
    expect(out.height).toBe(DEFAULT_WINDOW_HEIGHT);
    expect(out.x).toBe(Math.round((1920 - DEFAULT_WINDOW_WIDTH) / 2));
    expect(out.y).toBe(Math.round((1040 - DEFAULT_WINDOW_HEIGHT) / 2));
    expect(out.maximized).toBe(false);
  });

  it('preserves saved bounds on a connected secondary monitor', () => {
    const out = clampWindowBounds({ x: 2100, y: 80, width: 1600, height: 1000, maximized: true }, [primary, secondary]);
    expect(out).toEqual({ x: 2100, y: 80, width: 1600, height: 1000, maximized: true });
  });

  it('re-centers onto primary display when saved secondary monitor was disconnected', () => {
    const out = clampWindowBounds({ x: 2400, y: 120, width: 1400, height: 860, maximized: false }, [primary]);
    expect(out.x).toBeGreaterThanOrEqual(0);
    expect(out.x! + out.width).toBeLessThanOrEqual(primary.width);
    expect(out.y).toBeGreaterThanOrEqual(0);
    expect(out.width).toBe(1400);
    expect(out.height).toBe(860);
  });

  it('enforces minimum width and height constraints', () => {
    const out = clampWindowBounds({ x: 100, y: 100, width: 320, height: 240 }, [primary]);
    expect(out.width).toBe(MIN_WINDOW_WIDTH);
    expect(out.height).toBe(MIN_WINDOW_HEIGHT);
  });

  it('extracts the first non-flag .pdf CLI argument cleanly', () => {
    expect(extractPdfArg(['BabelPaper.exe', '--data-dir=C:\\tmp', 'manual.pdf'], 'D:\\docs')).toBe(
      resolve('D:\\docs', 'manual.pdf'),
    );
    expect(extractPdfArg(['BabelPaper.exe', '"paper.PDF"'], 'D:\\docs')).toBe(resolve('D:\\docs', 'paper.PDF'));
    expect(extractPdfArg(['BabelPaper.exe', '--inspect', 'readme.md'])).toBeNull();
  });

  it('round-trips saved window state on disk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bp-winstate-'));
    try {
      const file = join(dir, 'window-state.json');
      expect(loadWindowState(file)).toBeNull();
      saveWindowState(file, { x: 120, y: 60, width: 1360, height: 880, maximized: true });
      expect(loadWindowState(file)).toEqual({ x: 120, y: 60, width: 1360, height: 880, maximized: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
