# BabelPaper 内嵌文档 Harness 设计（吸收 pi 的执行机制）

设计日期：2026-10-10。本文区分本地源码事实、在线上游事实和本项目设计建议。

2026-10-11 实现更新：多块翻译默认并发 4；三类原生协议及 OpenAI Chat Completions 已有真实 HTTP 回归；全文提交后由 DocumentSession 自动规划全页两种阅读布局，复用共享闸门、校验、缓存和恢复。见 [并发、协议与全文排版](parallel-protocol-layout-2026-10-11.md)。

2026-10-11 实现更新：[按需截图的文档质量检查](visual-review-implementation-2026-10-11.md)。DocumentSession 内已有独立、有界的复核工具循环，沿用 pi-ai 的完整消息、图片和原生工具调用；模型请求页面上下文、相邻页或局部截图，提出译文/布局候选，再看截图后提交。国内优先支持 DeepSeek 与 StepFun；GLM、Kimi 和修改清单导出暂缓。内部复核已实现，第二阶段通用聊天 Agent 仍为提案。

2026-10-11 定位修订：[以聊天驱动工作的文献 Agent](phase-2-literature-agent-design.md)。软件本身成为 Agent，会话是主要入口；翻译、排版、批注与研究作为内嵌工具执行。当前 DocumentHarness 是领域基础，逐步形成统一 AgentHarness 的会话、任务和工具循环；该提案尚未实现。

实现说明（2026-10-10）：软件已内嵌自有 `DocumentHarness` / `DocumentSession`，固定使用 `@earendil-works/pi-ai@1.1.0` 的模型流能力。解析、翻译、源布局元数据修复、目标排版、批注与术语命令共用文档状态、并发闸门、取消、SQLite 提交与事件协议。执行流程目前是有界的文档步骤，没有直接接入参考仓库尚未完成的 durable AgentHarness，也没有启动独立 Agent。后文通用工具循环和能力注册部分是扩展设计，实际交付见 [开发与验收记录](./development-status.md)。

## 0. 第一阶段定位与第二阶段演进

**第一阶段的 Harness 是软件内部的文档执行内核。** 用户打开 PDF、请求翻译、修改术语、重新翻译、暂停和恢复，全部驱动同一个文档运行时。它管理文档状态、操作生命周期、上下文、能力调用、提交和事件。第二阶段以聊天驱动 AI 工作，Agent 通过工具调用这些能力；文档内核继续负责真实执行和提交。

这里吸收 pi 的 session、loop、tools、context、hooks、events、checkpoint 等设计，并将其转成软件中的具体机制。可以复用 pi-ai 和 agentLoop 的实现，Agent 运行在应用内。聊天成为主要任务入口，滚动、选区和暂停等手动交互仍即时执行；第二阶段的会话架构与工具契约以新提案为准。

```mermaid
flowchart TD
  UI[阅读器操作：打开 / 翻译 / 改术语 / 批注] --> Commands[应用命令]
  subgraph Runtime[DocumentHarness · 内嵌 Engine]
    Commands --> Session[DocumentSession · 状态与操作]
    Session --> Loop[执行循环 · 调度与检查点]
    Loop --> Context[按步骤组装上下文]
    Context --> Capabilities[文档能力：解析 / 看图 / 翻译 / 校验]
    Capabilities --> Commit[校验与事务提交]
    Commit --> Session
    Commit --> Events[已提交事件]
    Policy[策略：并发 / 重试 / 取消 / 权限] -.-> Loop
    Policy -.-> Capabilities
  end
  Capabilities --> Pi[pi 模型流 / 可选工具循环]
  Commit --> Store[(统一 ProjectStore)]
  Events --> UI
```

“统一”指使用相同的操作身份、版本规则、提交边界与事件协议，不代表每个动作都调用模型。保存批注可直接事务提交；段落翻译执行一次模型步骤；复杂版面允许在当前操作中做有限的取证—判断—校验循环。

性能边界：办公笔记本上的句级呈现与双侧同步优先。Harness 在 Engine 中产出已校验的 Segment/Inline；模型流解析、工具循环和数据库写入不进入 Renderer 的交互路径。双侧滚动使用 Renderer 本地索引，翻页不调整翻译队列，翻译按文档顺序继续。Markdown 实时编辑暂缓，不设全文 Markdown 副本或 Markdown 渲染步骤；提示模板和离线导出可独立使用它。

## 1. 本地参考已经找到

参考仓库：`D:/pi-reference`。

