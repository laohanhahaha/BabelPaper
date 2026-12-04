# BabelPaper

本地优先（Local-First）的结构保持 PDF 翻译阅读器与长文档 Agent 研读工作台，面向外文论文、技术规范与超长芯片手册的阅读、对照翻译与查证。基于 Electron、React 19、TypeScript 与 Node 24（内置 `node:sqlite`）构建，采用 BYOK 模式直连用户自有模型。

![双栏护眼结构保持翻译](docs/images/bilingual-reader.png)

![深色分栏 Document Agent 与学术溯源](docs/images/agent-workspace-dark.png)

## 核心特性

- **双模式结构保持阅读（`Ctrl+M`）**：按需触发流式翻译（支持按页 / 按章 / 单段重译与暂停恢复）；支持「原版坐标对照」与「中文手册精排」（跨页断句与续表缝合）双模式，支持句级双向划词批注同步与浅/深色护眼亮度独立记忆。
- **超长文档懒解析与 4 路混合检索**：40 页以上按需懒解析 + HTTP `206` 分片加载；基于 `node:sqlite`（零原生编译）融合 FTS5 BM25、技术符号表、意图门控目录/附注与稠密向量 4 路 RRF，配合方面覆盖重排与低置信拒答。
- **自适应三层多 Agent 研读**：按问题复杂度自动路由——同轮并行快路径 + 原表单元格溯源计算沙箱（Tier 1）、隔离上下文只读专家子 Agent 并行扇出（Tier 2）、歧义/告警门控两阶段盲态核验（Tier 3）；正文 `[p.N]` 页码可点击直跳原页。
- **多格式附件与双轨联网检索**：会话内支持图片、`CSV/XLSX`（内存只读 SQLite SQL 查询）、`DOCX/PPTX`、代码/配置与参考 PDF 联合分析；内置 OpenAlex / arXiv / Semantic Scholar / Crossref / PubMed 免 Key 学术检索，并兼容厂商原生联网与常见搜索 API。
- **本地托管与安全隔离**：导入的 PDF 按 SHA-256 去重独立落盘（`source.pdf` / `project.babel` / `search.sqlite`），支持 Markdown 与 `.pptx` 导出；API Key 经 Electron `safeStorage` 加密且仅单向注入引擎进程，本机 API 绑定 `127.0.0.1` 随机端口与 256-bit 令牌校验。

## 系统架构

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/system-architecture-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/images/system-architecture-light.png">
  <img alt="BabelPaper 系统架构" src="docs/images/system-architecture-light.png">
</picture>

## 基准评测摘要

直接基于 `@babelpaper/engine` 生产链路在公开真实长文档上实测（完整 5 路检索消融、V2.2 忠实度回归与复现命令见 [benchmarks/rag-eval/README.md](benchmarks/rag-eval/README.md)）：

| 评测集 | 规模 | 单轮检索 Recall@5 | 多步 Agent 证据召回 | 端到端 QA 准确率 | 关键表现 |
|---|---:|---:|---:|---:|---|
| **真实超长硬件手册**（RP2350 / RISC-V / STM32H7） | 5,884 页 · 36 题 | 91.9%（Hit@5 100%） | **100.0%** | **97.2%**（均分 98.6%） | 1.80s 全量建库 · 拒答 100% |
| **FinanceBench SEC 财报（全量）** | 12,013 页 · 150 题 | 46.3%（Hit@5 51.3%） | **88.9%** | **82.0%**（均分 87.3%） | 跨表多跳 82.9% · Cache 77.1% |
| **反事实删页防幻觉**（15 对真实 SEC 财报） | 30 组对照 | — | — | 完整版 86.7% | 删页指缺 86.7% · **记忆编造泄漏 0%** |
| **顶会学术论文**（Transformer / ResNet） | 27 页 · 16 题 | 88.1%（Hit@5 92.9%） | **100.0%** | **93.8%**（均分 96.9%） | 中问英答 100% · 拒答 100% |

## 快速开始

环境要求：Node.js `>= 24`（内置 `node:sqlite`）、pnpm `10.x`。

```bash
pnpm install

# 启动 Electron 桌面端 / 浏览器开发态（http://127.0.0.1:5174/）
pnpm dev
pnpm web

# 离线模拟引擎启动（无需 API Key，不产生外部请求）
BABEL_FAKE_MODEL=1 pnpm dev

# 类型检查、测试、构建与 Windows x64 打包
pnpm typecheck && pnpm test
pnpm build
pnpm package:win
```

## 模型支持与说明

- **模型接口（BYOK）**：支持 OpenAI（Responses）、Anthropic（Messages）、Google Gemini、DeepSeek、StepFun 及 OpenAI 兼容接口，多分组独立加密配置，可选推理强度与 `service_tier`。
- **已知边界**：纯扫描件 PDF 暂保留原页阅读（未内置全书 OCR）；桌面打包配置当前覆盖 Windows x64；`pnpm web` 仅面向本机开发调试。

## 仓库结构

```text
packages/
├─ core/        前后端共享 AST、IPC v2 协议、手册缝合与批注对齐
├─ engine/      独立文档与 Agent 引擎（Harness / 4路混合检索 / 多 Agent / ManagedLibrary / Providers）
└─ desktop/     Electron 主进程、utilityProcess 桥接与 React 19 + pdf.js 渲染端
benchmarks/
└─ rag-eval/    单轮检索消融、多步 Agentic QA 与反事实防幻觉评测套件
```

<details>
<summary>常用快捷键与设计文档</summary>

| 快捷键 | 说明 |
|---|---|
| `Ctrl+O` | 打开 / 导入 PDF |
| `Ctrl+F` / `Ctrl+K` | 全文与符号检索弹窗 |
| `Ctrl+1` / `2` / `3` | 双栏 / 仅译文 / 仅原文 |
| `Ctrl+M` | 切换 中文手册精排 / 原版坐标对照 |
| `Ctrl+J` | 展开 / 收起 Document Agent 抽屉 |
| `Ctrl+L` | 开关双栏同步滚动 |
| `Ctrl+=` / `-` / `0` | 缩放 / 适应宽度 |
| `H` / `U` / `N` | 选中文本 高亮 / 下划线 / 批注 |
| `Alt+←` | 跳转后返回上一位置 |

相关文档：[前端设计](docs/frontend-design.md) · [后端设计](docs/backend-design.md) · [内嵌 Harness](docs/pi-harness-design.md) · [开发状态记录](docs/development-status.md)

</details>
