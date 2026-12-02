/** Types shared by the main process, preload and renderer. */
import {
  DEFAULT_MODEL_EXECUTION_LIMITS,
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  type ModelEffortPreset,
  type ModelExecutionLimits,
  type ModelServiceTier,
  type EvidenceRenderInput,
  type RenderedEvidence,
} from '@babelpaper/core';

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

export interface SavedModelEntry {
  /** Stable unique identifier (e.g. `openai:gpt-6.2-astra` or user-created slug). */
  id: string;
  /** Optional parent `ProviderProfile.id` when stored under a multi-provider group. */
  profileId?: string;
  /** Display label shown in the quick switcher menu (e.g. `gpt-6.2-astra`). */
  label: string;
  /** Wire protocol provider. */
  provider: ProviderId;
  /** Actual model ID sent to the API endpoint. */
  modelId: string;
  /** Optional endpoint override (falls back to provider's baseUrl when empty). */
  baseUrl?: string;
  /** Context window ceiling (inferred on import, freely editable). */
  contextWindowTokens: number;
  /** Discrete reasoning effort slider preset (inferred on import, freely editable). */
  effortPreset: ModelEffortPreset;
  /** Optional OpenAI `service_tier` (`default` | `priority` | `flex`). */
  serviceTier?: ModelServiceTier;
}

/** Named provider connection card (independent endpoint, encrypted API key slot, and model group). */
export interface ProviderProfile {
  /** Stable unique ID, also used as the encrypted API key slot in keychain storage. */
  id: string;
  /** User-chosen group name shown in Settings and the grouped quick switcher. */
  name: string;
  /** Wire protocol adapter used for inference and `/models` discovery. */
  protocol: ProviderId;
  /** Endpoint Base URL (empty = official default for `protocol`). */
  baseUrl: string;
  /** Models configured inside this provider group. */
  models: SavedModelEntry[];
}

export interface RemoteModelInfo {
  id: string;
  displayName: string;
  contextWindowTokens: number;
  effortPreset: ModelEffortPreset;
  supportsServiceTier: boolean;
}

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
  /** Multiple named provider profiles (each with its own encrypted key, baseUrl, and models). */
  providers?: ProviderProfile[];
  /** Active `ProviderProfile.id` currently selected in the quick switcher. */
  activeProfileId?: string;
  /** Legacy flat user-curated model list (kept for backward compatibility / migration). */
  savedModels?: SavedModelEntry[];
  /** Active `SavedModelEntry.id` currently selected in the quick switcher. */
  activeModelId?: string;
  /** Active model's reasoning capability preset when not matched in `savedModels`. */
  effortPreset?: ModelEffortPreset;
  /** Optional OpenAI `service_tier` (`default` | `priority` | `flex`). */
  serviceTier?: ModelServiceTier;
}

export type PaperTone = 'matte' | 'mist' | 'stone' | 'white' | 'sepia';

export type WebSearchProviderId = 'native' | 'tavily' | 'exa' | 'brave' | 'serper' | 'bocha';
export type LiteratureSourceId = 'openalex' | 'arxiv' | 'semantic_scholar' | 'crossref' | 'pubmed';

export interface SearchSettings {
  /** Whether web & academic literature search is enabled by default in the composer. */
  enabledByDefault: boolean;
  /** Preferred general web search mode (`native` uses model provider server-side web search). */
  webProvider: WebSearchProviderId;
  /** Enabled open academic literature search backends. */
  literatureSources: LiteratureSourceId[];
  /** Maximum results returned per search tool invocation (default 8). */
  maxResults: number;
}

export const DEFAULT_SEARCH_SETTINGS: SearchSettings = {
  enabledByDefault: true,
  webProvider: 'native',
  literatureSources: ['openalex', 'arxiv', 'semantic_scholar', 'crossref', 'pubmed'],
  maxResults: 8,
};

export const MIN_BRIGHTNESS = 45;
export const MAX_BRIGHTNESS = 100;
export const DEFAULT_LIGHT_BRIGHTNESS = 86;
export const DEFAULT_DARK_BRIGHTNESS = 100;

export function clampBrightness(value: unknown, fallback: number): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(MIN_BRIGHTNESS, Math.min(MAX_BRIGHTNESS, Math.round(num)));
}

export interface AppSettings {
  model: ModelSettings;
  search?: SearchSettings;
  theme: 'light' | 'dark' | 'system';
  paperTone: PaperTone;
  /** Eye-care brightness percentage for Light mode (45–100, default 86). */
  lightBrightness?: number;
  /** Eye-care brightness percentage for Dark mode (45–100, default 100). */
  darkBrightness?: number;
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
  search: { ...DEFAULT_SEARCH_SETTINGS },
  theme: 'system',
  paperTone: 'matte',
  lightBrightness: DEFAULT_LIGHT_BRIGHTNESS,
  darkBrightness: DEFAULT_DARK_BRIGHTNESS,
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
  getApiKeyStatus(scope: string): Promise<ApiKeyStatus>;
  setApiKey(scope: string, key: string): Promise<ApiKeyStatus>;
  clearApiKey(scope: string): Promise<ApiKeyStatus>;
  /** Fetches available remote model IDs via the host (never leaks plaintext API keys to renderer). */
  fetchRemoteModels?(input: { provider: ProviderId; baseUrl: string; keyScope?: string }): Promise<RemoteModelInfo[]>;
  /** Opens a local app-managed folder (e.g. Managed Library) in the OS file explorer. */
  openFolder?(path: string): Promise<void>;
  /** Synchronizes native Windows/Linux titleBarOverlay colors with the live eye-care dimmer veil. */
  syncTitleBarOverlay?(input: { dark: boolean; paperTone: PaperTone; dimOpacity: number }): void;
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
