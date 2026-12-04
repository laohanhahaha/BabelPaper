# BabelPaper Multi-Tier RAG Retrieval & Agentic Evaluation Suite

End-to-end benchmark suite comparing single-shot retrieval (**Layer A**) and multi-step `DocumentAgent` retrieval + QA (**Layer B**) across **Short (<=30p)**, **Medium (31–300p)**, and **Ultra-Long (>300p, 1,500p)** real PDF documents parsed by `@babelpaper/engine`'s production `pdfLoader`.

## Quick Start

### Layer A — Deterministic Single-Shot Retrieval Ablation (Zero API Cost)
```bash
# 1. Run built-in 3-tier stress suite (15p Paper + 120p Systems Manual + 1,500p MCU Manual)
pnpm eval:rag -- --suite synthetic --no-vector

# 2. Run on real published academic papers (Attention Is All You Need + ResNet)
pnpm eval:rag -- --suite local-papers

# 3. Download & evaluate real public SEC 10-K/10-Q filings (PatronusAI FinanceBench)
node benchmarks/rag-eval/fetch-public.mjs --dataset financebench --limit 20
pnpm eval:rag -- --suite financebench

# 4. Compare with a remote HTTP Embedding API (e.g. SiliconFlow BGE-M3 / OpenAI)
pnpm eval:rag -- --suite financebench --embed-url https://api.siliconflow.cn/v1 --embed-model BAAI/bge-m3 --embed-key <KEY>
```

### Layer B — End-to-End Multi-Step `DocumentAgent` Evaluation (Retrieval + Vision + QA)
Runs real `DocumentAgent` (`get_document_overview` with inferred structural TOC fallback + multi-step `search_document` query decomposition + `read_pages` + `@napi-rs/canvas` `inspect_page_image` + `verify_quote`) side-by-side against Layer A Hybrid RRF:

```bash
# Side-by-side Layer A vs Layer B on FinanceBench (with LLM-as-Judge & resumable checkpoint)
pnpm eval:rag:agentic -- --suite financebench --limit 15 \
  --provider deepseek --model deepseek-chat --api-key <KEY> \
  --judge --concurrency 2

# Any OpenAI / Gemini / Anthropic / OpenAI-compatible endpoint works (with optional --fast priority tier & --tag report isolation):
pnpm eval:rag:agentic -- --suite financebench --limit 15 \
  --provider openai --model gpt-4o-mini --api-key <KEY> --fast --judge --tag gpt-fast

# Resume an interrupted Layer B run from checkpoint:
pnpm eval:rag:agentic -- --suite financebench --limit 15 --provider deepseek --resume

# Zero-cost offline smoke verification of the entire Layer B tool loop & report pipeline:
pnpm eval:rag:agentic -- --suite local-papers --limit 4 --agent-mock
```

## Evaluated Systems
- **Layer A Retrievers** (5-way ablation, zero hardcoded synonym dictionaries):
  1. `naive-chunk-tfidf`: Fixed 1200-char overlapping chunk TF-IDF cosine baseline.
  2. `fts5-bm25-flat`: Flat SQLite FTS5 BM25 without query cleaning, symbol routing, structural headings, or vectors.
  3. `babel-lexical-l0l1`: Production `hybridSearch` without vectors (kerning healing + unsupervised running-header stripping + inferred page headings + compound symbol dual-indexing + L0 outline RRF).
  4. `dense-vector-only`: Pure dense neural chunk embeddings (`Xenova/multilingual-e5-small` or remote HTTP model).
  5. `babel-hybrid-rrf`: Full production 4-channel Hybrid RRF (Dense Vector + BM25 + Technical Symbol + Heading/TOC).
- **Layer B Agentic System**:
  - Real `DocumentAgent` loop measuring **Hit@1/5, Recall@5/10, MRR, NDCG@10** on `[p.N]` citations, **Verified Evidence Recall** (`read_pages`/`inspect_page_image`/`verify_quote`), **End-to-End Answer Accuracy** (deterministic financial-scale/symbol/polar grader + optional `--judge` LLM-as-Judge), multi-step query rewrite rate, vision inspection rate, latency, and token usage.

## Output Artifacts
Generated into `benchmarks/rag-eval/results/` (gitignored):
- `<suite>-report.md` / `<suite>-report.json` (Layer A leaderboard)
- `<suite>-agentic-report.md` / `<suite>-agentic-report.json` (Layer B vs Layer A delta report + multi-step trajectories)
- `<suite>-agentic-checkpoint.jsonl` (per-question crash-safe resume log)
