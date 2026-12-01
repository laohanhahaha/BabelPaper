import { useEffect, useRef } from 'react';
import { isTranslatable } from '@babelpaper/core';
import { useDocumentStore } from '../store/documentStore';
import { useUiStore } from '../store/uiStore';
import { useSettingsStore } from '../store/settingsStore';

/** A request is made only at a page commit boundary; the engine deduplicates by revision hash. */
export function useLayoutPlanning(): void {
  const engine = useDocumentStore((s) => s.engine);
  const docId = useDocumentStore((s) => s.doc?.docId);
  const pageBlocks = useDocumentStore((s) => s.pageBlocks);
  const translations = useDocumentStore((s) => s.translations);
  const mode = useUiStore((s) => s.layoutMode);
  const currentPage = useUiStore((s) => s.currentPage);
  const enabled = useSettingsStore((s) => s.settings.model.modelLayout);
  const model = useSettingsStore((s) => s.settings.model);
  const requested = useRef(new Map<string, string>());
  useEffect(() => { requested.current.clear(); }, [docId, model]);
  useEffect(() => {
    if (!enabled || !engine?.requestTargetLayout || !docId) return;
    // A slow planner should spend its requests on the page being read and the next page.
    [currentPage, currentPage + 1].forEach((pageIndex) => {
      const blocks = pageBlocks[pageIndex];
      if (blocks?.length && blocks.every((b) => !isTranslatable(b.kind) || translations[b.id]?.state === 'committed')) {
        const key = `${pageIndex}:${mode}`;
        const revisions = blocks.map((b) => translations[b.id]?.revisionId ?? 'region').join('|');
        if (requested.current.get(key) === revisions) return;
        requested.current.set(key, revisions);
        void engine.requestTargetLayout!(docId, pageIndex, mode).catch(() => {
          if (requested.current.get(key) === revisions) requested.current.delete(key);
        });
      }
    });
  }, [engine, docId, pageBlocks, translations, mode, currentPage, enabled, model]);
}
