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
import type { ModelSettings, ProviderId, ProviderProfile, SavedModelEntry } from './ipc';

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
