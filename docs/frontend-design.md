# BabelPaper 前端设计（桌面端）

> 目标：一个桌面应用，左原文 / 右译文，流式翻译实时渲染，版面接近原文，图表原样保留，引用可点击，批注双向同步。
> 范围：MVP（Born-digital PDF，英 → 中，科研论文）。
> 2026-10-11 第二阶段定位：[以聊天驱动工作的文献 Agent](phase-2-literature-agent-design.md)。主界面演进为会话与工作区，双语 PDF、批注、比较表和笔记作为 Agent 可操作的面板；保留阅读专注模式。该提案尚未实现，下文布局描述第一阶段阅读器。
> 关键前提：**用户自带云端大模型 API Key（BYOK）**，MVP 不需要任何自建服务器；全栈 TypeScript，日后上云复用同一套核心包。

> 2026-10-11 实现更新：截图复核使用隔离离屏窗口加载生产 SourcePage / TargetPage / ReadingPage，把批注正文渲染到页边；完成 PDF 栅格和字体后再截图。读取冻结快照，不连接引擎或读取 Key。详情面板显示结论、未解决项和“重新检查本页”；DeepSeek 与 StepFun 有独立配置入口。见 [截图复核实现](visual-review-implementation-2026-10-11.md)。

> 2026-10-10 性能约束：办公笔记本上句级更新流畅、双侧同步低延时。实时路径采用已校验的 Segment/Inline，Markdown 渲染与编辑暂缓。当前桌面版已使用 v2 MessagePort 命令/事件/快照、按帧批处理、两种模式的分页挂载、布局测量缓存和页面栅格复用。本文的早期接口示例不等同于当前代码；已实现功能和性能实测见 [开发与验收记录](./development-status.md)。

---

## 1. 技术选型

| 层 | 选择 | 理由 |
|---|---|---|
| 桌面壳 | **Electron** | 各平台都是同一个 Chromium，**文字度量和排版结果一致**（译文装箱依赖这一点）；pdf.js、虚拟列表等生态成熟 |
| UI | **React 19.3 + TypeScript + Vite**（electron-vite） | 组件化，流式更新友好 |
| 状态 | **Zustand**（+ immer） | 每个块是一个独立订阅单元，流式更新只重渲染一个块 |
| PDF 渲染 | **pdf.js**（`pdfjs-dist`） | 矢量渲染，任意缩放都清晰；图表裁剪也直接用它渲染局部区域 |
| PDF 解析 | **pdf.js** `getTextContent` / `getOperatorList` | 文字、坐标、字号、字体、图片位置都能拿到；Apache 2.0，可商用；**与渲染同一个库，坐标系天然一致** |
| 引擎 | TypeScript，运行在 Electron **utilityProcess** | 解析和 LLM 编排不阻塞主进程和 UI；无需打包 Python |
| LLM | 固定版本 `@earendil-works/pi-ai@1.1.0`，统一调用 Anthropic / OpenAI / Gemini / OpenAI 兼容端点 | 用户自选服务商；布局模型可单独配置 |
| 存储 | Electron utilityProcess 的 `node:sqlite`，每个文档一个工程文件 `.babel`（AST、译文、批注、术语、排版） | 单文件；数据库由引擎持有 |
| 密钥 | Electron **`safeStorage`** 加密后存本地 | 用系统钥匙串（Windows DPAPI / macOS Keychain） |
| 样式 | CSS Modules + CSS 变量（design tokens） | 主题切换只改变量 |
| 打包 | electron-builder | — |

**为什么不选 Tauri**：Tauri 在 Windows 用 WebView2、macOS 用 WKWebView、Linux 用 WebKitGTK，三套引擎的字体度量有差异，"把译文装进原文 bbox"会出现平台相关的 bug。体积换一致性，这里值得。

**为什么不用 PyMuPDF**：它（以及 MuPDF / mupdf.js）是 AGPL，日后上云对外服务须开源全部服务端代码或购买商业授权。解析层做成 `PdfParser` 接口，若将来需要 Python 生态的版面分析模型，可单独接一个解析服务，不影响其他代码。

### 进程结构

