import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { BabelApi } from '../shared/ipc';

const api: BabelApi = {
  platform: process.platform,
  openPdfDialog: () => ipcRenderer.invoke('dialog:openPdf'),
  openPdfsDialog: () => ipcRenderer.invoke('dialog:openPdfs'),
  getInitialFile: () => ipcRenderer.invoke('file:initial'),
  onOpenFile: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, file: import('../shared/ipc').OpenedFile) => listener(file);
    ipcRenderer.on('file:open', handler);
    return () => ipcRenderer.removeListener('file:open', handler);
  },
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (settings) => ipcRenderer.invoke('settings:save', settings),
  getApiKeyStatus: (provider) => ipcRenderer.invoke('apiKey:status', provider),
  setApiKey: (provider, key) => ipcRenderer.invoke('apiKey:set', provider, key),
  clearApiKey: (provider) => ipcRenderer.invoke('apiKey:clear', provider),
  fetchRemoteModels: (input) => ipcRenderer.invoke('models:fetch', input),
  testEmbeddingConnection: (input) => ipcRenderer.invoke('embedding:test', input),
  openFolder: (path) => ipcRenderer.invoke('shell:openPath', path),
  pickLibraryDirectory: () => ipcRenderer.invoke('dialog:pickLibraryDir'),
  pickZoteroDirectory: () => ipcRenderer.invoke('dialog:pickZoteroDir'),
  pickDirectory: (title) => ipcRenderer.invoke('dialog:pickDir', title),
  relocateLibrary: (input) => ipcRenderer.invoke('library:relocate', input),
  exportTranslatedPdf: (input) => ipcRenderer.invoke('export:pdf', input),
  exportDiagnosticLogs: () => ipcRenderer.invoke('diagnostics:export'),
  exportLibraryBackup: (input) => ipcRenderer.invoke('library:backup', input),
  restoreLibraryBackup: () => ipcRenderer.invoke('library:restore'),
  syncTitleBarOverlay: (input) => ipcRenderer.send('window:syncTitleBar', input),
  getUpdateStatus: () => ipcRenderer.invoke('update:get'),
  checkForUpdates: () => ipcRenderer.invoke('update:check'),
  downloadUpdate: () => ipcRenderer.invoke('update:download'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  onUpdateStatus: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, status: import('../shared/ipc').UpdateStatus) => listener(status);
    ipcRenderer.on('update:status', handler);
    return () => ipcRenderer.removeListener('update:status', handler);
  },
  getPathForFile: (file) => webUtils.getPathForFile(file),
  connectEngine: () => ipcRenderer.send('engine:connect'),
  getEngineApi: () => ipcRenderer.invoke('engine:api'),
  onEngineRestart: (listener) => {
    ipcRenderer.on('engine:restarted', () => listener());
  },
};

/** The page's window as the preload sees it (this project is type-checked without DOM types). */
const page = globalThis as unknown as {
  location: { origin: string };
  postMessage(message: unknown, targetOrigin: string, transfer: unknown[]): void;
};

// Forward engine ports to the page; MessagePorts are transferable through window.postMessage.
ipcRenderer.on('engine:port', (event, info: { simulated: boolean }) => {
  // Packaged builds load from file://, whose origin serialises as 'null'.
  const origin = page.location.origin === 'null' ? '*' : page.location.origin;
  page.postMessage({ type: 'engine:port', simulated: info.simulated }, origin, event.ports);
});

contextBridge.exposeInMainWorld('babel', api);
contextBridge.exposeInMainWorld('babelEvidence', {
  input: () => ipcRenderer.invoke('evidence:input'),
  ready: (result: unknown) => ipcRenderer.send('evidence:ready', result),
  failed: (message: string) => ipcRenderer.send('evidence:failed', message),
});
