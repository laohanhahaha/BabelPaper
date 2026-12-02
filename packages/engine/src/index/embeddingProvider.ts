/**
 * Pluggable Dense Vector Embedding Providers for BabelPaper Hybrid Search.
 *
 * Supports:
 * 1. `HttpEmbeddingProvider`: OpenAI-compatible `/v1/embeddings` (OpenAI
 *    `text-embedding-3-small`, SiliconFlow `BAAI/bge-m3`, DashScope, Ollama
 *    local `http://127.0.0.1:11434/v1/embeddings`, or custom relays) and
 *    Google Gemini native `batchEmbedContents`.
 * 2. `LocalOnnxEmbeddingProvider`: Optional zero-API-key on-device neural
 *    embedding via `@huggingface/transformers` (dynamically imported when
 *    present so Electron desktop bundles stay lean with zero native bloat).
 *
 * All returned vectors are L2-normalized `Float32Array`s so cosine similarity
 * reduces to a single SIMD-friendly dot product.
 */

export interface EmbeddingProvider {
  readonly id: string;
  readonly model: string;
  readonly dims?: number;
  embedPassages(texts: readonly string[], signal?: AbortSignal): Promise<Float32Array[]>;
  embedQuery(query: string, signal?: AbortSignal): Promise<Float32Array>;
}

export interface HttpEmbeddingConfig {
  protocol?: 'openai' | 'gemini';
  baseUrl: string;
  apiKey?: string;
  model: string;
  /** Optional prefix prepended to queries (e.g. `"query: "` for E5 models). */
  queryPrefix?: string;
  /** Optional prefix prepended to passages (e.g. `"passage: "` for E5 models). */
  passagePrefix?: string;
  batchSize?: number;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

export function l2Normalize(vec: ArrayLike<number>): Float32Array {
  const out = new Float32Array(vec.length);
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = Number(vec[i] ?? 0);
    out[i] = v;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (norm > 1e-12) {
    const inv = 1 / norm;
    for (let i = 0; i < out.length; i++) out[i] = out[i]! * inv;
  }
  return out;
}

export function dotProduct(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < len; i++) {
    sum += a[i]! * b[i]!;
  }
  return sum;
}

export function encodeFloat32Vector(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength).slice();
}

export function decodeFloat32Vector(blob: Uint8Array): Float32Array {
  const aligned = new Uint8Array(blob.byteLength);
  aligned.set(blob);
  return new Float32Array(aligned.buffer);
}

/** OpenAI-compatible (`/v1/embeddings`) and Gemini native (`batchEmbedContents`) HTTP Embedding provider. */
export class HttpEmbeddingProvider implements EmbeddingProvider {
  readonly id: string;
  readonly model: string;
  private readonly protocol: 'openai' | 'gemini';
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly queryPrefix: string;
  private readonly passagePrefix: string;
  private readonly batchSize: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(config: HttpEmbeddingConfig) {
    this.protocol = config.protocol ?? 'openai';
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.apiKey = config.apiKey?.trim() || undefined;
    this.model = config.model.trim();
    this.id = `http:${this.protocol}:${this.model}`;
    const isE5 = /\be5\b/i.test(this.model);
    this.queryPrefix = config.queryPrefix ?? (isE5 ? 'query: ' : '');
    this.passagePrefix = config.passagePrefix ?? (isE5 ? 'passage: ' : '');
    this.batchSize = Math.max(1, Math.min(128, Math.trunc(config.batchSize ?? 32)));
    this.timeoutMs = Math.max(5_000, config.timeoutMs ?? 45_000);
    this.fetchImpl = config.fetch ?? globalThis.fetch;
  }

  async embedQuery(query: string, signal?: AbortSignal): Promise<Float32Array> {
    const [vec] = await this.embedRaw([`${this.queryPrefix}${query.trim()}`], 'RETRIEVAL_QUERY', signal);
    if (!vec) throw new Error('Embedding API returned empty vector for query');
    return vec;
  }