```text
┌──────────────────────── Electron ────────────────────────┐
│ Main process（薄）                                         │
│  ├─ 窗口、菜单、文件对话框、最近文件、自动更新               │
│  ├─ 密钥管理（safeStorage），只把密钥交给 Engine 进程        │
│  └─ 创建 MessageChannel，把一端给 Renderer、一端给 Engine    │
│                                                           │
│ Engine (utilityProcess)                                   │
│  ├─ PdfParser（pdf.js, Node 环境）                         │
│  ├─ PageAnalyzer（规则 + 复杂页调用 VLM）                  │
│  ├─ TranslationOrchestrator（调度、并发、重试、术语、缓存）  │
│  ├─ LLM Providers（Anthropic / OpenAI 兼容 / Gemini）       │
│  └─ ProjectStore（SQLite）                                 │
│              ▲                                            │
│              │ MessagePort（命令 + 流式事件）               │
│              ▼                                            │
│ Renderer (React)                                          │
│  └─ EngineClient → stores → 组件                          │
└───────────────────────────────────────────────────────────┘
                        │ HTTPS（用户自己的 Key）
                        ▼
              Anthropic / OpenAI / Gemini / …
```

安全约束：
- Renderer 开启 `contextIsolation` + `sandbox`，关闭 `nodeIntegration`。
- **API Key 永远不进入 Renderer**：渲染层只能看到"已配置 / 未配置"和掩码后的末 4 位。
- LLM 请求只从 Engine 进程发出。

### 为什么这样分层便于上云

Engine 只通过 `EngineClient` 协议与 UI 交互。上云时：

```text
桌面版：Renderer ──MessagePort──► Engine(utilityProcess) ──► LLM
云端版：Renderer ──WebSocket────► Gateway ─► Queue ─► Engine workers ─► LLM
```

`packages/core` 和 `packages/engine` 两边原样复用，只新增 `WsEngineClient` 和 `packages/server`。

---

