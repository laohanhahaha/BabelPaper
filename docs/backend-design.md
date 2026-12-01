# BabelPaper 后端设计

设计日期：2026-10-10。本文保留架构目标和后续扩展设计；当前实现与验收情况以 [开发与验收记录](./development-status.md) 为准，不能将设计中的全部接口视为已交付。

2026-10-16 解析方案约束（用户决定，尚未接入）：以轻量桌面应用为前提，只考虑 PyMuPDF 的原生 PDF 文字与几何提取，不增加 PaddleOCR、独立 OCR 模型、Tesseract、语言包或常驻解析服务。PyMuPDF 内置 OCR 需要额外的 Tesseract 依赖，本方案不启用；没有可用文字层的扫描页继续明确标记无法文字翻译。

PyMuPDF 的接入目标是接替现有后端提取职责，统一进入当前文档结构，不让两套完整提取流程在生产中重复运行；PDF.js 继续承担已有的阅读显示。若采用独立工作进程，应按需启动、复用批量任务并在空闲后退出，不引入 FastAPI/HTTP 服务。优先缓存按需提取的结果，字符级明细只在需要时读取。最小 Python 运行时与 PyMuPDF 的安装包增量、冷启动、峰值内存及坐标兼容性均须实测；此决定不代表已证明包体或性能有所改善，也不代表解析器已替换。

2026-10-11 实现更新：全文完成后的截图复核工具循环已接入 DocumentSession；冻结快照上的候选经过最新截图和后续模型回合，再按文档修订栅栏事务提交。DeepSeek / StepFun 原生工具调用适配和隔离截图桥接已完成，visual_reviews 持久化报告。见 [实现与验收记录](visual-review-implementation-2026-10-11.md)。第二阶段完整聊天 Agent 仍为下述提案。

第二阶段架构提案见 [以聊天驱动工作的文献 Agent](phase-2-literature-agent-design.md)：在现有内嵌引擎中形成统一 AgentHarness，管理会话与工具循环；翻译、批注、排版成为可调用的领域能力，再扩展文献研究。尚未实现；下文文档内核设计保留为第一阶段基础。

## 1. 结论与范围

后端采用 **内嵌 DocumentHarness 的本地 TypeScript 文档引擎**。将 pi 的会话、执行循环、工具、上下文、策略和事件机制融入软件内核，统一承接打开文档、翻译、批注、术语更新与恢复。桌面端通过 MessagePort 使用引擎；第一版无需 FastAPI、Python 服务、Redis 或云端账号系统。

依据是当前仓库已经选择 Electron、pdf.js、TypeScript、BYOK，并已存在 `packages/core` 的 AST、协议和批注映射。用户提供的 Python + FastAPI 架构可作为以后解析服务的实现选项，本设计优先衔接已有工程。

MVP：英文数字生成 PDF → 中文；保留图、表、公式；段落/句子提交；双侧批注；重启恢复。没有可用文本层的页面标记不支持文字翻译，原页仍可阅读；不在后台悄悄改用 VLM 全页转录。

**核心性能目标：普通办公笔记本上句级更新流畅、双侧同步低延时。** MVP 以云端模型为基准，本机不要求运行大模型。Markdown 暂缓进入实时翻译与渲染路径，继续使用结构化句子和 Inline；模型提示模板或离线导出可按需使用 Markdown。后续是否引入 Markdown 内容编辑，以同机实测和明确收益决定，不假定某种文本格式天然更快。

pi 接入细节见 [pi-harness-design.md](./pi-harness-design.md)。本设计中的接口、配置和状态名均为 BabelPaper 自定义，除明确标注外不是 pi 原生 API。

## 2. 当前代码与需要补齐的部分

| 当前内容 | 已实现基础 | 仍需扩展或验证 |
|---|---|---|
| `packages/core/src/ast.ts` | Block、BBox、Inline、Segment、稳定 UUID | 重分块时的身份迁移、更精确的字符坐标与来源映射 |
| `packages/core/src/wire.ts` | v2 命令信封、序号、快照、批注/术语/排版命令 | 云端 transport 与跨版本互通 |
| `packages/core/src/annotation.ts` | UTF-16、修订绑定、原文锚点、句级重定位 | 词级对齐、多范围精细映射 |
| `packages/engine/src/analysis/` | pdf.js 抽取、两栏检测、图注、稳定 ID | 旋转/裁切/跨页等复杂文档人工 gold set |
| `packages/engine/src/layout/` | 质量门禁、有限 VLM 元数据修复、目标排版计划 | 任意重分块与完整复杂页面重构 |
| `desktop/src/main/settings.ts` | safeStorage、私有凭据通道、配置校验 | 发布平台的密钥恢复与安装包验收 |

