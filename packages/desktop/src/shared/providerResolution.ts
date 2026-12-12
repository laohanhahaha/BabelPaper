/**
 * Pure shared resolution helper that maps `ModelSettings` (multi-provider
 * `providers[]` or legacy single-provider fields) into the exact wire protocol,
 * encrypted API key slot (`keyScope`), endpoint URL, and model capability config.
 */

import {
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  type ModelEffortPreset,
  type ModelServiceTier,
} from '@babelpaper/core';
import {
  DEFAULT_EMBEDDING_SETTINGS,
  type EmbeddingKeyMode,
  type EmbeddingProtocol,
  type EmbeddingSettings,
  type ModelSettings,
  type ProviderId,
  type ProviderProfile,
  type SavedModelEntry,
} from './ipc';

export const EMBEDDING_KEY_SCOPE = 'embedding:api';

export interface ResolvedEmbeddingRuntimeConfig {
  protocol: EmbeddingProtocol;
  baseUrl: string;
  model: string;
  apiKey?: string;
  remoteHost?: string;
}

export interface ResolvedActiveModelConfig {
  /** Keychain scope string passed to `getApiKey(keyScope)`. */
  keyScope: string;
  /** Active `ProviderProfile.id` when using multi-provider mode. */
  profileId?: string;
  /** Wire protocol adapter. */
  provider: ProviderId;
  /** Trimmed Base URL (empty = official protocol default). */
  baseUrl: string;
  /** Active translation / chat model ID. */
  translationModel: string;
  /** Active layout / visual review model ID. */
  layoutModel: string;
  /** Context window token budget. */
  contextWindowTokens: number;
  /** Optional reasoning capability preset. */
  effortPreset?: ModelEffortPreset;
  /** Optional OpenAI `service_tier`. */
  serviceTier?: ModelServiceTier;
}

export const KEY_SCOPE_PATTERN = /^[a-zA-Z0-9._:-]{1,96}$/;

export function isValidKeyScope(scope: unknown): scope is string {
  return typeof scope === 'string' && KEY_SCOPE_PATTERN.test(scope);
}

function findActiveInProfiles(
  profiles: readonly ProviderProfile[],
  model: ModelSettings,
): { profile: ProviderProfile; entry?: SavedModelEntry } | null {
  if (profiles.length === 0) return null;

  if (model.activeProfileId) {
    const byProfile = profiles.find((p) => p.id === model.activeProfileId);
    if (byProfile) {
      const entry =
        (model.activeModelId ? byProfile.models.find((m) => m.id === model.activeModelId) : undefined) ??
        byProfile.models.find((m) => m.modelId.trim() === model.translationModel.trim()) ??
        byProfile.models[0];
      return { profile: byProfile, entry };
    }
  }

  if (model.activeModelId) {
    for (const p of profiles) {
      const entry = p.models.find((m) => m.id === model.activeModelId);
      if (entry) return { profile: p, entry };
    }
  }

  const trimmedModel = model.translationModel.trim();
  const trimmedUrl = model.baseUrl.trim();
  for (const p of profiles) {
    if (p.protocol === model.provider && p.baseUrl.trim() === trimmedUrl) {
      const entry = p.models.find((m) => m.modelId.trim() === trimmedModel);
      if (entry) return { profile: p, entry };
    }
  }
  for (const p of profiles) {
    if (p.protocol === model.provider) {
      const entry = p.models.find((m) => m.modelId.trim() === trimmedModel) ?? p.models[0];
      return { profile: p, entry };
    }
  }

  return { profile: profiles[0]!, entry: profiles[0]!.models[0] };
}

export function normalizeEmbeddingSettings(input?: Partial<EmbeddingSettings> | null): EmbeddingSettings {
  const protocol: EmbeddingProtocol =
    input?.protocol === 'gemini'
      ? 'gemini'
      : input?.protocol === 'local-onnx'
        ? 'local-onnx'
        : 'openai';
  const keyMode: EmbeddingKeyMode =
    protocol === 'local-onnx'
      ? 'none'
      : input?.keyMode === 'inherit' || input?.keyMode === 'none' || input?.keyMode === 'dedicated'
        ? input.keyMode
        : DEFAULT_EMBEDDING_SETTINGS.keyMode;
  const remoteHost = typeof input?.remoteHost === 'string' ? input.remoteHost.trim() : '';
  return {
    enabled: Boolean(input?.enabled),
    protocol,
    baseUrl: typeof input?.baseUrl === 'string' ? input.baseUrl.trim() : DEFAULT_EMBEDDING_SETTINGS.baseUrl,
    model:
      typeof input?.model === 'string' && input.model.trim()
        ? input.model.trim()
        : protocol === 'local-onnx'
          ? 'Xenova/multilingual-e5-small'
          : DEFAULT_EMBEDDING_SETTINGS.model,
    keyMode,
    ...(remoteHost ? { remoteHost } : {}),
  };
}

function isLoopbackUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1' || parsed.hostname === '[::1]';
  } catch {
    return false;
  }
}

export function resolveEmbeddingRuntimeConfig(
  embedding: Partial<EmbeddingSettings> | undefined,
  model: ModelSettings,
  getKey: (scope: string) => string | null,
  options: { requireEnabled?: boolean } = {},
): ResolvedEmbeddingRuntimeConfig | null {
  const normalized = normalizeEmbeddingSettings(embedding);
  if ((options.requireEnabled ?? true) && !normalized.enabled) return null;
  if (!normalized.model) return null;

  if (normalized.protocol === 'local-onnx') {
    return {
      protocol: 'local-onnx',
      baseUrl: '',
      model: normalized.model,
      ...(normalized.remoteHost && /^https?:\/\//i.test(normalized.remoteHost)
        ? { remoteHost: normalized.remoteHost.replace(/\/+$/, '') }
        : {}),
    };
  }

  const active = resolveActiveModelConfig(model);
  let baseUrl = normalized.baseUrl;
  if (!baseUrl) {
    if (normalized.protocol === 'gemini') {
      baseUrl = 'https://generativelanguage.googleapis.com/v1beta';
    } else if (normalized.keyMode === 'inherit' && active.baseUrl) {
      baseUrl = active.baseUrl;
    } else {
      baseUrl = 'https://api.openai.com/v1';
    }
  }
  if (!/^https?:\/\//i.test(baseUrl)) return null;

  let apiKey: string | undefined;
  if (normalized.keyMode === 'dedicated') {
    apiKey = getKey(EMBEDDING_KEY_SCOPE)?.trim() || undefined;
  } else if (normalized.keyMode === 'inherit') {
    apiKey = getKey(active.keyScope)?.trim() || undefined;
  }

  if (normalized.keyMode !== 'none' && !apiKey && !isLoopbackUrl(baseUrl)) {
    return null;
  }

  return {
    protocol: normalized.protocol,
    baseUrl: baseUrl.replace(/\/+$/, ''),
    model: normalized.model,
    apiKey,
  };
}

export function resolveActiveModelConfig(model: ModelSettings): ResolvedActiveModelConfig {
  const profiles = model.providers ?? [];
  const matched = findActiveInProfiles(profiles, model);
  if (matched) {
    const { profile, entry } = matched;
    const translationModel = (entry?.modelId || model.translationModel).trim();
    const layoutModel = (model.layoutModel || translationModel).trim() || translationModel;
    return {
      keyScope: profile.id,
      profileId: profile.id,
      provider: profile.protocol,
      baseUrl: (entry?.baseUrl ?? profile.baseUrl).trim(),
      translationModel,
      layoutModel,
      contextWindowTokens:
        entry?.contextWindowTokens ?? model.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS,
      effortPreset: entry?.effortPreset ?? model.effortPreset,
      serviceTier: entry?.serviceTier ?? model.serviceTier,
    };
  }

  const activeSaved =
    model.savedModels?.find((m) => m.id === model.activeModelId) ??
    model.savedModels?.find((m) => m.provider === model.provider && m.modelId === model.translationModel.trim());
  const provider = activeSaved?.provider ?? model.provider;
  const translationModel = (activeSaved?.modelId ?? model.translationModel).trim();
  const layoutModel = model.layoutModel.trim() || translationModel;
  return {
    keyScope: activeSaved?.profileId || provider,
    provider,
    baseUrl: (activeSaved?.baseUrl ?? model.baseUrl).trim(),
    translationModel,
    layoutModel,
    contextWindowTokens:
      activeSaved?.contextWindowTokens ?? model.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS,
    effortPreset: activeSaved?.effortPreset ?? model.effortPreset,
    serviceTier: activeSaved?.serviceTier ?? model.serviceTier,
  };
}
