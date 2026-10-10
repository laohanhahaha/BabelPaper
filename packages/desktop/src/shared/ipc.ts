/** Types shared by the main process, preload and renderer. */

export interface OpenedFile {
  path: string;
  name: string;
  data: Uint8Array;
}

export type ProviderId = 'anthropic' | 'openai' | 'gemini' | 'openai-compatible';

export interface ModelSettings {
  provider: ProviderId;
  baseUrl: string;
  translationModel: string;
  layoutModel: string;
  concurrency: number;
  /** Per-document budget in CNY; 0 = unlimited. */
  budget: number;
}

export interface AppSettings {
  model: ModelSettings;
  theme: 'light' | 'dark' | 'system';
  paperTone: 'white' | 'sepia';
}

/** What the renderer is allowed to know about the stored API key. */
export interface ApiKeyStatus {
  configured: boolean;
  /** Last 4 characters, for display only. */
  hint: string;
  /** False when the OS keychain is unavailable and the key cannot be stored encrypted. */
  encryptionAvailable: boolean;
}

export const DEFAULT_SETTINGS: AppSettings = {
  model: {
    provider: 'anthropic',
    baseUrl: '',
    translationModel: 'claude-sonnet-5-5',
    layoutModel: 'claude-sonnet-5-5',
    concurrency: 4,
    budget: 5,
  },
  theme: 'system',
  paperTone: 'white',
};

export interface BabelApi {
  platform: string;
  openPdfDialog(): Promise<OpenedFile | null>;
  /** File passed on the command line or via BABEL_OPEN, if any. */
  getInitialFile(): Promise<OpenedFile | null>;
  getSettings(): Promise<AppSettings>;
  saveSettings(settings: AppSettings): Promise<void>;
  getApiKeyStatus(provider: ProviderId): Promise<ApiKeyStatus>;
  setApiKey(provider: ProviderId, key: string): Promise<ApiKeyStatus>;
  clearApiKey(provider: ProviderId): Promise<ApiKeyStatus>;
  /** Absolute path of a dropped file ('' when unavailable). */
  getPathForFile(file: File): string;
}
