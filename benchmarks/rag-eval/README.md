# BabelPaper Multi-Tier RAG Retrieval & Agentic Evaluation Suite

自动化评测套件，直接基于 `@babelpaper/engine` 生产级 PDF 解析、4 路混合检索（`SearchIndex` + `hybridSearch`）与多步自适应 `DocumentAgent` 运行，覆盖：

- **Layer A（单轮检索 5 路消融，零 API 成本）**：对比 Naive Chunk TF-IDF、Flat FTS5 BM25、BabelPaper L0+L1 词法+符号 RRF、纯稠密向量（`Xenova/multilingual-e5-small`）与完整 4 路 Hybrid RRF（含 `All-Ev@5` 全证据覆盖率指标）。
- **Layer B（端到端多步自适应 `DocumentAgent`）**：实测真实工具循环（目录骨架 + 方面覆盖检索 + 同轮并行只读工具 + 视觉看图 `inspect_page_image` + 字面核验 `verify_quote` + 表格溯源计算 `calculate_expression` + 门控盲态反假设核验 `verify_answer`），同时评估 **Strict Gold PASS（`±2%` 数值容差 LLM-as-Judge）** 与 **Source-Grounded 原文忠实度**。
- **反事实删页防幻觉实验（`--mode counterfactual`）**：成对评估完整 PDF 与删除金标及等价证据页后的 PDF，验证拒答准确性与零预训练记忆编造。

---

## 评测结果汇总

### 1. 真实官方超长硬件/体系结构手册（`real-manuals` · 3 本 · 5,884 页 · 36 题）

语料均来自 GitHub 与厂商官方直链：**Raspberry Pi RP2350 Datasheet（1,347 页）** + **RISC-V Official ISA Manual Vol I & II（1,208 页）** + **STM32H7 Reference Manual `RM0433`（3,329 页）**，冷打开均 `< 0.5s`，全量建立 FTS5 + 符号索引总耗时 **1.80 秒**：

| 检索 / 推理系统（5,884 页 · 36 题） | Hit@1 | Hit@5 | Recall@5 | All-Ev@5 | MRR | NDCG@10 | 证据页召回 | 端到端 QA 准确率 | 无中生有拒答 | P50 / P95 延迟 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Layer A：Naive Chunk TF-IDF | 45.5% | 75.8% | 68.4% | 63.6% | 58.4% | 59.6% | — | — | 0.0% (0/3) | 1.2 / 5.3 ms |
| Layer A：Flat FTS5 BM25 | 84.9% | 97.0% | 85.4% | 75.8% | 90.2% | 83.4% | — | — | 0.0% (0/3) | 6.6 / 17.5 ms |
| **Layer A：BabelPaper L0+L1 Lexical+Symbol RRF** | 63.6% | **100.0%** | **91.9%** | **84.9%** | 78.2% | 77.8% | — | — | **100.0% (3/3)** | 69.1 / 292.8 ms |
| **Layer B：`DocumentAgent` V2.2（`gpt-6.2-sol` Fast）** | **87.9%** | **100.0%** | **100.0%** | **100.0%** | **93.9%** | **94.9%** | **100.0%** | **97.2%**（均分 **98.6%**） | **100.0% (3/3)** | **24.4s / 50.6s** |

- **分手册**：STM32H7 RM0433（3,329p）**12/12（100%）**（含跨 2,084 页 `SPI1` 与跨 2,389 页 `FDCAN_CCCR` 合成）、RISC-V ISA（1,208p）**12/12（100%）**、RP2350（1,347p）**11/12（91.7%）**；精确符号（9/9）、跨章消歧（6/6）、概念（6/6）、跨章多跳（6/6）与拒答（3/3）均达 **100%**。
- **忠实度与成本**：原文不支持断言率 **6.6%**（完全忠实率 **87.9%**），独立核验官触发 **5.6%（2/36）**，单题均耗 `22,860` Input Tokens（**Prefix Cache 命中率 77.5%**）。

### 2. PatronusAI FinanceBench 100% 开源全量（84 份真实 SEC 财报 · 12,013 页 · 150 题）

覆盖全部 84 份官方公开 SEC 10-K / 10-Q / 8-K（含 10 道 >300 页超长财报题与 35 道跨三大报表多跳计算题）：

| 检索 / 推理系统（84 PDF · 12,013 页 · 150 题） | Hit@1 | Hit@5 | Recall@5 | All-Ev@5 | Recall@10 | MRR | NDCG@10 | 证据页召回 | 端到端 QA 准确率 | P50 / P95 延迟 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Layer A：Naive Chunk TF-IDF | 16.7% | 36.0% | 33.6% | 31.3% | 44.6% | 25.1% | 29.4% | — | — | 0.2 / 0.6 ms |
| Layer A：Flat FTS5 BM25 | 14.7% | 37.3% | 35.3% | 33.3% | 41.7% | 23.3% | 27.4% | — | — | 2.2 / 3.8 ms |
| Layer A：BabelPaper L0+L1 Lexical+Symbol RRF | 14.0% | 46.7% | 42.0% | 37.3% | 52.0% | 27.9% | 32.2% | — | — | 10.1 / 30.7 ms |
| Layer A：Dense Vector Only (`multilingual-e5-small`) | 17.3% | 42.7% | 38.3% | 34.0% | 49.3% | 27.7% | 31.8% | — | — | 18.4 / 39.1 ms |
| **Layer A：BabelPaper 4 路 Hybrid RRF（V2.2 覆盖重排）** | **20.0%** | **51.3%** | **46.3%** | **41.3%** | **54.3%** | **32.2%** | **36.1%** | — | — | **19.4 / 47.7 ms** |
| **Layer B：`DocumentAgent` V2.1（`gpt-6.2-sol` Fast，全量 150 题）** | **70.0%** | **90.0%** | **88.6%** | — | **88.9%** | **78.2%** | **80.5%** | **88.9%** | **82.0%**（均分 **87.3%**） | **21.2s / 59.3s** |

