/**
 * Shared provider metadata, legacy single-provider migration, and grouped
 * multi-provider model resolution used by SettingsDialog (`模型服务`) and the
 * two-level ModelEffortPicker popover.
 */

import { inferModelCapabilities, normalizeContextWindowTokens, type ModelServiceTier } from '@babelpaper/core';
import type {
  AppSettings,
  ModelSettings,
  ProviderId,
  ProviderProfile,
  SavedModelEntry,
} from '../../shared/ipc';

export interface ProviderCatalogEntry {
  id: ProviderId;
  label: string;
  shortLabel: string;
  models: string[];
  hint: string;
  baseUrl?: string;
}

export const PROVIDER_CATALOG: readonly ProviderCatalogEntry[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    shortLabel: 'DeepSeek',
    models: ['deepseek-flash', 'deepseek-reasoner', 'deepseek-chat'],
    hint: 'DeepSeek API Key',
    baseUrl: 'https://api.deepseek.com',
  },
  {
    id: 'stepfun',
    label: 'StepFun（阶跃星辰）',
    shortLabel: 'StepFun',
    models: ['step-5-preview'],
    hint: 'StepFun API Key',
    baseUrl: 'https://api.stepfun.com/v1',
  },
  {
    id: 'anthropic',
    label: 'Anthropic（Messages）',
    shortLabel: 'Anthropic',
    models: ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-4-5-20251001'],
    hint: 'sk-ant-…',
  },
  {
    id: 'openai',
    label: 'OpenAI（Responses）',
    shortLabel: 'OpenAI',
    models: ['gpt-6.1-sol', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6-sol', 'gpt-5.6-sol', 'gpt-5', 'gpt-5-mini', 'o3', 'gpt-4.1'],
    hint: 'sk-…',
  },
  {
    id: 'gemini',
    label: 'Google Gemini（原生协议）',
    shortLabel: 'Gemini',
    models: ['gemini-2.5-pro', 'gemini-2.5-flash'],
    hint: 'AIza…',
  },
  {
    id: 'openai-compatible',
    label: 'OpenAI 兼容（自定义中转）',
    shortLabel: '兼容协议',
    models: ['deepseek-flash', 'step-5-preview', 'gpt-5', 'claude-sonnet-5-5'],
    hint: '服务商提供的 Key',
  },
];

export const PROVIDER_SHORT_LABELS: Record<ProviderId, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  gemini: 'Gemini',
  deepseek: 'DeepSeek',
  stepfun: 'StepFun',
  'openai-compatible': '兼容协议',
};

export function getProviderCatalog(provider: ProviderId): ProviderCatalogEntry {
  return PROVIDER_CATALOG.find((p) => p.id === provider) ?? PROVIDER_CATALOG[0]!;
}

export function buildSavedModelEntry(
  provider: ProviderId,
  modelId: string,
  overrides: Partial<SavedModelEntry> = {},
): SavedModelEntry {
  const trimmed = modelId.trim();
  const inferred = inferModelCapabilities(provider, trimmed);
  return {
    id: overrides.id ?? `${overrides.profileId ?? provider}:${trimmed || Date.now().toString(36)}`,
    ...(overrides.profileId ? { profileId: overrides.profileId } : {}),
    label: overrides.label ?? (trimmed || '新模型'),
    provider,
    modelId: trimmed,
    ...(overrides.baseUrl !== undefined ? { baseUrl: overrides.baseUrl } : {}),
    contextWindowTokens: normalizeContextWindowTokens(overrides.contextWindowTokens ?? inferred.contextWindowTokens),
    effortPreset: overrides.effortPreset ?? inferred.effortPreset,
    ...(overrides.serviceTier ? { serviceTier: overrides.serviceTier } : {}),
  };
}

export function makeUniqueSavedModelId(
  existing: readonly SavedModelEntry[],
  scope: string,
  modelId: string,
): string {
  const base = `${scope}:${modelId.trim() || 'custom'}`;
  const used = new Set(existing.map((m) => m.id));
  if (!used.has(base)) return base;
  let n = 2;
  while (used.has(`${base}#${n}`)) n += 1;
  return `${base}#${n}`;
}

export function makeUniqueProfileId(existing: readonly ProviderProfile[]): string {
  const used = new Set(existing.map((p) => p.id));
  let seq = existing.length + 1;
  let candidate = `prov-${Date.now().toString(36)}-${seq}`;
  while (used.has(candidate)) {
    seq += 1;
    candidate = `prov-${Date.now().toString(36)}-${seq}`;
  }
  return candidate;
}

export function entrySupportsServiceTier(
  entry: Pick<SavedModelEntry, 'provider' | 'modelId'> & { serviceTier?: ModelServiceTier | undefined },
): boolean {
  if (entry.serviceTier && entry.serviceTier !== 'default') return true;
  if (entry.provider === 'openai') return true;
  if (entry.provider === 'openai-compatible') {
    return inferModelCapabilities(entry.provider, entry.modelId).supportsServiceTier;
  }
  return false;
}

/**
 * Ensures `ModelSettings` is always represented as a non-empty array of
 * `ProviderProfile` groups. Legacy single-provider configurations are seamlessly
 * migrated with `id === model.provider` so their existing encrypted keychain
 * API key continues working with zero re-entry.
 */