## 2. 主窗口布局

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ ☰  BabelPaper   attention_is_all_you_need.pdf          [原版|阅读] 100% ▾  ⚙  │ ← 顶栏
├────┬─────────────────────────────────┬─────────────────────────────────┬─────┤
│    │  ORIGINAL                 p.3/15│  译文 · 中文           ██████▒▒░ 62%│     │
│ 目 │ ┌─────────────────────────────┐ │ ┌─────────────────────────────┐ │ 侧  │
│ 录 │ │ 3 Model Architecture        │ │ │ 3 模型架构                  │ │ 栏  │
│    │ │                             │ │ │                             │ │     │
│ 缩 │ │ Most competitive neural ... │ │ │ 大多数有竞争力的神经序列... │ │ 批  │
│ 略 │ │ [5, 2, 35]. Here, the ...   │ │ │ [5, 2, 35]。在这里，编码... │ │ 注  │
│ 图 │ │                             │ │ │                             │ │ /   │
│    │ │ ┌─────────────────────────┐ │ │ │ ┌─────────────────────────┐ │ │ 术  │
│ 书 │ │ │      Figure 1           │ │ │ │ │      Figure 1           │ │ │ 语  │
│ 签 │ │ └─────────────────────────┘ │ │ │ └─────────────────────────┘ │ │ /   │
│    │ │ Figure 1: The Transformer   │ │ │ 图 1：Transformer 模型架构  │ │ 引  │
│    │ │                             │ │ │ ▒▒▒▒▒▒▒▒▒▒▒▒ (翻译中)       │ │ 用  │
│    │ └─────────────────────────────┘ │ └─────────────────────────────┘ │     │
├────┴─────────────────────────────────┴─────────────────────────────────┴─────┤
│ ● Claude Sonnet  解析 15/15  翻译 92/148 块  ≈ ¥0.42  术语 23  批注 4  ⟳ 同步 ✓  │ ← 状态栏
└──────────────────────────────────────────────────────────────────────────────┘
```

- **左侧导航栏**（可折叠）：目录（来自 AST 的 Section 节点）、页面缩略图、书签。
- **中间双栏**：可拖动分隔条；两边各是一个 `<DocumentPane>`。
- **右侧面板**（可折叠，Tab 切换）：批注、术语表、引用详情、翻译详情（provenance）。
- **顶栏**：用 Electron 无边框窗口 + 自绘标题栏（`titleBarStyle: 'hidden'` + `titleBarOverlay`），版式模式切换、缩放、目标语言、模型设置都放这里。
- **状态栏**：当前模型、解析进度、翻译进度、批注数量、同步滚动开关。不计算或显示费用与余额。

其他视图（后续）：**仅译文**（隐藏左栏）、**上下交错**（原文段 → 译文段，适合精读）。

---

## 3. 两种版式模式

核心决策：**左栏永远是原 PDF 的矢量渲染，右栏有两种排版策略**，共享同一个 AST 和批注数据。模型通过 Harness 提供 TargetLayoutPlan，参与块分组、图注/标题关联、间距及溢出策略；前端 LayoutEngine 完成实际字体测量、换行和位置计算。具体契约见 [后端设计 §5.1](./backend-design.md#51-模型参与译文排版)。

### 3.1 原版模式（Faithful）

- 右栏每页和原 PDF **同尺寸**，白底，块用 `position: absolute` 放在原文 **相同 bbox**。
- `Figure / Table / Equation`：用 pdf.js 把 **原页的同一区域** 渲染到一个小 canvas（viewport 加偏移即可），矢量清晰、像素一致，不需要导出图片文件。
- `Paragraph / Title / Caption`：译文装进原 bbox，**装箱策略**：
  1. 起始字号 = 原文字号（来自 AST 的 span 信息）。
  2. 中文通常比英文占面积小，多数直接放得下 → 顶对齐，留白保留。
  3. 放不下 → 字号二分搜索缩小，下限为原字号 85%。
  4. 仍放不下 → 块向下扩展，同栏下方块整体下推，页面变高（同步滚动靠锚点，见 §5）。
- 测量用一个离屏的隐藏 `<div>`（同字体、同宽度）读 `scrollHeight`，结果按 `(nodeId, width, fontSize, textHash)` 缓存。

### 3.2 阅读模式（Row-aligned）

- 放弃页面坐标，按 AST 阅读顺序排成一行行 `DocumentRow`，用 CSS Grid：`grid-template-columns: 1fr 1fr`，**一行的高度自动等于两侧较高的那个**，左右天然对齐。
- 左块仍显示原文：用 pdf.js 渲染对应 bbox 区域（保持原字体效果），不重排英文。
- 双栏论文被拉成单栏流，图表居中。
- 两侧共享一个滚动容器，无需在两个滚动容器之间转发位置；布局、绘制和虚拟化仍有开销。

两种模式都是 `LayoutEngine` 接口的实现（§6）。

### 3.3 模型计划与流式排版

2026-10-11 已实现：Renderer 优先请求当前页和下一页；全部解析与翻译完成后，Engine 自动覆盖所有可翻译页的原版/对照两种模式，无需用户翻到对应页。设置可关闭；重开补齐缺失缓存，局部重译只使对应页计划失效。详见 [全文自动排版验收](parallel-protocol-layout-2026-10-11.md)。

先使用缓存计划或本地默认计划显示页面，后台模型规划随后提供受限的布局约束。模型输出仅从应用允许的字体、字号范围、间距档位和布局策略中选择；前端验证装箱/碰撞，失败则保留有效布局并上报诊断。

流式期间冻结当前块参数，句子追加不触发模型重排。计划在块/页面提交边界应用，当前可见区域正在滚动时推迟几何变化；保存 nodeId 和块内偏移后更新布局索引与可见批注。缩放/模式变化先本地处理，模型规划按新输入版本合并或失效，不阻塞滚动。

---

## 4. 渲染层

### 4.1 左栏：原文页

```text
<SourcePage>
 ├─ <canvas>               pdf.js 渲染的页面（按缩放档位重绘）
 ├─ <HitLayer>             透明层，用 AST 的字符 bbox 做划词命中 → (nodeId, start, end)
 ├─ <BlockOutlines>        悬停时显示块边框（与右栏联动）
 └─ <AnnotationLayer>      SVG：高亮 / 下划线 / 便签图标
```

**不用 pdf.js 自带的 textLayer 做选区**：它的字符序和后端 AST 的字符偏移不一定一致。命中测试统一用后端给的字符 bbox，保证左右两侧的 span 偏移是同一套坐标系。

### 4.2 右栏：译文页

```text
<TargetPage>
 ├─ <PageSheet>            白底 + 阴影
 ├─ <Block>*
 │   ├─ <TextBlock>         流式文本，内联节点见 4.3
 │   ├─ <FigureBlock>       pdf.js 局部渲染 + 译后 caption
 │   ├─ <EquationBlock>     pdf.js 局部渲染（公式不翻译）
 │   └─ <TableBlock>        MVP 局部渲染；后续做结构化表格翻译
 └─ <AnnotationLayer>