引擎现位于 `packages/engine`，规则解析器已从 mock 路径迁入独立包。节点 ID 通过工程存储稳定保存；VLM 目前只修复类型、顺序和图注关联，不进行重分块。`charX` 仍含线性估计，不能当作精确字符边界。

## 3. 架构与职责

```mermaid
flowchart TD
  UI[React 阅读器] <-->|命令 / 快照 / 事件| Port[MessagePort Adapter]
  Main[Electron Main] -->|文件句柄 / 私有凭据| Host[Engine utilityProcess]
  Port <--> Host
  Host --> Harness[DocumentHarness · 文档执行内核]
  Harness --> Session[DocumentSession · 状态与操作]
  Harness --> Queue[内部 Scheduler · 步骤与恢复]
  Harness --> Policy[Context / Policy / Capability Registry]
  Queue --> Parser[解析能力 · PDF Worker]
  Queue --> Layout[版面分析与自适应修复步骤]
  Queue --> Translation[翻译 / 校验 / 修复步骤]
  Layout --> Pi[内部 PiExecutionDriver]
  Translation --> Pi
  Pi --> Provider[用户配置的模型服务]
  Queue --> Commit[校验 + 事务提交]
  Commit --> Store[(ProjectStore · SQLite)]
  Session <--> Store
  Store --> Events[事务事件 Outbox]
  Events --> Port
```

职责分配：

- **Main**：文件选择、窗口、凭据管理、Engine 生命周期；不运行 PDF 分析或翻译。
- **Engine**：承载 DocumentHarness，提供进程与协议边界。
- **DocumentHarness**：统一拥有文档 session、操作/步骤生命周期、内部调度器、上下文、能力调用、取消与重试策略和事务提交。
- **PDF Worker**：CPU 密集解析和页面栅格化；通过队列和内存上限隔离。Engine 进程隔离不是权限沙箱。
- **Renderer**：显示 PDF、执行译文布局计划、测量、滚动和选区；精确换行、字号装箱与像素坐标计算在本地完成。
- **排版规划步骤**：模型参与译文的结构与排版策略选择，输出可校验的 LayoutPlan；由 Harness 调度、版本化保存并交给本地 LayoutEngine 执行。
- **PiExecutionDriver**：内核使用的执行原语，封装 pi 模型流和需要时的工具循环；操作身份、记忆和恢复均归 DocumentHarness 管理。

DocumentSession 是一份工程的逻辑状态聚合，不要求维护一个覆盖全文的聊天历史。解析、翻译、批注都通过相同版本/提交规则；确定性操作可以直接提交，无需经过模型。面向用户的入口是阅读器中的操作，模型推理只在需要判断的步骤内部发生。

一个应用 Engine 可管理多个项目，每个项目仅有一个写入者。进程内串行提交队列配合项目锁；第二个写入进程必须被拒绝或只读打开。SQLite 单次写锁本身不足以保证业务的唯一调度者。

建议内部接口：

```ts
interface DocumentEngine {
  dispatch(command: CommandEnvelope): Promise<CommandResult>;
  snapshot(docId: string): Promise<DocumentSnapshot>;
  subscribe(docId: string, afterSeq: number): AsyncIterable<EventEnvelope>;
  close(): Promise<void>;
}
```

命令只等待校验与入队，不等待整篇翻译。任务事件属于文档订阅，不能绑定到某个短命令的返回流。

DocumentEngine 是 transport 门面，其接口委托给 DocumentHarness；不另建独立执行生命周期。现有 jobs 是 Harness 操作下的调度步骤，job_attempts 是步骤尝试。

## 4. Document IR：三层数据，不把一切塞进一棵树

### 4.1 Evidence：不可变的 PDF 证据

保存原文件 SHA-256、原始 bytes、页面 CropBox/旋转/UserUnit、原生 TextRun、字体信息、绘制区域和抽取器版本。原文件导入后建立工程内快照；外部 PDF 被替换不改变当前工程。

每页保存 PDF 用户空间与统一页面空间之间的变换矩阵。统一空间定义为：应用 CropBox、页面旋转和 UserUnit 后，左上角为原点、向右/向下为正、尺寸单位为 point。Renderer 和 Engine 必须用相同定义；截图像素须另存 `pixelToPage` 矩阵。

