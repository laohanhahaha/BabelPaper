# BabelPaper

BabelPaper 是一个本地优先（Local-First）的结构保持 PDF 翻译阅读器与文档 Agent 工作台，面向外文学术论文与长篇技术/芯片手册的阅读、翻译与查证场景。项目基于 Electron、React、TypeScript 与 Node.js（内置 `node:sqlite`）构建，采用 BYOK（Bring Your Own Key）模式直接对接用户自行配置的模型服务。

## 界面预览

> **浅色护眼双栏对开**：原页排版与图表/公式高保真对照翻译，支持句级双向高亮批注、同步滚动与护眼亮度调节。

![BabelPaper 浅色护眼双栏结构保持对照翻译](docs/images/bilingual-reader.png)

> **深色低眩光分栏 · Document Agent**：并排展开研读助手，透明展示 FTS5 检索 / 原文精读 / 字面核验 / 学术文献检索调用链，支持 `[p.N]` 页码一键直跳与外链文献溯源。

![BabelPaper 深色分栏 Document Agent 与联网学术溯源](docs/images/agent-workspace-dark.png)

---

## 功能概览

### 1. 结构保持阅读、手册精排、按需翻译与护眼阅读体验
- **按需翻译调度**：打开 PDF 时仅加载文档结构与索引，不自动启动整篇翻译；用户可按当前页、当前章节、全文或指定段落手动触发流式翻译，并支持随时暂停、恢复与单段重译。
- **双模式排版（`手册` / `原版`，`Ctrl+M`）**：
  - **中文手册精排模式**：突破窄双栏与页底硬切限制，自动识别并缝合跨栏/跨页断句（含 `±1` 页上下文衔接翻译）、合并跨页续表、按中文出版规范排布上表下图与技术提示框，并对超长手册未译页折叠为按需翻译卡片；
  - **原版坐标对照模式**：基于 PDF 原页坐标进行排版与高分辨率画布渲染；图像、表格与公式区域直接从原 PDF 裁剪呈现，文字块按句级流式提交，并在模型前后对数字、引用标记与术语表词条做结构化保护。
- **双栏视图与实时双向批注同步**：支持双栏（原文/译文）、仅译文、仅原文三种视图及锚点同步滚动；在原文或译文任一侧拖选文字时，另一侧会实时同步覆盖对应句段选区高亮，创建的高亮、下划线与批注会按句级映射同步至另一侧并持久化。
- **护眼纸色与亮度调节**：内置柔雾灰、浅云灰、暖石灰、暖羊皮等浅色纸面与低眩光深色夜读主题（插图保持原色不反相）；浅/深色亮度独立记忆（`45%–100%`），深色切浅色自动柔和过渡防刺眼。

### 2. 长文档加载与本地 4 路 Hybrid RRF 混合检索
- **懒解析与书签导航**：页数超过 40 页的文档自动采用按需懒解析，优先读取 PDF 原生书签目录（支持最高 6,000 条书签，完整覆盖 3,300+ 页芯片参考手册）并按访问位置解析页面（无书签 PDF 自动启发式推断章节骨架）；支持逐页读取实际宽高，适配正文中混排的横向表格或折页。
- **分片流式加载**：托管库中的 PDF 支持 HTTP `206 Partial Content` 字节范围请求（64 KB 分片），减少大文件打开时的内存占用与重复传输。
- **SQLite FTS5 + 符号表 + 向量 4 路 Hybrid RRF（含意图门控与覆盖重排）**：每个文档在本地独立维护 `search.sqlite`（基于 Node 24 内置 `node:sqlite`，无额外原生编译依赖）。融合 **FTS5 BM25 全文通道**（`unicode61 tokenchars '_-.:'`，保留 `SPI_CR1`、`0x40013000`、`28.5.1` 与小写蛇形 CSR 词元）、**技术符号精确表**（含带编号外设寄存器模板回退 `SPI1_CR1 → SPI_CR1`）、**无监督页眉去重 + 意图门控附注/目录通道** 以及 **本地 Float32 稠密向量通道**（默认 `Xenova/multilingual-e5-small`，支持外部 OpenAI 兼容 Embedding API）；在融合排序阶段采用**子模方面覆盖重排（Greedy Set-Cover）**提升多跳题 Top-5 证据覆盖率，并在入库前自动修复 `pdf.js` 字距断词（Kerning Healing）与提供低置信拒答门控。

