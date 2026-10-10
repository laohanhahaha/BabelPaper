/**
 * Access to the Electron preload API, with a browser fallback so the UI can
 * also run in a plain browser (vite dev server) for quick iteration.
 */

import {
  DEFAULT_SETTINGS,
  type ApiKeyStatus,
  type AppSettings,
  type BabelApi,
  type OpenedFile,
} from '../../shared/ipc';

function pickFileInBrowser(): Promise<OpenedFile | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'application/pdf,.pdf';
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return resolve(null);
      resolve({ path: file.name, name: file.name, data: new Uint8Array(await file.arrayBuffer()) });
    };
    input.click();
  });
}

const noKey: ApiKeyStatus = { configured: false, hint: '', encryptionAvailable: false };

const browserFallback: BabelApi = {
  platform: 'web',
  openPdfDialog: pickFileInBrowser,
  getInitialFile: async () => null,
  getSettings: async () => {
    try {
      return { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem('babelpaper:settings') ?? '{}') } as AppSettings;
    } catch {
      return DEFAULT_SETTINGS;
    }
  },
  saveSettings: async (settings) => localStorage.setItem('babelpaper:settings', JSON.stringify(settings)),
  // A browser has no OS keychain; keys are never stored there.
  getApiKeyStatus: async () => noKey,
  setApiKey: async () => {
    throw new Error('浏览器预览模式无法安全保存 API Key，请使用桌面应用');
  },
  clearApiKey: async () => noKey,
  getPathForFile: (file) => file.name,
};

export const babel: BabelApi = typeof window !== 'undefined' && window.babel ? window.babel : browserFallback;

export const isMac = babel.platform === 'darwin';

/** Reads a dropped file into the same shape the open dialog returns. */
export async function readDroppedFile(file: File): Promise<OpenedFile> {
  return {
    path: babel.getPathForFile(file) || file.name,
    name: file.name,
    data: new Uint8Array(await file.arrayBuffer()),
  };
}