pdf.js 的 TextItem 通常是文本 run，并不直接保证每个字形的精确 bbox。选区几何记录 `glyph | run | estimated` 精度；无法精确处理的连字、旋转、双向文字降级到 run/行级，不能伪装成字级定位。

### 4.2 Layout：页、区域和视觉块

```ts
interface LayoutBlock {
  id: string;                    // 分配并持久化的 UUID，不使用数组序号
  sourceRevision: number;
  pageIndex: number;
  regionId: string;              // 全宽区、栏、脚注区等
  bbox: readonly [number, number, number, number];
  kind: BlockKind;
  evidenceIds: string[];
  readingOrder: number;          // 顺序可以变，id 不随之变
  quality: 'verified' | 'heuristic' | 'uncertain';
}
```

首次解析分配身份并持久化。以 `(fileHash, parserVersion, analyzerVersion)` 命中已保存结果；重新分析优先按 evidence 对应关系保留 ID，不能仅用 bbox 或文本哈希当身份，因为重复段落、浮动坐标都会造成歧义。

拆分/合并时建立显式 `NodeLineage(oldIds, newIds, evidenceMapping)`，提升源修订并使受影响译文过期。歧义批注标记需重新定位，不静默搬到错误段落。

### 4.3 Semantic：逻辑文本、内联对象和关系

页面是视觉容器，段落可能跨页。MVP 仍按视觉块翻译，通过 `continuesFrom/continuesTo` 提供相邻上下文；后续可将多个视觉 fragment 归入一个逻辑段落。不要要求一个逻辑节点只能有一个 bbox。

原文保留两份相关表示：

- `sourceText`：展示/批注使用的稳定文本，偏移基准。
- `normalizedText`：去行末断词等处理后供模型使用的文本，保存到 sourceText/evidence 的映射表。

**全部公开 span 使用 UTF-16 code unit 的半开区间 `[start, end)`**，与 JavaScript 字符串和 DOM Range 一致；不得截断代理对。源清洗、emoji、连字展开、换行插空格都必须经过映射。跨语言 alignment 可以是多对多、不单调，不强行按词序一一映射。

原文和译文均采用结构化 Inline：正文、Citation、FigureRef、InlineMath、Term。现有 `Inline` 需要加入稳定的受保护对象 ID 和 inline math 区域引用。`inlineText()` 必须定义每种对象的规范文本表示，几何层为图片公式保留对象区间，不能忽略对象而使后续偏移错位。

引用、图注关系独立存储：`captionOf`、`refersTo`、`cites`、`continuesTo`。未解析出的引用显示原串，链接为 unresolved；不凭序号猜论文身份。

## 5. PDF 与版面分析流水线

1. `import`：验证文件、复制快照、计算 hash、创建工程，检查加密和可读性。
2. `inspect`：读取页尺寸、旋转、文本层覆盖；先完成这些低成本步骤并发出 `documentOpened`。
3. `extractPage`：Worker 提取 runs、图形候选区域，规则恢复栏/阅读顺序/文字块。
4. `validateLayout`：检查文字覆盖、重叠、越界、阅读顺序循环、图注归属和大面积遗漏。
5. `repairLayout`：仅对低质量页/区域调用 VLM；给页面缩略图、带 ID 的文本 runs 和候选区域，要求返回结构补丁。
6. `commitPage`：校验通过后事务提交，再发 `pageLayoutReady`。不确定页保留原页与诊断，允许读其他页。
7. `linkDocument`：跨页章节、参考文献与续段关系；完成后发 `documentAnalyzed`。

VLM 选择已有 run IDs、分类、排序和图形区域，不重写原文。返回的 ID 必须存在，坐标有限且页内，阅读顺序覆盖全部纳入阅读的块，每段文本有明确归属。低质量重试最多一次；仍失败标记 `needsReview`。

图形不等于 PDF 内嵌图片：向量线条、图例文字和多个 XObject 可能属于同一图。持久化的是 `VisualRegion(fileHash, pageIndex, bbox)`，原文与译文共用；用于模型的缩略图是可重建缓存。

Node 环境的页面渲染需一个经过 Electron 打包验证的 canvas 实现，作为 `PageRasterizer` 适配器。当前代码只证明抽取存在，尚未证明后台栅格化和字体资源打包可用。首个技术验证必须覆盖这一点。

### 5.1 模型参与译文排版

模型参与两类判断：源页面的结构理解，以及目标页面的布局规划。前者修正 IR；后者生成独立的 `TargetLayoutPlan`，不修改原文 bbox、nodeId 或原文阅读顺序。