### 3. 自适应多 Agent 协同研读、表格溯源计算与双轨联网检索
- **有界工具调用与三层自适应多 Agent 协同**：Agent 通过受限工具按需读取文档，而非将整篇文档直接注入上下文。支持在前端输入框一键切换 `协作` 模式（`auto` / `off`）并在消息流中实时展开 `<SubagentBoard />` 并行子任务卡片：
  - **Tier 1 · 同轮并行快路径（保留热 Prefix Cache）**：单文档多表/多页检索在主循环同轮内并发执行只读工具（`Promise.all`），配合**零 `eval` 确定性表格溯源计算沙箱 `calculate_expression`**——支持通过 `bindings` 将变量软绑定至 PDF 原表单元格，自动统一数量级单位（千/百万/十亿）并检测同页相近归属/范围口径冲突行（如合并净利 vs 归母净利、国内 vs 合并门店）。
  - **Tier 2 · 隔离上下文并行专家扇出（`dispatch_subagents`）**：面对跨多篇 PDF/附件对比或大跨度多章调研，按最小权限白名单（`researcher` / `table_analyst` / `cross_doc_analyst` / `literature_scout`）并发派发 1–4 个只读子 Agent（禁止递归调用、共享 `AbortSignal`、透传主目录摘要避免重复查目录），仅向上回传结构化证据包。
  - **Tier 3 · 两阶段盲态反假设核验官（`verify_answer`）**：仅在存在口径歧义、开放定性判断或同行族告警时门控触发；Phase 1 **不看草稿盲态独立探索**可能改变结论的替代口径或漏读附注，Phase 2 再与草稿交叉对照并决定是否并列报告双口径，破除确认偏误。
- **双轨联网与学术文献检索**：
  - **厂商原生服务端联网（免额外 Key）**：自动适配 OpenAI Responses（`web_search`）、Anthropic Messages（`web_search_20250305`）、Google Gemini（独立 `googleSearch` 子调用）、DeepSeek（`deepseek_web_search`）与 StepFun（`/v1/search`），遇到不支持原生参数的中转站时自动静默降级。
  - **开放学术库与主流搜索 API**：内置 **OpenAlex、arXiv、Semantic Scholar、Crossref、PubMed** 五大开放学术检索源（零 Key 开箱即用，支持并行去重与 DOI/引文链精查），并可选配置 **Tavily、Exa、Brave Search、Serper（Web + Scholar）、博查 Bocha** 通用联网检索。
- **上下文压缩与剪枝**：多轮长会话中，保留最近完整对话并将超出预算的早期历史折叠为带页码引用的摘要；单轮多步工具调用中，自动将较早的 base64 页面图像和冗长原文输出归档为可回查存根，以控制上下文长度与 Token 消耗。
- **可核验来源展示**：前端保留每次工具调用的耗时与预览，支持正文 `[p.N]` 页码点击跳转与外链论文一键打开，并在助手消息下方列出本轮实际经由工具查阅或核验过的原页、附件与外部文献来源。

### 4. 会话内补充文件与跨文档检索
项目列表以 PDF 为主要文档单位；在单篇 PDF 的对话过程中，可通过输入框上传、拖拽或粘贴补充文件（存储于对应文档的 `attachments/` 目录下），供 Agent 与主文档联合分析：

