# BabelPaper Agent

> **轻量、零 VIP、BYOK 的结构保持 AI 文档翻译与阅读 Agent 工作台** —— 专为外文学术论文与 1,000–5,000+ 页外文芯片/工程技术手册打造。

BabelPaper 以 **PDF 文档为唯一核心项目锚点**，将原生丝滑的实时结构保持翻译阅读器与低幻觉、可审计的开发者级 **Document Agent** 融合在一个极简工作台中：打开千页芯片手册秒开且**零自动扣费**，随时按页/按章精翻、全书检索寄存器与符号、高清看图读表，并可在对话中随手贴入截图、CSV/Excel 表格、JSON/SVD 配置、DOCX/PPTX 或勘误表 PDF 进行跨源联合排查。

---

## 核心特性

### 1. 丝滑、结构保持的实时按需翻译
- **严格按需，零自动扣费**：打开任何论文或千页芯片手册只建轻骨架与索引，绝不后台偷跑整本翻译；支持「译当前页」「译本章」「译全文」「选区重译」或直接吩咐 Agent 定向翻译。
- **版面与图文原样保真**：原生高 DPI 矢量排版 + 2× 视网膜画布超采样（告别 `transform: scale` 全屏发糊），图表、公式、电路框图像素级沿用原 PDF 渲染；支持双栏同步滚动、仅译文、仅原文三种视图。
- **句级结构保护与双侧同步批注**：数字、引用标记、专业术语在翻译前后受结构化 Inline 保护；在原文或译文任意一侧高亮、划线、写批注，另一侧按句级对齐实时同步。

### 2. 为千页外文芯片手册而生的底座
- **秒开 + 懒加载**：>40 页的长文档自动启用懒解析，原生 PDF 书签目录秒出，仅优先解析当前可见页与邻页；滚动到横向寄存器大表或原理图折页时动态校正单页宽高。
- **HTTP 206 Byte-Range 分片流式加载 + 零上传开盘**：150 MB+ 超长手册按 64 KB 分片按需拉取渲染；切换已托管文档时直接从本地磁盘零复制打开。
- **每文档持久化 SQLite FTS5 + 技术符号索引**：基于 Node 24 内置 `node:sqlite`（零额外原生依赖），使用 `unicode61 tokenchars '_-.:'` 将 `SPI_CR1`、`RCC_AHB1ENR`、`0x40013000`、`28.5.1`、`t_SU:DAT` 作为原子词元索引；支持 `SPI_*` 前缀通配、**当前页标题 5× BM25 加权**、章节页码范围限定，以及独立的寄存器/十六进制地址/图表编号符号表，二次打开零重扫。

### 3. 开发者级 Document Agent：精准检索、低幻觉、可审计
面对严谨的研发与科研场景，BabelPaper 不采用易混淆寄存器名的盲目向量切片，而是为 Agent 配备 **16 项有界工具**与**四步抗幻觉闭环**：

1. **精确定位**：`get_document_overview`（目录/进度/术语/已有产物）+ `lookup_symbol`（寄存器/十六进制/图表符号直查）+ `search_document`（支持 `auto` BM25 / `exact` 精确短语 / `symbol` 符号三模式与章节页码范围限定）。
2. **有界精读与续页提醒**：`read_pages` 单次上限 5 页并附带续页提示，避免跨页寄存器位域表与底部脚注被截断。
3. **局部高清视觉核验**：`inspect_page_image` 支持传归一化裁剪框 `[x0, y0, x1, y1]` 高清放大查看 32 位位域图、时序波形、封装引脚和公式。
4. **确定性字面核验 + 透明证据栏**：`verify_quote` 在原页逐字核对关键地址与数值；每条 Agent 回复底部自动渲染 **「✓ 已核验来源」** 证据栏（如 `p.842 精读·看图·字面核验`、`pinmux.csv SQL查询`），所有 `[p.N]` 引用均可一键直跳原页。
5. **长会话上下文治理**：外置持久化状态（SQLite / Artifacts）+ 跨轮对话自动摘要压缩（保留最近完整对话并折叠早期引用要点）+ 单轮工具循环内自动剪枝旧 base64 截图与超长原文块，长排查不爆窗口、不重复为旧图付 Token。
6. **结构化 Artifacts 沉淀**：`create_artifact` 自动将寄存器速查表、章节摘要、排查报告落盘为人类可读的 `.md` 文件并展示在右侧 Artifacts 面板。

### 4. 对话内轻量级多模态 & 结构化多文件上传
为了保持软件轻量不臃肿，主项目树只管理 PDF；其余参考数据可在与 Agent 对话时直接点击输入框 **`+`**、拖拽或 **`Ctrl+V` 粘贴截图**挂载到当前项目会话下（零外部重依赖解析）：

