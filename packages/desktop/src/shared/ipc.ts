/** Types shared by the main process, preload and renderer. */
import { DEFAULT_MODEL_EXECUTION_LIMITS, DEFAULT_CONTEXT_WINDOW_TOKENS, type ModelExecutionLimits, type EvidenceRenderInput, type RenderedEvidence } from '@babelpaper/core';

export interface EvidenceViewApi {
  input(): Promise<EvidenceRenderInput>;
  ready(result: Omit<RenderedEvidence, 'data' | 'mimeType'> & { clip: { x: number; y: number; width: number; height: number } }): void;
  failed(message: string): void;
}

export interface OpenedFile {
  path: string;
  name: string;
  data: Uint8Array;
  /** Optional Range-capable PDF URL so pdf.js streams giant manuals in 64KB HTTP 206 chunks. */
  url?: string;
  /** Optional Managed Library docId for zero-upload opening on the web dev engine. */
  managedDocId?: string;
}

export type ProviderId = 'anthropic' | 'openai' | 'gemini' | 'openai-compatible' | 'deepseek' | 'stepfun';

export interface ModelSettings {
  provider: ProviderId;
  baseUrl: string;
  translationModel: string;
  layoutModel: string;
  modelLayout: boolean;
  sourceLayoutRepair: boolean;
  visualReview?: boolean;
  concurrency: number;
  contextWindowTokens?: number;
  executionLimits?: Partial<ModelExecutionLimits>;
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

export interface UpdateStatus {
  phase: 'disabled' | 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'downloaded' | 'error';
  currentVersion: string;
  version?: string;
  percent?: number;
  message?: string;
}

export const DEFAULT_SETTINGS: AppSettings = {
  model: {
    provider: 'openai',
    baseUrl: '',
    translationModel: 'gpt-6.1-sol',
    layoutModel: 'gpt-6.1-sol',
    modelLayout: true,
    sourceLayoutRepair: false,
    visualReview: true,
    concurrency: 4,
    contextWindowTokens: Math.min(DEFAULT_CONTEXT_WINDOW_TOKENS, 272_000),
    executionLimits: { ...DEFAULT_MODEL_EXECUTION_LIMITS, reasoningPolicy: 'fixed',
      translationReasoningEffort: 'high', reviewReasoningEffort: 'high', translationMaxOutputTokens: 128_000, reviewMaxOutputTokens: 128_000 },
  },
  theme: 'system',
  paperTone: 'white',
};

export interface EngineApiInfo {
  baseUrl: string;
  token: string;
}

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
  getUpdateStatus(): Promise<UpdateStatus>;
  checkForUpdates(): Promise<UpdateStatus>;
  downloadUpdate(): Promise<UpdateStatus>;
  installUpdate(): Promise<void>;
  onUpdateStatus(listener: (status: UpdateStatus) => void): () => void;
  /** Absolute path of a dropped file ('' when unavailable). */
  getPathForFile(file: File): string;
  /**
   * Asks main for a port to the engine. The port arrives as a
   * window `message` event with `data.type === 'engine:port'` (ports cannot cross
   * the context bridge directly). Absent in the browser preview.
   */
  connectEngine?(): void;
  /** Returns the localhost-only token-authenticated engine HTTP/SSE endpoint (Agent, FTS5, Managed Library, Range PDF). */
  getEngineApi?(): Promise<EngineApiInfo | null>;
  /** Called when the engine process restarted and clients must reconnect. */
  onEngineRestart?(listener: () => void): void;
}