- HEAD：`936aff00918de1187f085f123c2812d8f2d67745`，提交日期 2026-08-09。
- 本地 `packages/agent/package.json`：`@earendil-works/pi-agent-core` 0.84.1，依赖 `@earendil-works/pi-ai`。
- 运行要求声明 Node >=22.19.0；最终须验证 Electron utilityProcess 的实际 Node 运行时和依赖打包。
- 适合阅读：`packages/agent/README.md`、`packages/ai/README.md`、`packages/agent/docs/harness-v2.md`、`harness-v2-state-machine.md`、`harness-v2-test-matrix.md`。

关键源码核对：

| 能力 | 本地事实 | 接入判断 |
|---|---|---|
| `Agent` / `agentLoop` | 存在实现，含工具、事件、abort、上下文转换和 hooks | 可作为第一版运行核心，仍需项目适配测试 |
| `createModels()`、provider factories | pi-ai README / 源码提供模型注册和流式 API | 用实例化 provider 集合，避免照抄旧全局 registry 示例 |
| `AgentHarness` | `agent-harness.ts` 中 prompt/resume/abort 等调用 unavailable | 该快照的 durable harness 不能直接用于生产 |
| Harness v2 设计文档 | 描述 lanes、durability、hooks、恢复 | 借鉴设计思想，不能据此声称代码已经实现 |
| SQLite session backend | 单独包，有存储接口与相关实现 | session 存储不是文档 IR 数据库，不直接等同 `.babel` |

尤其注意：`packages/agent/src/harness/agent-harness.ts` 的 `prompt()` 返回 `this.unavailable("prompt")`，`create()` 遇已有记录也拒绝恢复。`harness-v2-test-matrix.md` 明确说明多项运行行为在 scaffold 阶段未覆盖。

## 2. 上游已变化，版本边界需要明确

2026-10-10 在线核对：旧 `badlogic/pi-mono` 地址重定向至 `earendil-works/pi`；上游 main 的 `pi-agent-core` manifest 显示 1.1.0，另有 `pi-durable`，其 README 明确标注 Experimental，API 可能无预告变化。

