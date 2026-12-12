/** Types shared by the main process, preload and renderer. */
import {
  DEFAULT_MODEL_EXECUTION_LIMITS,
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  DEFAULT_TRANSLATION_CONFIG,
  type ModelEffortPreset,
  type ModelExecutionLimits,
  type ModelServiceTier,
  type EvidenceRenderInput,
  type RenderedEvidence,
  type TranslationConfig,
} from '@babelpaper/core';
import {
  DEFAULT_PROXY_SETTINGS,
  type ProxyMode,
  type ProxySettings,
} from './proxyConfig';

export { DEFAULT_PROXY_SETTINGS, type ProxyMode, type ProxySettings };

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
  /** Optional user password for encrypted PDFs. */
  password?: string;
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

export type EmbeddingProtocol = 'openai' | 'gemini' | 'local-onnx';
export type EmbeddingKeyMode = 'dedicated' | 'inherit' | 'none';

export interface EmbeddingSettings {
  /** Enable 4th-channel dense vector retrieval in Hybrid RRF. */
  enabled: boolean;
  /** Wire protocol (`openai` for `/v1/embeddings`, `gemini` for native `batchEmbedContents`, `local-onnx` for zero-Key on-device ONNX downloaded on demand). */
  protocol: EmbeddingProtocol;
  /** Endpoint Base URL (HTTP protocols only; ignored for `local-onnx`). */
  baseUrl: string;
  /** Embedding model ID (e.g. `BAAI/bge-m3`, `text-embedding-3-small`, `Xenova/multilingual-e5-small`). */
  model: string;
  /** Key resolution strategy: dedicated encrypted key (`embedding:api`), inherit active chat provider key, or no key (local Ollama / Local ONNX). */
  keyMode: EmbeddingKeyMode;
  /** Optional HuggingFace mirror URL for `local-onnx` on-demand download (e.g. `https://hf-mirror.com`). */
  remoteHost?: string;
}

export const DEFAULT_EMBEDDING_SETTINGS: EmbeddingSettings = {
  enabled: false,
  protocol: 'openai',
  baseUrl: 'https://api.siliconflow.cn/v1',
  model: 'BAAI/bge-m3',
  keyMode: 'dedicated',
};

export interface EmbeddingTestResult {
  ok: boolean;
  dims: number;
  latencyMs: number;
  model: string;
}

export type LibraryRelocateMode = 'migrate' | 'switch';

export interface LibraryRelocateRequest {
  /** Target directory path; omit or pass empty string to reset to default `<userData>/library`. */
  targetDir: string;
  mode: LibraryRelocateMode;
  removeOld?: boolean;
}

export interface LibraryRelocateResult {
  ok: boolean;
  libraryDir: string;
  previousDir: string;
  isDefault: boolean;
  copiedFiles: number;
  removedOld: boolean;
}

export interface DirectoryInspectResult {
  path: string;
  exists: boolean;
  isEmpty: boolean;
  hasExistingLibrary: boolean;
  sameAsCurrent: boolean;
  conflictReason?: string;
}

export interface PdfExportRequest {
  docId: string;
  title: string;
  mode: 'target' | 'bilingual';
  onlyTranslated?: boolean;
  /** Optional comma-separated 0-based page indices. */
  pages?: number[];
}

export interface PdfExportResult {
  canceled?: boolean;
  saved?: boolean;
  path?: string;
  bytes?: number;
}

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
  translation?: TranslationConfig;
  search?: SearchSettings;
  embedding?: EmbeddingSettings;
  proxy?: ProxySettings;
  /** Optional custom Managed Library root directory (empty = default `<userData>/library`). */
  libraryDir?: string;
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
  translation: { ...DEFAULT_TRANSLATION_CONFIG },
  embedding: { ...DEFAULT_EMBEDDING_SETTINGS },
  proxy: { ...DEFAULT_PROXY_SETTINGS },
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
  /** Multi-select PDF open dialog for batch importing into the Managed Library. */
  openPdfsDialog?(): Promise<OpenedFile[]>;
  /** File passed on the command line or via BABEL_OPEN, if any. */
  getInitialFile(): Promise<OpenedFile | null>;
  /** Fired when a second instance or OS file-association asks the running app to open a PDF. */
  onOpenFile?(listener: (file: OpenedFile) => void): () => void;
  getSettings(): Promise<AppSettings>;
  saveSettings(settings: AppSettings): Promise<void>;
  getApiKeyStatus(scope: string): Promise<ApiKeyStatus>;
  setApiKey(scope: string, key: string): Promise<ApiKeyStatus>;
  clearApiKey(scope: string): Promise<ApiKeyStatus>;
  /** Fetches available remote model IDs via the host (never leaks plaintext API keys to renderer). */
  fetchRemoteModels?(input: { provider: ProviderId; baseUrl: string; keyScope?: string }): Promise<RemoteModelInfo[]>;
  /** Tests an Embedding API configuration via the host without leaking plaintext API keys to renderer. */
  testEmbeddingConnection?(input: EmbeddingSettings): Promise<EmbeddingTestResult>;
  /** Opens a local app-managed folder (e.g. Managed Library) in the OS file explorer. */
  openFolder?(path: string): Promise<void>;
  /** Opens a native directory picker and inspects whether the chosen folder is valid / has an existing library. */
  pickLibraryDirectory?(): Promise<DirectoryInspectResult | null>;
  /** Opens a native directory picker to choose a local Zotero data directory containing `zotero.sqlite`. */
  pickZoteroDirectory?(): Promise<string | null>;
  /** Opens a generic native directory picker (e.g. external PDF library / EndNote `.Data/PDF` / Calibre folder). */
  pickDirectory?(title?: string): Promise<string | null>;
  /** Migrates or switches the Managed Library to a new folder (or resets to default when `targetDir` is empty). */
  relocateLibrary?(input: LibraryRelocateRequest): Promise<LibraryRelocateResult>;
  /** Renders translated/bilingual document HTML via Electron `printToPDF` and saves a real A4 PDF to disk. */
  exportTranslatedPdf?(input: PdfExportRequest): Promise<PdfExportResult>;
  /** Exports redacted main + engine rolling logs and sanitized environment info as a `.zip` bundle. */
  exportDiagnosticLogs?(): Promise<{ saved?: boolean; canceled?: boolean; path?: string }>;
  /** Exports a full or database-only Managed Library `.zip` backup archive. */
  exportLibraryBackup?(input: { includePdfs: boolean }): Promise<{
    saved?: boolean;
    canceled?: boolean;
    path?: string;
    fileCount?: number;
    bytes?: number;
  }>;
  /** Restores a Managed Library `.zip` backup archive (saving a pre-restore safety snapshot first). */
  restoreLibraryBackup?(): Promise<{
    restored?: boolean;
    canceled?: boolean;
    restoredFiles?: number;
  }>;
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