规划输入：当前阅读模式、带稳定 ID 的页面/块结构、原文布局、已完成译文或待翻译长度估计、可用字体与字号边界，以及本地测量后的溢出/碰撞诊断。通常以结构数据调用模型；涉及复杂图文关系时才补充带坐标映射的截图。

模型可建议：块分组、图与 caption 保持相邻、标题与后续段落保持关联、栏内流动/跨栏约束、有限的间距档位、允许字号范围，以及溢出时采用的预定义策略。原版模式须遵守原栏结构与图表区域；阅读模式可选择单栏流和视觉块分组。模型只能使用软件提供的布局选项，不输出可执行 HTML/CSS 或自由脚本。

`TargetLayoutPlan` 的身份包含 `docId, pageIndex, mode, sourceRevisionHash, translationRevisionHash, layoutInputHash, planVersion`，内容是 nodeId 关联的约束和建议。字体、宽度和测量器版本进入 layoutInputHash；译文尚未完成时的计划标为 provisional。程序验证节点存在、模式约束、关联关系无循环、字体允许列表、字号下限、受保护图表及引用完整性，然后本地测量并执行。模型给出的估计不能代替实际字体度量。

执行时机：初次页面准备、复杂区块或本地发现持续溢出时，由 Harness 创建排版规划步骤。先用有效缓存计划或规则默认计划呈现；后台规划完成后，在块/页面提交边界应用经本地验证的新计划。流式期间冻结当前块的排版参数，不为每句译文请求模型重排。连续到来的诊断按页合并，自动规划最多一次、失败修正最多一次；随后保留可用布局并提示该区域未能优化。

应用计划后增量更新目标侧布局索引，保持当前 nodeId/块内阅读锚点，并重算受影响的可见批注几何。滚动中推迟改变可见块几何的计划；离屏页可提前准备。计划迟到且输入修订已变时拒绝激活；模型不可用时继续使用本地默认布局。

**因此模型排版是有版本和缓存的后台规划，句子追加、精确排版执行及双侧滚动是本地交互路径。** 必须分别测规划调用延迟和计划应用的主线程成本；有模型参与并不代表每次滚动都等待模型。

## 6. Translation：有验证的增量提交

### 6.1 输入与上下文

每个翻译任务冻结以下输入：源修订、目标语言、模型/endpoint profile、提示词/分句/Schema 版本、术语快照、文档上下文版本。上下文包含标题、摘要摘要、当前节标题、有关术语、邻近原文以及已确定的缩写定义。

不把整篇 PDF 累积进每个块的聊天历史。上下文按 token 预算选取，并在请求前预留输出和工具 Schema 空间。缺失摘要时允许局部翻译；摘要补齐只使相关上下文依赖过期，不强制重译全文。

### 6.2 引用与公式保护

解析器先分配唯一 token ID，例如 `⟦BP:C:7f9a⟧`，并保存 ID → 原始 Citation/公式/交叉引用对象。模型可调整所在语序，不能改动对象内容。

输出校验的是受保护 ID 的**多重集合、合法类型和所属任务**：缺失、重复、未知 ID 都失败。恢复时从本地对象重建 Inline；模型输出的展示文字不作为引用权威数据。普通数字、单位、专名另做异常提示，不能简单要求所有数字字符完全一致。

### 6.3 流式协议

推荐每个短段一次请求，在输出内返回完整 sentence record；不是每句话都发网络请求。超长段按引擎分配的 sentence IDs 组成有限 chunk。

```json
{"kind":"segment","sentenceId":"s17","target":"近期研究 ⟦BP:C:7f9a⟧ 表明……"}
```

源句 ID、sourceRange 由引擎生成；不让模型自己填写字符偏移。模型可以利用整段上下文翻译当前句，MVP 保持句子边界，无法可靠分句时使用整个块作为一个 segment。

流式实现可采用严格的逐行 JSON 文本协议，但必须有缓冲长度限制，并在遇到完整记录且完成运行时校验后才提交。中间 `text_delta` 和 partial JSON 不进入正式译文。若服务商只能可靠返回整份结构化结果，则缓冲到完成后块级提交，能力差异由 adapter 显式报告。

完整记录的增量解码、引用恢复和 Schema 校验在 Engine 执行；Renderer 接收已结构化的 `Segment/Inline`，不解析模型原始流或 Markdown。缓冲器只扫描新增输入，不随每个 token 重扫全部输出。支持句级增量输出是默认翻译模型适配的验收项；只能块级输出的服务商明确标记降级，不能宣称满足句级低延时。

