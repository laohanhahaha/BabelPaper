# BabelPaper RAG & Long-Document Retrieval Evaluation Suite

统一的多档长度（短 / 中长 / 超长）真实 PDF 检索评测框架，零手写同义词词典、零测试集泄露，同时原生兼容 **FinanceBench** 与 **MMLongBench-Doc** 等第三方公开长文档基准。

## 5 套公平对照检索器（同一批 `pdf.js` 原文苹果对苹果对比）
1. `naive-chunk-tfidf`：固定 1200 字符重叠切块 + 常规分词 TF-IDF 余弦基线
2. `fts5-bm25-flat`：扁平 SQLite FTS5 BM25（无查询清洗、无目录裁剪、无符号路由、无向量）
3. `babel-lexical-l0l1`：BabelPaper 生产级 L0+L1 词法/符号/结构检索（查询噪声清洗 + 无书签 PDF 页首标题抽取 + 字距撕裂修复 + 复合符号双索引 + 多章节独立 RRF）
4. `dense-vector-only`：纯稠密神经向量 RAG 基线（默认本地量化 ONNX `Xenova/multilingual-e5-small` 384 维，或通过 `--embed-url` 接入 OpenAI / SiliconFlow `BAAI/bge-m3` / Ollama）
5. `babel-hybrid-rrf`：**BabelPaper 完整生产级 Hybrid Search（Dense Embedding + 标题加权 FTS5 BM25 + 符号倒排 + L0 目录 RRF 融合 + 抗幻觉拒答）**

## 快速运行

```bash
# 1. 拉取并评测第三方公开真实财报基准：FinanceBench（20 份真实 SEC 10-K/10-Q PDF）
node benchmarks/rag-eval/fetch-public.mjs --dataset financebench --docs 20
pnpm eval:rag -- --suite financebench

# 2. 评测真实已发表顶会论文黄金集（Attention Is All You Need + ResNet，含中问英跨语言题）
pnpm eval:rag -- --suite local-papers

# 3. 评测离线三档极限压测集（15p / 120p / 1,500p 工程吞吐与串章压测）
pnpm eval:rag -- --suite synthetic

# 4. 使用云端 / Ollama HTTP Embedding API 替代本地 ONNX 模型
pnpm eval:rag -- --suite financebench --embed-url https://api.siliconflow.cn/v1 --embed-model BAAI/bge-m3 --embed-key <KEY>

# 5. 仅跑纯词法对照（跳过向量嵌入）
pnpm eval:rag -- --suite financebench --no-vector
```

向量索引持久化缓存在 `benchmarks/rag-eval/data/.vec-cache/`（已 gitignore），二次复测秒级完成；评测报告（JSON + Markdown 对比表 + 失败案例诊断）自动输出至 `benchmarks/rag-eval/results/`。