export function ensureProviderProfiles(model: ModelSettings): ProviderProfile[] {
  if (model.providers && model.providers.length > 0) {
    return model.providers.map((p) => ({
      ...p,
      models: p.models.map((m) => ({
        ...m,
        profileId: p.id,
        provider: p.protocol,
      })),
    }));
  }

  const migratedModels = (model.savedModels ?? [])
    .filter((m) => m.modelId.trim().length > 0)
    .map((m) => ({
      ...m,
      profileId: model.provider,
      provider: m.provider || model.provider,
    }));

  const defaultName = PROVIDER_SHORT_LABELS[model.provider] ?? '默认提供商';
  return [
    {
      id: model.provider,
      name: defaultName,
      protocol: model.provider,
      baseUrl: model.baseUrl,
      models: migratedModels,
    },
  ];
}

export interface SelectableModelGroup {
  profile: ProviderProfile;
  entries: SavedModelEntry[];
  fromConfiguredList: boolean;
}

/**
 * Resolves all grouped models across every configured `ProviderProfile` and
 * identifies the currently active group & model entry.
 */
export function resolveGroupedModels(model: ModelSettings): {
  groups: SelectableModelGroup[];
  activeGroup: SelectableModelGroup;
  active: SavedModelEntry;
  multiGroup: boolean;
} {
  const profiles = ensureProviderProfiles(model);

  const groups: SelectableModelGroup[] = profiles.map((profile) => {
    const configured = profile.models
      .filter((m) => m.modelId.trim().length > 0)
      .map((m) => ({
        ...m,
        profileId: profile.id,
        provider: profile.protocol,
        baseUrl: profile.baseUrl,
      }));

    if (configured.length > 0) {
      return { profile, entries: configured, fromConfiguredList: true };
    }

    const catalog = getProviderCatalog(profile.protocol);
    const isCurrentProfile =
      model.activeProfileId === profile.id ||
      (!model.activeProfileId && profile.protocol === model.provider);
    const currentId = isCurrentProfile ? model.translationModel.trim() : '';
    const ids = [
      ...(currentId ? [currentId] : []),
      ...catalog.models.filter((id) => id !== currentId),
    ];

    const entries = ids.map((id, idx) =>
      buildSavedModelEntry(profile.protocol, id, {
        id: `builtin:${profile.id}:${id}`,
        profileId: profile.id,
        baseUrl: profile.baseUrl || catalog.baseUrl,
        ...(isCurrentProfile && idx === 0
          ? {
              contextWindowTokens: model.contextWindowTokens,
              effortPreset: model.effortPreset,
              serviceTier: model.serviceTier,
            }
          : {}),
      }),
    );

    return { profile, entries, fromConfiguredList: false };
  });

  // Find active group + active entry cleanly
  let activeGroup =
    (model.activeProfileId ? groups.find((g) => g.profile.id === model.activeProfileId) : undefined) ??
    (model.activeModelId ? groups.find((g) => g.entries.some((e) => e.id === model.activeModelId)) : undefined) ??
    groups.find(
      (g) => g.profile.protocol === model.provider && g.profile.baseUrl.trim() === model.baseUrl.trim(),
    ) ??
    groups.find((g) => g.profile.protocol === model.provider) ??
    groups[0]!;

  let active =
    (model.activeModelId ? activeGroup.entries.find((e) => e.id === model.activeModelId) : undefined) ??
    activeGroup.entries.find((e) => e.modelId === model.translationModel.trim()) ??
    activeGroup.entries[0];

  if (!active) {
    active = buildSavedModelEntry(activeGroup.profile.protocol, model.translationModel || 'gpt-6.1-sol', {
      id: `fallback:${activeGroup.profile.id}`,
      profileId: activeGroup.profile.id,
      baseUrl: activeGroup.profile.baseUrl,
      effortPreset: model.effortPreset,
      serviceTier: model.serviceTier,
    });
    activeGroup = { ...activeGroup, entries: [active] };
  }

  return {
    groups,
    activeGroup,
    active,
    multiGroup: groups.length > 1,
  };
}

/** Applies a chosen `(profile, entry)` selection to `AppSettings` cleanly. */
export function applySelectedModelToSettings(
  settings: AppSettings,
  profile: ProviderProfile,
  entry: SavedModelEntry,
  fromConfiguredList: boolean,
): AppSettings {
  const prev = settings.model;
  const switchingProfile =
    prev.activeProfileId !== undefined
      ? prev.activeProfileId !== profile.id
      : prev.provider !== profile.protocol || prev.baseUrl.trim() !== profile.baseUrl.trim();
  const keepSeparateLayout = !switchingProfile && prev.layoutModel && prev.layoutModel !== prev.translationModel;

  const nextModel: ModelSettings = {
    ...prev,
    provider: profile.protocol,
    baseUrl: profile.baseUrl,
    translationModel: entry.modelId,
    layoutModel: keepSeparateLayout ? prev.layoutModel : entry.modelId,
    contextWindowTokens: entry.contextWindowTokens,
    effortPreset: entry.effortPreset,
    serviceTier: entry.serviceTier,
    activeProfileId: profile.id,
    activeModelId: fromConfiguredList ? entry.id : undefined,
  };

  return { ...settings, model: nextModel };
}