来源：[上游仓库](https://github.com/earendil-works/pi)、[agent manifest](https://github.com/earendil-works/pi/blob/main/packages/agent/package.json)、[pi-durable README](https://github.com/earendil-works/pi/blob/main/packages/durable/README.md)。这里是 main 源码状态，不等同于已核实的 npm 最新稳定发行版。

因此不要把旧教程的 `@mariozechner/*`、本地 0.84.1 的 AgentHarness v2、当前上游的 durable API 拼在一起。

**默认选择：自行实现面向文档的 DocumentHarness，将 pi-ai 和需要时的 agentLoop/Agent 作为内核内部的执行原语。** 经 B0 验证后固定可安装版本/构建来源，用 PiExecutionDriver 隔离库 API 差异。它只执行模型步骤，不再是一个独立拥有任务生命周期的 Agent 子系统。本文不安装依赖、不移动参考仓库，也不把 `D:/pi-reference` 绝对路径写成产品运行时依赖。

`pi-durable` 是后续评估选项：若能承担升级成本，可比较其存储恢复与工具重放能力；无论如何，Document IR 的修订、批注和引用守恒仍由 BabelPaper 负责。不能因它也有“Document”概念，就把 PDF 领域模型与通用会话状态混为一层。

## 3. 把 pi 的机制映射到软件对象

| pi 的设计概念 | BabelPaper 中的含义 |
|---|---|
| Session | DocumentSession：一份工程的 IR、译文、术语、批注、操作记录及阅读需求；聊天历史只是未来可选的一部分 |
| Run / Operation | 一次用户意图，例如翻译选中段落、重译全文、修复某页；多个操作可属于同一文档 |
| Turn / Step | 一次可记录的步骤：解析、准备上下文、调用模型、校验、提交；不要求每一步都有 LLM |
| Tools | 文档能力注册表；程序和模型共用能力实现，模型只获得当前步骤允许的子集 |
| Context | 从 DocumentSession 按版本选出的当前块、章节、邻段、术语和错误证据 |
| Hooks / Policies | 每次能力调用前后执行的应用策略，控制并发、权限、重试和结果验证 |
| Events | 文档变更与进度事件，驱动现有阅读器、批注和状态栏 |
| Checkpoint | 已提交的操作/步骤状态及领域结果，应用重启后从这里继续 |

这些是借鉴后的领域映射，不声称 pi 原生 Session 就能存放/执行整套 Document IR。

DocumentHarness 内部由五个协作模块组成：SessionRepository、OperationScheduler、ContextBuilder、CapabilityRegistry、CommitService。Scheduler 是 Harness 的组成部分，所有模型调用共用 RequestGate；没有两套调度、重试或请求记录系统。

DocumentSession 是逻辑聚合，不意味着把整篇文档加载成一个可变大对象或全部塞进聊天消息。读取可分页，操作冻结所需修订；每个项目唯一写入者串行处理提交，独立块的耗时步骤仍可并发。

视口、缩放等高频 UI 状态只影响本地阅读与渲染；源文档、译文、术语、批注和已接受操作是持久状态。高亮悬停不落操作日志，也不触发模型。

## 4. 三种执行路径

| 路径 | 使用方式 | 适用任务 |
|---|---|---|
| 确定性步骤 | 内核直接调用能力 | 导入、PDF 抽取、校验、批注 CRUD、事件恢复 |
| 模型步骤 | 通过 pi-ai 完成一次请求 | 段落翻译、术语候选提取、普通结构分类 |
| 自适应步骤 | 内部复用工具循环，根据证据选择下一项允许的能力 | 复杂页判断、译文排版规划、跨区域取证、翻译问题定位、后续论文问答 |

三种路径使用相同 operationId、步骤记录、取消信号、调用限制与提交接口。下面的 LayoutRepair、TargetLayoutPlanning、TranslationRepair 和 ReaderQA 是操作配方；它们不拥有独立身份、会话、长期记忆或后台服务。

### LayoutRepair

输入：不可变 page revision、run IDs、候选框、质量错误。

工具：`get_page_evidence`、`render_region`、`get_neighbor_blocks`、`propose_layout_patch`。

终止：生成一个通过校验的补丁，或达到轮数/时限上限。模型的输出成为当前步骤的候选结果，由同一个 Harness 的 CommitService 执行 CAS 提交。

### TargetLayoutPlanning

输入：阅读模式、源块结构、目标文本修订、字体/字号边界、本地布局测量与溢出诊断。模型参与块分组、图注关联、间距和溢出策略判断，输出结构化 TargetLayoutPlan。

能力：`get_layout_constraints`、`get_layout_diagnostics`、必要时 `render_region`、`propose_target_layout_plan`。前两项读取应用允许的布局选项与已经完成的测量；proposal 交给 Harness 校验，Renderer 的 LayoutEngine 执行实际排版。

规划与句子生成共享文档 session、修订、并发及取消策略。Renderer 不在工具调用中同步等待精确测量；测量诊断通过应用事件提交，后续规划步骤读取已保存快照。模型无法覆写原文坐标或绕过字号下限。

初次页面准备和局部溢出可触发后台规划；已有规则计划先提供可读界面。计划完成后在安全提交边界应用并保持阅读锚点。句子追加和滚动无需调用规划能力。

### TranslationRepair

输入：原文、候选译文、具体错误列表、受保护 tokens、命中术语。

工具：`get_block_context`、`get_glossary`、`propose_translation`。

多数修复一次模型调用足够；需要补充文档上下文时，当前操作进入自适应步骤，调用已注册的上下文能力。修复仍不通过则保留旧译文或标记失败。

### ReaderQA（后续）

工具：`search_document`、`get_blocks`、`get_reference`、`render_region`。

答案证据使用 `(nodeId, sourceRevision, span)`，点击跳回原文。先用 SQLite 文本索引与结构检索，质量不足再考虑 embedding；无需第一天引入向量数据库。

## 5. 领域工具契约

以下是项目接口示意，不是 pi 内建工具：

```ts
interface StepContext {
  operationId: string;
  stepId: string;
  docId: string;
  generation: number;
  sourceRevision: number;
  glossaryRevision: number;
  allowedNodeIds: ReadonlySet<string>;
  deadlineAt: number;
}

interface DocumentHarness {
  dispatch(command: DocumentCommand): Promise<CommandReceipt>;
  snapshot(docId: string): Promise<DocumentSnapshot>;
  watch(docId: string, afterSeq: number): AsyncIterable<DocumentEvent>;
  abort(operationId: string): Promise<void>;
  resume(docId: string): Promise<void>;
}

interface PiExecutionDriver {
  execute(step: ModelStep, context: StepContext,
          signal: AbortSignal): AsyncIterable<ModelStepEvent>;
}
```

以上是接口草图，名称将在实现时与 core 协议统一。DocumentEngine 是传输门面，其 dispatch/snapshot/subscribe 委托给 Harness，不另建第二套生命周期。后端 jobs 对应 operation 下的调度步骤，job_attempts 对应步骤尝试。

工具参数中即使包含 docId，也必须与宿主绑定的 StepContext 比较。更优做法是将 docId、权限和版本通过闭包注入，模型只填写 nodeId/查询范围。

| 工具 | 输入 | 输出与限制 |
|---|---|---|
| `get_page_evidence` | pageIndex、可选 regionId | 有上限的 run 列表、几何和质量标记 |
| `render_region` | pageIndex、bbox、detail | 带坐标变换的 ImageContent；像素/次数上限 |
| `get_neighbor_blocks` | nodeId、before/after | 原文邻块；限制块数与总字符数 |
| `get_glossary` | sourceTerms | 当前任务冻结版本的词条与定义证据 |
| `propose_layout_patch` | 已存在的 run IDs、分组、类别、顺序 | 校验后的 proposalId 或具体错误 |
| `get_layout_constraints` | 当前模式、pageIndex | 应用允许的结构、字体、字号、间距与溢出策略 |
| `get_layout_diagnostics` | pageIndex、layoutInputHash | 已保存的本地测量快照及溢出/碰撞信息，不同步调用 Renderer |
| `propose_target_layout_plan` | nodeId 关联的分组与布局约束 | 经结构校验的候选计划；本地执行验证后才能激活 |
| `propose_translation` | 预定 sentence IDs、译文、token IDs | 候选 proposalId；无直接发布权 |
| `search_document` | query、limit | 同文档、有版本来源的证据片段 |

读取工具可重放；proposal 用 `(operationId, stepId, canonicalArgsHash)` 去重，不能只信模型可变的 toolCallId。实际发布只由 CommitService 完成；恢复操作时可重做取证，已有 proposal 不会重复提交。

能力实现独立于模型工具 Schema：例如 `getBlockContext()` 可由固定翻译流程直接调用，也可通过 schema wrapper 暴露给自适应步骤。发布、批注持久化等能力由应用命令调用，不因注册了能力就自动对模型开放。

不注册 coding-agent 的 bash/read/write/edit，也不自动发现用户主目录或 PDF 同目录中的扩展/skills。领域 prompt 模板随应用发布、带版本号，论文内容只是数据。

## 6. pi 接口映射

下面对应本地 Agent 的已核对接口；正式实现需对锁定版本编译验证。

| pi 能力 | BabelPaper 用法 |
|---|---|
| `streamFn` | 包装为统一 RequestGate：并发、超时、attempt ledger |
| `transformContext` | 限制历史，组装任务上下文，不改写已冻结的源修订 |
| `convertToLlm` | 只输出模型需要的消息；内部 UI/领域事件不直接透传 |
| `beforeToolCall` | 校验工具 allowlist、节点范围、次数、取消状态和版本 |
| `afterToolCall` | 有界输出、记录 proposal/诊断；不能用它绕过事务发布 |
| `shouldStopAfterTurn` | 检查目标达成、总轮数、deadline；请求时限与输出上限也单独执行 |
| `subscribe` | 收集过程事件，投影为自己的诊断/进度，不泄漏原始凭据/payload |
| `abort` / `waitForIdle` | 如果 driver 使用 Agent 实现循环，将 Harness 的取消信号映射为循环中止与收尾 |

本地 README 说明事件订阅可被等待。订阅者只做轻量记录，不同步等待 UI ack，否则会拖慢甚至阻塞 Agent。模型输出错误/aborted 可能通过 stopReason 表达；不能只依赖捕获异常。

当内部循环使用 `Agent` 时，`toolExecution` 第一版显式设为 sequential，简化同一步骤内的版本与 proposal 处理。文档块之间的并发由 Harness 的 Scheduler 控制，避免内外并发相乘。临时库对象只是实现细节，不形成单独的产品 Agent。

当前方案不使用 Agent 的 steer/followUp 队列承载文档任务队列。视口变化不影响翻译 Scheduler；术语修改建立新 revision；用户问答中的 steer 才影响会话意图。

## 7. 上下文与记忆

长期状态在数据库中，不依赖 LLM 对话是否记得：

```text
DocumentMemory
  metadata / section outline
  glossary entries + definition evidence
  abbreviations + scopes
  reference entries / visual relationships
  optional summaries + source revision dependencies

StepContext
  current block or page evidence
  selected neighbors / relevant terms
  validation errors / remaining attempts
```

文档摘要是带来源、版本和不确定性的模型产物，不能覆盖原文证据。翻译 cacheKey 纳入实际上下文 hash；裁剪策略版本也记录，避免同一 key 下上下文悄悄变化。

短翻译任务无须 conversation compaction。后续 QA 长会话可压缩历史，但必须保留问题、未解决事项和 node 引用，读取正文时仍从当前文档取证。

## 8. 生命周期、提交与故障

以用户打开论文后点击“翻译当前页”为例：

1. `openDocument` 创建或恢复 DocumentSession，提交原文件身份和解析操作。
2. Harness 调用解析能力，按页提交 IR；阅读器根据事件显示页面。
3. `requestTranslation` 接受操作并冻结源修订；未完成块按页码和段落顺序成为该操作的执行步骤。
4. ContextBuilder 读取文档术语、节标题与邻段；RequestGate 获取并发槽位并记录 attempt。
5. PiExecutionDriver 返回完整 segment，内核校验、持久化、发送事件，右栏逐步显示。
6. 引用校验失败时，操作进入修复步骤；需要更多证据就调用能力注册表，成功后回到原提交路径。
7. 用户修改术语，Harness 提交新术语修订、标记依赖块 stale，并在已经授权的翻译范围内调度更新；旧请求不能覆盖新版本。
8. 用户暂停或关闭应用，Harness 保存状态；重新打开从领域 checkpoint 恢复待处理工作。

用户面对的始终是文档界面和操作进度。内部若产生 `agent_end`，它只代表一次工具循环结束，操作是否完成仍由内核的领域验收和事务提交决定。

提交与取消有竞争时，以数据库事务串行顺序为准：提交先发生，则结果保留；取消 fence 先发生，则迟到内容拒绝发布。任何情况都记录已发生模型调用的用量。

MVP 保证的是**已提交领域结果恢复 + 幂等发布**，不承诺精确恢复 Agent 的每一步思考或供应商 token 流。崩溃后无已提交结果的短任务可以重新运行；请求结果不确定时遵循后端的 unknown_outcome 策略。

## 9. 有界运行策略

以下是初始建议，须用样本调整：

| 限制 | LayoutRepair | TranslationRepair |
|---|---:|---:|
| 模型调用轮数上限 | 4 | 2 |
| 工具调用总数上限 | 12 | 6 |
| 区域图请求上限 | 3 | 0，需要图像则由宿主显式调度允许图像的步骤 |
| 同一校验错误的自动修复 | 1 | 1 |
| 默认运行 deadline | 90 秒 | 60 秒 |

这些限制由宿主执行，不靠 system prompt 请求模型自觉遵守。RequestGate 在开始下一次请求前检查；工具入口在执行前检查；deadline 通过 AbortSignal 传播；发布事务再检查 fence。`shouldStopAfterTurn` 在一轮结束后执行，单独使用它不能阻止该轮超额请求。

模型失败默认不自动换 provider：换 provider 会改变费用、数据发送对象和缓存语义。只有用户已配置允许的 fallback policy 才切换，并记录新 attempt 的服务商与 token 用量。

## 10. 先实现的最小纵向切片

1. 先实现 DocumentHarness 的 session、dispatch、step、commit、watch；用假模型打通“点击翻译 → 校验 → SQLite → 右栏更新”。
2. PiExecutionDriver 替换假模型，运行一次真实段落翻译；复用已有取消、并发和提交路径。
3. 在同一个执行循环中加入自适应步骤，实现 `get_page_evidence` + `propose_layout_patch` 两项能力。
4. 构造错误引用、无效 run ID、取消、服务商额度错误、迟到响应和崩溃恢复测试。
5. 再增加 `render_region`，对一张复杂论文页运行 VLM 修复。

验收重点是阅读器动作是否完整地驱动内核、结果是否可靠回到文档、重启是否恢复同一操作。单独运行一个能回答问题的 Agent 不构成这条路径的验收。

## 11. 后续切换 pi-durable 的条件

进入正式迁移前，固定候选版本，在独立 adapter 实验中验证：

- Electron 打包和受支持的 Node/SQLite 运行时。
- 进程在模型响应、工具调用、领域发布前后终止时的行为。
- runtime 存储与 `.babel` 领域事务之间的幂等边界。
- 工具重放、abort、token 记录与未知供应商结果。
- API 变动后的项目升级/数据迁移与回滚成本。

若通过，可替换 DocumentHarness 内部负责通用步骤恢复的实现；对外仍是同一个文档内核。迁移必须明确唯一的操作、重试和请求记录所有者，原调度器要委托或退出对应职责，不能再叠加一套独立运行时。IR、翻译修订、调用限制和前端协议继续由 BabelPaper 定义。

## 12. 本次核对范围

已阅读本地 Agent/pi-ai 文档及关键实现、Harness scaffold 与测试矩阵，并检查线上上游接口方向。没有安装 pi 包、调用付费模型或运行 Electron 集成测试。后端和 harness 仍处于设计阶段；B0 的版本与运行时验证不能省略。
