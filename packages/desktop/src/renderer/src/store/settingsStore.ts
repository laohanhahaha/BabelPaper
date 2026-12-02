import { create } from 'zustand';
import {
  DEFAULT_DARK_BRIGHTNESS,
  DEFAULT_LIGHT_BRIGHTNESS,
  DEFAULT_SETTINGS,
  clampBrightness,
  type ApiKeyStatus,
  type AppSettings,
} from '../../../shared/ipc';
import { resolveActiveModelConfig } from '../../../shared/providerResolution';
import { babel } from '../platform';

export interface SettingsState {
  settings: AppSettings;
  keyStatus: ApiKeyStatus;
  loaded: boolean;
  load(): Promise<void>;
  save(settings: AppSettings): Promise<void>;
  /** 60fps live preview while dragging a brightness slider (persists via `save` on release). */
  previewBrightness(mode: 'light' | 'dark', pct: number): void;
  setBrightnessDragging(dragging: boolean): void;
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

  previewBrightness(mode, pct) {
    const clamped = clampBrightness(pct, mode === 'dark' ? DEFAULT_DARK_BRIGHTNESS : DEFAULT_LIGHT_BRIGHTNESS);
    const prev = get().settings;
    const next: AppSettings =
      mode === 'dark' ? { ...prev, darkBrightness: clamped } : { ...prev, lightBrightness: clamped };
    set({ settings: next });
    applyAppearance(next, { skipIrisRamp: true });
  },

  setBrightnessDragging(dragging) {
    if (typeof document === 'undefined') return;
    if (dragging) {
      document.documentElement.dataset.brightnessDragging = 'true';
    } else {
      delete document.documentElement.dataset.brightnessDragging;
    }
  },

  async refreshKeyStatus() {
    const resolved = resolveActiveModelConfig(get().settings.model);
    set({ keyStatus: await babel.getApiKeyStatus(resolved.keyScope) });
  },
}));

const darkQuery = typeof window !== 'undefined' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
let lastResolvedDark: boolean | null = null;
let irisTimer: ReturnType<typeof setTimeout> | null = null;
let irisRaf1 = 0;
let irisRaf2 = 0;
let irisOverlayRaf = 0;

function clearIrisTimers(): void {
  if (irisTimer) {
    clearTimeout(irisTimer);
    irisTimer = null;
  }
  if (irisRaf1) {
    cancelAnimationFrame(irisRaf1);
    irisRaf1 = 0;
  }
  if (irisRaf2) {
    cancelAnimationFrame(irisRaf2);
    irisRaf2 = 0;
  }
  if (irisOverlayRaf) {
    cancelAnimationFrame(irisOverlayRaf);
    irisOverlayRaf = 0;
  }
}

export function resolveEffectiveBrightness(settings: AppSettings, isDark: boolean): number {
  return isDark
    ? clampBrightness(settings.darkBrightness, DEFAULT_DARK_BRIGHTNESS)
    : clampBrightness(settings.lightBrightness, DEFAULT_LIGHT_BRIGHTNESS);
}

function applyAppearance(settings: AppSettings, options: { skipIrisRamp?: boolean } = {}): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const dark = settings.theme === 'dark' || (settings.theme === 'system' && !!darkQuery?.matches);
  const paperTone = settings.paperTone || 'matte';
  const pct = resolveEffectiveBrightness(settings, dark);
  const dimOpacity = Math.max(0, Math.min(0.55, (100 - pct) / 100));

  const darkToLight = !options.skipIrisRamp && lastResolvedDark === true && !dark;
  lastResolvedDark = dark;

  clearIrisTimers();

  if (darkToLight) {
    const startOpacity = Math.max(dimOpacity, 0.44);
    // Frame 0: hold an instant optical veil + matched native titleBarOverlay BEFORE painting light theme.
    root.dataset.irisAdapt = 'snap';
    root.style.setProperty('--eye-dim-opacity', startOpacity.toFixed(3));
    babel.syncTitleBarOverlay?.({ dark: false, paperTone, dimOpacity: startOpacity });
    root.dataset.theme = 'light';
    root.dataset.paper = paperTone;

    irisRaf1 = requestAnimationFrame(() => {
      irisRaf1 = 0;
      irisRaf2 = requestAnimationFrame(() => {
        irisRaf2 = 0;
        root.dataset.irisAdapt = 'ease';
        root.style.setProperty('--eye-dim-opacity', dimOpacity.toFixed(3));
        const startedAt = performance.now();
        const duration = 650;
        const stepOverlay = (now: number) => {
          const t = Math.min(1, (now - startedAt) / duration);
          const eased = 1 - Math.pow(1 - t, 3);
          const current = startOpacity + (dimOpacity - startOpacity) * eased;
          babel.syncTitleBarOverlay?.({ dark: false, paperTone, dimOpacity: current });
          if (t < 1) {
            irisOverlayRaf = requestAnimationFrame(stepOverlay);
          } else {
            irisOverlayRaf = 0;
          }
        };
        irisOverlayRaf = requestAnimationFrame(stepOverlay);
        irisTimer = setTimeout(() => {
          irisTimer = null;
          delete root.dataset.irisAdapt;
        }, 700);
      });
    });
    return;
  }

  delete root.dataset.irisAdapt;
  root.dataset.theme = dark ? 'dark' : 'light';
  root.dataset.paper = paperTone;
  root.style.setProperty('--eye-dim-opacity', dimOpacity.toFixed(3));
  babel.syncTitleBarOverlay?.({ dark, paperTone, dimOpacity });
}

darkQuery?.addEventListener('change', () => applyAppearance(useSettingsStore.getState().settings));
