import { useEffect } from 'react';
import { useDocumentStore } from '../store/documentStore';
import { warmTargetFonts } from '../layout/textMeasure';

/**
 * On-demand translation policy: opening any PDF warms target fonts without
 * automatically enqueueing whole-document API calls. Users trigger translation
 * explicitly per page, chapter, selection, full document, or via the Document Agent.
 */
export function useDocumentTranslation(): void {
  const docId = useDocumentStore((s) => s.doc?.docId);
  const rendererReady = useDocumentStore((s) => s.rasterReadyPages.size > 0);

  useEffect(() => {
    if (!docId || !rendererReady) return;
    const frame = requestAnimationFrame(() => warmTargetFonts());
    return () => cancelAnimationFrame(frame);
  }, [docId, rendererReady]);
}
