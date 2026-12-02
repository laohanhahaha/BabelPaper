/**
 * Five honest, zero-leakage retrieval systems for fair apples-to-apples
 * ablation benchmarking on real PDFs (no hardcoded domain synonym dictionaries!):
 *
 * 1. `naive-chunk-tfidf`  : Fixed 1200-char overlapping chunks + alphanumeric TF-IDF cosine.
 * 2. `fts5-bm25-flat`     : Flat SQLite FTS5 BM25 (no query cleaning, no TOC/symbol routing, no vectors).
 * 3. `babel-lexical-l0l1` : Production `hybridSearch` WITHOUT dense vectors (L0 Outline + Inferred
 *                           Page Headings + Symbol Index + Kerning Repair + Query Cleaning RRF).
 * 4. `dense-vector-only`  : Pure Dense Neural Embedding RAG (`Xenova/multilingual-e5-small` or
 *                           configured HTTP embedding API) over heading-contextualized chunks.
 * 5. `babel-hybrid-rrf`   : Full Production BabelPaper Hybrid Search (Dense Neural Embeddings +
 *                           Heading-Weighted FTS5 BM25 + Technical Symbol Index + L0 Outline RRF).
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  HttpEmbeddingProvider,
  LocalOnnxEmbeddingProvider,
  SearchIndex,
  cleanRetrievalQuery,
  ensureEmbeddingsIndexed,
  extractContentKeywords,
  hybridSearch,
  type EmbeddingProvider,
} from '@babelpaper/engine';
import type { RetrievalHit, RetrievalOutput, RetrieverEngine } from './schema';

const EN_STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'by', 'can', 'could', 'did', 'do', 'does',
  'for', 'from', 'had', 'has', 'have', 'how', 'in', 'into', 'is', 'it', 'its', 'many', 'may',
  'much', 'of', 'on', 'or', 'our', 'per', 'should', 'that', 'the', 'their', 'them', 'there',
  'these', 'they', 'this', 'those', 'to', 'under', 'use', 'used', 'using', 'was', 'we', 'were',
  'what', 'when', 'where', 'which', 'who', 'why', 'will', 'with', 'would', 'between', 'during',
]);

// -------------------------------------------- Retriever 1: Naive Chunk TF-IDF

function naiveTokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff]+/)
    .filter((t) => t.length >= 2 && !EN_STOPWORDS.has(t));
}

export const naiveChunkTfidfRetriever: RetrieverEngine = {
  id: 'naive-chunk-tfidf',
  label: 'Naive Chunk TF-IDF (Baseline)',
  description: 'Fixed 1200-char overlapping chunks with alphanumeric TF-IDF cosine (no TOC, no symbol index, no vectors).',
  async prepare(doc) {
    const t0 = performance.now();
    const CHUNK_SIZE = 1200;
    const OVERLAP = 200;

    interface ChunkVec {
      pageIndex: number;
      tf: Map<string, number>;
    }

    const chunks: ChunkVec[] = [];
    const df = new Map<string, number>();

    for (let pageIndex = 0; pageIndex < doc.pageTexts.length; pageIndex++) {
      const text = doc.pageTexts[pageIndex] ?? '';
      if (!text.trim()) continue;
      for (let start = 0; start < text.length; start += CHUNK_SIZE - OVERLAP) {
        const slice = text.slice(start, start + CHUNK_SIZE);
        const tokens = naiveTokenize(slice);
        if (tokens.length === 0) break;
        const tf = new Map<string, number>();
        for (const tok of tokens) tf.set(tok, (tf.get(tok) ?? 0) + 1);
        for (const tok of tf.keys()) df.set(tok, (df.get(tok) ?? 0) + 1);
        chunks.push({ pageIndex, tf });
        if (start + CHUNK_SIZE >= text.length) break;
      }
    }

    const N = Math.max(1, chunks.length);
    const idf = new Map<string, number>();
    for (const [tok, count] of df.entries()) {
      idf.set(tok, Math.log((N + 1) / (count + 1)) + 1);
    }

    const postings = new Map<string, Array<{ chunkIdx: number; weight: number }>>();
    for (let i = 0; i < chunks.length; i++) {
      const ch = chunks[i]!;
      let sumSq = 0;
      const weighted: Array<[string, number]> = [];
      for (const [tok, freq] of ch.tf.entries()) {
        const w = (1 + Math.log(freq)) * (idf.get(tok) ?? 1);
        sumSq += w * w;
        weighted.push([tok, w]);
      }
      const norm = Math.sqrt(sumSq) || 1;
      for (const [tok, w] of weighted) {
        let list = postings.get(tok);
        if (!list) {
          list = [];
          postings.set(tok, list);
        }
        list.push({ chunkIdx: i, weight: w / norm });
      }
    }

    const indexMs = Math.round((performance.now() - t0) * 100) / 100;

    return {
      indexMs,
      async search(query, topK): Promise<RetrievalOutput> {
        const q0 = performance.now();
        const qTokens = naiveTokenize(query);
        const qTf = new Map<string, number>();
        for (const tok of qTokens) qTf.set(tok, (qTf.get(tok) ?? 0) + 1);

        let qSumSq = 0;
        const qVec: Array<[string, number]> = [];
        for (const [tok, freq] of qTf.entries()) {
          const termIdf = idf.get(tok);
          if (termIdf === undefined) continue;
          const w = (1 + Math.log(freq)) * termIdf;
          qSumSq += w * w;
          qVec.push([tok, w]);
        }
        const qNorm = Math.sqrt(qSumSq) || 1;
        const pageScores = new Map<number, number>();
        const chunkDots = new Map<number, number>();

        for (const [tok, qw] of qVec) {
          const plist = postings.get(tok);
          if (!plist) continue;
          const qUnit = qw / qNorm;
          for (const entry of plist) {
            chunkDots.set(entry.chunkIdx, (chunkDots.get(entry.chunkIdx) ?? 0) + qUnit * entry.weight);
          }
        }
        for (const [chunkIdx, sim] of chunkDots.entries()) {
          const pIdx = chunks[chunkIdx]!.pageIndex;
          if (sim > (pageScores.get(pIdx) ?? 0)) pageScores.set(pIdx, sim);
        }

        const ranked: RetrievalHit[] = [...pageScores.entries()]
          .sort((a, b) => b[1] - a[1] || a[0] - b[0])
          .slice(0, topK)
          .map(([pageIndex, score]) => ({
            page: pageIndex + 1,
            score: Math.round(score * 10_000) / 10_000,
            channel: 'chunk-tfidf',
          }));

        return {
          hits: ranked,
          latencyMs: Math.round((performance.now() - q0) * 100) / 100,
          abstained: ranked.length === 0 || (ranked[0]?.score ?? 0) < 0.14,
        };
      },
      close() {},
    };
  },
};

// ------------------------------ Shared SQLite SearchIndex (+ Persistent Vector Cache)

function openIndexedDoc(
  doc: {
    docId: string;
    pageTexts: string[];
    outline: Array<{ title: string; level: number; pageIndex: number }>;
  },
  cacheDir?: string,
): { index: SearchIndex; indexMs: number } {
  const t0 = performance.now();
  let dbPath = ':memory:';
  if (cacheDir) {
    mkdirSync(cacheDir, { recursive: true });
    const safeId = doc.docId.replace(/[^a-z0-9._-]+/gi, '_').slice(0, 72);
    dbPath = join(cacheDir, `${safeId}.search.sqlite`);
  }
  const index = SearchIndex.open(dbPath);
  // Always refresh lexical pages_meta / pages_fts / inferred page headings (~20ms per doc);
  // this preserves all cached `page_embeddings` BLOBs so vector search stays warm.
  const headingByPage = new Map<number, string>();
  for (const item of doc.outline) {
    const prev = headingByPage.get(item.pageIndex);
    headingByPage.set(item.pageIndex, prev ? `${prev} · ${item.title}` : item.title);
  }
  index.indexPages(
    doc.pageTexts.map((text, pageIndex) => ({
      pageIndex,
      heading: headingByPage.get(pageIndex) ?? '',
      text,
    })),
  );
  const indexMs = Math.round((performance.now() - t0) * 100) / 100;
  return { index, indexMs };
}

// ---------------------------------------- Retriever 2: Flat FTS5 BM25 Only

export const flatFts5Retriever: RetrieverEngine = {
  id: 'fts5-bm25-flat',
  label: 'Flat FTS5 BM25 (No TOC/Symbol/Vec)',
  description: 'Flat SQLite FTS5 BM25 across all pages without query cleaning, TOC scoping, symbol routing, or dense vectors.',
  async prepare(doc) {
    const { index, indexMs } = openIndexedDoc(doc);
    return {
      indexMs,
      async search(query, topK): Promise<RetrievalOutput> {
        const q0 = performance.now();
        const keywords = extractContentKeywords(query, 10);
        const searchStr = keywords.join(' ') || query;
        const hits = index.search(searchStr, { mode: 'auto', maxResults: topK });
        const ranked: RetrievalHit[] = hits.map((h) => ({
          page: h.pageIndex + 1,
          score: Math.round(h.score * 1000) / 1000,
          snippet: h.snippet,
          channel: 'fts5-flat',
        }));
        return {
          hits: ranked,
          latencyMs: Math.round((performance.now() - q0) * 100) / 100,
          abstained: ranked.length === 0 || (ranked[0]?.score ?? 0) < 1.2,
        };
      },
      close() {
        index.close();
      },
    };
  },
};

// ------------------------- Retriever 3: BabelPaper Lexical L0+L1 (No Vectors)

export const babelLexicalL0L1Retriever: RetrieverEngine = {
  id: 'babel-lexical-l0l1',
  label: 'BabelPaper L0+L1 Lexical+Symbol RRF',
  description: 'Production hybridSearch without vectors: query noise cleaning + inferred page headings + kerning healing + symbol index + L0 TOC RRF.',
  async prepare(doc) {
    const { index, indexMs } = openIndexedDoc(doc);
    return {
      indexMs,
      async search(query, topK): Promise<RetrievalOutput> {
        const q0 = performance.now();
        const res = await hybridSearch(index, query, {
          maxResults: topK,
          outline: doc.outline,
          pageCount: doc.pageCount,
          embeddingProvider: null,
        });
        return {
          hits: res.hits.map((h) => ({
            page: h.pageIndex + 1,
            score: h.score,
            snippet: h.snippet,
            channel: h.channel,
          })),
          latencyMs: Math.round((performance.now() - q0) * 100) / 100,
          abstained: res.abstained,
          debug: res.debug,
        };
      },
      close() {
        index.close();
      },
    };
  },
};

// ------------------------ Retrievers 4 & 5: Dense Vector & Full Hybrid RRF

export interface VectorRetrieverOptions {
  embeddingProvider: EmbeddingProvider;
  vecCacheDir: string;
  /** Shared query-embedding cache so Dense-Only and Hybrid-RRF reuse identical query vectors. */
  queryVectorCache?: Map<string, Float32Array>;
  minVectorCosine?: number;
}