```

### 4.3 文本内联节点

`<TextBlock>` 不渲染纯字符串，而是渲染 AST inline 节点数组：

| Inline 节点 | 渲染 | 交互 |
|---|---|---|
| `Text` | `<span data-off="起始偏移">` | 可选择、可批注 |
| `Citation` `[12, 17]` | 主题色、不翻译 | 悬停弹参考文献卡片，点击跳 References |
| `FigureRef` "图 1" | 虚下划线 | 悬停显示图缩略，点击滚到图 |
| `InlineMath` | 原文局部渲染的小 canvas，按基线对齐 | — |
| `Term` | 普通文本（可选淡色下划线） | 悬停显示原词和术语表条目 |

划词时用 `window.getSelection()` 的 Range，沿 DOM 找到最近的 `data-off`，换算成 `(nodeId, start, end)`。

---

## 5. 同步滚动与联动

### 5.1 锚点同步（原版模式）

两侧高度不同，不能按百分比同步：

1. 主动滚动的一侧，取视口 1/3 高度处的块 `B` 及块内相对位置 `t ∈ [0,1]`。
2. 另一侧找同 `nodeId` 的块，滚动到使其 `t` 处落在视口相同高度。
3. 块间空隙（页边距、页间隙）线性插值。
4. 用 `syncSource` 标记 + `requestAnimationFrame` 节流，防止两侧互相触发。

各块在页面内的 y 偏移由 LayoutEngine 已知，不需要读 DOM，查表即可。阅读模式共享滚动容器，无需此逻辑。

### 5.2 悬停联动

- 悬停任一块 → 两侧同 `nodeId` 块都显示淡色背景（通过 store 里的 `hoveredNodeId`，只有两个块会重渲染）。
- 有短语对齐（alignment）→ 悬停短语时另一侧对应短语高亮；没有则降级为句子级。

### 5.3 跳转

目录、引用、批注列表、搜索结果统一走 `navigation.goto(nodeId, span?)`：两侧同时定位、闪烁一次、写入导航历史（`Alt+←` 返回）。

---

## 6. 代码结构（pnpm monorepo）

```text
babelpaper/
├─ packages/
│   ├─ core/                      # 零依赖、纯 TS，前端 / 引擎 / 未来服务端共用
│   │   ├─ ast.ts                 # Document / Page / Block / Inline 类型
│   │   ├─ protocol.ts            # 命令 / 事件类型（§14）
│   │   ├─ annotation.ts
│   │   ├─ alignment.ts           # source span ↔ target span 映射
│   │   └─ glossary.ts
│   ├─ engine/                    # 不依赖 Electron，可在 utilityProcess 或服务器跑
│   │   ├─ parser/                # PdfParser 接口 + pdf.js 实现
│   │   ├─ analyzer/              # 规则版面分析 + VLM 兜底
│   │   ├─ translate/             # 调度、分句、上下文拼装、术语约束、缓存
│   │   ├─ providers/             # LLMProvider 接口 + anthropic / openai-compat / gemini
│   │   ├─ store/                 # ProjectStore 接口 + SQLite 实现
│   │   └─ Engine.ts              # 对外：handle(command) → AsyncIterable<EngineEvent>
│   └─ desktop/                   # Electron 应用
│       ├─ electron/
│       │   ├─ main.ts            # 窗口、菜单、MessageChannel 搭桥
│       │   ├─ engineHost.ts      # 拉起 utilityProcess、崩溃重启
│       │   ├─ secrets.ts         # safeStorage 读写 API Key
│       │   └─ preload.ts         # contextBridge 暴露 window.babel
│       └─ src/                   # Renderer
│           ├─ main.tsx
│           ├─ engine/            # UI 侧的边界（UI 只认这里）
│           │   ├─ EngineClient.ts
│           │   ├─ PortEngineClient.ts   # MessagePort 实现（桌面）
│           │   └─ MockEngineClient.ts   # 假数据 + 模拟流式，前端独立开发用
│           ├─ store/             # Zustand
│           │   ├─ documentStore.ts      # AST、块状态、译文段
│           │   ├─ annotationStore.ts
│           │   ├─ glossaryStore.ts
│           │   └─ uiStore.ts            # 模式、缩放、hover、选区、面板
│           ├─ layout/            # 不依赖 React 的纯函数
│           │   ├─ LayoutEngine.ts
│           │   ├─ faithful.ts           # bbox + 装箱 + 下推
│           │   ├─ reading.ts            # Row 排布
│           │   ├─ textFit.ts            # 字号二分 + 测量缓存
│           │   └─ scrollSync.ts         # §5.1 的映射计算
│           ├─ pdf/
│           │   ├─ pdfDocument.ts        # pdf.js 加载（worker 模式）
│           │   └─ regionRenderer.ts     # 渲染页面局部区域到 canvas，带缓存
│           ├─ components/
│           │   ├─ AppShell/             # 标题栏、分栏、状态栏
│           │   ├─ DocumentPane/         # 虚拟化页面列表
│           │   ├─ SourcePage/
│           │   ├─ TargetPage/
│           │   ├─ blocks/               # TextBlock, FigureBlock, ...
│           │   ├─ AnnotationLayer/
│           │   ├─ SelectionToolbar/     # 划词浮出：高亮 / 下划线 / 批注 / 复制 / 重译 / 加术语
│           │   ├─ CitationPopover/
│           │   ├─ Sidebar/              # 目录 / 缩略图 / 书签
│           │   ├─ Settings/             # 服务商、Key、模型、并发（§15）
│           │   └─ panels/               # Annotations, Glossary, Citation, Provenance
│           ├─ controllers/
│           │   ├─ useScrollSync.ts
│           │   ├─ useHoverLink.ts
│           │   ├─ navigation.ts
│           │   └─ viewportReporter.ts   # 把可见块上报给引擎调度（§7.3）
│           └─ theme/
│               ├─ tokens.css
│               └─ fonts/                # 随应用打包的 CJK 字体
├─ pnpm-workspace.yaml
└─ package.json
```

依赖方向：`desktop → engine → core`，`desktop → core`；`core` 不依赖任何包，`engine` 不依赖 Electron / React。

数据流单向：

```text
EngineClient 事件 ─► stores ─► LayoutEngine（派生布局） ─► 组件
        ▲                                                │
        └──────────── 用户操作（controllers）◄─────────────┘
