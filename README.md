# BabelPaper

BabelPaper 是一个本地优先（Local-First）的结构保持 PDF 翻译阅读器与文档 Agent 工作台，面向外文学术论文与长篇技术/芯片手册的阅读、翻译与查证场景。项目基于 Electron、React、TypeScript 与 Node.js（内置 `node:sqlite`）构建，采用 BYOK（Bring Your Own Key）模式直接对接用户自行配置的模型服务。

## 界面预览

> **浅色护眼双栏对开**：原页排版与图表/公式高保真对照翻译，支持句级双向高亮批注、同步滚动与护眼亮度调节。

![BabelPaper 浅色护眼双栏结构保持对照翻译](docs/images/bilingual-reader.png)

> **深色低眩光分栏 · Document Agent**：并排展开研读助手，透明展示 FTS5 检索 / 原文精读 / 字面核验 / 学术文献检索调用链，支持 `[p.N]` 页码一键直跳与外链文献溯源。

![BabelPaper 深色分栏 Document Agent 与联网学术溯源](docs/images/agent-workspace-dark.png)

---

## 功能概览

### 1. 结构保持阅读、按需翻译与护眼阅读体验
- **按需翻译调度**：打开 PDF 时仅加载文档结构与索引，不自动启动整篇翻译；用户可按当前页、当前章节、全文或指定段落手动触发流式翻译，并支持随时暂停、恢复与单段重译。
- **版面与图文保真**：基于 PDF 原页坐标进行排版与高分辨率画布渲染；图像、表格与公式区域直接从原 PDF 裁剪呈现，文字块按句级流式提交，并在模型前后对数字、引用标记与术语表词条做结构化保护。
- **双栏视图与批注同步**：支持双栏（原文/译文）、仅译文、仅原文三种视图及锚点同步滚动；在原文或译文侧创建的高亮、下划线与批注会按句级映射同步至另一侧并持久化。
- **护眼纸色与亮度调节**：内置柔雾灰、浅云灰、暖石灰、暖羊皮等浅色纸面与低眩光深色夜读主题（插图保持原色不反相）；浅/深色亮度独立记忆（`45%–100%`），深色切浅色自动柔和过渡防刺眼。

### 2. 长文档加载与本地全文索引
- **懒解析与书签导航**：页数超过 40 页的文档自动采用按需懒解析，优先读取 PDF 原生书签目录并按访问位置解析页面；支持逐页读取实际宽高，适配正文中混排的横向表格或折页。
- **分片流式加载**：托管库中的 PDF 支持 HTTP `206 Partial Content` 字节范围请求（64 KB 分片），减少大文件打开时的内存占用与重复传输。
- **SQLite FTS5 与符号索引**：每个文档在本地独立维护 `search.sqlite`（基于 Node 24 内置 `node:sqlite`，无额外原生编译依赖）。分词器配置为 `unicode61 tokenchars '_-.:'`，以保留寄存器名（如 `SPI_CR1`）、十六进制地址（如 `0x40013000`）与章节编号（如 `28.5.1`）等技术词元；同时提供前缀通配（`SPI_*`）、当前页标题加权 BM25、页码范围过滤，以及独立提取的寄存器/地址/图表编号符号表。

### 3. Document Agent、双轨联网与学术文献检索
- **有界工具调用**：Agent 通过受限工具按需读取文档，而非将整篇文档直接注入上下文。工具涵盖目录与状态概览、全文与符号检索、单次最多 5 页的原/译文读取、整页或归一化区域高清截图、原页字面比对（`verify_quote`）、定向页面翻译、术语表维护及 Markdown 产物（Artifacts）保存。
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
    Agent["DocumentAgent (19 Tools + 上下文管理)"]
    FTS["SearchIndex (SQLite FTS5 + Symbols)"]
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
├─ core/                     前后端共享类型与协议：AST、v2 命令/事件信封、快照、批注对齐、版面诊断
├─ engine/                   独立文档与 Agent 引擎（不依赖 Electron / React）
│  ├─ src/harness/           DocumentHarness（调度与并发控制）与 DocumentSession（解析、翻译、索引）
│  ├─ src/index/             SearchIndex（SQLite FTS5 全文检索与符号表）
│  ├─ src/agent/             DocumentAgent、AgentStore、contextManager、attachmentParser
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
```

---

## 快捷键

| 快捷键 | 说明 |
|---|---|
| `Ctrl+O` | 打开 / 导入 PDF |
| `Ctrl+F` / `Ctrl+K` | 打开全文与符号检索弹窗 |
| `Ctrl+1` / `2` / `3` | 切换 双栏 / 仅译文 / 仅原文 |
| `Ctrl+=` / `Ctrl+-` / `Ctrl+滚轮` | 缩放页面；`Ctrl+0` 适应宽度 |
| `Ctrl+L` | 开关双栏同步滚动 |
| `H` / `U` / `N` | 对选中文本执行 高亮 / 下划线 / 批注 |
| `Ctrl+V`（输入框聚焦） | 粘贴剪贴板图片作为会话附件 |
| `Alt+←` | 跳转后返回上一位置 |

---

## 相关文档与验收脚本

- 设计与历史验收记录：[前端设计](docs/frontend-design.md) · [后端设计](docs/backend-design.md) · [内嵌 Harness](docs/pi-harness-design.md) · [开发状态记录](docs/development-status.md)
- 专项离线验证脚本：`pnpm layout:smoke`、`pnpm visual:smoke`、`pnpm installer:smoke`、`pnpm update:smoke`、`pnpm release:manifest`