export function createDenseVectorRetriever(opts: VectorRetrieverOptions): RetrieverEngine {
  const qCache = opts.queryVectorCache ?? new Map<string, Float32Array>();
  return {
    id: 'dense-vector-only',
    label: `Dense Vector RAG (${opts.embeddingProvider.model.split('/').pop()})`,
    description: `Pure dense neural chunk retrieval (${opts.embeddingProvider.model}, L2 cosine in SQLite) with heading-contextualized chunks.`,
    async prepare(doc) {
      const t0 = performance.now();
      const { index } = openIndexedDoc(doc, opts.vecCacheDir);
      await ensureEmbeddingsIndexed(index, opts.embeddingProvider, { batchChunks: 24 });
      const indexMs = Math.round((performance.now() - t0) * 100) / 100;
      return {
        indexMs,
        async search(rawQuery, topK): Promise<RetrievalOutput> {
          const q0 = performance.now();
          const cleaned = cleanRetrievalQuery(rawQuery);
          let qVec = qCache.get(cleaned);
          if (!qVec) {
            qVec = await opts.embeddingProvider.embedQuery(cleaned);
            qCache.set(cleaned, qVec);
          }
          const vecHits = index.vectorSearch(qVec, opts.embeddingProvider.model, { maxResults: topK });
          const topCos = vecHits[0]?.maxCosine ?? 0;
          const abstained =
            vecHits.length === 0 || (opts.minVectorCosine !== undefined && topCos < opts.minVectorCosine);
          return {
            hits: abstained
              ? []
              : vecHits.map((h) => ({
                  page: h.pageIndex + 1,
                  score: Math.round(h.score * 10_000) / 10_000,
                  snippet: h.snippet,
                  channel: 'dense-vector',
                })),
            latencyMs: Math.round((performance.now() - q0) * 100) / 100,
            abstained,
            debug: `vecTop=${topCos.toFixed(3)}`,
          };
        },
        close() {
          index.close();
        },
      };
    },
  };
}