  async embedPassages(texts: readonly string[], signal?: AbortSignal): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    const results: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += this.batchSize) {
      if (signal?.aborted) throw new Error('Embedding aborted');
      const chunk = texts.slice(i, i + this.batchSize).map((t) => `${this.passagePrefix}${t.slice(0, 6000)}`);
      const vecs = await this.embedRaw(chunk, 'RETRIEVAL_DOCUMENT', signal);
      results.push(...vecs);
    }
    return results;
  }

  private async embedRaw(
    inputs: readonly string[],
    geminiTaskType: 'RETRIEVAL_QUERY' | 'RETRIEVAL_DOCUMENT',
    signal?: AbortSignal,
  ): Promise<Float32Array[]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      if (this.protocol === 'gemini') {
        const modelPath = this.model.startsWith('models/') ? this.model : `models/${this.model}`;
        const url = `${this.baseUrl}/${modelPath}:batchEmbedContents${this.apiKey ? `?key=${encodeURIComponent(this.apiKey)}` : ''}`;
        const res = await this.fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            requests: inputs.map((text) => ({
              model: modelPath,
              taskType: geminiTaskType,
              content: { parts: [{ text }] },
            })),
          }),
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(`Gemini embedding HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
        const json = (await res.json()) as { embeddings?: Array<{ values?: number[] }> };
        const embs = json.embeddings ?? [];
        if (embs.length !== inputs.length) {
          throw new Error(`Gemini embedding count mismatch: expected ${inputs.length}, got ${embs.length}`);
        }
        return embs.map((e) => l2Normalize(e.values ?? []));
      }

      const url = this.baseUrl.endsWith('/embeddings') ? this.baseUrl : `${this.baseUrl}/embeddings`;
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: this.model,
          input: inputs,
          encoding_format: 'float',
        }),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`Embedding API HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      const json = (await res.json()) as { data?: Array<{ index?: number; embedding?: number[] }> };
      const sorted = [...(json.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      if (sorted.length !== inputs.length) {
        throw new Error(`Embedding count mismatch: expected ${inputs.length}, got ${sorted.length}`);
      }
      return sorted.map((d) => l2Normalize(d.embedding ?? []));
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }
}

export interface LocalOnnxEmbeddingOptions {
  /** HuggingFace ONNX model ID (default: `Xenova/multilingual-e5-small`, 384-dim ZH+EN SOTA). */
  model?: string;
  cacheDir?: string;
  /** Optional HuggingFace mirror host (e.g. `https://hf-mirror.com`). */
  remoteHost?: string;
  dtype?: 'q8' | 'fp32' | 'fp16';
  batchSize?: number;
}

/**
 * Optional local on-device ONNX neural embedding provider powered by
 * `@huggingface/transformers` (dynamically imported only when used).
 */
export class LocalOnnxEmbeddingProvider implements EmbeddingProvider {
  readonly id: string;
  readonly model: string;
  private readonly cacheDir?: string;
  private readonly remoteHost?: string;
  private readonly dtype: 'q8' | 'fp32' | 'fp16';
  private readonly batchSize: number;
  private readonly queryPrefix: string;
  private readonly passagePrefix: string;
  private extractorPromise: Promise<(input: string | string[], opts: Record<string, unknown>) => Promise<{ data: Float32Array; dims: number[] }>> | null = null;

  constructor(options: LocalOnnxEmbeddingOptions = {}) {
    this.model = options.model ?? 'Xenova/multilingual-e5-small';
    this.id = `local-onnx:${this.model}`;
    this.cacheDir = options.cacheDir;
    this.remoteHost = options.remoteHost ?? process.env.HF_ENDPOINT;
    this.dtype = options.dtype ?? 'q8';
    this.batchSize = Math.max(1, Math.min(64, Math.trunc(options.batchSize ?? 16)));
    const isE5 = /\be5\b/i.test(this.model);
    const isBge = /\bbge-/i.test(this.model);
    this.queryPrefix = isE5
      ? 'query: '
      : isBge
        ? 'Represent this sentence for searching relevant passages: '
        : '';
    this.passagePrefix = isE5 ? 'passage: ' : '';
  }

  private async getExtractor() {
    if (!this.extractorPromise) {
      this.extractorPromise = (async () => {
        const modName = '@huggingface/transformers';
        let hf: Record<string, unknown>;
        try {
          hf = (await import(modName)) as Record<string, unknown>;
        } catch {
          throw new Error(
            '本地 ONNX 向量模型需要安装可选依赖 `@huggingface/transformers`（或改用 OpenAI/SiliconFlow/Ollama HTTP Embedding 接口）。',
          );
        }
        const env = hf.env as Record<string, unknown> | undefined;
        if (env) {
          if (this.cacheDir) env.cacheDir = this.cacheDir;
          if (this.remoteHost) env.remoteHost = this.remoteHost.replace(/\/+$/, '') + '/';
        }
        const pipeline = hf.pipeline as (
          task: string,
          model: string,
          opts?: Record<string, unknown>,
        ) => Promise<(input: string | string[], opts: Record<string, unknown>) => Promise<{ data: Float32Array; dims: number[] }>>;
        return pipeline('feature-extraction', this.model, { dtype: this.dtype });
      })().catch((err) => {
        this.extractorPromise = null;
        throw err;
      });
    }
    return this.extractorPromise;
  }

  async embedQuery(query: string, signal?: AbortSignal): Promise<Float32Array> {
    if (signal?.aborted) throw new Error('Embedding aborted');
    const [vec] = await this.embedBatch([`${this.queryPrefix}${query.trim()}`]);
    return vec!;
  }

  async embedPassages(texts: readonly string[], signal?: AbortSignal): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    const out: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += this.batchSize) {
      if (signal?.aborted) throw new Error('Embedding aborted');
      const slice = texts.slice(i, i + this.batchSize).map((t) => `${this.passagePrefix}${t.slice(0, 2000)}`);
      const batch = await this.embedBatch(slice);
      out.push(...batch);
    }
    return out;
  }

  private async embedBatch(inputs: string[]): Promise<Float32Array[]> {
    const extractor = await this.getExtractor();
    const tensor = await extractor(inputs, { pooling: 'mean', normalize: true });
    const dims = tensor.dims;
    const dim = dims[dims.length - 1] ?? 384;
    const data = tensor.data;
    const vectors: Float32Array[] = [];
    for (let i = 0; i < inputs.length; i++) {
      const slice = data.subarray(i * dim, (i + 1) * dim);
      vectors.push(l2Normalize(slice));
    }
    return vectors;
  }
}
