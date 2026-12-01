import { create } from 'zustand';
import { DEFAULT_SETTINGS, type ApiKeyStatus, type AppSettings } from '../../../shared/ipc';
import { resolveActiveModelConfig } from '../../../shared/providerResolution';
import { babel } from '../platform';

export interface SettingsState {
  settings: AppSettings;
  keyStatus: ApiKeyStatus;
  loaded: boolean;
  load(): Promise<void>;
  save(settings: AppSettings): Promise<void>;
  refreshKeyStatus(): Promise<void>;
}

export const useSettingsStore = create<SettingsState>((set, get) => ({
  settings: DEFAULT_SETTINGS,
  keyStatus: { configured: false, hint: '', encryptionAvailable: false },
  loaded: false,

  async load() {
    const settings = await babel.getSettings();
    set({ settings, loaded: true });
    applyAppearance(settings);
    await get().refreshKeyStatus();
  },

  async save(settings) {
    set({ settings });
    applyAppearance(settings);
    await babel.saveSettings(settings);
    await get().refreshKeyStatus();
  },

  async refreshKeyStatus() {
    const resolved = resolveActiveModelConfig(get().settings.model);
    set({ keyStatus: await babel.getApiKeyStatus(resolved.keyScope) });
  },
}));

const darkQuery = typeof window !== 'undefined' ? window.matchMedia('(prefers-color-scheme: dark)') : null;

function applyAppearance(settings: AppSettings): void {
  const root = document.documentElement;
  const dark = settings.theme === 'dark' || (settings.theme === 'system' && !!darkQuery?.matches);
  root.dataset.theme = dark ? 'dark' : 'light';
  root.dataset.paper = settings.paperTone || 'matte';
}

darkQuery?.addEventListener('change', () => applyAppearance(useSettingsStore.getState().settings));
