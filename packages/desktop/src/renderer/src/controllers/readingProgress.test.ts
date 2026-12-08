import { describe, expect, it } from 'vitest';
import { clearReadingProgress, loadReadingProgress, saveReadingProgress } from './readingProgress';

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

describe('readingProgress', () => {
  it('saves, restores, clamps, and clears per-document reading position', () => {
    const storage = createMemoryStorage();
    expect(loadReadingProgress('doc-1', storage)).toBeNull();

    saveReadingProgress(
      'doc-1',
      { pageIndex: 42, zoom: 1.5, fitWidth: false, layoutMode: 'faithful' },
      storage,
    );

    const restored = loadReadingProgress('doc-1', storage);
    expect(restored).toMatchObject({
      pageIndex: 42,
      zoom: 1.5,
      fitWidth: false,
      layoutMode: 'faithful',
    });

    // Clamp extreme values gracefully.
    saveReadingProgress(
      'doc-2',
      { pageIndex: -5, zoom: 9.9, fitWidth: true, layoutMode: 'reading' },
      storage,
    );
    expect(loadReadingProgress('doc-2', storage)).toMatchObject({
      pageIndex: 0,
      zoom: 3,
      fitWidth: true,
      layoutMode: 'reading',
    });

    clearReadingProgress('doc-1', storage);
    expect(loadReadingProgress('doc-1', storage)).toBeNull();
    expect(loadReadingProgress('doc-2', storage)?.pageIndex).toBe(0);
  });
});