| 文件类型 | 支持格式 | 引擎处理与 Agent 专属工具 |
|---|---|---|
| **图像 / 截图** | `PNG` / `JPG` / `WebP` / `GIF` | 自动识别分辨率、缩略图与灯箱预览；当前轮直接注入视觉模型，历史轮按需 `inspect_attachment` |
| **结构化表格** | `CSV` / `TSV` / `XLSX` | RFC-4180 + 内置 ZIP/XML 解析，物化为只读 SQLite 表 `data`（含 1-based `row_num`），由 **`query_attachment_table`** 执行确定性 `SELECT` 过滤与聚合，杜绝漏行与算术幻觉 |
| **配置 / 硬件 / 代码** | `JSON` / `YAML` / `XML` / `ARM .svd` / `.dts` / `.h` / `.c` / `.py` / `.md` / `.log` | 支持 JSON 路径精确切片、按行检索与有界行段读取（`search_attachment` / `read_attachment`） |
| **复杂办公文档** | `DOCX` / `PPTX` | 提取段落、Markdown 表格、逐页幻灯片及内嵌图片，支持按文件名视觉查看内嵌图 |
| **参考 PDF & 跨库查证** | 聊天上传勘误表 PDF 或跨查托管库其他 PDF | 自动建立按需 FTS5 索引与页面高清截图，实现主手册 × 勘误表 × 本地配置表交叉核验与冲突提示 |

### 5. 自包含托管文档库 & 极简工作台
- **Codex 风格初始启动页**：干净打开即进入居中启动台（「今天要读哪份文档？」+ 停靠式「选择项目 / 导入 PDF」栏），点击标题栏左上角 `B` 随时返回首页。
- **文档项目 → 嵌套会话树**：每份 PDF 对应一个自包含项目目录，下挂多条独立会话与相对时间戳，单点无缝跨文档切换：
  ```text
  library/
  ├─ library.sqlite                    # 文档项目树、会话、消息、附件与产物索引
  └─ docs/<docId>/                     # SHA-256 内容去重，外部移动原文件永不断链
     ├─ source.pdf                     # 托管 PDF 原件（支持 HTTP 206 分片流式读取）
     ├─ project.babel                  # SQLite 工程：版面块、译文版本、批注、术语表
     ├─ search.sqlite                  # 持久化 FTS5 + 寄存器/十六进制符号索引
     ├─ attachments/                   # 对话中上传的图片、表格、代码与参考 PDF
     └─ artifacts/*.md                 # Agent 生成的结构化 Markdown 产物
  ```
- **一键导出与空间可控**：支持导出单文档便携 Markdown 知识包（元信息 + 术语表 + 批注 + 全部 Artifacts），支持在设置中查看库磁盘占用并按需「仅移出列表」或「彻底删除释放空间」。

---

## 系统架构

```mermaid
flowchart LR
  subgraph UI["Renderer UI (React 19 + Zustand + pdf.js)"]
    Home["Codex 风格初始首页"]
    Reader["高 DPI 双栏 PDF/译文阅读器"]
    AgentUI["Document Agent 对话 & 多文件上传"]
    SearchUI["FTS5 / 符号全文检索弹窗"]
  end

  subgraph Bridge["安全隔离通信层"]
    Port["MessagePort (v2 实时流式翻译协议)"]
    LocalHTTP["Localhost 127.0.0.1 HTTP/SSE 桥\n(256-bit 随机令牌认证 · HTTP 206 Range)"]
  end

  subgraph Engine["@babelpaper/engine (Electron utilityProcess / Node 24)"]
    Harness["DocumentHarness & DocumentSession\n(懒解析 · 句级保护 · 并发调度)"]
    DocAgent["DocumentAgent (16 Tools)\n(上下文压缩 · 旧图剪枝 · 证据溯源)"]
    FTS["SearchIndex (SQLite FTS5 + Symbols)"]
    Parser["零依赖多模态/表格/OOXML 解析器\n(只读 SQLite SQL · ZIP/XML)"]
    Lib["ManagedLibrary\n(source.pdf · .babel · search.sqlite · artifacts)"]
  end

  UI <--> Port <--> Harness
  UI <--> LocalHTTP <--> DocAgent
  LocalHTTP <--> Lib
  DocAgent --> Harness
  DocAgent --> FTS
  DocAgent --> Parser
  Harness --> FTS
  Harness --> Lib
```

---

## 快速开始

### 环境要求
- **Node.js >= 24**（使用内置 `node:sqlite` 与 FTS5，无需编译 `better-sqlite3`）
- **pnpm 10+**（仓库已通过 `packageManager` 声明）

### 安装依赖
```bash
pnpm install
```

### 运行方式

```bash
# 1. 启动 Electron 桌面端开发模式（热更新）
pnpm dev

# 2. 启动浏览器端开发模式（连接真实 Node/SQLite 引擎，默认 http://127.0.0.1:5174/）
pnpm web

# 3. 离线模拟模式体验全部界面与流程（无需 API Key，不产生任何网络请求）
BABEL_FAKE_MODEL=1 pnpm dev
```

### 构建与打包 Windows 桌面端

