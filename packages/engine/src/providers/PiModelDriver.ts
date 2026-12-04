/**
 * Model driver backed by pi-ai.
 *
 * pi-ai is ESM-only and pulls in provider SDKs, so it is loaded lazily on
 * first use. Auth never falls back to ambient environment variables: the
 * key comes from the user's settings via the host, per request.
 */

import type { Api, AssistantMessage, Model, Models } from '@earendil-works/pi-ai';
import {
  clampEffortToPreset,
  DEFAULT_MODEL_EXECUTION_LIMITS,
  inferModelCapabilities,
  normalizeContextWindowTokens,
  normalizeModelExecutionLimits,
  type ModelEffortPreset,
  type ModelExecutionLimits,
  type ModelReasoningEffort,
  type ModelServiceTier,
} from '@babelpaper/core';
import {
  classifyError,
  parseRetryAfter,
  type ModelCall,
  type ModelCallResult,
  type ModelDriver,
  type NativeWebSearchCapability,
  type WebSourceCitation,
} from './ModelDriver';
import { estimateInputTokens, IMAGE_INPUT_ALLOWANCE_TOKENS } from './tokens';
import { runWebSearch } from '../search/webSearch';
import type { WebSearchResponse } from '../search/types';

export type ProviderKind = 'anthropic' | 'openai' | 'gemini' | 'openai-compatible' | 'deepseek' | 'stepfun';

export interface ModelProfile {
  provider: ProviderKind;
  model: string;
  /** Required for `openai-compatible`; optional endpoint override (e.g. a relay) for the others. */
  baseUrl: string;
  apiKey: string;
  /** Application context ceiling, independent of the provider's maximum. */
  contextWindowTokens?: number;
  executionLimits?: Partial<ModelExecutionLimits>;
  /** User-configurable or inferred discrete reasoning effort capability preset. */
  effortPreset?: ModelEffortPreset;
  /** Optional OpenAI `service_tier` (`default` | `priority` | `flex`); omitted when `default`. */
  serviceTier?: ModelServiceTier;
}