```

---

## 7. 流式翻译的前端表现

### 7.1 块状态机

```text
pending ──► translating ──► committed
   ▲             │               │
   └── retry ◄── failed          └──► stale（术语表变更后待重译，可选）
```

| 状态 | 右栏表现 |
|---|---|
| `pending` | 浅灰骨架条（行数按原文行数估） |
| `translating` | 已完成句子正常显示，剩余部分骨架 + 微光动画 |
| `committed` | 全文显示，做最终装箱 |
| `failed` | 显示原文 + 红色角标，点击重试 |

### 7.2 句子级提交 + 防抖动

- 后端按 **句子** 推 `SegmentCommitted`，前端不处理逐 token。
- 流式期间冻结字号和预留高度，追加稳定 sentenceId 对应的内联内容。当前段落的自然换行仍可能发生；不得每句都重新执行字号二分装箱或全页测量。
- 块完成后只安排该块的精确装箱，按帧分批执行测量。默认不动画插值字号；整页位移与骨架闪烁效果按性能模式降级。
- 溢出需要调整下游高度时，只更新受影响区域的布局索引，保持当前阅读锚点及块内偏移；不重新渲染原文 PDF Canvas。滚动期间优先保持锚点，昂贵的最终装箱可延后。
- MessagePort/未来 WS 事件按帧限量合并写入 store，事件 seq 顺序和 revision 检查保持不变。块提交内容未改变时复用已显示句子的组件，不因候选转正式而全部卸载重建。

### 7.3 按文档顺序翻译

打开文档、原页和字体准备好后，Renderer 发送一次 `requestTranslation(docId, 'all', 'background')`。引擎持久化全文翻译意图，按页码、页内阅读顺序调度所有未完成段落，后续解析出的页面自动加入队列。

滚动、跳页与阅读模式切换只影响阅读与渲染，不上报翻译优先级、不撤销排队段落，也不让后面的标题或图注插队。旧 `reprioritize` 消息作为兼容入口忽略。状态条分别展示正在阅读的页面和实际处理的页面。

保留并发设置与 429 自动退避：请求按顺序启动，并发请求的完成先后可以不同。已完成段落跳过；暂停与全文翻译意图写入工程，重开后继续未完成工作，用户暂停仍需手动继续。全文确认入口可再次提交剩余工作，不估算金额。

---

## 8. 批注

### 8.1 数据结构

```ts
interface Annotation {
  id: string;
  kind: 'highlight' | 'underline' | 'note' | 'bookmark';
  color: string;
  side: 'source' | 'target';      // 在哪一侧创建
  nodeId: string;                 // 锚定的 AST 节点
  span: [number, number] | null;  // 节点内字符偏移；null = 整块
  note?: string;
  createdAt: string;
}
```

### 8.2 跨侧映射

批注只存一份，另一侧是 **派生显示**：`alignment.map(side, nodeId, span)`

1. 有短语对齐 → 精确映射（实线样式）
2. 只有句子边界 → 映射到整句（虚线样式，表示近似）
3. 都没有 → 整块淡色背景

### 8.3 绘制

- 右栏：由 span 找到 DOM Range → `range.getClientRects()` → 换算成页面坐标 → SVG 矩形。
- 左栏：直接用 AST 字符 bbox 合并成行矩形。
- 两侧都画在独立的 `<AnnotationLayer>`，不修改文本 DOM，所以流式更新不会冲掉批注。

### 8.4 交互

划词 → `SelectionToolbar`：高亮（4 色）、下划线、批注、复制原文/译文、**重译这段**、**加入术语表**。便签在页边距显示图标；右侧面板列出全部批注，可筛选、搜索、导出 Markdown。

---

## 9. 引用与参考文献

- `Citation` 悬停 → `CitationPopover`：标题、作者、年份、References 条目原文。
- 点击 → 两侧跳到 References 对应条目，右侧面板打开详情。
- References 区块 **默认不翻译**（翻译后的论文标题难检索），设置中可开启。
- 后续接 Semantic Scholar / arXiv，在 popover 中显示摘要。

---

## 10. 翻译详情（Provenance）面板

点击译文任意句子：

```text
┌─ 翻译详情 ─────────────────────────┐
│ 原文                                │
│ We employ a residual connection    │
│ around each of the two sub-layers. │
│                                    │
│ 译文                                │
│ 我们在两个子层的每一个周围都采用    │
│ 残差连接。                          │
│                                    │
│ 术语                                │
│ residual connection → 残差连接 ✓    │
│ sub-layer → 子层 ✓                  │
│                                    │
│ [重译] [编辑译文] [换一种风格 ▾]     │
└────────────────────────────────────┘
```

手动编辑过的译文标记 `userEdited`，全文重译时跳过。

---

## 11. 视觉设计

### 11.1 原则
- 文档是主角：外壳低饱和、细边框，不和论文抢注意力。
- 浅色 / 深色主题；**深色主题下页面仍是白纸**（可选护眼纸色），原文是 PDF 渲染，反色会很怪。

### 11.2 Design Tokens（`theme/tokens.css`）

| Token | 浅色 | 深色 |
|---|---|---|
| `--bg-app` | `#F5F5F4` | `#1C1C1E` |
| `--bg-panel` | `#FFFFFF` | `#2A2A2D` |
| `--bg-page` | `#FFFFFF` | `#FFFFFF` / 纸色 `#F6F1E7` |
| `--border` | `#E5E5E3` | `#3A3A3D` |
| `--text-primary` | `#1F1F1F` | `#ECECEC` |
| `--accent` | `#C96442` | `#D97757` |
| `--link-citation` | `#2B6CB0` | 同左（在白页上） |
| `--hl-yellow/green/blue/pink` | 40% 不透明度 | 同左 |
| `--skeleton` | `#ECEBE8` | 同左 |

