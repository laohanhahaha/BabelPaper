/** App-level commands shared by the menu-less title bar, welcome screen and shortcuts. */

import { useAnnotationStore } from './store/annotationStore';
import { useDocumentStore } from './store/documentStore';
import { useUiStore } from './store/uiStore';
import { clearAllHighlights } from './controllers/highlights';
import { babel } from './platform';
import type { OpenedFile } from '../../shared/ipc';

export async function openFile(file: OpenedFile): Promise<void> {
  clearAllHighlights();
  useUiStore.getState().set({ selection: null, active: null, hover: null, currentPage: 0 });
  // Annotations are keyed by file name and size until the project store gives documents stable ids.
  useAnnotationStore.getState().load(`${file.name}:${file.data.byteLength}`);
  await useDocumentStore.getState().openFile(file);
}

export async function openPdf(): Promise<void> {
  const file = await babel.openPdfDialog();
  if (file) await openFile(file);
}