export interface PiDriverOptions {
  /** Custom fetch, e.g. Electron's `net.fetch` so system proxy settings apply. */
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

const PI_PROVIDER_ID: Record<ProviderKind, string> = {
  anthropic: 'anthropic',
  openai: 'openai',
  gemini: 'google',
  'openai-compatible': 'openai-compatible',
  deepseek: 'deepseek',
  stepfun: 'stepfun',
};

function contextLimit(modelLimit: number, requested?: number): number {
  const applicationLimit = normalizeContextWindowTokens(requested);
  return Math.min(modelLimit, applicationLimit);
}

/** No ambient credentials: no environment variables, no credential files. */
const isolatedAuthContext = {
  env: async () => undefined,
  fileExists: async () => false,
};

function isDeepSeekFlashModelId(modelId: string): boolean {
  return /^deepseek-(?:v[\d.]+-)?flash(?:$|-)/i.test(modelId.trim());
}

async function buildModels(profile: ModelProfile): Promise<{ models: Models; model: Model<Api> }> {
  const pi = await import('@earendil-works/pi-ai');
  const models = pi.createModels({ authContext: isolatedAuthContext });
  const providerId = PI_PROVIDER_ID[profile.provider];

  if (['openai-compatible', 'deepseek', 'stepfun'].includes(profile.provider)) {
    profile = { ...profile, baseUrl: profile.baseUrl || (profile.provider === 'deepseek' ? 'https://api.deepseek.com' : profile.provider === 'stepfun' ? 'https://api.stepfun.com/v1' : '') };
    if (!profile.baseUrl) throw new Error('OpenAI 兼容服务需要填写 Base URL');
    const { openAICompletionsApi } = await import('@earendil-works/pi-ai/api/openai-completions.lazy');
    const stepFun = profile.provider === 'stepfun' || ['api.stepfun.com', 'api.stepfun.ai'].includes(new URL(profile.baseUrl).hostname);
    const deepSeek = profile.provider === 'deepseek' || new URL(profile.baseUrl).hostname === 'api.deepseek.com';
    const step5 = stepFun && profile.model === 'step-5-preview';
    const deepSeekFlash = deepSeek && isDeepSeekFlashModelId(profile.model);
    const model: Model<'openai-completions'> = {
      id: profile.model,
      name: profile.model,
      api: 'openai-completions',
      provider: providerId,
      baseUrl: profile.baseUrl,
      reasoning:
        profile.effortPreset !== undefined
          ? profile.effortPreset !== 'none'
          : step5 || deepSeekFlash,
      // Step 5 accepts low/medium/high. Never send unsupported "off" or "minimal".
      // https://platform.stepfun.com/docs/zh/guides/models/step-5-preview
      thinkingLevelMap: step5 ? { off: null, minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: null }
        : deepSeekFlash ? { off: null, minimal: 'low', low: 'low', medium: 'high', high: 'high', xhigh: null } : undefined,
      // Step's documented output cap is max_tokens. pi's unknown-provider default
      // uses max_completion_tokens, which this endpoint can silently ignore.
      compat: stepFun || deepSeek ? { maxTokensField: 'max_tokens', supportsDeveloperRole: false, supportsStore: false,
        ...(deepSeek ? { requiresReasoningContentOnAssistantMessages: true } : {}) } : undefined,
      input: ['text', 'image'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      // Flash's current multimodal API supports 1M context and 384K output.
      // https://api-docs.deepseek.com/api/create-chat-completion/
      contextWindow: contextLimit(step5 ? 1_024_000 : deepSeekFlash ? 1_048_576 : 128_000, profile.contextWindowTokens),
      maxTokens: step5 ? 64_000 : deepSeekFlash ? 393_216 : 8192,
    };
    models.setProvider(
      pi.createProvider({
        id: providerId,
        name: 'OpenAI compatible',
        baseUrl: profile.baseUrl,
        // Only the per-request key (passed in as the credential) is ever used.
        auth: {
          apiKey: {
            name: 'API key',
            resolve: async ({ credential }) => (credential?.key ? { auth: { apiKey: credential.key } } : undefined),
          },
        },
        models: [model],
        api: openAICompletionsApi(),
      }),
    );
    return { models, model: model as Model<Api> };
  }

  const factory =
    profile.provider === 'anthropic'
      ? (await import('@earendil-works/pi-ai/providers/anthropic')).anthropicProvider
      : profile.provider === 'openai'
        ? (await import('@earendil-works/pi-ai/providers/openai')).openaiProvider
        : (await import('@earendil-works/pi-ai/providers/google')).googleProvider;
  models.setProvider(factory());

  let model = models.getModel(providerId, profile.model);
  if (!model) {
    // A model id the catalog does not know yet: reuse the provider's wire format
    // (prefer a modern reasoning+vision template for newer GPT-5/6 ids rather than gpt-4).
    const catalog = models.getModels(providerId);
    const template =
      (providerId === 'openai' && /^gpt-(5|6)/i.test(profile.model)
        ? catalog.find((m) => m.id === 'gpt-6.1-sol') ?? catalog.find((m) => m.reasoning && m.input.includes('image'))
        : undefined) ?? catalog[0];
    if (!template) throw new Error(`未知的服务商：${profile.provider}`);
    model = {
      ...template,
      id: profile.model,
      name: profile.model,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
  }
  if (profile.baseUrl) model = { ...model, baseUrl: profile.baseUrl };
  model = { ...model, contextWindow: contextLimit(model.contextWindow, profile.contextWindowTokens) };
  return { models, model };
}

function safeHostname(url?: string): string {
  if (!url) return '';
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function addWebSource(sink: Map<string, WebSourceCitation>, url?: string, title?: string, snippet?: string): void {
  if (!url || !/^https?:\/\//i.test(url)) return;
  const cleanUrl = url.trim();
  const prev = sink.get(cleanUrl);
  if (!prev) {
    sink.set(cleanUrl, {
      url: cleanUrl,
      title: (title?.trim() || cleanUrl).slice(0, 160),
      ...(snippet?.trim() ? { snippet: snippet.trim().slice(0, 300) } : {}),
    });
  } else if (title?.trim() && prev.title === prev.url) {
    prev.title = title.trim().slice(0, 160);
  }
}

/** Extracts grounded web URLs from raw provider SSE chunks (OpenAI Responses, Anthropic Messages, Gemini). */
function extractWebSourcesFromEvent(api: string, event: unknown, sink: Map<string, WebSourceCitation>): void {
  if (!event || typeof event !== 'object') return;
  const ev = event as Record<string, any>;

  if (api === 'openai-responses') {
    if (ev.type === 'response.output_text.annotation.added' && ev.annotation?.type === 'url_citation') {
      addWebSource(sink, ev.annotation.url, ev.annotation.title);
    }
    const items: any[] =
      ev.type === 'response.output_item.done' && ev.item
        ? [ev.item]
        : ev.type === 'response.completed' && Array.isArray(ev.response?.output)
          ? ev.response.output
          : [];
    for (const item of items) {
      if (Array.isArray(item?.content)) {
        for (const part of item.content) {
          if (Array.isArray(part?.annotations)) {
            for (const ann of part.annotations) {
              if (ann?.type === 'url_citation') {
                addWebSource(sink, ann.url, ann.title);
              }
            }
          }
        }
      }
      if (item?.type === 'web_search_call' && Array.isArray(item?.action?.sources)) {
        for (const src of item.action.sources) {
          addWebSource(sink, src?.url, src?.title);
        }
      }
    }
    return;
  }

  if (api === 'anthropic-messages') {
    if (ev.type === 'content_block_start' && ev.content_block?.type === 'web_search_tool_result') {
      const content = ev.content_block.content;
      if (Array.isArray(content)) {
        for (const entry of content) {
          if (entry?.type === 'web_search_result') {
            addWebSource(sink, entry.url, entry.title);
          }
        }
      }
    }
    if (ev.type === 'content_block_delta' && ev.delta?.type === 'citations_delta') {
      const cit = ev.delta.citation;
      if (cit?.type === 'web_search_result_location') {
        addWebSource(sink, cit.url, cit.title, cit.cited_text);
      }
    }
    return;
  }

  if (api === 'google-generative-ai') {
    const chunks = ev.candidates?.[0]?.groundingMetadata?.groundingChunks;
    if (Array.isArray(chunks)) {
      for (const chunk of chunks) {
        if (chunk?.web?.uri) {
          addWebSource(sink, chunk.web.uri, chunk.web.title);
        }
      }
    }
  }
}

export class PiModelDriver implements ModelDriver {
  private constructor(
    private readonly models: Models,
    private readonly piModel: Model<Api>,
    private readonly apiKey: string,
    private readonly options: PiDriverOptions,
    private readonly effortPreset?: ModelEffortPreset,
    private readonly serviceTier?: ModelServiceTier,
  ) {}

  /** Builds a driver for a user profile. */
  static async create(profile: ModelProfile, options: PiDriverOptions = {}): Promise<PiModelDriver> {
    const { models, model } = await buildModels(profile);
    return new PiModelDriver(
      models,
      model,
      profile.apiKey,
      {
        ...options,
        timeoutMs: options.timeoutMs ?? normalizeModelExecutionLimits(profile.executionLimits).requestTimeoutMs,
      },
      profile.effortPreset,
      profile.serviceTier,
    );
  }

  /** Builds a driver around an existing pi `Models` collection (tests use pi's faux provider). */
  static fromModels(models: Models, model: Model<Api>, apiKey: string, options: PiDriverOptions = {}): PiModelDriver {
    return new PiModelDriver(models, model, apiKey, options);
  }

  get provider(): string {
    return this.piModel.provider;
  }

  get model(): string {
    return this.piModel.id;
  }

  nativeWebSearchCapability(): NativeWebSearchCapability {
    if (this.piModel.api === 'openai-responses' || this.piModel.api === 'anthropic-messages') {
      return 'inline';
    }
    if (this.piModel.api === 'google-generative-ai') {
      return 'subcall';
    }
    if (this.isDeepSeekProvider()) {
      return 'inline';
    }
    if (this.isStepFunProvider()) {
      return this.isStep5() ? 'stepfun-api' : 'inline';
    }
    return 'none';
  }

  async runProviderWebSearch(
    query: string,
    maxResults = 8,
    topic: 'general' | 'research' | 'news' = 'research',
  ): Promise<WebSearchResponse> {
    if (!this.isStepFunProvider()) {
      throw new Error(`${this.piModel.provider} 不支持独立的搜索端点`);
    }
    return runWebSearch({
      provider: 'stepfun',
      query,
      apiKey: this.apiKey,
      baseUrl: this.piModel.baseUrl,
      maxResults,
      topic,
      fetch: this.options.fetch,
    });
  }

  async call(request: ModelCall): Promise<ModelCallResult> {
    // Conservative local estimate; the provider's tokenizer/image accounting
    // remains authoritative. Never silently truncate a tool conversation.
    let chars = request.system.length + JSON.stringify(request.tools ?? []).length;
    let imageCount = 0;
    if (request.messages) for (const message of request.messages) {
      if (typeof message.content === 'string') chars += message.content.length;
      else for (const content of message.content) {
        if (content.type === 'image') imageCount++;
        else chars += JSON.stringify(content).length;
      }
    } else { chars += request.user.length; imageCount = request.images?.length ?? 0; }
    const estimated = Math.ceil(chars / 1.4) + imageCount * IMAGE_INPUT_ALLOWANCE_TOKENS;
    const limit = this.piModel.contextWindow;
    const outputReserved = Math.min(request.maxOutputTokens, this.piModel.maxTokens || request.maxOutputTokens);
    if (this.isStep5() && imageCount > 60) return {
      stopReason: 'error', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
      error: { code: 'internal', retryable: false, message: `Step 5 单次请求最多支持 60 张图片，当前 ${imageCount} 张；未截断或发送请求` },
    };
    if (Number.isFinite(limit) && estimated + outputReserved > limit) return {
      stopReason: 'error', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
      error: { code: 'internal', retryable: false, message: `上下文估算 ${estimated} token，加输出预留超过 ${limit} token 上限；未截断或发送请求` },
    };
    const timeoutMs = Math.min(this.options.timeoutMs ?? DEFAULT_MODEL_EXECUTION_LIMITS.requestTimeoutMs, request.timeoutMs ?? Infinity);
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), timeoutMs);
    try {
      const combinedSignal = AbortSignal.any([request.signal, deadline.signal]);
      const attempt = await this.streamCall(request, combinedSignal, timeoutMs);
      const httpStatus =
        attempt.status ??
        Number(/\b(400|422)\b/.exec(attempt.result.error?.message ?? '')?.[1] ?? NaN);
      if (
        request.webSearch === 'auto' &&
        attempt.injectedNativeSearch &&
        attempt.received === 0 &&
        attempt.result.stopReason === 'error' &&
        (httpStatus === 400 || httpStatus === 422) &&
        !combinedSignal.aborted
      ) {
        // Third-party relays may reject server-side web_search tool schemas with HTTP 400/422;
        // gracefully fall back once without the native search tool parameter so the turn succeeds.
        const fallback = await this.streamCall({ ...request, webSearch: false }, combinedSignal, timeoutMs);
        if (deadline.signal.aborted && !request.signal.aborted) {
          return { ...fallback.result, stopReason: 'error', error: { code: 'network', retryable: true,
            message: `模型请求在 ${timeoutMs} ms 内未完成` } };
        }
        return fallback.result;
      }
      if (deadline.signal.aborted && !request.signal.aborted) {
        return { ...attempt.result, stopReason: 'error', error: { code: 'network', retryable: true,
          message: `模型请求在 ${timeoutMs} ms 内未完成` } };
      }
      return attempt.result;
    } finally { clearTimeout(timer); }
  }

  private async streamCall(
    request: ModelCall,
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<{ result: ModelCallResult; status?: number; received: number; injectedNativeSearch: boolean }> {
    let status: number | undefined;
    let retryAfter: string | undefined;
    let received = 0;
    const webSources = new Map<string, WebSourceCitation>();
    // Required SDK metadata only; BabelPaper does not calculate monetary usage.
    const model = { ...this.piModel, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    const preset = this.effortPreset ?? inferModelCapabilities(model.provider, model.id).effortPreset;
    const isOpenAiApi = model.api.startsWith('openai');
    const rawEffort = request.reasoningEffort;
    const clampedEffort =
      rawEffort !== undefined
        ? clampEffortToPreset(rawEffort, preset)
        : isOpenAiApi && model.reasoning
          ? clampEffortToPreset('low', preset)
          : null;
    const piReasoning: Exclude<ModelReasoningEffort, 'off'> | undefined =
      clampedEffort && clampedEffort !== 'off' && (isOpenAiApi ? model.reasoning : rawEffort !== undefined)
        ? clampedEffort
        : undefined;
    const applyServiceTier =
      isOpenAiApi && !this.isStep5() && !this.isDeepSeekFlash() && !!this.serviceTier && this.serviceTier !== 'default';

    const webSearchMode = request.webSearch || false;
    const cap = this.nativeWebSearchCapability();
    const shouldInjectNativeSearch =
      webSearchMode === 'native-only'
        ? cap === 'inline' || cap === 'subcall'
        : webSearchMode === 'auto'
          ? cap === 'inline' || (cap === 'subcall' && (!request.tools || request.tools.length === 0))
          : false;

    const needsPayloadHook =
      this.isStep5() ||
      this.isDeepSeekFlash() ||
      applyServiceTier ||
      shouldInjectNativeSearch ||
      (model.api === 'openai-responses' && model.input.includes('image'));

    const stream = this.models.streamSimple(
      model,
      {
        systemPrompt: request.system,
        tools: webSearchMode === 'native-only' ? undefined : request.tools,
        messages: request.messages ?? [{ role: 'user', content: request.images?.length
          ? [{ type: 'text', text: request.user }, ...request.images.map((i) => ({ type: 'image' as const, ...i }))]
          : request.user, timestamp: Date.now() }],
      },
      {
        apiKey: this.apiKey,
        signal,
        maxTokens: Math.min(request.maxOutputTokens, model.maxTokens || request.maxOutputTokens),
        // The harness owns retries and accounts every attempt.
        maxRetries: 0,
        timeoutMs,
        // The Google adapter rejects a custom fetch.
        fetch: model.api.startsWith('google') ? undefined : this.options.fetch,
        reasoning: piReasoning,
        // Preserve document pixels on supported vision APIs; translate DeepSeek thinking,
        // optional OpenAI service_tier, and provider-native server-side web search parameters.
        onPayload: needsPayloadHook ? (payload) => {
          const body = payload as Record<string, any>;
          const deepSeekPatch = this.isDeepSeekFlash()
            ? clampedEffort === 'off'
              ? { thinking: { type: 'disabled' } }
              : {
                  thinking: { type: 'enabled' },
                  reasoning_effort: clampedEffort === 'high' || clampedEffort === 'xhigh' || rawEffort === 'medium' ? 'high' : 'low',
                }
            : {};
          const next: Record<string, any> = {
            ...body,
            ...deepSeekPatch,
            ...(applyServiceTier ? { service_tier: this.serviceTier } : {}),
            ...(Array.isArray(body.input) ? { input: body.input.map((item: any) => ({ ...item, content: Array.isArray(item.content)
              ? item.content.map((part: any) => part.type === 'input_image' ? { ...part, detail: 'high' } : part) : item.content })) } : {}),
            ...(body.messages
              ? {
                  messages: body.messages.map((message: any) => ({ ...message,
                    content: Array.isArray(message.content) ? message.content.map((part: any) => part.type === 'image_url'
                      ? { ...part, image_url: { ...part.image_url, detail: 'high' } } : part) : message.content })),
                }
              : {}),
          };

          if (shouldInjectNativeSearch) {
            if (model.api === 'openai-responses') {
              const tools = Array.isArray(next.tools) ? [...next.tools] : [];
              if (!tools.some((t: any) => t?.type === 'web_search' || t?.type === 'web_search_preview')) {
                tools.push({ type: 'web_search' });
              }
              next.tools = tools;
            } else if (model.api === 'anthropic-messages') {
              const tools = Array.isArray(next.tools) ? [...next.tools] : [];
              if (!tools.some((t: any) => typeof t?.type === 'string' && t.type.startsWith('web_search'))) {
                tools.push({ type: 'web_search_20250305', name: 'web_search', max_uses: 5 });
              }
              next.tools = tools;
            } else if (model.api === 'google-generative-ai') {
              const cfg = (next.config && typeof next.config === 'object') ? { ...next.config } : {};
              // Gemini generateContent disallows combining googleSearch with functionDeclarations.
              cfg.tools = [{ googleSearch: {} }];
              delete cfg.toolConfig;
              next.config = cfg;
            } else if (model.api === 'openai-completions') {
              const tools = Array.isArray(next.tools) ? [...next.tools] : [];
              if (this.isDeepSeekProvider()) {
                if (!tools.some((t: any) => t?.type === 'deepseek_web_search')) {
                  tools.push({ type: 'deepseek_web_search', name: 'deepseek_web_search' });
                }
                next.tools = tools;
              } else if (this.isStepFunProvider() && !this.isStep5()) {
                if (!tools.some((t: any) => t?.type === 'web_search')) {
                  tools.push({
                    type: 'web_search',
                    function: { description: 'Search the internet for up-to-date information.' },
                  });
                }
                next.tools = tools;
              }
            }
          }

          return next;
        } : undefined,
        onProviderStreamEvent: shouldInjectNativeSearch
          ? (ev) => extractWebSourcesFromEvent(model.api, ev, webSources)
          : undefined,
        onResponse: (response) => {
          status = response.status;
          retryAfter = response.headers['retry-after'];
        },
      },
    );
    for await (const event of stream) {
      if (event.type === 'text_delta') {
        received += event.delta.length;
        request.onText(event.delta);
      }
    }
    const message = await stream.result();
    const collectedSources = webSources.size > 0 ? [...webSources.values()] : undefined;
    return {
      result: this.toResult(message, request, received, status, retryAfter, collectedSources),
      status,
      received,
      injectedNativeSearch: shouldInjectNativeSearch,
    };
  }

  private isStepFunProvider(): boolean {
    const host = safeHostname(this.piModel.baseUrl);
    return this.piModel.provider === 'stepfun' || host === 'api.stepfun.com' || host === 'api.stepfun.ai';
  }

  private isDeepSeekProvider(): boolean {
    const host = safeHostname(this.piModel.baseUrl);
    return this.piModel.provider === 'deepseek' || host === 'api.deepseek.com';
  }

  private isStep5(): boolean {
    return this.piModel.id === 'step-5-preview' && this.isStepFunProvider();
  }

  private isDeepSeekFlash(): boolean {
    return isDeepSeekFlashModelId(this.piModel.id) && this.isDeepSeekProvider();
  }

  private toResult(
    message: AssistantMessage,
    request: ModelCall,
    receivedChars: number,
    status: number | undefined,
    retryAfter: string | undefined,
    webSources?: WebSourceCitation[],
  ): ModelCallResult {
    const usage = message.usage;
    const reported = usage.input + usage.output > 0;
    let inputTokens = usage.input;
    let outputTokens = usage.output;
    if (!reported) {
      // No usage from the provider: keep an estimate rather than recording zero.
      let chars = request.system.length + (request.tools ? JSON.stringify(request.tools).length : 0);
      let images = 0;
      if (request.messages) {
        for (const m of request.messages) {
          if (typeof m.content === 'string') chars += m.content.length;
          else for (const c of m.content) {
            if (c.type === 'image') images++;
            else if (c.type === 'text') chars += c.text.length;
            else if (c.type === 'toolCall') chars += c.name.length + JSON.stringify(c.arguments).length;
            else if (c.type === 'thinking') chars += c.thinking.length;
          }
        }
      } else { chars += request.user.length; images = request.images?.length ?? 0; }
      inputTokens = estimateInputTokens(chars) + images * IMAGE_INPUT_ALLOWANCE_TOKENS;
      const nonTextChars = message.content.reduce((sum, c) => sum + (c.type === 'toolCall' ? c.name.length + JSON.stringify(c.arguments).length : c.type === 'thinking' ? c.thinking.length : 0), 0);
      outputTokens = Math.ceil((receivedChars + nonTextChars) / 1.4);
    }
    const base = {
      assistant: message,
      inputTokens,
      outputTokens,
      cacheReadTokens: usage.cacheRead,
      responseId: message.responseId,
      ...(webSources?.length ? { webSources } : {}),
    };
    switch (message.stopReason) {
      case 'stop':
      case 'toolUse':
        return { ...base, stopReason: 'stop' };
      case 'length':
        return { ...base, stopReason: 'length' };
      case 'aborted':
        return { ...base, stopReason: 'aborted' };
      default: {
        const text = message.errorMessage ?? `unexpected stop reason: ${message.stopReason}`;
        const code = status ?? Number(/^(\d{3})\b/.exec(text)?.[1] ?? NaN);
        const error = classifyError(text, Number.isFinite(code) ? code : undefined);
        return { ...base, stopReason: 'error', error: { ...error, retryAfterMs: parseRetryAfter(retryAfter) } };
      }
    }
  }
}