### 11.3 字体
- 译文正文：思源宋体 / Noto Serif SC（论文感）；标题：思源黑体。设置中可切换。
- **字体随应用打包并用 `@font-face` 加载**，不依赖系统字体——装箱结果依赖字体度量，必须所有机器一致。
- UI 外壳：`system-ui`（Windows 上为 Segoe UI + 微软雅黑）。

---

## 12. 快捷键

| 键 | 功能 |
|---|---|
| `Ctrl+O` | 打开 PDF |
| `Ctrl+1 / 2 / 3` | 对照 / 仅译文 / 仅原文 |
| `Ctrl+M` | 切换原版 / 阅读模式 |
| `Ctrl+= / -` / `Ctrl+滚轮` | 缩放（两侧同步） |
| `Ctrl+L` | 锁定 / 解锁同步滚动 |
| `H / U / N` | 对当前选区：高亮 / 下划线 / 批注 |
| `Ctrl+F` | 同时搜原文和译文，结果双侧高亮 |
| `Alt+←` | 跳转后返回 |

---

## 13. 性能要点

### 13.1 实时路径

```text
Engine：完整句子 → 校验 → 持久化 → Segment/Inline 事件
Renderer：有界批量更新 → 当前可见块 → 局部布局/绘制

用户滚动 → 本地布局锚点索引 → 另一侧滚动位置
```