| 类型 | 支持格式 | 处理方式与对应工具 |
|---|---|---|
| 图像 | `PNG`、`JPG`、`WebP`、`GIF` | 解析尺寸并提供缩略图/预览；当轮上传图片直接传入视觉模型，后续轮次可通过 `inspect_attachment` 按需查看 |
| 表格 | `CSV`、`TSV`、`XLSX` | 通过内置 RFC-4180 及 ZIP/XML 解析器加载至内存只读 SQLite 表 `data`（附带 1-based `row_num`），由 `query_attachment_table` 执行单条只读 `SELECT` 查询与统计 |
| 结构化配置与文本 | `JSON`、`YAML`、`XML`、`SVD`、`DTS`、`C/H/Python/TS`、`Markdown`、`Log` | 支持按行检索、有界行段读取及 JSON 路径查询（`search_attachment` / `read_attachment`） |
| 办公文档 | `DOCX`、`PPTX` | 提取段落、表格（转为 Markdown）、逐页幻灯片及内嵌媒体文件列表，支持查看指定内嵌图 |
| 参考 PDF / 托管库文档 | 会话上传的参考 PDF 或库内其他 PDF | 按需建立 FTS5 索引并支持跨文档检索、页段读取与页面截图（`list_project_sources`、`search_attachment`、`read_attachment`、`inspect_attachment`） |

### 5. 本地托管文档库
每个导入的 PDF 按内容 SHA-256 哈希去重并存放在独立目录中：

```text
library/
├─ library.sqlite           # 文档列表、会话、消息、附件与产物元数据
└─ docs/<docId>/
   ├─ source.pdf            # 托管 PDF 原件
   ├─ project.babel         # SQLite 工程数据（版面块、译文版本、批注、术语表、排版计划）
   ├─ search.sqlite         # SQLite FTS5 全文与技术符号索引
   ├─ attachments/          # 该文档会话中上传的补充文件及其按需索引
   └─ artifacts/*.md        # Agent 生成并同步落盘的 Markdown 产物
```

支持项目重命名、单文档 Markdown 汇总导出（包含术语表、批注与全部 Artifacts）、空间占用查看，以及“仅移出列表”或“删除本地文件”两种清理方式。

---

## 系统架构

```mermaid
flowchart LR
  subgraph Renderer["Renderer (React 19 + Zustand + pdf.js)"]
    Home["启动页 / 项目选择"]
    Reader["双栏 PDF / 译文阅读器"]
    AgentUI["Document Agent 面板与附件上传"]
    SearchUI["FTS5 / 符号检索弹窗"]
  end

  subgraph IPC["本机通信层"]
    Port["MessagePort (v2 实时翻译协议)"]
    LocalAPI["Localhost 127.0.0.1 HTTP/SSE 桥\n(随机端口 · 256-bit 令牌校验 · HTTP 206 Range)"]
  end

  subgraph Engine["@babelpaper/engine (Electron utilityProcess / Node 24)"]
    Harness["DocumentHarness / DocumentSession"]
    Agent["DocumentAgent (自适应三层多 Agent + 表格溯源沙箱 + 上下文管理)"]
    FTS["SearchIndex & hybridSearch\n(FTS5 + 符号表 + 向量 4路 RRF + 覆盖重排)"]
    Search["多源学术文献 & 联网搜索适配器"]
    Attach["多格式解析与只读 SQLite 表格查询"]
    Lib["ManagedLibrary"]
  end

  Renderer <--> Port <--> Harness
  Renderer <--> LocalAPI <--> Agent
  LocalAPI <--> Lib
  Agent --> Harness
  Agent --> FTS
  Agent --> Search
  Agent --> Attach
  Harness --> FTS
  Harness --> Lib
```

---

## RAG 检索与 Agentic 问答基准评测

项目内置自动化评测套件（见 [benchmarks/rag-eval/README.md](benchmarks/rag-eval/README.md)），直接基于 `@babelpaper/engine` 生产级 PDF 解析、4 路混合检索与多步 Agent 链路运行，覆盖**真实超长英文硬件手册（5,884 页）**、**官方 100% 全量 SEC 财报 FinanceBench（12,013 页 · 150 题）**、**顶会学术论文（27 页）**以及**反事实删页防幻觉实验**：

