import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  DEFAULT_TRANSLATION_CONFIG,
  EFFORT_PRESET_LABELS,
  MAX_CUSTOM_TRANSLATION_INSTRUCTIONS,
  MAX_MODEL_OUTPUT_TOKENS,
  SUPPORTED_SOURCE_LANGUAGES,
  SUPPORTED_TARGET_LANGUAGES,
  TRANSLATION_STYLE_PRESETS,
  inferModelCapabilities,
  normalizeContextWindowTokens,
  normalizeModelExecutionLimits,
  normalizeTranslationConfig,
  type ModelEffortPreset,
  type ModelServiceTier,
  type TranslationConfig,
} from '@babelpaper/core';
import type { LibraryStats } from '@babelpaper/engine';
import {
  DEFAULT_DARK_BRIGHTNESS,
  DEFAULT_EMBEDDING_SETTINGS,
  DEFAULT_LIGHT_BRIGHTNESS,
  DEFAULT_PROXY_SETTINGS,
  DEFAULT_SEARCH_SETTINGS,
  MAX_BRIGHTNESS,
  MIN_BRIGHTNESS,
  clampBrightness,
  type ApiKeyStatus,
  type AppSettings,
  type DirectoryInspectResult,
  type EmbeddingKeyMode,
  type EmbeddingProtocol,
  type EmbeddingSettings,
  type LibraryRelocateMode,
  type LiteratureSourceId,
  type PaperTone,
  type ProviderId,
  type ProviderProfile,
  type ProxyMode,
  type ProxySettings,
  type RemoteModelInfo,
  type SavedModelEntry,
  type SearchSettings,
  type UpdateStatus,
  type WebSearchProviderId,
} from '../../../shared/ipc';
import { normalizeProxySettings } from '../../../shared/proxyConfig';
import { EMBEDDING_KEY_SCOPE, normalizeEmbeddingSettings } from '../../../shared/providerResolution';
import { useAgentStore } from '../store/agentStore';
import { useSettingsStore } from '../store/settingsStore';
import { useUiStore, type SettingsTab } from '../store/uiStore';
import {
  babel,
  exportCitationsUrl,
  fetchLibraryStats,
  hasEngineApi,
  initEngineApi,
  resetEngineApiCache,
} from '../platform';
import {
  PROVIDER_CATALOG,
  PROVIDER_SHORT_LABELS,
  applySelectedModelToSettings,
  buildSavedModelEntry,
  ensureProviderProfiles,
  entrySupportsServiceTier,
  getProviderCatalog,
  makeUniqueProfileId,
  makeUniqueSavedModelId,
} from '../modelCatalog';
import {
  IconBook,
  IconBrandFolio,
  IconCheck,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconClose,
  IconColumns,
  IconCopy,
  IconDownload,
  IconFolder,
  IconKey,
  IconPlus,
  IconTrash,
} from './icons';
import { GlassSelect, type GlassSelectOption } from './GlassSelect';
import { MemorySkillsSection } from './MemorySkillsSection';
import { GlobalGlossarySection } from './GlobalGlossarySection';
import { ExternalLibraryImportModal, type ExternalImportTab } from './LibraryAcademicModals';

const PROVIDERS = PROVIDER_CATALOG;

const PROTOCOL_DESC: Record<ProviderId, string> = {
  deepseek: 'DeepSeek 官方 API（原生思考链与联网）',
  stepfun: '阶跃星辰官方 API（支持 Step 5 与 /v1/search）',
  anthropic: 'Claude 官方及兼容 /v1/messages 接口',
  openai: 'OpenAI 官方及兼容 /v1/responses 接口',
  gemini: 'Google Gemini 原生 generateContent 协议',
  'openai-compatible': '通用 /v1/chat/completions 中转与自建端点',
};

const PROTOCOL_OPTIONS: GlassSelectOption<ProviderId>[] = PROVIDERS.map((p) => ({
  value: p.id,
  label: p.label,
  desc: PROTOCOL_DESC[p.id],
}));

const EFFORT_PRESET_OPTIONS: GlassSelectOption<ModelEffortPreset>[] = (
  Object.keys(EFFORT_PRESET_LABELS) as ModelEffortPreset[]
).map((preset) => ({
  value: preset,
  label: EFFORT_PRESET_LABELS[preset],
}));

const SERVICE_TIER_OPTIONS: GlassSelectOption<ModelServiceTier>[] = [
  { value: 'default', label: '标准', desc: '常规响应队列' },
  { value: 'priority', label: 'Fast（优先）', desc: '低延迟优先处理' },
  { value: 'flex', label: 'Flex（低价）', desc: '经济型异步队列' },
];

const VALID_LITERATURE_SOURCES: readonly LiteratureSourceId[] = [
  'openalex',
  'arxiv',
  'semantic_scholar',
  'crossref',
  'pubmed',
];

const VALID_WEB_PROVIDERS: readonly WebSearchProviderId[] = [
  'native',
  'tavily',
  'exa',
  'brave',
  'serper',
  'bocha',
];

const WEB_SEARCH_PROVIDERS: Array<{
  id: WebSearchProviderId;
  label: string;
  desc: string;
  keyPlaceholder: string;
  keyHint: string;
}> = [
  {
    id: 'native',
    label: '模型厂商原生联网（推荐 · 零额外 Key）',
    desc: '自动为当前模型注入官方服务端联网工具，无需额外注册第三方搜索 API。',
    keyPlaceholder: '',
    keyHint: '',
  },
  {
    id: 'tavily',
    label: 'Tavily Search API',
    desc: '专为 AI Agent 优化的网页搜索与正文摘录引擎（免费额度 1000 次/月）。',
    keyPlaceholder: 'tvly-...',
    keyHint: '在 app.tavily.com 申请，保存在系统加密钥匙串中。',
  },
  {
    id: 'exa',
    label: 'Exa 神经搜索',
    desc: '针对论文、技术博客与开源仓库优化的语义检索与高质量摘要提取。',
    keyPlaceholder: 'exa-...',
    keyHint: '在 dashboard.exa.ai 申请，保存在系统加密钥匙串中。',
  },
  {
    id: 'brave',
    label: 'Brave Search API',
    desc: '独立网页索引，低延迟、高隐私的通用实时联网搜索。',
    keyPlaceholder: 'BSA...',
    keyHint: '在 brave.com/search/api 申请，保存在系统加密钥匙串中。',
  },
  {
    id: 'serper',
    label: 'Serper（Google Web + Scholar）',
    desc: '同时提供 Google 实时网页搜索与 Google Scholar 学术引用检索。',
    keyPlaceholder: 'Serper API Key',
    keyHint: '在 serper.dev 申请，保存在系统加密钥匙串中。',
  },
  {
    id: 'bocha',
    label: '博查 Bocha（中文生态优化）',
    desc: '面向中文技术文档、新闻与国内学术/行业资料的高速联网检索。',
    keyPlaceholder: 'sk-...',
    keyHint: '在 open.bochaai.com 申请，保存在系统加密钥匙串中。',
  },
];

const LITERATURE_SOURCE_META: Array<{
  id: LiteratureSourceId;
  title: string;
  desc: string;
}> = [
  {
    id: 'openalex',
    title: 'OpenAlex',
    desc: '全球最大开放学术图谱（2.5 亿+ 论文、被引数、开放获取链接），免 API Key。',
  },
  {
    id: 'arxiv',
    title: 'arXiv',
    desc: 'CS / AI / 物理 / 数学预印本官方接口，实时收录最新论文与 PDF 原文，免 API Key。',
  },
  {
    id: 'semantic_scholar',
    title: 'Semantic Scholar',
    desc: '支持 TL;DR 精炼摘要、引文图谱与高引文献检索；免 Key 可用，配置 Key 可提速。',
  },
  {
    id: 'crossref',
    title: 'Crossref',
    desc: '全球 DOI 权威元数据注册库，精准核验期刊、会议出版信息与作者，免 API Key。',
  },
  {
    id: 'pubmed',
    title: 'PubMed（NCBI）',
    desc: '生物医学与生命科学权威文献库，覆盖 MEDLINE 与 PMC 全文索引，免 API Key。',
  },
];

function normalizeSearchSettings(raw?: Partial<SearchSettings>): SearchSettings {
  const webProvider =
    raw?.webProvider && VALID_WEB_PROVIDERS.includes(raw.webProvider)
      ? raw.webProvider
      : DEFAULT_SEARCH_SETTINGS.webProvider;
  const sources = Array.isArray(raw?.literatureSources)
    ? Array.from(
        new Set(
          raw.literatureSources.filter((s): s is LiteratureSourceId =>
            VALID_LITERATURE_SOURCES.includes(s),
          ),
        ),
      )
    : [...DEFAULT_SEARCH_SETTINGS.literatureSources];
  const maxResultsRaw =
    typeof raw?.maxResults === 'number' && Number.isFinite(raw.maxResults)
      ? Math.round(raw.maxResults)
      : DEFAULT_SEARCH_SETTINGS.maxResults;
  return {
    enabledByDefault:
      typeof raw?.enabledByDefault === 'boolean'
        ? raw.enabledByDefault
        : DEFAULT_SEARCH_SETTINGS.enabledByDefault,
    webProvider,
    literatureSources: sources.length > 0 ? sources : [...DEFAULT_SEARCH_SETTINGS.literatureSources],
    maxResults: Math.max(3, Math.min(15, maxResultsRaw)),
  };
}

const PAPER_TONES: Array<{ id: PaperTone; label: string; desc: string; swatch: string }> = [
  { id: 'matte', label: '柔雾灰', desc: '默认护眼 · 降眩 11%', swatch: '#f2f3f5' },
  { id: 'mist', label: '浅云灰', desc: '轻浅微灰 · 降眩 7%', swatch: '#f5f6f8' },
  { id: 'stone', label: '暖石灰', desc: '棉浆微暖 · 低蓝光', swatch: '#f2f1ed' },
  { id: 'sepia', label: '暖羊皮', desc: '经典护眼纸感', swatch: '#f4efe4' },
  { id: 'white', label: '纯白', desc: '高对比原色纸', swatch: '#ffffff' },
];

const SHORTCUT_GROUPS: Array<{ title: string; items: Array<{ label: string; desc: string; keys: string[] }> }> = [
  {
    title: '文档与导航',
    items: [
      { label: '导入 PDF 文档', desc: '打开本地论文或千页芯片手册', keys: ['Ctrl', 'O'] },
      { label: '全书符号与全文检索', desc: '支持 FTS5 全文与寄存器符号精查', keys: ['Ctrl', 'F'] },
      { label: '返回上一跳转位置', desc: '从交叉引用或目录跳转后返回', keys: ['Alt', '←'] },
    ],
  },
  {
    title: '视图与灵动抽屉',
    items: [
      { label: '展开 / 收起灵动研读胶囊', desc: '在底部胶囊与悬浮对话抽屉间切换', keys: ['Ctrl', 'J'] },
      { label: '收起当前悬浮抽屉', desc: '关闭展开的研读抽屉或选区浮条', keys: ['Esc'] },
      { label: '切换 对开 / 译文 / 原文', desc: '快速切换阅读视图模式', keys: ['Ctrl', '1 / 2 / 3'] },
      { label: '双栏同步滚动开关', desc: '锁定或独立滚动原文与译文栏', keys: ['Ctrl', 'L'] },
      { label: '缩放 / 适应窗口宽度', desc: '调整双栏缩放比例或重置自适应', keys: ['Ctrl', '+ / - / 0'] },
    ],
  },
  {
    title: '阅读批注（选中文本时）',
    items: [
      { label: '高亮 / 下划线 / 笔记', desc: '选中原文或译文段落后单键标注', keys: ['H', 'U', 'N'] },
    ],
  },
];

function buildExecutionInput(settings: AppSettings) {
  const limits = normalizeModelExecutionLimits(settings.model.executionLimits);
  return {
    requestMinutes: String(limits.requestTimeoutMs / 60000),
    turns: String(limits.reviewMaxTurns),
    reviewMinutes: String(limits.reviewTimeoutMs / 60000),
    translationOutput: String(limits.translationMaxOutputTokens),
    reviewOutput: String(limits.reviewMaxOutputTokens),
    screenshots: String(limits.reviewMaxScreenshots),
    imageMiB: String(limits.reviewMaxImageBytes / 1024 / 1024),
    reasoningPolicy: limits.reasoningPolicy,
    translationEffort: limits.translationReasoningEffort,
    reviewEffort: limits.reviewReasoningEffort,
  };
}