每次句子提交都写入候选 revision。原始协议中的 `segmentCommitted` 表示“已持久化的候选句”，并不表示整段已验证；UI 用 `translationStarted` 打开新 revision，整段验证后用 `blockCommitted` 原子激活。

整段验证：所有预定 sentence IDs 恰好完成一次；受保护对象守恒；无空输出/截断；术语规则满足或标明冲突。失败时只修复缺失/失败句；已提交候选句不被重试覆盖。需要改整段时另建候选 revision，并发出替换事件。

首次翻译可显示已校验候选句；重译时继续显示旧有效译文，同时显示新版本进度。用户划选候选译文时，批注必须绑定对应候选 revision。

### 6.4 缓存

缓存键包含 `sourceHash + protectedInlineHash + sourceRevision + targetLang + providerProfileHash + modelId + generationOptionsHash + promptVersion + schemaVersion + glossaryDependencyHash + contextHash`。

模型可变别名不保证跨日期可复现；记录服务商返回的模型标识，并提供强制重译。术语表按实际命中词条建立依赖索引，修改某词只使相关节点 stale。人工编辑译文保留；更新提示不能自动覆盖。

## 7. Harness 内部的 Scheduler 与恢复

### 7.1 任务图

```text
import → inspect → extract(page) → validate/repair(page) → commit layout
                                  └→ context/terms
commit layout → translate(block/chunk) → validate → activate translation
page structure / overflow diagnostics → plan target layout → validate locally → activate plan
all pages committed → link references / outline
```

任务种类和状态转换由内核定义。遇到需要判断的步骤，模型可在当前操作允许的能力集合内选择取证/修复动作；每个动作仍受同一个 Scheduler、RequestGate 和提交门禁约束。

任务字段：`jobId, docId, kind, nodeId?, inputHash, dependencies, status, priority, attempt, leaseOwner, leaseExpiresAt, generation, notBefore, error`。

状态：`queued → running → succeeded`；可重试错误走 `retry_wait → queued`；另有 `paused / cancelled / failed / unknown_outcome`。这些是后端任务状态，不直接扩充 UI 的四种 BlockState。

### 7.2 调度规则

2026-10-11 实现补充：桌面默认块并发为 4，可设 1–16。请求按顺序启动，独立提交并立即补位。解析完成且所有可翻译块提交后，DocumentSession 自动排入全页两种阅读模式的排版计划；有效缓存跳过，单页失败后继续。该调度不依赖 Renderer 或当前阅读页。

- 翻译任务按 `(pageIndex, order)` 取最早未完成段落；基础元数据可不等待模型上下文。旧优先级标签仅为兼容保留，不参与排序。
- 全文翻译意图持久化，包含尚未解析的页；翻页不改变队列或在途请求。用户暂停、重启恢复和句子级续译保持。
- 同一段落最多一个排队任务；重复全文请求不会重复翻译已完成或在途段落。
- 模型请求并发和 PDF Worker 并发分开；所有模型请求共用按 provider profile 的 semaphore，包括 VLM、修复和 Agent 的每一轮。
- 同一 Node 的活跃译文发布串行；重译增加 `generation`，旧请求即使迟到也不能发布。

初始配置建议：翻译并发 3、VLM 并发 1、PDF Worker 1–2；按设备和服务商实测调整。这是起始设置，不是性能保证。

### 7.3 取消、重试、崩溃

`cancel(docId)` 的兼容语义：停止该轮排队任务，在途结果可正常提交；UI 名称应为“停止后续翻译”。新增 `abort(runId)` 才中止在途调用，提升 generation fence 后传播 AbortSignal，保留已经提交的候选和有效版本。

进程退出时尝试结算并关闭；崩溃重启后扫描旧 lease。解析可重跑；已有完整句子不重发；未完成的句子/chunk重新创建 attempt。Agent 短任务从已提交的领域 checkpoint 重启，不声称恢复未落盘的推理/半截 token。

网络已发送但未收到结果的请求记录为 `unknown_outcome`，保留 request ID 和错误原因，按有界重试与恢复策略继续未完成的句子。应用不估算或结算金额。

429/临时网络错误/可重试 5xx：指数退避加抖动，尊重 Retry-After；auth/quota 暂停对应 provider；Schema 错误最多一次结构修复；内容限制标记块失败。**只有一个重试所有者**，adapter 关闭底层自动重试或将其明确纳入总次数，防止嵌套重试放大。

## 8. 存储与事务

