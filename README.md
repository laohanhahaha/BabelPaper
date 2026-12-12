# BabelPaper

本地优先（Local-First）的结构保持 PDF 翻译阅读器与长文档 Agent 研读工作台，面向外文论文、技术规范与超长芯片手册的阅读、对照翻译与查证。基于 Electron、React 19、TypeScript 与 Node 24（内置 `node:sqlite`）构建，采用 BYOK 模式直连用户自有模型。

![双栏护眼结构保持翻译](docs/images/bilingual-reader.png)

![深色分栏 Document Agent 与学术溯源](docs/images/agent-workspace-dark.png)

## 核心特性

- **多语言双模式结构保持阅读（`Ctrl+M`）**：支持英/中/日/韩/德/法/西/俄多语种源/目标切换、4 档译文风格与自定义提示词、全局共享术语库（CSV/TSV/JSON 导入导出）以及译文行内微调；支持「原版坐标对照」与「中文手册精排」（跨页断句与续表缝合）、双栏划词双向联动批注、护眼亮度同步与纯译文/双语 A4 PDF 导出。
- **超长文档懒解析、全量向量建库与跨库语义检索**：40 页以上按需懒解析 + HTTP `206` 分片加载；基于 `node:sqlite` 融合 FTS5 BM25、技术符号表、意图门控目录/附注与稠密向量（支持 OpenAI/Gemini/Ollama 及按需下载的本地离线 ONNX）4 路 RRF，支持单文档无上限全量后台向量建库进度控制与全库跨文档混合语义检索。
- **自适应三层多 Agent 与多论文专题对比**：按复杂度路由同轮并行快路径 + 表格单元格溯源计算沙箱（Tier 1）、只读子 Agent 扇出（Tier 2）与两阶段盲态核验（Tier 3）；支持**多论文研究专题工作区**与 `/compare` 条件对齐跨文献对比矩阵，支持 `[p.N]` 及 `[doc:<id> p.N]` 跨文档直跳原页。
- **扫描件轻量视觉转录与外部文献库生态**：纯扫描页或坏字形公式页支持调用现有 BYOK 多模态模型按需 OCR 转录并写入 FTS5/翻译链路；内置合集管理、DOI/arXiv 元数据自动补全，以及统一的**外部文献库导入向导**（支持本机 Zotero 快照只读直连、EndNote/Mendeley/JabRef `.bib`/`.ris`/`.xml` 含附件导入与本地论文目录递归扫描）；会话内同步支持图片/CSV/XLSX/DOCX/PPTX/代码与五大免 Key 学术库检索。
- **本地托管、备份恢复、代理适配与安全隔离**：导入的 PDF 按 SHA-256 去重独立落盘（支持跨盘安全迁移与一键导出/恢复全库 `.zip` 备份包），支持导出 Markdown、双语 PDF、`.pptx` 以及**写回标准 ISO PDF 批注的原版 PDF**（Zotero / Acrobat 直接可见）；内置系统代理 / 自定义 HTTP(S) 代理 / 直连切换与自动脱敏诊断日志；API Key 经 Electron `safeStorage` 加密且仅单向注入引擎进程。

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

## 下载与安装

可前往 [GitHub Releases](https://github.com/laohanhahaha/BabelPaper/releases) 下载由 GitHub Actions 自动编译的各平台安装包（附 `SHA256SUMS.txt`）：

- **Windows (`x64`)**：下载 `BabelPaper-*-x64-setup.exe` 安装。开源构建未附带商业证书，首次运行若弹出蓝色 SmartScreen 提示，点击 **「更多信息」→「仍要运行」** 即可。
- **macOS (`Apple Silicon` / `Intel`)**：下载对应 `.dmg` 拖入 `/Applications`；若首次打开提示“无法验证开发者 / 已损坏”，在终端执行 `xattr -cr /Applications/BabelPaper.app` 即可解除隔离标记。
- **Linux (`x64`)**：提供 `.AppImage` 与 `.deb` 安装包。
- **网络代理与排障**：国内网络环境下可在「设置 → 检索与联网 → 网络代理」选择「跟随系统」或填入本地代理（如 `http://127.0.0.1:7890`）；反馈 Issue 时可在「设置 → 快捷键与关于 → 导出诊断日志」一键生成已自动脱敏 API Key 的 `.zip` 诊断包。

## 从源码构建

环境要求：Node.js `>= 24`（内置 `node:sqlite`）、pnpm `10.x`。

```bash
pnpm install

# 启动 Electron 桌面端 / 浏览器开发态（http://127.0.0.1:5174/）
pnpm dev
pnpm web

# 离线模拟引擎启动（无需 API Key，不产生外部请求）
BABEL_FAKE_MODEL=1 pnpm dev

# 类型检查、单测、真实窗口 E2E 冒烟测试与 Windows x64 打包
pnpm typecheck && pnpm test
pnpm build && pnpm test:e2e
pnpm package:win
```

## 模型支持与说明

- **模型接口（BYOK）**：支持 OpenAI（Responses）、Anthropic（Messages）、Google Gemini、DeepSeek、StepFun 及 OpenAI 兼容接口，多分组独立加密配置，可选推理强度与 `service_tier`。
- **已知边界**：扫描页视觉转录依赖用户配置的 BYOK 多模态模型（不内嵌重型本地 OCR 引擎）；本地 ONNX 向量模型采用首次开启按需下载至用户目录策略（不打进安装包）；`pnpm web` 仅面向本机开发调试。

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

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。所有 API Key 与文档数据均保存在用户本机，无任何后台遥测或第三方云端同步。
