/**
 * Provider-aware remote model discovery (`GET /models`).
 *
 * Fetches available model IDs from the configured endpoint using the host's
 * stored API key, then enriches each model with local heuristic capability
 * defaults (context window, discrete reasoning effort preset, service_tier support).
 */

import {
  inferModelCapabilities,
  normalizeContextWindowTokens,
  type ModelEffortPreset,
} from '@babelpaper/core';
import type { ProviderKind } from './PiModelDriver';

export interface DiscoveredModel {
  id: string;
  displayName: string;
  contextWindowTokens: number;
  effortPreset: ModelEffortPreset;
  supportsServiceTier: boolean;
}

export interface FetchModelsRequest {
  provider: ProviderKind;
  baseUrl?: string;
  apiKey: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

const DEFAULT_BASE_URLS: Record<ProviderKind, string> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
  deepseek: 'https://api.deepseek.com',
  stepfun: 'https://api.stepfun.com/v1',
  'openai-compatible': '',
};

function stripTrailingSlash(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

function buildOpenAiModelUrls(rawBase: string): string[] {
  const base = stripTrailingSlash(rawBase);
  if (!base) return [];
  if (/\/models$/i.test(base)) return [base];
  if (/\/v\d+[a-z0-9-]*$/i.test(base)) return [`${base}/models`];
  return [`${base}/v1/models`, `${base}/models`];
}

function enrichModel(provider: ProviderKind, id: string, displayName?: string, serverContext?: number): DiscoveredModel {
  const inferred = inferModelCapabilities(provider, id);
  const ctx =
    typeof serverContext === 'number' && Number.isFinite(serverContext) && serverContext >= 8_000
      ? normalizeContextWindowTokens(serverContext)
      : inferred.contextWindowTokens;
  return {
    id,
    displayName: displayName?.trim() || id,
    contextWindowTokens: ctx,
    effortPreset: inferred.effortPreset,
    supportsServiceTier: inferred.supportsServiceTier,
  };
}

function sortDiscovered(list: DiscoveredModel[]): DiscoveredModel[] {
  const seen = new Set<string>();
  const unique: DiscoveredModel[] = [];
  for (const item of list) {
    if (!item.id || seen.has(item.id)) continue;
    seen.add(item.id);
    unique.push(item);
  }
  return unique.sort((a, b) => a.id.localeCompare(b.id));
}

export async function fetchProviderModels(request: FetchModelsRequest): Promise<DiscoveredModel[]> {
  const fetchImpl = request.fetch ?? globalThis.fetch;
  const apiKey = request.apiKey.trim();
  if (!apiKey) throw new Error('请先保存当前服务商的 API Key 再获取模型列表');

  const rawBase = stripTrailingSlash(request.baseUrl || DEFAULT_BASE_URLS[request.provider] || '');
  if (!rawBase) throw new Error('请先填写 Base URL 再获取模型列表');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), request.timeoutMs ?? 15_000);

  try {
    if (request.provider === 'anthropic') {
      const root = rawBase.replace(/\/v1\/messages$/i, '').replace(/\/v1$/i, '');
      const res = await fetchImpl(`${root}/v1/models?limit=100`, {
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`获取模型列表失败（HTTP ${res.status}）`);
      const json = (await res.json()) as { data?: Array<{ id?: string; display_name?: string }> };
      const items = (json.data ?? [])
        .filter((m): m is { id: string; display_name?: string } => typeof m.id === 'string' && m.id.length > 0)
        .map((m) => enrichModel('anthropic', m.id, m.display_name));
      return sortDiscovered(items);
    }

    if (request.provider === 'gemini') {
      const root = rawBase.replace(/\/models$/i, '');
      const url = `${root}/models?pageSize=100`;
      const res = await fetchImpl(url, {
        headers: { 'x-goog-api-key': apiKey },
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`获取 Gemini 模型列表失败（HTTP ${res.status}）`);
      const json = (await res.json()) as {
        models?: Array<{
          name?: string;
          displayName?: string;
          inputTokenLimit?: number;
          supportedGenerationMethods?: string[];
        }>;
      };
      const items = (json.models ?? [])
        .filter((m) => {
          if (typeof m.name !== 'string') return false;
          if (!m.supportedGenerationMethods) return true;
          return m.supportedGenerationMethods.includes('generateContent');
        })
        .map((m) => {
          const cleanId = m.name!.replace(/^models\//, '');
          return enrichModel('gemini', cleanId, m.displayName, m.inputTokenLimit);
        });
      return sortDiscovered(items);
    }

    // OpenAI / DeepSeek / StepFun / OpenAI-Compatible relays
    const candidateUrls = buildOpenAiModelUrls(rawBase);
    let lastStatus = 0;
    for (const url of candidateUrls) {
      const res = await fetchImpl(url, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: controller.signal,
      });
      lastStatus = res.status;
      if (!res.ok) continue;
      type OpenAiRawModel = {
        id?: string;
        name?: string;
        context_length?: number;
        context_window?: number;
        max_context_length?: number;
      };
      const json = (await res.json()) as {
        data?: OpenAiRawModel[];
        models?: OpenAiRawModel[];
      };
      const rawList = Array.isArray(json.data) ? json.data : Array.isArray(json.models) ? json.models : [];
      const items = rawList
        .filter((m) => typeof m.id === 'string' && m.id.length > 0)
        .map((m) =>
          enrichModel(
            request.provider,
            m.id!,
            m.name,
            m.context_length ?? m.context_window ?? m.max_context_length,
          ),
        );
      return sortDiscovered(items);
    }
    throw new Error(`获取模型列表失败（HTTP ${lastStatus || '网络错误'}），请检查 Base URL 与 API Key`);
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error('获取模型列表超时（15 秒）');
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