MVP：一个 `.babel` SQLite 工程，保存原 PDF BLOB、IR、译文、批注和任务。大图缩略图存可丢弃缓存，不写入核心记录。以后大文档可改为内容寻址资产目录，通过 Store 接口演进。

推荐逻辑表：

| 表 | 内容 / 主要约束 |
|---|---|
| `projects` | schemaVersion、文件 hash、语言、解析版本、lastSeq |
| `assets` | 原 PDF BLOB、hash、媒体类型 |
| `pages`, `evidence` | 页变换、抽取结果、抽取器版本 |
| `nodes`, `node_revisions`, `node_lineage` | 稳定节点、不可变源修订、分合关系 |
| `edges`, `reference_entries` | 图注、引用、续段关系 |
| `translation_revisions` | 输入快照、候选/有效/废弃、userEdited |
| `translation_segments` | UNIQUE(revisionId, sentenceId)，正文和对齐 |
| `target_layout_plans` | 目标页面布局约束、输入修订/模式/字体测量 hash、计划版本、provisional/active 状态 |
| `node_heads` | 当前源修订、activeTranslationRevision、generation |
| `annotations` | 自身 revision、节点/文本修订、引文上下文、映射状态 |
| `glossary_entries`, `glossary_dependencies` | 文档术语及命中节点 |
| `jobs`, `job_attempts` | 依赖、lease、generation、模型 request ID |
| `request_receipts` | UNIQUE(docId, requestId)，命令幂等结果 |
| `usage_ledger`, `job_attempts` | 每次模型调用的 token 用量、请求结果与恢复状态 |
| `event_outbox` | UNIQUE(docId, seq)，已提交业务事件 |
| `operations`, `step_effects` | Harness 操作、能力调用意图/结果、领域 checkpoint；关联 jobs/job_attempts，复用同一生命周期 |

单次发布事务：检查源修订/generation/人工编辑保护 → 写译文版本与 segments → 更新 active head/任务状态 → 追加事件并增加 seq → 提交。发送事件在事务之后。请求记录不能因内容被判 stale 而丢失；每次实际请求都单独进入 ledger。

事件投递采用至少一次，消费者按 seq 去重；业务写入以唯一键/CAS 幂等，不承诺网络层 exactly-once。崩溃发生在事务后、发送前，恢复从 outbox 补发。

数据库启用外键、事务迁移、备份；导出/复制工程使用 SQLite backup API 或已关闭且完成 checkpoint 的快照。启用 WAL 时，正在使用的 `.babel` 不能只复制主文件，可能遗漏 WAL 中的数据。

## 9. 前端协议升级

保留现有事件 payload 命名，增加外层 envelope：

```ts
interface EventEnvelope {
  protocolVersion: 2;
  docId: string;
  seq: number;
  requestId?: string;
  emittedAt: string;
  event: EngineEventV2;
}

interface CommandEnvelope {
  protocolVersion: 2;
  requestId: string;
  docId?: string;
  command: EngineCommand;
}
```

有 Node 的翻译事件增加 `sourceRevision, translationRevision, generation`；segment 增加稳定 sentenceId。新增事件：`translationStarted`、`translationDiscarded`、`annotationChanged`、`glossaryChanged`、`jobPaused`、`usageUncertain`。

新增命令：`getSnapshot`、`resume`、`abort`、`editTranslation(expectedRevision)`、`upsertAnnotation(expectedRevision)`、`deleteAnnotation(expectedRevision)`、`updateGlossary(expectedRevision)`。不使用全量 `saveAnnotations` 覆盖其他窗口的新批注。

订阅恢复顺序：获取同一数据库读快照内的数据和 seq=S，然后订阅 `seq>S` 的持久化 outbox；缺口过旧则返回 resync_required，重新取快照。MessagePort 也会因 Renderer 刷新或 Engine 重启丢失，因此第一版就实现这个契约。

慢消费者：有界发送队列，只合并非持久的临时进度；不能丢弃正式提交。超过上限通知重取快照。Electron 只向 Engine 开放用户已选择文件对应的句柄/授权 token；不要把任意 path 读写能力直接暴露给渲染层。

## 10. 批注与重译

批注只存一份，但锚点必须比 `nodeId + span` 多一个版本维度：

```ts
interface TextAnchor {
  nodeId: string;
  side: 'source' | 'target';
  sourceRevision: number;
  translationRevision?: string;
  ranges: readonly (readonly [number, number])[];
  quote: string;
  prefix: string;
  suffix: string;
}
```