export function createBabelHybridRrfRetriever(opts: VectorRetrieverOptions): RetrieverEngine {
  const qCache = opts.queryVectorCache ?? new Map<string, Float32Array>();
  return {
    id: 'babel-hybrid-rrf',
    label: `BabelPaper Hybrid RRF (Dense + BM25 + Symbol + TOC)`,
    description: `Full production Hybrid Search fusing ${opts.embeddingProvider.model} dense vectors + heading-weighted FTS5 BM25 + symbol index + L0 outline via RRF.`,
    async prepare(doc) {
      const t0 = performance.now();
      const { index } = openIndexedDoc(doc, opts.vecCacheDir);
      await ensureEmbeddingsIndexed(index, opts.embeddingProvider, { batchChunks: 24 });
      const indexMs = Math.round((performance.now() - t0) * 100) / 100;
      return {
        indexMs,
        async search(rawQuery, topK): Promise<RetrievalOutput> {
          const q0 = performance.now();
          const cleaned = cleanRetrievalQuery(rawQuery);
          let qVec = qCache.get(cleaned);
          if (!qVec) {
            qVec = await opts.embeddingProvider.embedQuery(cleaned);
            qCache.set(cleaned, qVec);
          }
          const res = await hybridSearch(index, rawQuery, {
            maxResults: topK,
            outline: doc.outline,
            pageCount: doc.pageCount,
            embeddingProvider: opts.embeddingProvider,
            queryVector: qVec,
            minVectorCosine: opts.minVectorCosine,
          });
          return {
            hits: res.hits.map((h) => ({
              page: h.pageIndex + 1,
              score: h.score,
              snippet: h.snippet,
              channel: h.channel,
            })),
            latencyMs: Math.round((performance.now() - q0) * 100) / 100,
            abstained: res.abstained,
            debug: res.debug,
          };
        },
        close() {
          index.close();
        },
      };
    },
  };
}

