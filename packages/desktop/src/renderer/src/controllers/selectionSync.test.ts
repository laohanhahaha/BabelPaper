import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearAllHighlights, setBlockHighlights, setSelectionHighlight } from './highlights';
import { useUiStore } from '../store/uiStore';

describe('selection toolbar & bidirectional highlight sync regressions', () => {
  it('prevents .liquid-glass from overriding .selection-toolbar fixed positioning', () => {
    const themeDir = resolve(__dirname, '../theme');
    const agentCss = readFileSync(resolve(themeDir, 'agent.css'), 'utf8');
    const appCss = readFileSync(resolve(themeDir, 'app.css'), 'utf8');

    const liquidGlassRule = /\.liquid-glass\s*\{([^}]*)\}/.exec(agentCss)?.[1] ?? '';
    expect(liquidGlassRule).not.toMatch(/\bposition\s*:/);

    const toolbarRule = /\.selection-toolbar\s*\{([^}]*)\}/.exec(appCss)?.[1] ?? '';
    expect(toolbarRule).toMatch(/\bposition\s*:\s*fixed\b/);
    expect(appCss).toMatch(/::highlight\(sel-sync\)/);
  });

  describe('CSS Custom Highlight sel-sync registry', () => {
    let highlightMap: Map<string, { ranges: Range[] }>;
    let rafQueue: FrameRequestCallback[];
    const flushRaf = () => {
      const pending = rafQueue.splice(0, rafQueue.length);
      for (const cb of pending) cb(0);
    };

    beforeEach(() => {
      highlightMap = new Map();
      rafQueue = [];
      vi.stubGlobal('CSS', { highlights: highlightMap });
      vi.stubGlobal('window', {
        Highlight: class FakeHighlight {
          ranges: Range[];
          constructor(...ranges: Range[]) {
            this.ranges = ranges;
          }
        },
      });
      vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
        rafQueue.push(cb);
        return rafQueue.length;
      });
      clearAllHighlights();
      flushRaf();
    });

    afterEach(() => {
      clearAllHighlights();
      flushRaf();
      vi.unstubAllGlobals();
    });

    it('registers and clears sel-sync independently from saved annotation highlights', () => {
      const annoRange = { id: 'anno' } as unknown as Range;
      const selRange = { id: 'sel' } as unknown as Range;

      setBlockHighlights('b1', [{ range: annoRange, kind: 'highlight', color: 'yellow', precision: 'exact' }]);
      setSelectionHighlight('b1', selRange);
      flushRaf();

      expect(highlightMap.get('hl-yellow')?.ranges).toEqual([annoRange]);
      expect(highlightMap.get('sel-sync')?.ranges).toEqual([selRange]);

      setSelectionHighlight('b1', null);
      flushRaf();
      expect(highlightMap.has('sel-sync')).toBe(false);
      expect(highlightMap.get('hl-yellow')?.ranges).toEqual([annoRange]);

      clearAllHighlights();
      flushRaf();
      expect(highlightMap.has('hl-yellow')).toBe(false);
      expect(highlightMap.has('sel-sync')).toBe(false);
    });
  });

  it('deduplicates identical selectionPreview updates in uiStore', () => {
    useUiStore.getState().set({ selectionPreview: null });
    let notifications = 0;
    const unsub = useUiStore.subscribe(() => {
      notifications += 1;
    });
    try {
      useUiStore.getState().setSelectionPreview({ side: 'source', nodeId: 'b1', span: [4, 20] });
      useUiStore.getState().setSelectionPreview({ side: 'source', nodeId: 'b1', span: [4, 20] });
      expect(notifications).toBe(1);
      useUiStore.getState().setSelectionPreview({ side: 'source', nodeId: 'b1', span: [4, 25] });
      expect(notifications).toBe(2);
      useUiStore.getState().setSelectionPreview(null);
      useUiStore.getState().setSelectionPreview(null);
      expect(notifications).toBe(3);
    } finally {
      unsub();
      useUiStore.getState().set({ selectionPreview: null });
    }
  });
});