```bash
# 全仓类型检查与单元测试（core / engine / desktop）
pnpm typecheck
pnpm test

# 生产构建（产物位于 packages/desktop/out）
pnpm build

# 打包 Windows x64 免安装目录与 NSIS 安装包（仅本地构建，不上传）
# 产出：release/win-unpacked/BabelPaper.exe & release/BabelPaper-0.1.0-x64-setup.exe
pnpm package:win

# 对真实打包的 BabelPaper.exe 运行端到端烟测（PDF 渲染、引擎 IPC、重启持久化）
pnpm package:smoke
```

---

## BYOK 模型配置与安全设计

- **支持的服务商**：OpenAI（原生 Responses API）、Anthropic、Gemini、DeepSeek、StepFun 以及任意 OpenAI 兼容网关（支持自定义 `Base URL`、自定义模型名与推理深度档位）。
- **零 VIP、零中间抽成**：用户直接使用自己的 API Key（BYOK）。
- **严格的进程与密钥隔离**：
  - 桌面端使用操作系统级 `Electron safeStorage` 加密存储 API Key，明文密钥仅由主进程下发给引擎 `utilityProcess`，**永不进入渲染进程或前端存储**。
  - 桌面端内置本地 HTTP/SSE 桥仅绑定 `127.0.0.1` 随机空闲端口，并强制校验每次启动生成的 256-bit 随机令牌（`X-Babel-Token`），拒绝未授权的本机跨进程访问。

---

## 仓库目录

```text
packages/
├─ core/                     前后端共享协议：AST、EngineClient/Event v2 信封与快照、批注对齐、质量诊断
├─ engine/                   独立文档与 Agent 引擎（不依赖 Electron / React）
│  ├─ src/harness/           DocumentHarness（调度/并发闸门）与 DocumentSession（懒解析、后台 FTS5 索引、按需翻译）
│  ├─ src/index/             SearchIndex（持久化 SQLite FTS5 + BM25 + 寄存器/十六进制/图表符号索引）
│  ├─ src/agent/             DocumentAgent（16 项工具）、AgentStore、contextManager（压缩/剪枝）、attachmentParser（零依赖多格式与 SQL 查询）
│  ├─ src/library/           ManagedLibrary（自包含文档目录、SHA-256 去重、知识包导出、磁盘统计）
│  ├─ src/store/             ProjectStore（.babel SQLite 事务、版本化译文与事件 outbox）
│  ├─ src/translation/       句级计划、数字/引用/术语保护、流式 JSON 解码与校验
│  ├─ src/layout/            源版面质量门禁、多模态视觉排版审校与校验
│  ├─ src/providers/         PiModelDriver（BYOK 多协议驱动）与 FakeModelDriver
│  └─ src/analysis/          pdf.js 文本/书签/动态页尺寸抽取与版面分析
└─ desktop/                  Electron 桌面应用 & 浏览器开发端
   ├─ src/main/              主进程：窗口与原生标题栏、safeStorage 设置、引擎进程托管、自动更新
   ├─ src/engine/            Electron utilityProcess 入口与 localhost 令牌认证 HTTP/SSE 桥（localApiServer）
   ├─ src/preload/           最小化 contextBridge 预加载脚本
   ├─ scripts/               Vite 浏览器开发端中间件（webDevPlugin）与构建脚本
   └─ src/renderer/          React 19 界面：Codex 风格首页、高 DPI 双栏阅读器、Document Agent 面板、FTS5 检索弹窗与右侧 Inspector
```

---

## 快捷键

| 快捷键 | 功能 |
|---|---|
| `Ctrl+O` | 导入 / 打开 PDF 文档 |
| `Ctrl+F` / `Ctrl+K` | 打开全书 FTS5 / 寄存器符号检索弹窗 |
| `Ctrl+1` / `2` / `3` | 切换 双栏 / 仅译文 / 仅原文 |
| `Ctrl+=` / `Ctrl+-` / `Ctrl+滚轮` | 缩放页面；`Ctrl+0` 适应宽度 |
| `Ctrl+L` | 开关双栏同步滚动 |
| `H` / `U` / `N` | 对选中文字：高亮 / 下划线 / 写批注 |
| `Ctrl+V`（输入框聚焦） | 直接粘贴截图作为多模态附件发给 Agent |
| `Alt+←` | 跳转引用或页码后返回上一阅读位置 |

---

## 进阶测试脚本与历史设计文档

- 架构与阶段记录：[前端设计](docs/frontend-design.md) · [后端设计](docs/backend-design.md) · [内嵌 Harness](docs/pi-harness-design.md) · [开发与验收记录](docs/development-status.md)
- 专项离线验收：`pnpm layout:smoke`（版面规划）、`pnpm visual:smoke`（视觉审校循环）、`pnpm installer:smoke`（NSIS 安装/升级/卸载）、`pnpm update:smoke`（更新校验）、`pnpm release:manifest`（安装包 SHA-256/SHA-512 清单）。