- **Layer A（单轮检索多路消融，零 API 成本）**：对比 Naive Chunk TF-IDF、Flat FTS5 BM25、BabelPaper L0+L1 词法+符号 RRF、纯稠密向量（`Xenova/multilingual-e5-small`）与完整 4 路 Hybrid RRF（含 `All-Ev@5` 全证据覆盖率指标）。
- **Layer B（端到端多步自适应 `DocumentAgent`）**：实测真实 Agent 工具循环（目录骨架 + 方面覆盖检索 + 同轮并行只读工具 + 视觉看图 `inspect_page_image` + 字面核验 `verify_quote` + 表格溯源计算 `calculate_expression` + 门控盲态反假设核验 `verify_answer`），同时评估 **Strict Gold PASS（`±2%` 数值容差 LLM-as-Judge）** 与 **Source-Grounded 原文忠实度（原文不支持断言率 / 完全忠实率）**。

### 1. 真实官方超长硬件/体系结构手册（`real-manuals` · 3 本 · 5,884 页 · 36 题）

全部为来自 GitHub 与厂商官方直链的真实英文超长硬件 PDF：**Raspberry Pi RP2350 Datasheet（1,347 页）** + **RISC-V Official ISA Manual Vol I & II（1,208 页）** + **STM32H7 Reference Manual `RM0433`（3,329 页）**，三本合计 **5,884 页**，冷打开均 `< 0.5s`，全量建立 FTS5 + 符号索引总耗时仅 **1.80 秒**：

| 检索 / 推理系统（5,884 真实页 · 36 题） | Hit@1 | Hit@5 | Recall@5 | All-Ev@5 | MRR | NDCG@10 | 证据页召回 | 端到端 QA 准确率 | 无中生有拒答 | P50 / P95 延迟 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Layer A：Naive Chunk TF-IDF | 45.5% | 75.8% | 68.4% | 63.6% | 58.4% | 59.6% | — | — | 0.0% (0/3) | 1.2 / 5.3 ms |
| Layer A：Flat FTS5 BM25 | 84.9% | 97.0% | 85.4% | 75.8% | 90.2% | 83.4% | — | — | 0.0% (0/3) | 6.6 / 17.5 ms |
| **Layer A：BabelPaper L0+L1 Lexical+Symbol RRF** | 63.6% | **100.0%** | **91.9%** | **84.9%** | 78.2% | 77.8% | — | — | **100.0% (3/3)** | 69.1 / 292.8 ms |
| **Layer B：`DocumentAgent` V2.2（`gpt-6.2-sol` Fast）** | **87.9%** | **100.0%** | **100.0%** | **100.0%** | **93.9%** | **94.9%** | **100.0%** | **97.2%**（均分 **98.6%**） | **100.0% (3/3)** | **24.4s / 50.6s** |

- **分手册与跨两千页多跳表现**：**STM32H7 RM0433（3,329 页）12/12（100%）全通过**（含跨 **2,084 页** `p.134 → p.468 → p.2215 → p.2218` 的 `SPI1` 地址/时钟联合合成、跨 **2,389 页** `p.135 → p.2524` 的 `FDCAN_CCCR` 地址计算及 rev Y / rev V 硅片修订版差异复位值）、**RISC-V ISA（1,208 页）12/12（100%）**、**RP2350（1,347 页）11/12（91.7%）**；6 类题型中精确符号（9/9）、跨章消歧（6/6）、概念（6/6）、跨章多跳（6/6）与不存在外设/CSR 拒答（3/3）全部达到 **100%**。
- **原文忠实度与成本**：原文不支持断言率 **6.6%**（完全忠实原文率 **87.9%**、可答覆盖率 **100%**），独立核验官精准门控触发 **5.6%（2/36）**，单题均耗 `22,860` Input Tokens（**Prompt Prefix Cache 命中率 77.5%**）。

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

