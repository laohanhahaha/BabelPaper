/**
 * Viewport → engine scheduling: the blocks on screen are translated first,
 * then the next two screens, then document "context" (title, headings,
 * captions, the first page) that helps every later block.
 */

import { useEffect, useRef } from 'react';
import { isTranslatable, type Block, type NodeId } from '@babelpaper/core';
import { useDocumentStore } from '../store/documentStore';

export interface VisibleRange {
  /** Page index and page-point y range considered visible, per page. */
  pages: Array<{ page: number; top: number; bottom: number }>;
  /** Same, extended two screens down. */
  nearby: Array<{ page: number; top: number; bottom: number }>;
}

function collect(pageBlocks: (Block[] | undefined)[], ranges: VisibleRange['pages']): NodeId[] {
  const ids: NodeId[] = [];
  for (const { page, top, bottom } of ranges) {
    for (const block of pageBlocks[page] ?? []) {
      if (!isTranslatable(block.kind)) continue;
      if (block.bbox[3] >= top && block.bbox[1] <= bottom) ids.push(block.id);
    }
  }
  return ids;
}

/** Reports what is on screen, debounced; also queues context blocks once per document. */
export function useViewportScheduler(range: VisibleRange | null): void {
  const engine = useDocumentStore((s) => s.engine);
  const docId = useDocumentStore((s) => s.doc?.docId);
  const pageBlocks = useDocumentStore((s) => s.pageBlocks);
  const contextSent = useRef(new Set<NodeId>());

  useEffect(() => {
    contextSent.current = new Set();
  }, [docId]);

  useEffect(() => {
    if (!engine || !docId || !range) return;
    const timer = window.setTimeout(() => {
      const visible = collect(pageBlocks, range.pages);
      const nearby = collect(pageBlocks, range.nearby).filter((id) => !visible.includes(id));
      void engine.reprioritize(docId, visible, nearby);
    }, 200);
    return () => window.clearTimeout(timer);
  }, [engine, docId, range, pageBlocks]);

  useEffect(() => {
    if (!engine || !docId) return;
    const context: NodeId[] = [];
    pageBlocks.forEach((blocks, page) => {
      for (const block of blocks ?? []) {
        if (!isTranslatable(block.kind) || contextSent.current.has(block.id)) continue;
        const isContext = block.kind === 'title' || block.kind === 'heading' || block.kind === 'caption' || page === 0;
        if (isContext) {
          context.push(block.id);
          contextSent.current.add(block.id);
        }
      }
    });
    if (context.length) void engine.requestTranslation(docId, context, 'context');
  }, [engine, docId, pageBlocks]);
}
