/** App-level commands shared by the menu-less title bar, welcome screen and shortcuts. */

import { useAnnotationStore } from './store/annotationStore';
import { useAgentStore } from './store/agentStore';
import { useDocumentStore } from './store/documentStore';
import { useUiStore } from './store/uiStore';
import { clearAllHighlights } from './controllers/highlights';
import { gotoPage } from './controllers/navigation';
import { loadReadingProgress } from './controllers/readingProgress';
import { babel, importManagedPdf, isWebDevServer, uploadWebPaper } from './platform';
import type { OpenedFile } from '../../shared/ipc';

export async function openFile(
  file: OpenedFile,
  persistUpload = false,
  preferredSessionId?: string,
  options?: { skipRestoreProgress?: boolean },
): Promise<void> {
  clearAllHighlights();
  useUiStore.getState().set({ selection: null, selectionPreview: null, active: null, hover: null, currentPage: 0 });
  useAnnotationStore.getState().load(null);
  if (persistUpload && isWebDevServer) {
    await uploadWebPaper(file.name, file.data);
    void useAgentStore.getState().loadLibrary();
  }
  const openedDocId = await useDocumentStore.getState().openFile(file);
  const docId = openedDocId ?? useDocumentStore.getState().doc?.docId ?? null;

  const hasExplicitPageParam =
    isWebDevServer && typeof location !== 'undefined' && new URLSearchParams(location.search).has('page');
  if (docId && !options?.skipRestoreProgress && !hasExplicitPageParam) {
    const saved = loadReadingProgress(docId);
    if (saved) {
      useUiStore.getState().set({
        layoutMode: saved.layoutMode,
        fitWidth: saved.fitWidth,
        ...(saved.fitWidth ? {} : { zoom: saved.zoom }),
      });
      if (saved.pageIndex > 0) {
        gotoPage(saved.pageIndex);
      }
    }
  }

  await useAgentStore.getState().loadForDocument(docId, preferredSessionId);
}

/** Imports additional PDFs directly into the Managed Library without replacing the active reader document. */
export async function importAdditionalPdfs(files: readonly OpenedFile[]): Promise<number> {
  let importedCount = 0;
  for (const file of files) {
    if (isWebDevServer) {
      await uploadWebPaper(file.name, file.data);
    }
    const res = await importManagedPdf(file.name, file.data).catch(() => null);
    if (res) importedCount++;
  }
  if (importedCount > 0) {
    await useAgentStore.getState().loadLibrary();
  }
  return importedCount;
}

export async function openPdf(): Promise<void> {
  if (babel.openPdfsDialog) {
    const files = await babel.openPdfsDialog();
    if (files.length === 0) return;
    const [first, ...rest] = files;
    if (first) await openFile(first, true);
    if (rest.length > 0) {
      void importAdditionalPdfs(rest);
    }
    return;
  }
  const file = await babel.openPdfDialog();
  if (file) await openFile(file, true);
}