- **全量 150 题分项表现**：
  - 官方三类题型：`metrics-generated`（50 题）检索 **100%** / 严格正确率 **96.0%（48/50，均分 98.0%）**；`domain-relevant`（50 题）**74.0%（均分 84.0%）**；`novel-generated`（50 题）**76.0%（均分 80.0%）**。
  - 跨表多跳（35 题）：Layer A 经方面覆盖重排由 `21.4% → 30.0%`（All-Ev@5 为纯向量 RAG 的 **3 倍**），Layer B 进一步拉升至 **Hit@5 97.1% · Recall@5 91.0% · 证据页召回 92.4% · 严格正确率 82.9%（29/35）**。
  - >300 页超长财报（10 题）：纯向量 RAG 单轮 `Hit@1 0.0% / MRR 8.0%`，Layer A Hybrid RRF 达 `Hit@1 30.0% / MRR 35.3%`，Layer B 达 **90.0%（9/10）严格正确率**。
  - 全量 150 题零报错完成，均耗 `24,011` Input Tokens，**Prompt Prefix Cache 命中率 77.1%**（`12.1M` Cache Read Tokens）。
- **V2.2 表格软绑定 + 盲态反假设核验 50 题回归与双轴忠实度（全部 27 道 V2.1 未严格通过题 + 23 道通过题）**：
  - 全 50 题 Strict PASS 由 **46.0% → 54.0%（+8.0%）**、Mean Score 由 **62.0% → 70.0%（+8.0%）**、Evidence Recall 由 **84.0% → 87.0%**；其中原 27 道失败题成功翻盘 **5/27 PASS**（含 Boeing 产品分类附注、Corning 经营营运资本、Amcor/Verizon 速动比率、Ulta 财年命名错位），原文不支持断言率由 **15.5% 降至 6.7%**，23 道原通过题保持 **95.7%（22/23）** 且 **0 条原文矛盾**；全 50 题校准版原文不支持断言率仅 **4.6%（完全忠实率 82.0%）**。
- **反事实删页防幻觉成对实验（15 对真实 SEC 财报 = 30 组）**：保留相邻年份与非金标报表作为干扰，完整移除金标及等价证据页——完整版正确率 **86.7%（均分 90.0%）**，删页版 **86.7%（13/15）**准确指出缺失的具体报表/科目，严格拒答率 **60.0%（9/15）**，**真实预训练记忆编造泄漏率 0/15（0%）**。
- **39 题同子集跨模型与多 Agent 对照（19 PDF · 2,480 页）**：`gpt-6.2-sol` Fast 单 Agent 为 `PASS 82.1% (均分 87.2%) / P50 23.7s`，升级自适应多 Agent V2.1 后在同 39 题上达 **`PASS 84.6% (均分 91.0%) / Recall@5 94.9% / P50 22.4s`**（更准且更快）；`deepseek-v4.1-flash-1017` 单 Agent 达 **`PASS 87.2% (均分 91.0%) / Hit@1 84.6% / P50 45.5s`**。

### 3. 真实顶会学术论文集（`Attention Is All You Need` + `ResNet` · 27 页 · 16 题）

覆盖精确图表符号（`exact_symbol`）、概念原理（`conceptual`）、中问英答跨语种（`cross_lingual`）、跨页多跳（`multi_hop`）与无中生有拒答（`unanswerable`）五类题型：