export function createEvalEmbeddingProvider(args: Record<string, string>, dataDir: string): EmbeddingProvider | null {
  if (args['no-vector'] === '1') return null;

  // Option 1: Explicit HTTP Embedding API (`--embed-url https://... --embed-model BAAI/bge-m3`)
  if (args['embed-url']) {
    return new HttpEmbeddingProvider({
      protocol: args['embed-protocol'] === 'gemini' ? 'gemini' : 'openai',
      baseUrl: args['embed-url'],
      apiKey: args['embed-key'] ?? process.env.BABEL_EMBED_API_KEY ?? process.env.OPENAI_API_KEY,
      model: args['embed-model'] ?? 'text-embedding-3-small',
    });
  }

  // Option 2: Default local quantized ONNX multilingual dense model (`Xenova/multilingual-e5-small`)
  return new LocalOnnxEmbeddingProvider({
    model: args['embed-model'] ?? 'Xenova/multilingual-e5-small',
    cacheDir: join(dataDir, '.hf-cache'),
    remoteHost: args['hf-host'] ?? process.env.HF_ENDPOINT ?? 'https://hf-mirror.com/',
    dtype: 'q8',
    batchSize: 16,
  });
}

export function buildRetrieverSuite(options: {
  embeddingProvider: EmbeddingProvider | null;
  vecCacheDir: string;
}): RetrieverEngine[] {
  const base: RetrieverEngine[] = [naiveChunkTfidfRetriever, flatFts5Retriever, babelLexicalL0L1Retriever];
  if (!options.embeddingProvider) return base;
  const queryVectorCache = new Map<string, Float32Array>();
  // E5 cosine similarities live in ~[0.70..0.92]; keep abstention primarily symbol/overlap driven unless ultra-low.
  const minVectorCosine = /\be5\b/i.test(options.embeddingProvider.model) ? 0.71 : 0.28;
  const vecOpts: VectorRetrieverOptions = {
    embeddingProvider: options.embeddingProvider,
    vecCacheDir: options.vecCacheDir,
    queryVectorCache,
    minVectorCosine,
  };
  return [...base, createDenseVectorRetriever(vecOpts), createBabelHybridRrfRetriever(vecOpts)];
}