export function SettingsDialog() {
  const open = useUiStore((s) => s.settingsOpen);
  const close = () => useUiStore.getState().set({ settingsOpen: false });
  if (!open) return null;
  return <SettingsWindow onClose={close} />;
}

function formatContextShort(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`;
  return `${Math.round(tokens / 1000)}K`;
}

function sanitizeProviderProfiles(list: readonly ProviderProfile[]): ProviderProfile[] {
  return list.map((p) => ({
    id: p.id,
    name: p.name.trim() || PROVIDER_SHORT_LABELS[p.protocol] || '自定义提供商',
    protocol: p.protocol,
    baseUrl: p.baseUrl.trim(),
    models: p.models
      .map((m) => ({
        ...m,
        profileId: p.id,
        provider: p.protocol,
        label: m.label.trim() || m.modelId.trim() || '未命名模型',
        modelId: m.modelId.trim(),
        baseUrl: p.baseUrl.trim() || undefined,
        contextWindowTokens: normalizeContextWindowTokens(m.contextWindowTokens),
        ...(m.serviceTier && m.serviceTier !== 'default' ? { serviceTier: m.serviceTier } : { serviceTier: undefined }),
      }))
      .filter((m) => m.modelId.length > 0),
  }));
}

function initialDraftFromStored(stored: AppSettings): AppSettings {
  const providers = ensureProviderProfiles(stored.model);
  const activeProfileId =
    stored.model.activeProfileId && providers.some((p) => p.id === stored.model.activeProfileId)
      ? stored.model.activeProfileId
      : providers[0]?.id;
  return {
    ...stored,
    model: {
      ...stored.model,
      providers,
      activeProfileId,
    },
    translation: normalizeTranslationConfig(stored.translation ?? DEFAULT_TRANSLATION_CONFIG),
    search: normalizeSearchSettings(stored.search),
    embedding: normalizeEmbeddingSettings(stored.embedding ?? DEFAULT_EMBEDDING_SETTINGS),
    proxy: normalizeProxySettings(stored.proxy ?? DEFAULT_PROXY_SETTINGS),
  };
}

function SettingsWindow({ onClose }: { onClose: () => void }) {
  const stored = useSettingsStore((s) => s.settings);
  const storedKeyStatus = useSettingsStore((s) => s.keyStatus);
  const save = useSettingsStore((s) => s.save);
  const previewBrightness = useSettingsStore((s) => s.previewBrightness);
  const setBrightnessDragging = useSettingsStore((s) => s.setBrightnessDragging);
  const workspaceMode = useUiStore((s) => s.workspaceMode);
  const uiSettingsTab = useUiStore((s) => s.settingsTab);
  const setUi = useUiStore((s) => s.set);

  const [tab, setTab] = useState<SettingsTab>(uiSettingsTab);
  const [draft, setDraft] = useState<AppSettings>(() => initialDraftFromStored(stored));
  const [editingProfileId, setEditingProfileId] = useState<string | null>(null);
  const [removedKeyScopes, setRemovedKeyScopes] = useState<string[]>([]);
  const [contextInput, setContextInput] = useState(
    String(stored.model.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS),
  );
  const [executionInput, setExecutionInput] = useState(() => buildExecutionInput(stored));
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [keyStatuses, setKeyStatuses] = useState<Record<string, ApiKeyStatus>>({});
  const [keyInput, setKeyInput] = useState('');
  const [keyError, setKeyError] = useState<string | null>(null);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [fetchModelsError, setFetchModelsError] = useState<string | null>(null);
  const [remoteModels, setRemoteModels] = useState<RemoteModelInfo[] | null>(null);
  const [remoteFilter, setRemoteFilter] = useState('');
  const [saving, setSaving] = useState(false);
  const [savedToast, setSavedToast] = useState(false);

  const profiles = useMemo(() => ensureProviderProfiles(draft.model), [draft.model]);
  const activeProfile =
    profiles.find((p) => p.id === draft.model.activeProfileId) ??
    profiles.find((p) => p.protocol === draft.model.provider) ??
    profiles[0]!;
  const editingProfile = editingProfileId ? (profiles.find((p) => p.id === editingProfileId) ?? null) : null;
  const activeCatalog = getProviderCatalog(activeProfile.protocol);

  useEffect(() => {
    setTab(uiSettingsTab);
  }, [uiSettingsTab]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (document.querySelector('[data-glass-select-open="true"]')) return;
        e.preventDefault();
        e.stopPropagation();
        if (editingProfileId) {
          setEditingProfileId(null);
          return;
        }
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose, editingProfileId]);

  const profileIdsKey = useMemo(() => profiles.map((p) => p.id).join('|'), [profiles]);
  useEffect(() => {
    let disposed = false;
    const ids = profileIdsKey ? profileIdsKey.split('|') : [];
    void Promise.all(
      ids.map(async (id) => [id, await babel.getApiKeyStatus(id)] as const),
    ).then((pairs) => {
      if (disposed) return;
      const next: Record<string, ApiKeyStatus> = {};
      for (const [id, status] of pairs) next[id] = status;
      setKeyStatuses(next);
    });
    return () => {
      disposed = true;
    };
  }, [profileIdsKey]);

  useEffect(() => {
    setKeyInput('');
    setKeyError(null);
    setRemoteModels(null);
    setFetchModelsError(null);
    setRemoteFilter('');
  }, [editingProfileId]);

  const setModel = (patch: Partial<AppSettings['model']>) => {
    setDraft((d) => ({ ...d, model: { ...d.model, ...patch } }));
  };

  const setTranslation = (patch: Partial<TranslationConfig>) => {
    setDraft((d) => ({
      ...d,
      translation: normalizeTranslationConfig({ ...normalizeTranslationConfig(d.translation), ...patch }),
    }));
  };

  const setSearch = (patch: Partial<SearchSettings>) => {
    setDraft((d) => ({
      ...d,
      search: { ...normalizeSearchSettings(d.search), ...patch },
    }));
  };

  const setEmbedding = (patch: Partial<EmbeddingSettings>) => {
    setDraft((d) => ({
      ...d,
      embedding: { ...normalizeEmbeddingSettings(d.embedding), ...patch },
    }));
  };

  const setProxy = (patch: Partial<ProxySettings>) => {
    setDraft((d) => {
      const current = d.proxy ?? DEFAULT_PROXY_SETTINGS;
      const nextMode: ProxyMode = patch.mode ?? current.mode;
      const nextUrl =
        patch.url !== undefined
          ? patch.url
          : nextMode === 'custom' && !current.url.trim()
            ? 'http://127.0.0.1:7890'
            : current.url;
      return {
        ...d,
        proxy: { mode: nextMode, url: nextUrl },
      };
    });
  };

  const updateProfile = (profileId: string, updater: (prev: ProviderProfile) => ProviderProfile) => {
    setDraft((d) => {
      const currentProfiles = ensureProviderProfiles(d.model);
      const nextProfiles = currentProfiles.map((p) => (p.id === profileId ? updater(p) : p));
      const updated = nextProfiles.find((p) => p.id === profileId);
      let nextModel: AppSettings['model'] = { ...d.model, providers: nextProfiles };
      if (updated && (d.model.activeProfileId === profileId || (!d.model.activeProfileId && nextProfiles[0]?.id === profileId))) {
        nextModel = {
          ...nextModel,
          provider: updated.protocol,
          baseUrl: updated.baseUrl,
        };
        const activeModel = updated.models.find((m) => m.id === d.model.activeModelId);
        if (activeModel) {
          if (activeModel.modelId.trim()) nextModel.translationModel = activeModel.modelId.trim();
          nextModel.contextWindowTokens = activeModel.contextWindowTokens;
          nextModel.effortPreset = activeModel.effortPreset;
          nextModel.serviceTier = activeModel.serviceTier;
        }
      }
      return { ...d, model: nextModel };
    });
  };

  const addProviderProfile = () => {
    const newId = makeUniqueProfileId(profiles);
    const created: ProviderProfile = {
      id: newId,
      name: `自定义提供商 ${profiles.length + 1}`,
      protocol: 'openai',
      baseUrl: '',
      models: [],
    };
    setDraft((d) => ({
      ...d,
      model: {
        ...d.model,
        providers: [...ensureProviderProfiles(d.model), created],
      },
    }));
    setEditingProfileId(newId);
  };

  const removeProviderProfile = (profileId: string) => {
    if (profiles.length <= 1) return;
    setRemovedKeyScopes((prev) => (prev.includes(profileId) ? prev : [...prev, profileId]));
    setDraft((d) => {
      const nextProfiles = ensureProviderProfiles(d.model).filter((p) => p.id !== profileId);
      const fallback = nextProfiles[0]!;
      let nextModel: AppSettings['model'] = { ...d.model, providers: nextProfiles };
      if (d.model.activeProfileId === profileId) {
        const firstModel = fallback.models[0];
        const fallbackCat = getProviderCatalog(fallback.protocol);
        const fallbackModelId = firstModel?.modelId || fallbackCat.models[0] || '';
        nextModel = {
          ...nextModel,
          activeProfileId: fallback.id,
          activeModelId: firstModel?.id,
          provider: fallback.protocol,
          baseUrl: fallback.baseUrl,
          translationModel: fallbackModelId,
          layoutModel: fallbackModelId,
          contextWindowTokens: firstModel?.contextWindowTokens ?? nextModel.contextWindowTokens,
          effortPreset: firstModel?.effortPreset,
          serviceTier: firstModel?.serviceTier,
        };
      }
      return { ...d, model: nextModel };
    });
    if (editingProfileId === profileId) setEditingProfileId(null);
  };

  const handleFetchRemoteModels = async (profile: ProviderProfile) => {
    if (!babel.fetchRemoteModels) {
      setFetchModelsError('当前运行环境暂不支持在线拉取模型列表，请使用「+ 手动添加」。');
      return;
    }
    setFetchingModels(true);
    setFetchModelsError(null);
    try {
      const list = await babel.fetchRemoteModels({
        provider: profile.protocol,
        baseUrl: profile.baseUrl,
        keyScope: profile.id,
      });
      setRemoteModels(list);
      setRemoteFilter('');
      if (list.length === 0) {
        setFetchModelsError('该接口返回了空模型列表，请检查 Base URL 或手动添加模型。');
      }
    } catch (error) {
      setFetchModelsError(
        error instanceof Error
          ? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
          : String(error),
      );
    } finally {
      setFetchingModels(false);
    }
  };

  const addModelToProfileFromRemote = (profile: ProviderProfile, info: RemoteModelInfo) => {
    updateProfile(profile.id, (prev) => {
      if (prev.models.some((m) => m.modelId === info.id)) return prev;
      const entry = buildSavedModelEntry(prev.protocol, info.id, {
        id: makeUniqueSavedModelId(prev.models, prev.id, info.id),
        profileId: prev.id,
        label: info.displayName || info.id,
        baseUrl: prev.baseUrl.trim() || undefined,
        contextWindowTokens: info.contextWindowTokens,
        effortPreset: info.effortPreset,
      });
      return { ...prev, models: [...prev.models, entry] };
    });
  };

  const addAllFilteredRemoteModels = (profile: ProviderProfile, items: RemoteModelInfo[]) => {
    updateProfile(profile.id, (prev) => {
      const next = [...prev.models];
      for (const info of items) {
        if (next.some((m) => m.modelId === info.id)) continue;
        next.push(
          buildSavedModelEntry(prev.protocol, info.id, {
            id: makeUniqueSavedModelId(next, prev.id, info.id),
            profileId: prev.id,
            label: info.displayName || info.id,
            baseUrl: prev.baseUrl.trim() || undefined,
            contextWindowTokens: info.contextWindowTokens,
            effortPreset: info.effortPreset,
          }),
        );
      }
      return { ...prev, models: next };
    });
  };

  const addBlankModelToProfile = (profile: ProviderProfile) => {
    updateProfile(profile.id, (prev) => {
      const cat = getProviderCatalog(prev.protocol);
      const inferred = inferModelCapabilities(prev.protocol, cat.models[0] ?? '');
      const entry: SavedModelEntry = {
        id: makeUniqueSavedModelId(prev.models, prev.id, `custom-${prev.models.length + 1}`),
        profileId: prev.id,
        label: '',
        provider: prev.protocol,
        modelId: '',
        ...(prev.baseUrl.trim() ? { baseUrl: prev.baseUrl.trim() } : {}),
        contextWindowTokens: inferred.contextWindowTokens,
        effortPreset: inferred.effortPreset,
      };
      return { ...prev, models: [...prev.models, entry] };
    });
  };

  const importDefaultsToProfile = (profile: ProviderProfile) => {
    updateProfile(profile.id, (prev) => {
      const cat = getProviderCatalog(prev.protocol);
      const next = [...prev.models];
      for (const id of cat.models.slice(0, 6)) {
        if (next.some((m) => m.modelId === id)) continue;
        next.push(
          buildSavedModelEntry(prev.protocol, id, {
            id: makeUniqueSavedModelId(next, prev.id, id),
            profileId: prev.id,
            baseUrl: prev.baseUrl.trim() || cat.baseUrl || undefined,
          }),
        );
      }
      return { ...prev, models: next };
    });
  };

  const updateModelInProfile = (profileId: string, modelEntryId: string, patch: Partial<SavedModelEntry>) => {
    updateProfile(profileId, (prev) => ({
      ...prev,
      models: prev.models.map((m) => (m.id === modelEntryId ? { ...m, ...patch } : m)),
    }));
  };

  const removeModelInProfile = (profileId: string, modelEntryId: string) => {
    updateProfile(profileId, (prev) => ({
      ...prev,
      models: prev.models.filter((m) => m.id !== modelEntryId),
    }));
    if (draft.model.activeModelId === modelEntryId) {
      setModel({ activeModelId: undefined });
    }
  };

  const selectActiveModelEntry = (profile: ProviderProfile, entry: SavedModelEntry) => {
    setContextInput(String(entry.contextWindowTokens));
    setDraft((d) => applySelectedModelToSettings(d, profile, entry, true));
  };

  const saveProfileKey = async (profileId: string) => {
    setKeyError(null);
    try {
      const status = await babel.setApiKey(profileId, keyInput);
      setKeyStatuses((prev) => ({ ...prev, [profileId]: status }));
      setKeyInput('');
      await useSettingsStore.getState().refreshKeyStatus();
    } catch (error) {
      setKeyError(
        error instanceof Error
          ? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
          : String(error),
      );
    }
  };

  const clearProfileKey = async (profileId: string) => {
    const status = await babel.clearApiKey(profileId);
    setKeyStatuses((prev) => ({ ...prev, [profileId]: status }));
    await useSettingsStore.getState().refreshKeyStatus();
  };

  // Appearance (Theme & Paper Tone) applies immediately for instant live feedback.
  const applyAppearanceNow = async (patch: Partial<Pick<AppSettings, 'theme' | 'paperTone'>>) => {
    const nextDraft = { ...draft, ...patch };
    setDraft(nextDraft);
    await save({ ...stored, ...patch });
  };

  const normalizedNextModel = useMemo(() => {
    const contextWindowTokens = normalizeContextWindowTokens(
      contextInput.trim() ? Number(contextInput) : undefined,
    );
    const executionLimits = normalizeModelExecutionLimits({
      ...draft.model.executionLimits,
      requestTimeoutMs: executionInput.requestMinutes.trim()
        ? Number(executionInput.requestMinutes) * 60000
        : undefined,
      reviewMaxTurns: executionInput.turns.trim() ? Number(executionInput.turns) : undefined,
      reviewTimeoutMs: executionInput.reviewMinutes.trim()
        ? Number(executionInput.reviewMinutes) * 60000
        : undefined,
      translationMaxOutputTokens: executionInput.translationOutput.trim()
        ? Number(executionInput.translationOutput)
        : undefined,
      reviewMaxOutputTokens: executionInput.reviewOutput.trim()
        ? Number(executionInput.reviewOutput)
        : undefined,
      reviewMaxScreenshots: executionInput.screenshots.trim()
        ? Number(executionInput.screenshots)
        : undefined,
      reviewMaxImageBytes: executionInput.imageMiB.trim()
        ? Number(executionInput.imageMiB) * 1024 * 1024
        : undefined,
      reasoningPolicy: executionInput.reasoningPolicy,
      translationReasoningEffort: executionInput.translationEffort,
      reviewReasoningEffort: executionInput.reviewEffort,
    });
    const cleanedProviders = sanitizeProviderProfiles(ensureProviderProfiles(draft.model));
    const activeId =
      draft.model.activeProfileId && cleanedProviders.some((p) => p.id === draft.model.activeProfileId)
        ? draft.model.activeProfileId
        : cleanedProviders[0]?.id;
    return {
      ...draft.model,
      contextWindowTokens,
      executionLimits,
      providers: cleanedProviders,
      activeProfileId: activeId,
      savedModels: undefined,
    };
  }, [draft.model, contextInput, executionInput]);

  const storedNormalizedModel = useMemo(() => {
    const cleanedProviders = sanitizeProviderProfiles(ensureProviderProfiles(stored.model));
    const activeId =
      stored.model.activeProfileId && cleanedProviders.some((p) => p.id === stored.model.activeProfileId)
        ? stored.model.activeProfileId
        : cleanedProviders[0]?.id;
    return {
      ...stored.model,
      contextWindowTokens: normalizeContextWindowTokens(stored.model.contextWindowTokens),
      executionLimits: normalizeModelExecutionLimits(stored.model.executionLimits),
      providers: cleanedProviders,
      activeProfileId: activeId,
      savedModels: undefined,
    };
  }, [stored.model]);

  const normalizedNextTranslation = useMemo(() => normalizeTranslationConfig(draft.translation), [draft.translation]);
  const storedNormalizedTranslation = useMemo(() => normalizeTranslationConfig(stored.translation), [stored.translation]);
  const normalizedNextSearch = useMemo(() => normalizeSearchSettings(draft.search), [draft.search]);
  const storedNormalizedSearch = useMemo(() => normalizeSearchSettings(stored.search), [stored.search]);
  const normalizedNextEmbedding = useMemo(() => normalizeEmbeddingSettings(draft.embedding), [draft.embedding]);
  const storedNormalizedEmbedding = useMemo(() => normalizeEmbeddingSettings(stored.embedding), [stored.embedding]);
  const normalizedNextProxy = useMemo(() => normalizeProxySettings(draft.proxy), [draft.proxy]);
  const storedNormalizedProxy = useMemo(() => normalizeProxySettings(stored.proxy), [stored.proxy]);

  const modelDirty = useMemo(
    () => JSON.stringify(normalizedNextModel) !== JSON.stringify(storedNormalizedModel),
    [normalizedNextModel, storedNormalizedModel],
  );
  const translationDirty = useMemo(
    () => JSON.stringify(normalizedNextTranslation) !== JSON.stringify(storedNormalizedTranslation),
    [normalizedNextTranslation, storedNormalizedTranslation],
  );
  const searchDirty = useMemo(
    () => JSON.stringify(normalizedNextSearch) !== JSON.stringify(storedNormalizedSearch),
    [normalizedNextSearch, storedNormalizedSearch],
  );
  const embeddingDirty = useMemo(
    () => JSON.stringify(normalizedNextEmbedding) !== JSON.stringify(storedNormalizedEmbedding),
    [normalizedNextEmbedding, storedNormalizedEmbedding],
  );
  const proxyDirty = useMemo(
    () => JSON.stringify(normalizedNextProxy) !== JSON.stringify(storedNormalizedProxy),
    [normalizedNextProxy, storedNormalizedProxy],
  );
  const hasUnsavedChanges = modelDirty || translationDirty || searchDirty || embeddingDirty || proxyDirty;

  const applyModelChanges = async () => {
    setSaving(true);
    try {
      const prevDefault = storedNormalizedSearch.enabledByDefault;
      await save({
        ...stored,
        theme: draft.theme,
        paperTone: draft.paperTone,
        model: normalizedNextModel,
        translation: normalizedNextTranslation,
        search: normalizedNextSearch,
        embedding: normalizedNextEmbedding,
        proxy: normalizedNextProxy,
      });
      if (normalizedNextSearch.enabledByDefault !== prevDefault) {
        useAgentStore.getState().setWebSearchEnabled(normalizedNextSearch.enabledByDefault);
      }
      for (const scope of removedKeyScopes) {
        if (!normalizedNextModel.providers.some((p) => p.id === scope)) {
          await babel.clearApiKey(scope).catch(() => undefined);
        }
      }
      setRemovedKeyScopes([]);
      setSavedToast(true);
      setTimeout(() => setSavedToast(false), 1800);
    } finally {
      setSaving(false);
    }
  };

  const resetModelDraft = () => {
    setDraft(initialDraftFromStored(stored));
    setRemovedKeyScopes([]);
    setEditingProfileId(null);
    setContextInput(String(stored.model.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS));
    setExecutionInput(buildExecutionInput(stored));
    setRemoteModels(null);
    setFetchModelsError(null);
  };

  const navItems: Array<{ id: SettingsTab; label: string }> = [
    { id: 'appearance', label: '外观与布局' },
    { id: 'models', label: '模型服务' },
    { id: 'search', label: '检索与联网' },
    ...(hasEngineApi ? [{ id: 'memory' as const, label: '记忆与技能' }] : []),
    { id: 'translation', label: '翻译与排版' },
    ...(hasEngineApi ? [{ id: 'library' as const, label: '文档库与存储' }] : []),
    { id: 'shortcuts', label: '快捷键与关于' },
  ];

  return createPortal(
    <div className="settings-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="settings-window liquid-glass liquid-sheet" role="dialog" aria-label="设置">
        {/* Left Navigation Rail */}
        <aside className="settings-nav">
          <div className="settings-nav-section">设置</div>
          <nav className="settings-nav-list" role="tablist" aria-orientation="vertical">
            {navItems.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={tab === item.id}
                className={`settings-nav-item tactile${tab === item.id ? ' on' : ''}`}
                onClick={() => {
                  setTab(item.id);
                  setUi({ settingsTab: item.id });
                }}
              >
                <span>{item.label}</span>
                {((item.id === 'models' && modelDirty) || (item.id === 'search' && searchDirty)) && (
                  <span className="settings-nav-dot" aria-hidden="true" />
                )}
              </button>
            ))}
          </nav>

          <div className="settings-nav-foot">
            <div className="settings-foot-brand">
              <span className="settings-foot-avatar">
                <IconBrandFolio size={14} />
              </span>
              <div className="settings-foot-meta">
                <span className="settings-foot-title">{stored.model.translationModel || 'BabelPaper'}</span>
                <span className="settings-foot-sub">
                  <span className={`dot ${storedKeyStatus.configured ? 'ok' : 'off'}`} />
                  {storedKeyStatus.configured ? '密钥已加密就绪' : '尚未配置 API Key'}
                </span>
              </div>
            </div>
          </div>
        </aside>

        {/* Right Detail Stage */}
        <div className="settings-main">
          <button type="button" className="settings-close-btn capsule-icon-btn tactile" aria-label="关闭设置" onClick={onClose}>
            <IconClose size={15} />
          </button>

          <div className="settings-scroll">
            <div className="settings-content">
              {tab === 'appearance' && (
                <section className="st-pane">
                  <header className="st-header">
                    <h2>外观与布局</h2>
                  </header>

                  <div className="st-block">
                    <div className="st-block-title">阅读工作台布局</div>
                    <div className="st-layout-cards">
                      <button
                        type="button"
                        className={`st-layout-card tactile${workspaceMode !== 'split' ? ' on' : ''}`}
                        onClick={() => setUi({ workspaceMode: 'reader' })}
                      >
                        <span className="st-layout-icon">
                          <IconBook size={18} />
                        </span>
                        <strong>沉浸对开 · 灵动胶囊</strong>
                      </button>

                      <button
                        type="button"
                        className={`st-layout-card tactile${workspaceMode === 'split' ? ' on' : ''}`}
                        onClick={() => setUi({ workspaceMode: 'split', agentSheetOpen: false })}
                      >
                        <span className="st-layout-icon">
                          <IconColumns size={18} />
                        </span>
                        <strong>并排分栏 · 边读边问</strong>
                      </button>
                    </div>
                  </div>

                  <div className="st-block">
                    <div className="st-block-title">主题模式</div>
                    <div className="st-group">
                      <div className="st-row">
                        <div className="st-row-text">
                          <strong>界面明暗主题</strong>
                        </div>
                        <div className="st-seg-pills">
                          {(
                            [
                              ['system', '跟随系统'],
                              ['light', '浅色'],
                              ['dark', '深色'],
                            ] as const
                          ).map(([id, label]) => (
                            <button
                              key={id}
                              type="button"
                              className={`st-seg-btn tactile${draft.theme === id ? ' on' : ''}`}
                              onClick={() => void applyAppearanceNow({ theme: id })}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                  </div>

                  <div className="st-block">
                    <div className="st-block-title">护眼亮度调节</div>
                    <div className="st-group">
                      {(() => {
                        const lightVal = clampBrightness(stored.lightBrightness, DEFAULT_LIGHT_BRIGHTNESS);
                        const darkVal = clampBrightness(stored.darkBrightness, DEFAULT_DARK_BRIGHTNESS);
                        return (
                          <>
                            <div className="st-row">
                              <div className="st-row-text">
                                <strong>浅色模式亮度</strong>
                              </div>
                              <div className="st-brightness-ctl">
                                <input
                                  type="range"
                                  className="st-range"
                                  aria-label="浅色模式亮度"
                                  min={MIN_BRIGHTNESS}
                                  max={MAX_BRIGHTNESS}
                                  step={1}
                                  value={lightVal}
                                  onPointerDown={() => setBrightnessDragging(true)}
                                  onChange={(e) => previewBrightness('light', Number(e.target.value))}
                                  onPointerUp={(e) => {
                                    setBrightnessDragging(false);
                                    const nextVal = clampBrightness(
                                      Number((e.target as HTMLInputElement).value),
                                      DEFAULT_LIGHT_BRIGHTNESS,
                                    );
                                    void save({ ...useSettingsStore.getState().settings, lightBrightness: nextVal });
                                  }}
                                  onKeyUp={(e) => {
                                    const nextVal = clampBrightness(
                                      Number((e.target as HTMLInputElement).value),
                                      DEFAULT_LIGHT_BRIGHTNESS,
                                    );
                                    void save({ ...useSettingsStore.getState().settings, lightBrightness: nextVal });
                                  }}
                                  onBlur={() => setBrightnessDragging(false)}
                                />
                                <span className="st-brightness-val">{lightVal}%</span>
                              </div>
                            </div>

                            <div className="st-row">
                              <div className="st-row-text">
                                <strong>深色模式亮度</strong>
                              </div>
                              <div className="st-brightness-ctl">
                                <input
                                  type="range"
                                  className="st-range"
                                  aria-label="深色模式亮度"
                                  min={MIN_BRIGHTNESS}
                                  max={MAX_BRIGHTNESS}
                                  step={1}
                                  value={darkVal}
                                  onPointerDown={() => setBrightnessDragging(true)}
                                  onChange={(e) => previewBrightness('dark', Number(e.target.value))}
                                  onPointerUp={(e) => {
                                    setBrightnessDragging(false);
                                    const nextVal = clampBrightness(
                                      Number((e.target as HTMLInputElement).value),
                                      DEFAULT_DARK_BRIGHTNESS,
                                    );
                                    void save({ ...useSettingsStore.getState().settings, darkBrightness: nextVal });
                                  }}
                                  onKeyUp={(e) => {
                                    const nextVal = clampBrightness(
                                      Number((e.target as HTMLInputElement).value),
                                      DEFAULT_DARK_BRIGHTNESS,
                                    );
                                    void save({ ...useSettingsStore.getState().settings, darkBrightness: nextVal });
                                  }}
                                  onBlur={() => setBrightnessDragging(false)}
                                />
                                <span className="st-brightness-val">{darkVal}%</span>
                              </div>
                            </div>
                          </>
                        );
                      })()}
                    </div>
                  </div>

                  <div className="st-block">
                    <div className="st-block-title">护眼纸张色调（浅色模式）</div>
                    <div className="st-paper-grid">
                      {PAPER_TONES.map((tone) => (
                        <button
                          key={tone.id}
                          type="button"
                          className={`st-paper-card tactile${draft.paperTone === tone.id ? ' on' : ''}`}
                          onClick={() => void applyAppearanceNow({ paperTone: tone.id })}
                        >
                          <span className="st-paper-swatch" style={{ background: tone.swatch }} />
                          <strong>{tone.label}</strong>
                          <span>{tone.desc}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                </section>
              )}

              {tab === 'models' && (
                <section className="st-pane">
                  {!editingProfile ? (
                    <>
                      <header className="st-header">
                        <h2>模型服务</h2>
                      </header>

                      <div className="st-block">
                        <div className="st-prov-list">
                          {profiles.map((prof) => {
                            const status = keyStatuses[prof.id];
                            const isActive = prof.id === activeProfile.id;
                            const monogram = (prof.name.trim()[0] ?? PROVIDER_SHORT_LABELS[prof.protocol][0] ?? 'M').toUpperCase();
                            return (
                              <div key={prof.id} className={`st-prov-card${isActive ? ' active' : ''}`}>
                                <div className={`st-prov-avatar${isActive ? ' active' : ''}`} aria-hidden="true">
                                  {monogram}
                                </div>
                                <div className="st-prov-info">
                                  <div className="st-prov-title-row">
                                    <strong>{prof.name.trim() || PROVIDER_SHORT_LABELS[prof.protocol]}</strong>
                                    <span className="st-prov-badge">{PROVIDER_SHORT_LABELS[prof.protocol]}</span>
                                    <span
                                      className={`st-prov-dot ${status?.configured ? 'ok' : 'off'}`}
                                      title={status?.configured ? `已加密保存 ••••${status.hint}` : '尚未配置 API Key'}
                                    />
                                    {isActive && <span className="st-prov-active-tag">使用中</span>}
                                  </div>
                                  <div className="st-prov-sub">
                                    <span className="st-prov-url">{prof.baseUrl.trim() || '官方默认地址'}</span>
                                    <span>·</span>
                                    <span>{prof.models.length > 0 ? `${prof.models.length} 个模型` : '内置模型目录'}</span>
                                  </div>
                                </div>
                                <div className="st-prov-actions">
                                  <button
                                    type="button"
                                    className="st-pill-btn tactile"
                                    onClick={() => setEditingProfileId(prof.id)}
                                  >
                                    编辑
                                  </button>
                                  {profiles.length > 1 && (
                                    <button
                                      type="button"
                                      className="st-prov-del-btn tactile"
                                      onClick={() => removeProviderProfile(prof.id)}
                                    >
                                      删除
                                    </button>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>

                        <button
                          type="button"
                          className="st-add-prov-btn tactile"
                          onClick={addProviderProfile}
                        >
                          <IconPlus size={14} />
                          <span>添加模型提供商</span>
                        </button>
                      </div>

                      <div className="st-block">
                        <div className="st-block-title">当前默认分配（{activeProfile.name.trim() || PROVIDER_SHORT_LABELS[activeProfile.protocol]}）</div>
                        <div className="st-group">
                          <ModelRow
                            title="翻译与对话模型"
                            desc="用于按页结构保持翻译与 Document Agent 溯源问答，也可在输入框右下角随时跨分组切换。"
                            value={draft.model.translationModel}
                            options={Array.from(
                              new Set([
                                ...activeProfile.models.map((m) => m.modelId).filter(Boolean),
                                ...activeCatalog.models,
                              ]),
                            )}
                            onChange={(v) => setModel({ translationModel: v })}
                          />
                          <ModelRow
                            title="排版与视觉审校模型"
                            desc="当前页优先；译后优化双栏排版并在开启时执行截图审校。"
                            value={draft.model.layoutModel}
                            options={Array.from(
                              new Set([
                                ...activeProfile.models.map((m) => m.modelId).filter(Boolean),
                                ...activeCatalog.models,
                              ]),
                            )}
                            onChange={(v) => setModel({ layoutModel: v })}
                          />
                        </div>
                      </div>
                    </>
                  ) : (() => {
                    const editCat = getProviderCatalog(editingProfile.protocol);
                    const editKeyStatus = keyStatuses[editingProfile.id] ?? null;
                    const filteredRemote =
                      remoteModels?.filter((m) =>
                        !remoteFilter.trim()
                          ? true
                          : m.id.toLowerCase().includes(remoteFilter.trim().toLowerCase()),
                      ) ?? [];
                    return (
                      <>
                        <div className="st-editor-bar">
                          <button
                            type="button"
                            className="st-back-link tactile"
                            onClick={() => setEditingProfileId(null)}
                          >
                            <IconChevronLeft size={15} />
                            <span>返回提供商列表</span>
                          </button>
                          <span className="st-editor-badge">{PROVIDER_SHORT_LABELS[editingProfile.protocol]}</span>
                        </div>

                        <header className="st-header st-header-compact">
                          <h2>{editingProfile.name.trim() || '新建模型提供商'}</h2>
                        </header>

                        <div className="st-block">
                          <div className="st-block-title">连接与认证</div>
                          <div className="st-group">
                            <div className="st-row">
                              <div className="st-row-text">
                                <strong>提供商名称</strong>
                              </div>
                              <input
                                className="st-input compact"
                                placeholder="例如：OpenAI 官方 / 主力中转"
                                value={editingProfile.name}
                                onChange={(e) =>
                                  updateProfile(editingProfile.id, (p) => ({ ...p, name: e.target.value }))
                                }
                                spellCheck={false}
                              />
                            </div>

                            <div className="st-row">
                              <div className="st-row-text">
                                <strong>协议适配器</strong>
                              </div>
                              <GlassSelect
                                variant="pill"
                                align="right"
                                menuMinWidth={276}
                                ariaLabel="协议适配器"
                                value={editingProfile.protocol}
                                options={PROTOCOL_OPTIONS}
                                onChange={(nextProtocol) => {
                                  const nextCat = getProviderCatalog(nextProtocol);
                                  setRemoteModels(null);
                                  setFetchModelsError(null);
                                  updateProfile(editingProfile.id, (p) => {
                                    const prevCat = getProviderCatalog(p.protocol);
                                    const trimmed = p.baseUrl.trim();
                                    const isPrevDefault =
                                      !trimmed || (Boolean(prevCat.baseUrl) && trimmed === prevCat.baseUrl);
                                    const nextBaseUrl = isPrevDefault ? (nextCat.baseUrl || '') : p.baseUrl;
                                    return {
                                      ...p,
                                      protocol: nextProtocol,
                                      baseUrl: nextBaseUrl,
                                      models: p.models.map((m) => ({
                                        ...m,
                                        provider: nextProtocol,
                                        baseUrl: nextBaseUrl.trim() || undefined,
                                      })),
                                    };
                                  });
                                }}
                              />
                            </div>

                            <div className="st-row">
                              <div className="st-row-text">
                                <strong>常用预设</strong>
                              </div>
                              <div className="st-inline-actions">
                                {(
                                  [
                                    { label: 'DeepSeek', name: 'DeepSeek', protocol: 'deepseek' as const, baseUrl: 'https://api.deepseek.com' },
                                    { label: 'StepFun', name: 'StepFun', protocol: 'stepfun' as const, baseUrl: 'https://api.stepfun.com/v1' },
                                    { label: 'Anthropic', name: 'Anthropic', protocol: 'anthropic' as const, baseUrl: '' },
                                    { label: 'Gemini', name: 'Gemini', protocol: 'gemini' as const, baseUrl: '' },
                                  ] as const
                                ).map((preset) => (
                                  <button
                                    key={preset.label}
                                    type="button"
                                    className="st-pill-btn compact tactile"
                                    onClick={() =>
                                      updateProfile(editingProfile.id, (p) => ({
                                        ...p,
                                        name: p.name.startsWith('自定义提供商') || !p.name.trim() ? preset.name : p.name,
                                        protocol: preset.protocol,
                                        baseUrl: preset.baseUrl,
                                        models: p.models.map((m) => ({ ...m, provider: preset.protocol })),
                                      }))
                                    }
                                  >
                                    {preset.label}
                                  </button>
                                ))}
                              </div>
                            </div>

                            <div className="st-row st-row-stack">
                              <div className="st-row-text">
                                <strong>API Key</strong>
                              </div>
                              <div className="st-key-bar">
                                {editKeyStatus?.configured ? (
                                  <>
                                    <span className="key-set">
                                      <IconKey size={13} /> 已加密保存 ••••{editKeyStatus.hint}
                                    </span>
                                    <button
                                      type="button"
                                      className="st-pill-btn tactile"
                                      onClick={() => void clearProfileKey(editingProfile.id)}
                                    >
                                      移除密钥
                                    </button>
                                  </>
                                ) : (
                                  <>
                                    <input
                                      type="password"
                                      className="st-input"
                                      placeholder={editCat.hint}
                                      value={keyInput}
                                      onChange={(e) => setKeyInput(e.target.value)}
                                      autoComplete="off"
                                      spellCheck={false}
                                    />
                                    <button
                                      type="button"
                                      className="st-pill-btn primary tactile"
                                      disabled={!keyInput.trim()}
                                      onClick={() => void saveProfileKey(editingProfile.id)}
                                    >
                                      保存密钥
                                    </button>
                                  </>
                                )}
                              </div>
                              {keyError && <span className="field-error">{keyError}</span>}
                              {editKeyStatus && !editKeyStatus.encryptionAvailable && (
                                <span className="field-error">系统密钥存储不可用，无法安全保存 Key。</span>
                              )}
                            </div>

                            <div className="st-row st-row-stack">
                              <div className="st-row-text">
                                <strong>Base URL</strong>
                              </div>
                              <input
                                className="st-input"
                                placeholder={
                                  editingProfile.protocol === 'openai-compatible'
                                    ? '填写服务商 Base URL（如 https://.../v1）'
                                    : '留空使用官方默认地址'
                                }
                                value={editingProfile.baseUrl}
                                onChange={(e) =>
                                  updateProfile(editingProfile.id, (p) => ({ ...p, baseUrl: e.target.value }))
                                }
                                spellCheck={false}
                              />
                            </div>
                          </div>
                        </div>

                        <div className="st-block">
                          <div className="st-block-head">
                            <div className="st-block-title">该分组下的模型列表</div>
                            <div className="st-inline-actions">
                              <button
                                type="button"
                                className="st-pill-btn tactile"
                                disabled={fetchingModels}
                                onClick={() => void handleFetchRemoteModels(editingProfile)}
                                title="使用当前提供商的 API Key 与 Base URL 在线拉取可用模型 ID"
                              >
                                <IconDownload size={13} />
                                <span>{fetchingModels ? '获取中…' : '获取模型列表'}</span>
                              </button>
                              <button
                                type="button"
                                className="st-pill-btn tactile"
                                onClick={() => addBlankModelToProfile(editingProfile)}
                                title="手动添加一条自定义模型"
                              >
                                <IconPlus size={13} />
                                <span>手动添加</span>
                              </button>
                            </div>
                          </div>

                          {fetchModelsError && <div className="st-fetch-error">{fetchModelsError}</div>}

                          {remoteModels !== null && (
                            <div className="st-remote-tray">
                              <div className="st-remote-head">
                                <input
                                  className="st-input st-remote-search"
                                  placeholder="筛选获取到的模型 ID（如 gpt / claude / deepseek / gemini）…"
                                  value={remoteFilter}
                                  onChange={(e) => setRemoteFilter(e.target.value)}
                                  spellCheck={false}
                                />
                                <span className="st-remote-count">共 {filteredRemote.length} 个</span>
                                {filteredRemote.length > 0 && filteredRemote.length <= 25 && (
                                  <button
                                    type="button"
                                    className="st-pill-btn compact tactile"
                                    onClick={() => addAllFilteredRemoteModels(editingProfile, filteredRemote)}
                                  >
                                    全部加入
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="st-pill-btn compact tactile"
                                  onClick={() => setRemoteModels(null)}
                                >
                                  收起
                                </button>
                              </div>
                              <div className="st-remote-list">
                                {filteredRemote.slice(0, 80).map((info) => {
                                  const alreadyAdded = editingProfile.models.some((m) => m.modelId === info.id);
                                  return (
                                    <div key={info.id} className="st-remote-item">
                                      <div className="st-remote-meta">
                                        <strong>{info.id}</strong>
                                        <span>
                                          {formatContextShort(info.contextWindowTokens)} ·{' '}
                                          {EFFORT_PRESET_LABELS[info.effortPreset]}
                                        </span>
                                      </div>
                                      <button
                                        type="button"
                                        className={`st-pill-btn compact tactile${alreadyAdded ? ' added' : ''}`}
                                        disabled={alreadyAdded}
                                        onClick={() => addModelToProfileFromRemote(editingProfile, info)}
                                      >
                                        {alreadyAdded ? (
                                          <>
                                            <IconCheck size={12} />
                                            <span>已添加</span>
                                          </>
                                        ) : (
                                          <>
                                            <IconPlus size={12} />
                                            <span>添加</span>
                                          </>
                                        )}
                                      </button>
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          )}

                          <div className="st-group st-model-list-card">
                            {editingProfile.models.length === 0 ? (
                              <div className="st-row">
                                <div className="st-row-text">
                                  <strong>尚未添加自定义模型</strong>
                                  <span>留空时默认展示该协议内置模型；点击「获取模型列表」或「导入常用模型」即可自定义参数。</span>
                                </div>
                                <button
                                  type="button"
                                  className="st-pill-btn tactile"
                                  onClick={() => importDefaultsToProfile(editingProfile)}
                                >
                                  导入常用模型
                                </button>
                              </div>
                            ) : (
                              <div className="st-model-table">
                                <div className="st-model-table-head">
                                  <span>菜单显示名</span>
                                  <span>实际请求模型</span>
                                  <span>上下文窗口</span>
                                  <span>思考等级</span>
                                  <span aria-hidden="true" />
                                </div>
                                {editingProfile.models.map((entry) => {
                                  const isCurrent =
                                    draft.model.activeProfileId === editingProfile.id &&
                                    (draft.model.activeModelId === entry.id ||
                                      (!draft.model.activeModelId && entry.modelId === draft.model.translationModel));
                                  const showSpeed = entrySupportsServiceTier(entry);
                                  return (
                                    <div key={entry.id} className={`st-model-entry${isCurrent ? ' active' : ''}`}>
                                      <div className="st-model-entry-grid">
                                        <input
                                          className="st-cell-input"
                                          placeholder="显示名称"
                                          value={entry.label}
                                          onChange={(e) =>
                                            updateModelInProfile(editingProfile.id, entry.id, { label: e.target.value })
                                          }
                                          spellCheck={false}
                                        />
                                        <input
                                          className="st-cell-input mono"
                                          placeholder="model-id"
                                          value={entry.modelId}
                                          onChange={(e) => {
                                            const nextId = e.target.value;
                                            const patch: Partial<SavedModelEntry> = { modelId: nextId };
                                            if (!entry.label || entry.label === entry.modelId) {
                                              patch.label = nextId;
                                            }
                                            updateModelInProfile(editingProfile.id, entry.id, patch);
                                          }}
                                          onBlur={() => {
                                            if (!entry.modelId.trim()) return;
                                            const inferred = inferModelCapabilities(editingProfile.protocol, entry.modelId);
                                            if (!entry.label.trim()) {
                                              updateModelInProfile(editingProfile.id, entry.id, {
                                                label: entry.modelId.trim(),
                                                contextWindowTokens: entry.contextWindowTokens || inferred.contextWindowTokens,
                                              });
                                            }
                                          }}
                                          spellCheck={false}
                                        />
                                        <input
                                          type="number"
                                          className="st-cell-input mono num"
                                          min={32000}
                                          max={DEFAULT_CONTEXT_WINDOW_TOKENS}
                                          step={1000}
                                          value={entry.contextWindowTokens}
                                          onChange={(e) =>
                                            updateModelInProfile(editingProfile.id, entry.id, {
                                              contextWindowTokens: Number(e.target.value) || entry.contextWindowTokens,
                                            })
                                          }
                                          onBlur={() =>
                                            updateModelInProfile(editingProfile.id, entry.id, {
                                              contextWindowTokens: normalizeContextWindowTokens(entry.contextWindowTokens),
                                            })
                                          }
                                        />
                                        <GlassSelect
                                          variant="cell"
                                          align="right"
                                          menuMinWidth={184}
                                          ariaLabel="思考等级"
                                          value={entry.effortPreset}
                                          options={EFFORT_PRESET_OPTIONS}
                                          onChange={(effortPreset) =>
                                            updateModelInProfile(editingProfile.id, entry.id, { effortPreset })
                                          }
                                        />
                                        <button
                                          type="button"
                                          className="st-cell-del tactile"
                                          title="删除该模型"
                                          aria-label={`删除 ${entry.label || entry.modelId}`}
                                          onClick={() => removeModelInProfile(editingProfile.id, entry.id)}
                                        >
                                          <IconTrash size={14} />
                                        </button>
                                      </div>

                                      <div className="st-model-entry-meta">
                                        {showSpeed && (
                                          <div className="st-model-tier-ctl">
                                            <span>速度档位</span>
                                            <GlassSelect
                                              variant="compact"
                                              align="left"
                                              menuMinWidth={168}
                                              ariaLabel="速度档位"
                                              value={entry.serviceTier ?? 'default'}
                                              options={SERVICE_TIER_OPTIONS}
                                              onChange={(v) =>
                                                updateModelInProfile(editingProfile.id, entry.id, {
                                                  serviceTier: v === 'default' ? undefined : v,
                                                })
                                              }
                                            />
                                          </div>
                                        )}
                                        <button
                                          type="button"
                                          className={`st-model-use-btn${isCurrent ? ' on' : ''}`}
                                          disabled={isCurrent || !entry.modelId.trim()}
                                          onClick={() => selectActiveModelEntry(editingProfile, entry)}
                                        >
                                          {isCurrent ? '当前启用' : '设为当前'}
                                        </button>
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        </div>
                      </>
                    );
                  })()}
                </section>
              )}

              {tab === 'search' && (
                <SearchSettingsSection
                  search={normalizedNextSearch}
                  embedding={normalizedNextEmbedding}
                  proxy={draft.proxy ?? DEFAULT_PROXY_SETTINGS}
                  onChange={setSearch}
                  onEmbeddingChange={setEmbedding}
                  onProxyChange={setProxy}
                />
              )}

              {tab === 'translation' && (
                <section className="st-pane">
                  <header className="st-header">
                    <h2>翻译与排版</h2>
                  </header>

                  <div className="st-block">
                    <div className="st-block-title">语言与风格</div>
                    <div className="st-group">
                      <div className="st-row">
                        <div className="st-row-text">
                          <strong>源语言</strong>
                        </div>
                        <select
                          className="st-input"
                          style={{ width: 170 }}
                          aria-label="源语言"
                          value={normalizedNextTranslation.sourceLang}
                          onChange={(e) => setTranslation({ sourceLang: e.target.value })}
                        >
                          {SUPPORTED_SOURCE_LANGUAGES.map((lang) => (
                            <option key={lang.code} value={lang.code}>
                              {lang.label}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className="st-row">
                        <div className="st-row-text">
                          <strong>目标语言</strong>
                        </div>
                        <select
                          className="st-input"
                          style={{ width: 170 }}
                          aria-label="目标语言"
                          value={normalizedNextTranslation.targetLang}
                          onChange={(e) => setTranslation({ targetLang: e.target.value })}
                        >
                          {SUPPORTED_TARGET_LANGUAGES.map((lang) => (
                            <option key={lang.code} value={lang.code}>
                              {lang.label}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className="st-row">
                        <div className="st-row-text">
                          <strong>译文风格</strong>
                        </div>
                        <div className="st-seg-pills">
                          {TRANSLATION_STYLE_PRESETS.map((preset) => (
                            <button
                              key={preset.id}
                              type="button"
                              title={preset.description}
                              className={`st-seg-btn tactile${normalizedNextTranslation.style === preset.id ? ' on' : ''}`}
                              onClick={() => setTranslation({ style: preset.id })}
                            >
                              {preset.label}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="st-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
                        <div className="st-row-text">
                          <strong>自定义翻译要求（可选）</strong>
                        </div>
                        <textarea
                          className="st-input"
                          rows={2}
                          maxLength={MAX_CUSTOM_TRANSLATION_INSTRUCTIONS}
                          placeholder="输入附加翻译要求"
                          value={normalizedNextTranslation.customInstructions}
                          onChange={(e) => setTranslation({ customInstructions: e.target.value })}
                        />
                      </div>
                    </div>
                  </div>

                  <GlobalGlossarySection />

                  <div className="st-block">
                    <div className="st-block-title">排版与审校</div>
                    <div className="st-group">
                      <ToggleRow
                        title="AI 辅助结构排版"
                        checked={draft.model.modelLayout ?? true}
                        onChange={(v) => setModel({ modelLayout: v })}
                      />
                      <ToggleRow
                        title="首次解析检查复杂源页"
                        checked={draft.model.sourceLayoutRepair ?? false}
                        onChange={(v) => setModel({ sourceLayoutRepair: v })}
                      />
                      <ToggleRow
                        title="译后视觉截图审校"
                        checked={draft.model.visualReview ?? true}
                        onChange={(v) => setModel({ visualReview: v })}
                      />
                    </div>
                  </div>

                  <div className="st-block">
                    <div className="st-block-title">并发与推理</div>
                    <div className="st-group">
                      <div className="st-row">
                        <div className="st-row-text">
                          <strong>同时翻译并发块数</strong>
                        </div>
                        <input
                          type="number"
                          className="st-num-input"
                          min={1}
                          max={16}
                          value={draft.model.concurrency}
                          onChange={(e) =>
                            setModel({ concurrency: Math.max(1, Math.min(16, Number(e.target.value) || 1)) })
                          }
                        />
                      </div>

                      <div className="st-row">
                        <div className="st-row-text">
                          <strong>推理强度策略</strong>
                        </div>
                        <div className="st-seg-pills">
                          {(
                            [
                              ['adaptive', '自动调节'],
                              ['fixed', '固定强度'],
                            ] as const
                          ).map(([id, label]) => (
                            <button
                              key={id}
                              type="button"
                              className={`st-seg-btn tactile${executionInput.reasoningPolicy === id ? ' on' : ''}`}
                              onClick={() => setExecutionInput((v) => ({ ...v, reasoningPolicy: id }))}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                      </div>

                      {(['translation', 'review'] as const).map((phase) => (
                        <div className="st-row" key={phase}>
                          <div className="st-row-text">
                            <strong>
                              {phase === 'translation' ? '翻译推理' : '审校推理'}
                              {executionInput.reasoningPolicy === 'adaptive' ? '上限' : '强度'}
                            </strong>
                          </div>
                          <div className="st-seg-pills">
                            {(
                              [
                                ['off', '关闭'],
                                ['low', '低'],
                                ['medium', '中'],
                                ['high', '高'],
                                ['xhigh', 'Max'],
                              ] as const
                            ).map(([id, label]) => (
                              <button
                                key={id}
                                type="button"
                                className={`st-seg-btn tactile${executionInput[`${phase}Effort`] === id ? ' on' : ''}`}
                                onClick={() =>
                                  setExecutionInput((v) => ({
                                    ...v,
                                    [`${phase}Effort`]: id,
                                  }))
                                }
                              >
                                {label}
                              </button>
                            ))}
                          </div>
                        </div>
                      ))}

                      {/* Collapsible Advanced Disclosure Row (matches reference `Advanced >`) */}
                      <button
                        type="button"
                        className="st-disclosure-row"
                        aria-expanded={advancedOpen}
                        onClick={() => setAdvancedOpen((v) => !v)}
                      >
                        <span>高级预算与超时配置</span>
                        {advancedOpen ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
                      </button>

                      {advancedOpen && (
                        <div className="st-advanced-grid">
                          <NumberField
                            label="上下文上限（token）"
                            min={32000}
                            max={DEFAULT_CONTEXT_WINDOW_TOKENS}
                            step={1000}
                            value={contextInput}
                            onChange={setContextInput}
                            onBlur={() =>
                              setContextInput(
                                String(normalizeContextWindowTokens(contextInput.trim() ? Number(contextInput) : undefined)),
                              )
                            }
                          />
                          <NumberField
                            label="翻译输出上限（含思考）"
                            min={1024}
                            max={MAX_MODEL_OUTPUT_TOKENS}
                            step={1024}
                            value={executionInput.translationOutput}
                            onChange={(val) => setExecutionInput((v) => ({ ...v, translationOutput: val }))}
                          />
                          <NumberField
                            label="审校输出上限（含思考）"
                            min={1024}
                            max={MAX_MODEL_OUTPUT_TOKENS}
                            step={1024}
                            value={executionInput.reviewOutput}
                            onChange={(val) => setExecutionInput((v) => ({ ...v, reviewOutput: val }))}
                          />
                          <NumberField
                            label="单次请求超时（分钟）"
                            min={0.5}
                            max={30}
                            step={0.5}
                            value={executionInput.requestMinutes}
                            onChange={(val) => setExecutionInput((v) => ({ ...v, requestMinutes: val }))}
                          />
                          <NumberField
                            label="每批审校最大交互轮次"
                            min={10}
                            max={100}
                            step={1}
                            value={executionInput.turns}
                            onChange={(val) => setExecutionInput((v) => ({ ...v, turns: val }))}
                          />
                          <NumberField
                            label="每批审校最长等待（分钟）"
                            min={15}
                            max={480}
                            step={5}
                            value={executionInput.reviewMinutes}
                            onChange={(val) => setExecutionInput((v) => ({ ...v, reviewMinutes: val }))}
                          />
                          <NumberField
                            label="每批审校截图预算（张）"
                            min={12}
                            max={60}
                            step={1}
                            value={executionInput.screenshots}
                            onChange={(val) => setExecutionInput((v) => ({ ...v, screenshots: val }))}
                          />
                          <NumberField
                            label="累计截图预算（MiB）"
                            min={16}
                            max={128}
                            step={4}
                            value={executionInput.imageMiB}
                            onChange={(val) => setExecutionInput((v) => ({ ...v, imageMiB: val }))}
                          />
                        </div>
                      )}
                    </div>
                  </div>
                </section>
              )}

              {tab === 'memory' && hasEngineApi && <MemorySkillsSection />}

              {tab === 'library' && hasEngineApi && <LibrarySection />}

              {tab === 'shortcuts' && (
                <section className="st-pane">
                  <header className="st-header">
                    <h2>快捷键与关于</h2>
                  </header>

                  {SHORTCUT_GROUPS.map((group) => (
                    <div className="st-block" key={group.title}>
                      <div className="st-block-title">{group.title}</div>
                      <div className="st-group">
                        {group.items.map((item) => (
                          <div className="st-row" key={item.label}>
                            <div className="st-row-text">
                              <strong>{item.label}</strong>
                            </div>
                            <div className="st-kbd-group">
                              {item.keys.map((k) => (
                                <kbd key={k} className="st-kbd">
                                  {k}
                                </kbd>
                              ))}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}

                  <UpdateSection />
                </section>
              )}
            </div>
          </div>

          {/* Floating Save Bar (appears smoothly whenever Model / Search / Translation fields have unsaved edits) */}
          {(hasUnsavedChanges || savedToast) && (
            <div className="settings-save-bar liquid-glass">
              {savedToast && !hasUnsavedChanges ? (
                <span className="settings-save-ok">
                  <IconCheck size={14} /> 配置已保存并立即生效
                </span>
              ) : (
                <>
                  <span className="settings-save-hint">你有尚未保存的配置更改</span>
                  <div className="settings-save-actions">
                    <button type="button" className="st-pill-btn tactile" disabled={saving} onClick={resetModelDraft}>
                      还原
                    </button>
                    <button
                      type="button"
                      className="st-pill-btn primary tactile"
                      disabled={saving}
                      onClick={() => void applyModelChanges()}
                    >
                      {saving ? '保存中…' : '保存更改'}
                    </button>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

function ToggleRow({
  title,
  desc,
  checked,
  onChange,
}: {
  title: string;
  desc?: string;
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <div className="st-row">
      <div className="st-row-text">
        <strong>{title}</strong>
        {desc && <span>{desc}</span>}
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        className={`ios-switch${checked ? ' on' : ''}`}
        onClick={() => onChange(!checked)}
      >
        <span className="ios-switch-thumb" />
      </button>
    </div>
  );
}

function ScopedApiKeyBar({
  scope,
  placeholder,
}: {
  scope: string;
  placeholder: string;
}) {
  const [status, setStatus] = useState<ApiKeyStatus | null>(null);
  const [input, setInput] = useState('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setInput('');
    setError(null);
    void babel.getApiKeyStatus(scope).then((st) => {
      if (active) setStatus(st);
    });
    return () => {
      active = false;
    };
  }, [scope]);

  const handleSave = async () => {
    if (!input.trim()) return;
    setError(null);
    try {
      const next = await babel.setApiKey(scope, input);
      setStatus(next);
      setInput('');
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
          : String(err),
      );
    }
  };

  const handleClear = async () => {
    setError(null);
    const next = await babel.clearApiKey(scope);
    setStatus(next);
  };

  return (
    <>
      <div className="st-key-bar">
        {status?.configured ? (
          <>
            <span className="key-set">
              <IconKey size={13} /> 已加密保存 ••••{status.hint}
            </span>
            <button type="button" className="st-pill-btn tactile" onClick={() => void handleClear()}>
              移除密钥
            </button>
          </>
        ) : (
          <>
            <input
              type="password"
              className="st-input"
              placeholder={placeholder}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              autoComplete="off"
              spellCheck={false}
            />
            <button
              type="button"
              className="st-pill-btn primary tactile"
              disabled={!input.trim()}
              onClick={() => void handleSave()}
            >
              保存密钥
            </button>
          </>
        )}
      </div>
      {error && <span className="field-error">{error}</span>}
      {status && !status.encryptionAvailable && (
        <span className="field-error">系统密钥存储不可用，无法安全保存 Key。</span>
      )}
    </>
  );
}

const EMBEDDING_PRESETS: Array<{
  id: string;
  label: string;
  protocol: EmbeddingProtocol;
  baseUrl: string;
  model: string;
  keyMode: EmbeddingKeyMode;
}> = [
  {
    id: 'local-onnx',
    label: '本地 ONNX',
    protocol: 'local-onnx',
    baseUrl: '',
    model: 'Xenova/multilingual-e5-small',
    keyMode: 'none',
  },
  {
    id: 'siliconflow',
    label: 'SiliconFlow · BGE-M3',
    protocol: 'openai',
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: 'BAAI/bge-m3',
    keyMode: 'dedicated',
  },
  {
    id: 'openai',
    label: 'OpenAI · 3-small',
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    model: 'text-embedding-3-small',
    keyMode: 'inherit',
  },
  {
    id: 'ollama',
    label: '本地 Ollama',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'nomic-embed-text',
    keyMode: 'none',
  },
  {
    id: 'gemini',
    label: 'Gemini · embedding-004',
    protocol: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    model: 'text-embedding-004',
    keyMode: 'inherit',
  },
];

function SearchSettingsSection({
  search,
  embedding,
  proxy,
  onChange,
  onEmbeddingChange,
  onProxyChange,
}: {
  search: SearchSettings;
  embedding: EmbeddingSettings;
  proxy: ProxySettings;
  onChange: (patch: Partial<SearchSettings>) => void;
  onEmbeddingChange: (patch: Partial<EmbeddingSettings>) => void;
  onProxyChange: (patch: Partial<ProxySettings>) => void;
}) {
  const [sourceHint, setSourceHint] = useState<string | null>(null);
  const [testingEmbed, setTestingEmbed] = useState(false);
  const [embedTestMsg, setEmbedTestMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const selectedProvider =
    WEB_SEARCH_PROVIDERS.find((p) => p.id === search.webProvider) ?? WEB_SEARCH_PROVIDERS[0]!;

  const handleTestEmbedding = async () => {
    if (!babel.testEmbeddingConnection) return;
    setTestingEmbed(true);
    setEmbedTestMsg(null);
    try {
      const res = await babel.testEmbeddingConnection(embedding);
      setEmbedTestMsg({
        ok: true,
        text: `连接正常 · ${res.model}（${res.dims} 维 · ${res.latencyMs} ms）`,
      });
    } catch (err) {
      setEmbedTestMsg({
        ok: false,
        text:
          err instanceof Error
            ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
            : String(err),
      });
    } finally {
      setTestingEmbed(false);
    }
  };

  const toggleLiteratureSource = (id: LiteratureSourceId, nextEnabled: boolean) => {
    const current = search.literatureSources;
    if (nextEnabled) {
      setSourceHint(null);
      if (!current.includes(id)) {
        onChange({ literatureSources: [...current, id] });
      }
      return;
    }
    if (current.length <= 1 && current.includes(id)) {
      setSourceHint('至少保留 1 个学术文献检索引擎');
      return;
    }
    setSourceHint(null);
    onChange({ literatureSources: current.filter((item) => item !== id) });
  };

  return (
    <section className="st-pane">
      <header className="st-header">
        <h2>检索与联网</h2>
      </header>

      <div className="st-block">
        <div className="st-block-title">网络代理</div>
        <div className="st-group">
          <div className="st-row">
            <div className="st-row-text">
              <strong>代理模式</strong>
            </div>
            <div className="st-seg-pills">
              {(
                [
                  ['system', '跟随系统'],
                  ['custom', '自定义代理'],
                  ['direct', '直连'],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  className={`st-seg-btn tactile${proxy.mode === id ? ' on' : ''}`}
                  onClick={() => onProxyChange({ mode: id })}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {proxy.mode === 'custom' && (
            <div className="st-row">
              <div className="st-row-text">
                <strong>代理地址</strong>
              </div>
              <input
                className="st-input compact"
                style={{ width: 280 }}
                placeholder="http://127.0.0.1:7890"
                value={proxy.url}
                onChange={(e) => onProxyChange({ url: e.target.value })}
                spellCheck={false}
              />
            </div>
          )}
        </div>
      </div>

      <div className="st-block">
        <div className="st-block-title">语义向量检索</div>
        <div className="st-group">
          <ToggleRow
            title="启用向量语义检索"
            checked={embedding.enabled}
            onChange={(enabled) => {
              setEmbedTestMsg(null);
              onEmbeddingChange({ enabled });
            }}
          />

          {embedding.enabled && (
            <>
              <div className="st-row st-row-stack">
                <div className="st-row-text">
                  <strong>常用预设</strong>
                </div>
                <div className="st-inline-actions" style={{ flexWrap: 'wrap', gap: 6 }}>
                  {EMBEDDING_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      className="st-pill-btn tactile"
                      onClick={() => {
                        setEmbedTestMsg(null);
                        onEmbeddingChange({
                          protocol: preset.protocol,
                          baseUrl: preset.baseUrl,
                          model: preset.model,
                          keyMode: preset.keyMode,
                        });
                      }}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="st-row">
                <div className="st-row-text">
                  <strong>接口协议</strong>
                </div>
                <div className="st-seg-pills">
                  {(
                    [
                      ['openai', 'OpenAI 兼容'],
                      ['gemini', 'Gemini 原生'],
                      ['local-onnx', '本地 ONNX'],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      className={`st-seg-btn tactile${embedding.protocol === id ? ' on' : ''}`}
                      onClick={() => {
                        setEmbedTestMsg(null);
                        onEmbeddingChange(
                          id === 'local-onnx'
                            ? {
                                protocol: 'local-onnx',
                                keyMode: 'none',
                                model:
                                  !embedding.model || embedding.model === 'BAAI/bge-m3' || embedding.model === 'text-embedding-3-small'
                                    ? 'Xenova/multilingual-e5-small'
                                    : embedding.model,
                              }
                            : { protocol: id },
                        );
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {embedding.protocol === 'local-onnx' ? (
                <>
                  <div className="st-row">
                    <div className="st-row-text">
                      <strong>镜像地址（可选）</strong>
                    </div>
                    <input
                      className="st-input compact"
                      style={{ width: 280 }}
                      placeholder="https://hf-mirror.com"
                      value={embedding.remoteHost ?? ''}
                      onChange={(e) => {
                        setEmbedTestMsg(null);
                        onEmbeddingChange({ remoteHost: e.target.value });
                      }}
                      spellCheck={false}
                    />
                  </div>
                </>
              ) : (
                <div className="st-row">
                  <div className="st-row-text">
                    <strong>Base URL</strong>
                  </div>
                  <input
                    className="st-input compact"
                    style={{ width: 280 }}
                    placeholder="https://api.siliconflow.cn/v1"
                    value={embedding.baseUrl}
                    onChange={(e) => {
                      setEmbedTestMsg(null);
                      onEmbeddingChange({ baseUrl: e.target.value });
                    }}
                    spellCheck={false}
                  />
                </div>
              )}

              <div className="st-row">
                <div className="st-row-text">
                  <strong>向量模型 ID</strong>
                </div>
                <input
                  className="st-input compact"
                  style={{ width: 280 }}
                  placeholder={embedding.protocol === 'local-onnx' ? 'Xenova/multilingual-e5-small' : 'BAAI/bge-m3'}
                  value={embedding.model}
                  onChange={(e) => {
                    setEmbedTestMsg(null);
                    onEmbeddingChange({ model: e.target.value });
                  }}
                  spellCheck={false}
                />
              </div>

              {embedding.protocol !== 'local-onnx' && (
                <div className="st-row">
                  <div className="st-row-text">
                    <strong>鉴权方式</strong>
                  </div>
                  <div className="st-seg-pills">
                    {(
                      [
                        ['dedicated', '独立 Key'],
                        ['inherit', '复用主模型'],
                        ['none', '无需 Key'],
                      ] as const
                    ).map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        className={`st-seg-btn tactile${embedding.keyMode === id ? ' on' : ''}`}
                        onClick={() => {
                          setEmbedTestMsg(null);
                          onEmbeddingChange({ keyMode: id });
                        }}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {embedding.protocol !== 'local-onnx' && embedding.keyMode === 'dedicated' && (
                <div className="st-row st-row-stack">
                  <div className="st-row-text">
                    <strong>Embedding API Key</strong>
                  </div>
                  <ScopedApiKeyBar scope={EMBEDDING_KEY_SCOPE} placeholder="sk-..." />
                </div>
              )}

              {babel.testEmbeddingConnection && (
                <div className="st-row">
                  <div className="st-row-text">
                    <strong>连通性检测</strong>
                    {embedTestMsg && (
                      <span style={{ color: embedTestMsg.ok ? 'var(--accent)' : 'var(--danger, #e5534b)' }}>
                        {embedTestMsg.text}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    className="st-pill-btn tactile"
                    disabled={testingEmbed || !embedding.model.trim()}
                    onClick={() => void handleTestEmbedding()}
                  >
                    {testingEmbed ? '测试中…' : '测试连接'}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      <div className="st-block">
        <div className="st-block-title">联网检索</div>
        <div className="st-group">
          <ToggleRow
            title="新会话默认开启联网"
            checked={search.enabledByDefault}
            onChange={(v) => onChange({ enabledByDefault: v })}
          />

          <div className="st-row">
            <div className="st-row-text">
              <strong>联网检索引擎</strong>
            </div>
            <GlassSelect
              variant="pill"
              align="right"
              menuMinWidth={260}
              ariaLabel="通用联网检索引擎"
              value={search.webProvider}
              options={WEB_SEARCH_PROVIDERS.map((p) => ({
                value: p.id,
                label: p.id === 'native' ? '模型厂商原生联网' : p.label,
                badge: p.id === 'native' ? '推荐' : undefined,
              }))}
              onChange={(webProvider) => onChange({ webProvider })}
            />
          </div>

          {search.webProvider !== 'native' && (
            <div className="st-row st-row-stack">
              <div className="st-row-text">
                <strong>{selectedProvider.label} API Key</strong>
              </div>
              <ScopedApiKeyBar
                scope={`search:${selectedProvider.id}`}
                placeholder={selectedProvider.keyPlaceholder}
              />
            </div>
          )}

          <div className="st-row">
            <div className="st-row-text">
              <strong>单次检索返回条数</strong>
            </div>
            <input
              type="number"
              className="st-num-input"
              min={3}
              max={15}
              value={search.maxResults}
              onChange={(e) =>
                onChange({
                  maxResults: Math.max(3, Math.min(15, Math.round(Number(e.target.value) || 6))),
                })
              }
            />
          </div>
        </div>
      </div>

      <div className="st-block">
        <div className="st-block-head">
          <div className="st-block-title">学术文献源</div>
          {sourceHint && <span className="st-search-warn">{sourceHint}</span>}
        </div>
        <div className="st-group">
          {LITERATURE_SOURCE_META.map((src) => (
            <ToggleRow
              key={src.id}
              title={src.title}
              checked={search.literatureSources.includes(src.id)}
              onChange={(v) => toggleLiteratureSource(src.id, v)}
            />
          ))}

          <div className="st-row st-row-stack">
            <div className="st-row-text">
              <strong>Semantic Scholar API Key（可选）</strong>
            </div>
            <ScopedApiKeyBar
              scope="search:semantic_scholar"
              placeholder="可选"
            />
          </div>
        </div>
      </div>
    </section>
  );
}

function ModelRow({
  title,
  desc,
  value,
  options,
  onChange,
}: {
  title: string;
  desc: string;
  value: string;
  options: string[];
  onChange: (value: string) => void;
}) {
  const listId = `st-models-${title}`;
  return (
    <div className="st-row">
      <div className="st-row-text">
        <strong>{title}</strong>
        <span>{desc}</span>
      </div>
      <div className="st-model-input-wrap">
        <input
          className="st-input compact"
          list={listId}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          spellCheck={false}
        />
        <datalist id={listId}>
          {options.map((m) => (
            <option key={m} value={m} />
          ))}
        </datalist>
      </div>
    </div>
  );
}

function NumberField({
  label,
  min,
  max,
  step,
  value,
  onChange,
  onBlur,
}: {
  label: string;
  min: number;
  max: number;
  step: number;
  value: string;
  onChange: (value: string) => void;
  onBlur?: () => void;
}) {
  return (
    <label className="st-adv-field">
      <span>{label}</span>
      <input
        type="number"
        className="st-num-input"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onBlur={onBlur}
      />
    </label>
  );
}

function formatMb(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function LibrarySection() {
  const settings = useSettingsStore((s) => s.settings);
  const [stats, setStats] = useState<LibraryStats | null>(null);
  const [copied, setCopied] = useState(false);
  const [pickedDir, setPickedDir] = useState<DirectoryInspectResult | null>(null);
  const [relocateMode, setRelocateMode] = useState<LibraryRelocateMode>('migrate');
  const [removeOld, setRemoveOld] = useState(false);
  const [relocating, setRelocating] = useState(false);
  const [relocateMsg, setRelocateMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupMsg, setBackupMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [externalImportTab, setExternalImportTab] = useState<ExternalImportTab | null>(null);

  const reloadStats = async () => {
    const next = await fetchLibraryStats().catch(() => null);
    if (next) setStats(next);
  };

  useEffect(() => {
    let active = true;
    void fetchLibraryStats().then((s) => {
      if (active) setStats(s);
    });
    return () => {
      active = false;
    };
  }, []);

  const handlePickDirectory = async () => {
    if (!babel.pickLibraryDirectory) return;
    setRelocateMsg(null);
    const inspected = await babel.pickLibraryDirectory();
    if (!inspected) return;
    setPickedDir(inspected);
    setRemoveOld(false);
    setRelocateMode(inspected.hasExistingLibrary ? 'switch' : 'migrate');
  };

  const executeRelocate = async (targetDir: string, mode: LibraryRelocateMode, cleanOld: boolean) => {
    if (!babel.relocateLibrary) return;
    setRelocating(true);
    setRelocateMsg(null);
    try {
      const res = await babel.relocateLibrary({ targetDir, mode, removeOld: cleanOld });
      setPickedDir(null);
      resetEngineApiCache();
      await initEngineApi();
      await useSettingsStore.getState().load();
      await Promise.all([reloadStats(), useAgentStore.getState().loadLibrary()]);
      const summary =
        mode === 'migrate'
          ? `已迁移 ${res.copiedFiles} 个文件至新目录并重启引擎${res.removedOld ? '（已清理原目录）' : '（原目录已保留作备份）'}。`
          : '已切换至所选文档库目录并重启引擎。';
      setRelocateMsg({ ok: true, text: summary });
    } catch (err) {
      setRelocateMsg({
        ok: false,
        text:
          err instanceof Error
            ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
            : String(err),
      });
    } finally {
      setRelocating(false);
    }
  };

  const isCustomDir = Boolean(settings.libraryDir?.trim());
  const pdfPct = stats && stats.totalBytes > 0 ? Math.min(100, (stats.pdfBytes / stats.totalBytes) * 100) : 0;

  return (
    <section className="st-pane">
      <header className="st-header">
        <h2>文档库与存储</h2>
      </header>

      {stats ? (
        <>
          <div className="st-kpi-grid">
            <div className="st-kpi-card">
              <span className="st-kpi-label">托管 PDF 文档</span>
              <strong>{stats.documentCount} 篇</strong>
            </div>
            <div className="st-kpi-card">
              <span className="st-kpi-label">持久化产物 (.md)</span>
              <strong>{stats.artifactCount} 份</strong>
            </div>
            <div className="st-kpi-card">
              <span className="st-kpi-label">本地总占用</span>
              <strong>{formatMb(stats.totalBytes)}</strong>
            </div>
          </div>

          <div className="st-block">
            <div className="st-block-title">空间分布与目录</div>
            <div className="st-group">
              <div className="st-row st-row-stack">
                <div className="st-storage-head">
                  <span>原版 PDF：{formatMb(stats.pdfBytes)}</span>
                  <span>SQLite 缓存与索引：{formatMb(stats.dbBytes)}</span>
                </div>
                <div className="st-storage-bar" aria-hidden="true">
                  <span style={{ width: `${pdfPct}%` }} />
                </div>
              </div>

              <div className="st-row">
                <div className="st-row-text">
                  <strong>本地托管目录{isCustomDir ? '（自定义）' : '（默认）'}</strong>
                  <span className="st-mono-path" title={stats.rootDir}>
                    {stats.rootDir}
                  </span>
                </div>
                <div className="st-inline-actions" style={{ flexWrap: 'wrap', gap: 6 }}>
                  {babel.pickLibraryDirectory && babel.relocateLibrary && (
                    <button
                      type="button"
                      className="st-pill-btn tactile"
                      disabled={relocating}
                      onClick={() => void handlePickDirectory()}
                    >
                      更改目录…
                    </button>
                  )}
                  {isCustomDir && babel.relocateLibrary && (
                    <button
                      type="button"
                      className="st-pill-btn tactile"
                      disabled={relocating}
                      onClick={() => void executeRelocate('', 'migrate', false)}
                    >
                      恢复默认
                    </button>
                  )}
                  {babel.openFolder && (
                    <button
                      type="button"
                      className="st-pill-btn tactile"
                      onClick={() => void babel.openFolder?.(stats.rootDir)}
                    >
                      <IconFolder size={13} />
                      <span>打开目录</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="st-pill-btn tactile"
                    onClick={() => {
                      void navigator.clipboard.writeText(stats.rootDir);
                      setCopied(true);
                      setTimeout(() => setCopied(false), 1500);
                    }}
                  >
                    {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
                    <span>{copied ? '已复制' : '复制路径'}</span>
                  </button>
                </div>
              </div>

              {pickedDir && (
                <div className="st-row st-row-stack">
                  <div className="st-row-text">
                    <strong>确认更改托管目录</strong>
                    <span className="st-mono-path" title={pickedDir.path}>
                      目标：{pickedDir.path}
                    </span>
                    {pickedDir.conflictReason ? (
                      <span className="field-error">{pickedDir.conflictReason}</span>
                    ) : pickedDir.hasExistingLibrary ? (
                      <span>检测到该目录已有 `library.sqlite`，可直接切换打开现有文档库。</span>
                    ) : !pickedDir.isEmpty ? (
                      <span className="field-error">
                        目标目录非空且不含已有文档库，建议新建一个空子文件夹（例如 `D:\BabelPaper-Library`）后再迁移。
                      </span>
                    ) : (
                      <span>迁移前会自动安全关闭 SQLite 连接、跨盘复制全部 PDF 与索引并校验完整性。</span>
                    )}
                  </div>

                  {!pickedDir.conflictReason && (pickedDir.isEmpty || pickedDir.hasExistingLibrary) && (
                    <>
                      <div className="st-seg-pills">
                        <button
                          type="button"
                          className={`st-seg-btn tactile${relocateMode === 'migrate' ? ' on' : ''}`}
                          onClick={() => setRelocateMode('migrate')}
                        >
                          迁移现有文档到此目录
                        </button>
                        <button
                          type="button"
                          className={`st-seg-btn tactile${relocateMode === 'switch' ? ' on' : ''}`}
                          onClick={() => setRelocateMode('switch')}
                        >
                          直接切换（不复制旧数据）
                        </button>
                      </div>

                      {relocateMode === 'migrate' && (
                        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--ink-2)' }}>
                          <input
                            type="checkbox"
                            checked={removeOld}
                            onChange={(e) => setRemoveOld(e.target.checked)}
                          />
                          <span>迁移校验通过后清理原目录旧副本（默认保留作为备份）</span>
                        </label>
                      )}

                      <div className="st-inline-actions">
                        <button
                          type="button"
                          className="st-pill-btn tactile"
                          disabled={relocating}
                          onClick={() => setPickedDir(null)}
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          className="st-pill-btn primary tactile"
                          disabled={relocating}
                          onClick={() => void executeRelocate(pickedDir.path, relocateMode, removeOld)}
                        >
                          {relocating ? '正在迁移并重启引擎…' : '确认更改'}
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}

              {relocateMsg && (
                <div className="st-row">
                  <span style={{ fontSize: 12, color: relocateMsg.ok ? 'var(--accent)' : 'var(--danger, #e5534b)' }}>
                    {relocateMsg.text}
                  </span>
                </div>
              )}
            </div>
          </div>
        </>
      ) : (
        <div className="st-group">
          <div className="st-row">
            <div className="st-row-text">
              <strong>正在读取统计…</strong>
            </div>
          </div>
        </div>
      )}

      {(babel.exportLibraryBackup || babel.restoreLibraryBackup) && (
        <div className="st-block">
          <div className="st-block-title">备份与恢复</div>
          <div className="st-group">
            <div className="st-row">
              <div className="st-row-text">
                <strong>全库打包备份与恢复</strong>
              </div>
              <div className="st-inline-actions">
                {babel.exportLibraryBackup && (
                  <>
                    <button
                      type="button"
                      className="st-pill-btn primary tactile"
                      disabled={backupBusy}
                      onClick={async () => {
                        setBackupBusy(true);
                        setBackupMsg(null);
                        try {
                          const res = await babel.exportLibraryBackup!({ includePdfs: true });
                          resetEngineApiCache();
                          await initEngineApi();
                          if (res.saved) {
                            setBackupMsg({ ok: true, text: `已导出全库备份（${res.fileCount ?? 0} 个文件）` });
                          }
                        } catch (err) {
                          setBackupMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
                        } finally {
                          setBackupBusy(false);
                        }
                      }}
                    >
                      导出全库备份
                    </button>
                    <button
                      type="button"
                      className="st-pill-btn tactile"
                      disabled={backupBusy}
                      onClick={async () => {
                        setBackupBusy(true);
                        setBackupMsg(null);
                        try {
                          const res = await babel.exportLibraryBackup!({ includePdfs: false });
                          resetEngineApiCache();
                          await initEngineApi();
                          if (res.saved) {
                            setBackupMsg({ ok: true, text: `已导出数据库备份（${res.fileCount ?? 0} 个文件）` });
                          }
                        } catch (err) {
                          setBackupMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
                        } finally {
                          setBackupBusy(false);
                        }
                      }}
                    >
                      仅导出数据库
                    </button>
                  </>
                )}
                {babel.restoreLibraryBackup && (
                  <button
                    type="button"
                    className="st-pill-btn tactile"
                    disabled={backupBusy}
                    onClick={async () => {
                      setBackupBusy(true);
                      setBackupMsg(null);
                      try {
                        const res = await babel.restoreLibraryBackup!();
                        resetEngineApiCache();
                        await initEngineApi();
                        if (res.restored) {
                          await Promise.all([reloadStats(), useAgentStore.getState().loadLibrary()]);
                          setBackupMsg({ ok: true, text: `已成功恢复 ${res.restoredFiles ?? 0} 个库文件` });
                        }
                      } catch (err) {
                        setBackupMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
                      } finally {
                        setBackupBusy(false);
                      }
                    }}
                  >
                    从备份恢复…
                  </button>
                )}
              </div>
            </div>
            {backupMsg && (
              <div className="st-row">
                <span style={{ fontSize: 12, color: backupMsg.ok ? 'var(--accent)' : 'var(--danger, #e5534b)' }}>
                  {backupMsg.text}
                </span>
              </div>
            )}
          </div>
        </div>
      )}

      <div className="st-block">
        <div className="st-block-title">外部文献库</div>
        <div className="st-group">
          <div className="st-row">
            <div className="st-row-text">
              <strong>从外部文献库导入</strong>
            </div>
            <div className="st-inline-actions">
              <button
                type="button"
                className="st-pill-btn primary tactile"
                onClick={() => setExternalImportTab('zotero')}
              >
                导入文献库
              </button>
              <button
                type="button"
                className="st-pill-btn tactile"
                onClick={() => setExternalImportTab('folder')}
              >
                扫描本地目录
              </button>
            </div>
          </div>

          <div className="st-row">
            <div className="st-row-text">
              <strong>BibTeX / RIS / XML</strong>
            </div>
            <div className="st-inline-actions">
              <button type="button" className="st-pill-btn tactile" onClick={() => setExternalImportTab('citation')}>
                导入文件
              </button>
              <a className="st-pill-btn tactile" style={{ textDecoration: 'none' }} href={exportCitationsUrl('bib')} download>
                导出 BibTeX
              </a>
              <a className="st-pill-btn tactile" style={{ textDecoration: 'none' }} href={exportCitationsUrl('ris')} download>
                导出 RIS
              </a>
            </div>
          </div>
        </div>
      </div>

      {externalImportTab && (
        <ExternalLibraryImportModal
          initialTab={externalImportTab}
          onClose={() => setExternalImportTab(null)}
          onImported={() => {
            void Promise.all([reloadStats(), useAgentStore.getState().refreshWorkspace()]);
          }}
        />
      )}
    </section>
  );
}

function UpdateSection() {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [diagMsg, setDiagMsg] = useState<string | null>(null);
  const [exportingDiag, setExportingDiag] = useState(false);

  useEffect(() => {
    let active = true;
    void babel.getUpdateStatus().then((s) => {
      if (active) setStatus(s);
    });
    const off = babel.onUpdateStatus(setStatus);
    return () => {
      active = false;
      off();
    };
  }, []);

  if (!status) return null;

  const messages: Record<UpdateStatus['phase'], string> = {
    disabled: '当前为本地构建',
    idle: '支持从 GitHub Releases 检查更新',
    checking: '正在检查更新…',
    current: '当前已是最新版本',
    available: `发现新版本 ${status.version}`,
    downloading: `正在下载 ${Math.round(status.percent ?? 0)}%…`,
    downloaded: `版本 ${status.version} 已就绪`,
    error: status.message ?? '检查更新失败',
  };

  const handleExportDiag = async () => {
    if (!babel.exportDiagnosticLogs) return;
    setExportingDiag(true);
    setDiagMsg(null);
    try {
      const res = await babel.exportDiagnosticLogs();
      if (res.saved && res.path) {
        setDiagMsg(`已导出：${res.path}`);
      }
    } catch (err) {
      setDiagMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setExportingDiag(false);
    }
  };

  return (
    <div className="st-block">
      <div className="st-block-title">版本与诊断</div>
      <div className="st-group">
        <div className="st-row">
          <div className="st-row-text">
            <strong>BabelPaper v{status.currentVersion}</strong>
            <span role="status">{messages[status.phase]}</span>
          </div>
          <div className="st-inline-actions">
            {babel.exportDiagnosticLogs && (
              <button
                type="button"
                className="st-pill-btn tactile"
                disabled={exportingDiag}
                onClick={() => void handleExportDiag()}
              >
                {exportingDiag ? '导出中…' : '导出诊断日志'}
              </button>
            )}
            {['idle', 'current', 'error'].includes(status.phase) && (
              <button
                type="button"
                className="st-pill-btn tactile"
                onClick={() => void babel.checkForUpdates().then(setStatus)}
              >
                检查更新
              </button>
            )}
            {status.phase === 'available' && (
              <button
                type="button"
                className="st-pill-btn primary tactile"
                onClick={() => void babel.downloadUpdate().then(setStatus)}
              >
                下载更新
              </button>
            )}
            {status.phase === 'downloaded' && (
              <button
                type="button"
                className="st-pill-btn primary tactile"
                onClick={() => void babel.installUpdate()}
              >
                重启安装
              </button>
            )}
          </div>
        </div>

        {diagMsg && (
          <div className="st-row">
            <span style={{ fontSize: 12, color: 'var(--accent)' }}>{diagMsg}</span>
          </div>
        )}

        <div className="st-row">
          <div className="st-row-text">
            <strong>开源仓库 · MIT License</strong>
          </div>
          <div className="st-inline-actions">
            <a
              className="st-pill-btn tactile"
              style={{ textDecoration: 'none' }}
              href="https://github.com/laohanhahaha/BabelPaper"
              target="_blank"
              rel="noreferrer"
            >
              GitHub 仓库
            </a>
            <a
              className="st-pill-btn tactile"
              style={{ textDecoration: 'none' }}
              href="https://github.com/laohanhahaha/BabelPaper/issues"
              target="_blank"
              rel="noreferrer"
            >
              反馈 Issue
            </a>
          </div>
        </div>
      </div>
    </div>
  );
}