| 检索 / 推理系统 | Hit@1 | Hit@5 | Recall@5 | Recall@10 | MRR | NDCG@10 | 证据页召回 | 端到端 QA 准确率 | P50 / P95 延迟 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Naive Chunk TF-IDF | 64.3% | 85.7% | 85.7% | 85.7% | 70.8% | 74.1% | — | — | 0.1 / 0.3 ms |
| Dense Vector Only (`multilingual-e5-small`) | 57.1% | 92.9% | 90.5% | 92.9% | 71.4% | 76.5% | — | — | 13.8 / 1412 ms |
| **Layer A：BabelPaper 4 路 Hybrid RRF（V2.2）** | 78.6% | 92.9% | 88.1% | 92.9% | 83.6% | 86.6% | — | —（拒答率 100%） | 3.0 / 7.7 ms |
| **Layer B：`DocumentAgent`（`gpt-6.2-sol` Fast）** | **92.9%** | **100.0%** | **100.0%** | **100.0%** | **96.4%** | **97.3%** | **100.0%** | 75.0%（均分 78.1%） | **18.2s / 48.6s** |
| **Layer B：`DocumentAgent`（`deepseek-v4.1-flash-1017`）** | **92.9%** | **100.0%** | **100.0%** | **100.0%** | **96.4%** | 97.3% | **100.0%** | **93.8%**（均分 **96.9%**） | 24.5s / 78.6s |

- `deepseek-v4.1-flash-1017` 在精确符号（7/7）、概念（3/3）、跨语种中问英答（2/2）与无中生有拒答（2/2）四类题型全部达到 **100.0% PASS**；单轮 Layer A 在跨语种题上 Recall@5 为 16.7%，经 Agent 改写英文术语与符号查询后提升至 **100.0%**。

### 4. 本地复现命令

```bash
# 1. 下载公开真实评测语料（大 PDF 自动落盘于 gitignored 目录，不污染仓库）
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

# 4. 进阶防幻觉评测：已有 Checkpoint 原文忠实度审计 & 反事实删页成对实验
node benchmarks/rag-eval/run.mjs --mode counterfactual --suite financebench \
  --pairs 15 --provider openai --model gpt-6.2-sol --fast --concurrency 3 --tag cf15
```

---

## 快速开始

### 环境要求
- Node.js `>= 24`（依赖内置 `node:sqlite`）
- pnpm `10.x`

### 安装与运行

```bash
# 安装依赖
pnpm install

# 启动 Electron 桌面端开发模式
pnpm dev

# 启动浏览器开发模式（连接本地 Node 引擎，默认 http://127.0.0.1:5174/）
pnpm web

# 使用内置离线模拟引擎运行（无需 API Key，不产生外部网络请求，仅开发构建有效）
BABEL_FAKE_MODEL=1 pnpm dev
```

### 测试、构建与 Windows 打包

```bash
# 全仓类型检查与单元测试
pnpm typecheck
pnpm test

# 构建桌面端产物（输出至 packages/desktop/out）
pnpm build

# 打包 Windows x64 免安装目录与 NSIS 安装包（输出至 release/，不自动上传）
pnpm package:win

# 对打包后的 BabelPaper.exe 执行端到端烟测（PDF 渲染、引擎 IPC、重启恢复）
pnpm package:smoke
```

---

## 模型配置与安全边界

- **多提供商分组与模型管理**：支持添加多个官方或自定义模型提供商分组，各自独立加密保存 API Key、Base URL 与模型清单，支持在线拉取 `/models` 列表，并在输入框按分组搜索切换模型、6 档推理强度及可选 `service_tier` 速度档位。
- **支持的模型接口**：OpenAI（Responses API）、Anthropic（Messages API）、Google Gemini、DeepSeek、StepFun 以及 OpenAI 兼容接口。
- **密钥与进程隔离**：
  - 桌面端使用 Electron `safeStorage` 加密保存 API Key，明文密钥仅由主进程传递给隔离的引擎 `utilityProcess`，不暴露给渲染进程。
  - 桌面端引擎内置的 HTTP/SSE 接口仅监听 `127.0.0.1` 随机空闲端口，每次启动生成独立的 256-bit 随机令牌并通过请求头 `X-Babel-Token`（或资源 URL 参数）校验。
