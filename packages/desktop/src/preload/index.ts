import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { BabelApi } from '../shared/ipc';

const api: BabelApi = {
  platform: process.platform,
  openPdfDialog: () => ipcRenderer.invoke('dialog:openPdf'),
  getInitialFile: () => ipcRenderer.invoke('file:initial'),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (settings) => ipcRenderer.invoke('settings:save', settings),
  getApiKeyStatus: (provider) => ipcRenderer.invoke('apiKey:status', provider),
  setApiKey: (provider, key) => ipcRenderer.invoke('apiKey:set', provider, key),
  clearApiKey: (provider) => ipcRenderer.invoke('apiKey:clear', provider),
  getPathForFile: (file) => webUtils.getPathForFile(file),
};

contextBridge.exposeInMainWorld('babel', api);