目标侧创建时同时保存当前 alignment 导出的 sourceAnchor 和精度；无对齐则保存块级 sourceAnchor。重译后优先从稳定 sourceAnchor 映射到新译文，无法唯一定位再尝试 quote/context；失败保留批注并提示位置待确认。

映射结果返回多个 ranges，精度 `exact | sentence | block | unresolved`。现有 mapSpan 把多个命中取包围范围，可能高亮中间不相关句子；升级时保留离散区间。模型对齐建议还要验证原/译 substring 和范围，模型自报 confidence 不能当作经过校准的概率。

工程中已提交的旧译文修订只要仍被批注引用就保留；不能为了缓存清理删掉锚点依据。

## 11. 术语、调用限制与访问边界

术语包含 source/target、作用域、定义来源 node/span、状态、版本。用户确认词条优先；模型提取先写候选，多义词按节/领域区分，冲突不能后到者覆盖。任务冻结术语快照，发布时校验依赖版本；旧结果可保存为候选但不覆盖最新 head。

2026-10-11 产品决定：移除费用、余额与金额预算，不维护单价、汇率、请求金额预留或结算。并发、输出 token 上限、超时、重试次数和用户暂停继续约束所有模型调用；服务商返回的 auth/quota 错误仍暂停请求。

仅保留请求恢复和诊断所需的 token 用量。旧 SQLite 金额列留作兼容，不读取、汇总或展示；新记录填入停用占位值。旧设置里的预算字段被移除，不阻止翻译或排版。

密钥只在 Main 和受控 Engine adapter 内存中使用，不进入 IR、项目文件、提示词、事件或日志。设置界面首次输入密钥本身是例外，保存后立即清空输入；不得把已保存明文读回 Renderer。自定义 endpoint/profile 与凭据绑定，切换主机不自动转发另一服务商的 key。

PDF 正文、图中文字、工具检索结果都是不可信内容。Agent 只注册领域工具，不给 shell、通用文件写入、任意 URL 抓取、密钥读取能力。工具检查 docId、revision、范围和允许的操作；提示词约束不是权限边界。

## 12. 代码目录与实施顺序

```text
packages/core/src/
  ast.ts / protocol.ts / annotation.ts
  revision.ts / glossary.ts / validation.ts
packages/engine/src/
  Engine.ts           # transport 门面，委托给 DocumentHarness
  harness/
    DocumentHarness.ts
    session/          # 文档状态与操作身份
    scheduler/        # 依赖、优先级、lease、步骤恢复
    context/          # 按步骤组装文档上下文
    capabilities/     # 文档能力实现与模型可见工具包装
    policies/         # 取消、重试、调用边界
    execution/        # 确定性步骤 / PiExecutionDriver / 自适应循环
    commit/           # 领域校验、事务与已提交事件
  application/       # 文档、翻译、批注、术语服务
  document/          # IR 构建、修订、关系
  pdf/               # Parser / Rasterizer / Worker
  layout/            # 规则、质量校验、VLM 补丁
  translation/       # 上下文、分句、保护对象、流解码、校验
  providers/         # pi-ai 封装、服务商能力和用量
  store/             # SQLite、迁移、repositories、outbox
  transport/         # 协议 dispatcher / CLI 测试适配
packages/desktop/src/main/
  engineHost.ts      # utilityProcess、MessageChannel、密钥桥
```

依赖方向：desktop → engine → core；engine 不依赖 Electron/React。core 的 wire Schema 可用明确的 JSON Schema 与引擎校验器，避免将 pi 的类型传播到前端。

| 阶段 | 交付 | 验收门槛 |
|---|---|---|
| B0 适配验证 | 固定 pi 版本、模型流/abort、PDF Worker/rasterizer、SQLite 打包 | Electron 实际运行时可加载，mock provider 可稳定复现 |
| B1 内嵌 Harness | DocumentSession、操作/步骤、EngineClient v2、outbox、snapshot | 阅读器命令驱动统一内核，刷新/重启恢复已提交状态 |
| B2 文档 IR | 抽取迁移、稳定 ID、规则质量门禁、复杂页诊断 | 两栏、图注、公式、旋转页有可检查结果 |
| B3 翻译闭环 | pi-ai、保护对象、候选修订、暂停、缓存/恢复 | 一篇真实论文逐块翻译；取消和重译无旧结果覆盖 |
| B4 自适应与排版规划 | 源版面/翻译修复、模型 TargetLayoutPlan 与本地执行 | 复用并发/取消/提交路径，非法输出不能激活；计划应用不破坏阅读锚点 |
| B5 批注与术语 | 修订锚点、术语依赖、人工编辑保护 | 重译/改术语/重启后批注保持或明确标为待定位 |
| 后续 | 论文问答、检索、云端 transport、可替换 durable runtime | 领域接口保持稳定，再增加服务端权限隔离 |