- **当前范围与限制**：
  - 翻译准确度、专业术语处理和复杂图表理解仍取决于所选外部模型本身的能力；`verify_quote` 等机制用于降低但不能完全消除生成式模型的错误。
  - 无原生文本层的纯扫描件 PDF 页面目前保留原页阅读，尚未内置自动全书 OCR 流程。
  - 桌面端发布配置当前仅覆盖 Windows x64，且本地构建未启用代码签名与线上更新服务器。
  - 浏览器开发模式（`pnpm web`）面向本机开发与调试，不适用于直接公网部署。

---

## 仓库结构

```text
packages/
├─ core/                     前后端共享类型与协议：AST、v2 命令/事件信封、跨页手册缝合（manualLayout）、批注对齐、版面诊断
├─ engine/                   独立文档与 Agent 引擎（不依赖 Electron / React）
│  ├─ src/harness/           DocumentHarness（调度与并发控制）与 DocumentSession（按需解析、跨页衔接翻译、索引）
│  ├─ src/index/             SearchIndex（SQLite FTS5 + 符号表 + 向量存储）、hybridSearch（4路 RRF）与 embeddingProvider
│  ├─ src/agent/             DocumentAgent、multiAgent、tableGrounding、AgentStore、contextManager、observationStore、memoryStore、skillEngine、attachmentParser
│  ├─ src/library/           ManagedLibrary（托管目录、去重、导出与磁盘统计）
│  ├─ src/store/             ProjectStore（.babel SQLite 持久化与事件 outbox）
│  ├─ src/translation/       句级分块计划、引用/术语保护、流式解码与校验
│  ├─ src/layout/            源版面质量评估与目标排版审校
│  ├─ src/providers/         PiModelDriver（多协议 BYOK 驱动与原生联网适配）与 FakeModelDriver
│  ├─ src/search/            五大学术文献库（OpenAlex / arXiv / S2 / Crossref / PubMed）与多类联网搜索 API
│  └─ src/analysis/          pdf.js 文本、书签与页面结构抽取
└─ desktop/                  Electron 桌面端与浏览器开发端
   ├─ src/main/              主进程：窗口管理、设置与 safeStorage、引擎进程托管、更新模块
   ├─ src/engine/            utilityProcess 入口与本机 HTTP/SSE 桥（localApiServer）
   ├─ src/preload/           contextBridge 预加载接口
   ├─ scripts/               浏览器开发中间件（webDevPlugin）及构建辅助脚本
   └─ src/renderer/          React 19 前端界面、Zustand 状态管理与 pdf.js 渲染层
benchmarks/
└─ rag-eval/                 Layer A（5路检索消融）、Layer B（多步自适应 Agent + 原文忠实度）与反事实删页防幻觉评测套件
```

---

## 快捷键

| 快捷键 | 说明 |
|---|---|
| `Ctrl+O` | 打开 / 导入 PDF |
| `Ctrl+F` / `Ctrl+K` | 打开全文与符号检索弹窗 |
| `Ctrl+1` / `2` / `3` | 切换 双栏 / 仅译文 / 仅原文 |
| `Ctrl+=` / `Ctrl+-` / `Ctrl+滚轮` | 缩放页面；`Ctrl+0` 适应宽度 |
| `Ctrl+M` | 切换 中文手册精排 / 原版坐标对照 |
| `Ctrl+J` | 展开 / 收起 Document Agent 研读抽屉 |
| `Ctrl+L` | 开关双栏同步滚动 |
| `H` / `U` / `N` | 对选中文本执行 高亮 / 下划线 / 批注 |
| `Ctrl+V`（输入框聚焦） | 粘贴剪贴板图片作为会话附件 |
| `Alt+←` | 跳转后返回上一位置 |

---

## 相关文档与验收脚本

- 设计与历史验收记录：[前端设计](docs/frontend-design.md) · [后端设计](docs/backend-design.md) · [内嵌 Harness](docs/pi-harness-design.md) · [开发状态记录](docs/development-status.md)
- 专项离线验证脚本：`pnpm layout:smoke`、`pnpm visual:smoke`、`pnpm installer:smoke`、`pnpm update:smoke`、`pnpm release:manifest`