- **全量 150 题分项**：`metrics-generated` **96.0%（48/50）**、`domain-relevant` **74.0%**、`novel-generated` **76.0%**；跨表多跳（35 题）Layer A 经方面覆盖重排 `21.4% → 30.0%`（All-Ev@5 为纯向量 RAG 的 3 倍），Layer B 达 **82.9%（29/35）**；>300 页财报（10 题）Layer B 达 **90.0%（9/10）**；全量零报错，**Prefix Cache 命中率 77.1%**。
- **V2.2 50 题回归（全部 27 道 V2.1 未严格通过题 + 23 道通过题）**：Strict PASS **46.0% → 54.0%（+8.0%）**、Mean Score **62.0% → 70.0%（+8.0%）**、Evidence Recall **84.0% → 87.0%**；27 道失败题翻盘 5 题，原文不支持断言率 **15.5% → 6.7%**，23 道原通过题保持 **95.7%（0 原文矛盾）**；全 50 题校准版原文不支持断言率 **4.6%（完全忠实率 82.0%）**。
- **反事实删页防幻觉（15 对真实 SEC 财报 = 30 组）**：完整版正确率 **86.7%（均分 90.0%）**；移除金标及等价证据页后，**86.7%（13/15）** 准确指出缺失的具体报表/科目，严格拒答率 **60.0%（9/15）**，**预训练记忆编造泄漏 0/15（0%）**。
- **39 题同子集跨模型与多 Agent 对照（19 PDF · 2,480 页）**：`gpt-6.2-sol` 单 Agent `PASS 82.1% / P50 23.7s` → 自适应多 Agent V2.1 **`PASS 84.6%（均分 91.0%）/ Recall@5 94.9% / P50 22.4s`**；`deepseek-v4.1-flash-1017` 单 Agent **`PASS 87.2%（均分 91.0%）/ Hit@1 84.6% / P50 45.5s`**。

### 3. 真实顶会学术论文集（`Attention Is All You Need` + `ResNet` · 27 页 · 16 题）

| 检索 / 推理系统 | Hit@1 | Hit@5 | Recall@5 | Recall@10 | MRR | NDCG@10 | 证据页召回 | 端到端 QA 准确率 | P50 / P95 延迟 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Naive Chunk TF-IDF | 64.3% | 85.7% | 85.7% | 85.7% | 70.8% | 74.1% | — | — | 0.1 / 0.3 ms |
| Dense Vector Only (`multilingual-e5-small`) | 57.1% | 92.9% | 90.5% | 92.9% | 71.4% | 76.5% | — | — | 13.8 / 1412 ms |
| **Layer A：BabelPaper 4 路 Hybrid RRF（V2.2）** | 78.6% | 92.9% | 88.1% | 92.9% | 83.6% | 86.6% | — | —（拒答率 100%） | 3.0 / 7.7 ms |
| **Layer B：`DocumentAgent`（`gpt-6.2-sol` Fast）** | **92.9%** | **100.0%** | **100.0%** | **100.0%** | **96.4%** | **97.3%** | **100.0%** | 75.0%（均分 78.1%） | **18.2s / 48.6s** |
| **Layer B：`DocumentAgent`（`deepseek-v4.1-flash-1017`）** | **92.9%** | **100.0%** | **100.0%** | **100.0%** | **96.4%** | **97.3%** | **100.0%** | **93.8%**（均分 **96.9%**） | 24.5s / 78.6s |

---

## 本地复现命令

```bash
# 1. 下载公开真实评测语料（大 PDF 自动落盘于 gitignored 目录）
node benchmarks/rag-eval/fetch-public.mjs --dataset real-manuals              # RP2350 + RISC-V + STM32H7 RM0433 (5,884p)
node benchmarks/rag-eval/fetch-public.mjs --dataset financebench --docs 84    # PatronusAI FinanceBench 全量 84 PDF / 150 题

# 2. Layer A：单轮检索多路消融（零 API 成本）
pnpm eval:rag -- --suite real-manuals --no-vector
pnpm eval:rag -- --suite financebench
pnpm eval:rag -- --suite local-papers

# 3. Layer B：端到端多步自适应 Agent 评测（支持 --judge、--faithfulness、--fast、--tag、--resume）
pnpm eval:rag:agentic -- --suite real-manuals --no-vector \
  --provider openai --model gpt-6.2-sol --fast --reasoning-effort low \
  --judge --faithfulness --concurrency 6 --resume --tag real-manuals36

pnpm eval:rag:agentic -- --suite financebench \
  --provider openai --model gpt-6.2-sol --fast --reasoning-effort low \
  --judge --concurrency 6 --resume --tag full150

# 4. 离线零成本冒烟验证整个 Layer B 链路
pnpm eval:rag:agentic -- --suite local-papers --limit 4 --agent-mock

# 5. 反事实删页防幻觉成对实验
node benchmarks/rag-eval/run.mjs --mode counterfactual --suite financebench \
  --pairs 15 --provider openai --model gpt-6.2-sol --fast --concurrency 3 --tag cf15
```

## 输出产物

运行结果写入 `benchmarks/rag-eval/results/`（已被 `.gitignore` 忽略）：
- `<suite>-report.md` / `<suite>-report.json`（Layer A 消融排行榜）
- `<suite>-agentic-report.md` / `<suite>-agentic-report.json`（Layer B 对比报告与轨迹统计）
- `<suite>-agentic-checkpoint.jsonl`（逐题断点续跑日志）