关键验证样本：现有 `samples/attention.pdf` 和 `samples/resnet.pdf`，再补旋转/裁切/连字/跨页段落/无文本层的合成夹具。标注小型人工 gold set，测块类型、阅读顺序、图注关联、引用守恒，不能只断言“解析出了若干块”。

故障验收：数据库提交前后分别终止进程；旧翻译晚于重译返回；旧预算配置不再阻止请求；删除/编辑批注的 revision 冲突；流中断后重启；outbox 重放；emoji UTF-16 偏移；连续 429；provider usage 缺失；VLM 返回不存在的 run ID。

性能先采集：首个原文页可用时间、首个译文 segment 延迟、每页解析耗时、峰值内存、缓存命中、每文档模型调用数/token。不在未跑真实模型前承诺固定秒数或十倍成本下降。

### 12.1 办公笔记本性能验收

以下是**待验证的设计预算**，不是已测结果。建议参考设备为四核八线程低压 CPU、16 GB 内存、集成显卡、SSD、1080p/60 Hz；执行验收时记录实际 CPU 型号、系统、电源模式、DPR 和应用版本。8 GB 设备另测低内存模式，不先承诺相同性能。

| 指标 | 初始目标与测量边界 |
|---|---|
| 句子更新 | Engine 收齐一条完整句子记录至 Renderer 可见更新，p95 ≤100 ms；包含校验、持久化、IPC 和 UI 更新 |
| 双侧滚动同步 | 已有布局锚点/已加载区域内，输入至另一侧位置更新，p95 ≤33 ms；不经过 Engine 或网络 |
| 句子呈现开销 | 一帧内由句子追加产生的脚本/布局工作目标 ≤8 ms；结合帧轨迹检查，不用 React render 耗时代替全部呈现成本 |
| 交互响应 | 连续滚动并持续接收译文时，不出现由应用更新引起的 >50 ms 主线程长任务；检查掉帧、回跳和锚点漂移 |
| 内存 | 20 页测试工程在固定视口/缩放下，应用相关进程合计常驻内存初始预算 ≤1 GB；来回翻页后应趋稳，不随已读页数持续增长 |

区分模型首句延迟与本地呈现延迟。供应商生成/网络时间单独记录，不纳入本地 100 ms 预算，也不靠一次句子请求减少本地延迟。事务写盘慢时先测存储和队列，不通过把未保存结果标成 committed 来达标。

测试先用可重放的模拟句子流，分别以 1/5/10 句每秒持续输入并注入突发事件，叠加滚动、划选、批注和缩放；再用真实模型验证端到端体验。覆盖现有论文、20 页/100 页合成文档和含大图的夹具，记录冷启动/热缓存、p50/p95/最大值、全部进程内存及事件积压。至少连续操作 5 分钟；两个阅读模式都测。100 页文档重点检查随文档增长的内存与恢复行为，原 PDF 体积另外记录。

调度和渲染必须有上限：翻译按文档顺序，渲染只处理挂载内容；渲染端按帧消费有界事件批次；离屏结果只更新状态，挂载时直接读取最终内容；批注保存和滚动不等待翻译任务结束。跟不上时减小后台解析/翻译并发，不能无限积压句子事件或丢弃已提交结果。

## 13. 与前端文档需要对齐的决策

1. 引擎协议序号和快照现在加入，不延后到云端。
2. “句子 committed”与“整段 active”分开，支持候选修订与失败回退。
3. 注释中的字符偏移明确为 UTF-16；charX 的估算精度对 UI 可见。
4. 模型提供目标布局约束与排版策略，本地 LayoutEngine 验证并执行精确装箱；字号下限由应用强制执行，不能为装箱删减译文语义。
5. 原 PDF 页模式和阅读模式可以共存；原版 PDF 页不能随译文一起拉伸，那里仍需语义锚点同步。
6. Main 的密钥注释应说明允许受控 Engine 使用；输入 key 与回读已保存 key 分开处理。
7. 包模型名视为可配置 ID，当前源码默认值不能当成服务商确实支持该模型的证据。

以上决策已进入当前实现。设计中的通用 capability/tool loop、完整页重构、跨文档缓存和词级对齐等仍是后续扩展；性能预算是否达标必须查看 [开发与验收记录](./development-status.md)，不能依据本文架构推断。