实时路径不加载 Markdown parser、Markdown 编辑器或通用富文本编辑器。普通正文直接生成文本/Inline 组件；模型输出不直接注入 HTML。原文与译文通过 nodeId 和布局索引同步，用户在任一侧创建批注则按版本化语义锚点映射；两者都不依赖文本格式转换。

滚动处理只读取缓存的锚点/高度索引，不扫描全文 DOM，不等待 IPC、数据库或模型。布局变化时增量更新索引；需要 DOM 测量时集中读、集中写，避免交错触发同步布局。临时动画坐标不作为持久锚点。跳到尚未完成排版的页时先用估计高度，完成后按同一 nodeId 校正，不承诺未知布局已有精确位置。

页面虚拟化之外，过长阅读页/超长块需要限制挂载范围或使用块级虚拟化。不要为每个字符建立 DOM 节点。追加一句只修改所在文本块；涉及该块几何变化的可见批注按帧重算，其他页不参与。

### 13.2 资源预算

所有页面 Canvas、ImageBitmap、图表区域缓存共用一个按估算字节计量的 LRU 预算，初始建议 128 MiB，实际包含 DPR/缩放后的像素尺寸。可见工作集超预算时降低分辨率或使用分块渲染，不维持无界缓存。淘汰时释放 bitmap、canvas backing store 及相关引用；保留足够可见内容避免反复重建抖动。

不为译文到达重画原文图表。优先复用已有页面区域；离屏块不测量、不创建 Canvas、不更新动画。低性能模式关闭微光/平滑位移动画，降低缩略图分辨率与预取窗口，保留句级提交和双侧联动。

### 13.3 原有优化与验收

- **页面虚拟化**：只挂载可见页 ± 1 页，其余为固定高度占位（高度来自 LayoutEngine，不靠 DOM 测量）。
- **pdf.js 用 worker**，页面 canvas 按缩放档位（50/75/100/150/200%）缓存；缩放中先 CSS 拉伸旧 canvas，停止 200ms 后重绘清晰版。
- **局部区域渲染缓存**：图表/公式 canvas 以 `(page, bbox, scale)` 为 key 缓存为 `ImageBitmap`。
- **细粒度订阅**：每个 `<Block>` 只订阅 `store.blocks[nodeId]`，流式更新一个块不会重渲染整页。
- **批量写入**：MessagePort 事件按帧合并且限制每帧处理量，监控积压；不能一次清空无界队列阻塞滚动。
- 测量用的隐藏 div 复用同一个，避免反复创建触发 layout。
- **避免重复领域抽取**：文本抽取/版面分析在引擎执行并缓存，渲染层只使用所需的 pdf.js 绘制能力。两侧 pdf.js 实例仍可能各自解析 PDF 内部对象，其时间和内存需实测；不能宣称整个 PDF 只解析一次。

