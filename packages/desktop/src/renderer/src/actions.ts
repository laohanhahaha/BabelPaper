/** App-level commands shared by the menu-less title bar, welcome screen and shortcuts. */

import { useAnnotationStore } from './store/annotationStore';
import { useAgentStore } from './store/agentStore';
import { useDocumentStore } from './store/documentStore';
import { useUiStore } from './store/uiStore';
import { clearAllHighlights } from './controllers/highlights';
import { babel, isWebDevServer, uploadWebPaper } from './platform';
import type { OpenedFile } from '../../shared/ipc';

export async function openFile(file: OpenedFile, persistUpload = false, preferredSessionId?: string): Promise<void> {
  clearAllHighlights();
  useUiStore.getState().set({ selection: null, selectionPreview: null, active: null, hover: null, currentPage: 0 });
  useAnnotationStore.getState().load(null);
  if (persistUpload && isWebDevServer) {
    await uploadWebPaper(file.name, file.data);
    void useAgentStore.getState().loadLibrary();
  }
  const openedDocId = await useDocumentStore.getState().openFile(file);
  const docId = openedDocId ?? useDocumentStore.getState().doc?.docId ?? null;
  await useAgentStore.getState().loadForDocument(docId, preferredSessionId);
}

export async function openPdf(): Promise<void> {
  const file = await babel.openPdfDialog();
  if (file) await openFile(file, true);
}