量化目标和参考设备见 [后端设计 §12.1](./backend-design.md#121-办公笔记本性能验收)。当前仅为设计预算，未通过真实设备测试；必须同时测试流式译文、持续滚动、缩放和批注，而非只测静止页面。

---

## 14. 引擎协议（`packages/core/protocol.ts`）

前后端同一份 TS 类型，无需代码生成。

```ts
// 命令（UI → 引擎）
openDocument(path): { docId }
requestTranslation(docId, nodeIds | 'all', priority)
retranslate(docId, nodeId, style?)
updateGlossary(docId, entries)
saveAnnotations(docId, annotations)
cancel(docId)

// 事件（引擎 → UI）
type EngineEvent =
  | { type: 'documentParsed';   docId; pageCount; outline }
  | { type: 'pageLayoutReady';  docId; pageIndex; blocks: Block[] }   // 解析也是逐页流式到达
  | { type: 'blockState';       nodeId; state: BlockState }
  | { type: 'segmentCommitted'; nodeId; segIndex; text; inlines; alignment? }
  | { type: 'blockCommitted';   nodeId; inlines; alignment? }
  | { type: 'glossaryUpdated';  entries }
  | { type: 'usage';            docId; inputTokens; outputTokens }
  | { type: 'error';            nodeId?; code: ErrorCode; message; retryable };

type ErrorCode = 'auth' | 'rate_limit' | 'quota' | 'network' | 'content_filter' | 'parse' | 'internal';
```

PDF 文件：渲染层通过 preload 读成 `ArrayBuffer` 交给 pdf.js；引擎从同一路径自行打开。

传输：桌面版是 MessagePort（同机，不会断线）；未来云端版换成 WebSocket，届时加事件序号与断线补发。

---

## 15. 模型与密钥设置（BYOK）

### 15.1 设置页

```text
┌─ 模型服务 ───────────────────────────────────────────┐
│ 服务商   [ Anthropic ▾ ]                              │
│ API Key  [ sk-ant-••••••••••••••••a3F9 ]  [测试连接]   │
│ Base URL [ 默认 ]          （OpenAI 兼容服务可自定义）  │
│                                                      │
│ 翻译模型   [ claude-sonnet-… ▾ ]                      │
│ 版面模型   [ 同上 ▾ ]   （需支持图像输入）              │
│                                                      │
│ 并发请求数 [ 4 ]                                       │
└──────────────────────────────────────────────────────┘
```

- 服务商：Anthropic、OpenAI、Gemini、**OpenAI 兼容**（自定义 Base URL）。国内优先支持 DeepSeek 与 StepFun；GLM、Kimi 暂不纳入专用适配、预设或验收。通用兼容入口不等同于所有端点都已验证。
- 翻译模型和版面模型可分开选：版面分析需要多模态，翻译可选便宜的纯文本模型。
- 模型列表尽量从服务商的 models 接口拉取，失败时允许手填。
- 不维护金额单价、余额与文档预算；旧版本预算配置在加载和保存时移除。

### 15.2 首次启动引导

1. 欢迎页 → 选服务商 → 粘贴 Key → 自动"测试连接"（发一个极小请求）。
2. 通过后直接进入"打开 PDF"。
3. 没有 Key 也能打开 PDF 看原文，右栏显示"配置模型以开始翻译"。

### 15.3 错误的 UI 表达

| `ErrorCode` | 表现 |
|---|---|
| `auth` | 顶部横幅："API Key 无效或已过期"，按钮跳到设置；暂停全部翻译 |
| `quota` | 显示服务商返回的额度错误；暂停翻译，恢复后可继续 |
| `rate_limit` | 不打扰用户，状态栏显示"限流中，自动重试…" |
| `network` | 状态栏离线标识，恢复后自动继续 |
| `content_filter` | 只标记该块为 `failed`，提示可换模型重试 |

---

## 16. MVP 开发顺序

| 阶段 | 内容 | 验收 |
|---|---|---|
| M0 | monorepo 骨架：`core` / `engine` / `desktop`，utilityProcess + MessagePort 打通 | Renderer 发命令，引擎回事件 |
| M1 | 打开 PDF + 左栏 pdf.js 渲染 + 虚拟化 + 缩放 | 15 页论文流畅翻页、缩放 |
| M2 | `MockEngineClient` 驱动右栏：原版模式块摆放、图表局部渲染 | 右栏图表与左栏位置一致 |
| M3 | 流式：骨架 → 句子追加 → 提交装箱 | 流式过程无明显跳动 |
| M4 | 锚点同步滚动 + 悬停联动 + 目录跳转 | 任意位置滚动两侧对齐 |
| M5 | 划词 → 批注 → 双侧显示 → 批注面板 → 持久化 | 重启后批注在，两侧都显示 |
| M6 | Citation 内联节点 + popover + 跳转 | 点 [12] 两侧跳到参考文献 |
| M7 | 设置页 + 密钥存储 + 真实引擎（pdf.js 解析 + LLM 翻译） | 真实论文端到端跑通，等待、暂停与恢复状态正确 |
| M8 | 阅读模式 | 切换模式后批注、阅读位置保持 |

前端 M1–M6 用 Mock 引擎完成；引擎的解析与翻译可在 `packages/engine` 里用单测 + CLI 独立开发，两条线并行。
