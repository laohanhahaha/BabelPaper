# BabelPaper：性能、论文质量与 Windows 分发验收

后续实现与重新打包见 [多块并发、原生协议与全文自动排版](parallel-protocol-layout-2026-10-11.md)。本文件保留此前验收数据与当时安装包的哈希；当前安装包校验和以 `release/BabelPaper-0.1.0-manifest.json` 为准。

2026-10-11。本轮开始推进办公设备性能、模型延迟与论文质量、安装升级三个事项。以下区分已验证的行为与尚未通过的验收；所有测试使用隔离工程目录，未发布安装包或上传论文。

## 实现变化

- 同步滚动缓存页面语义锚点；原文批注层仅订阅需要映射的译文节点，减少后台句子触发的重绘。
- 原页按接近视口的位置绘制，缩小预加载范围；等待占位使用透明度动画并支持减少动态效果。
- PDF 文字方向在应用页面旋转后判断，修复原生横排文本被当作旋转标签丢弃的问题。字符边界使用 UTF-16，与 JS 选区范围一致。
- 译前将字面数字、百分比和科学计数法保护为 `⟦N…⟧`，提交前检查一次且仅一次，由本地恢复原值。沿用句子 JSON → Segment/Inline，无全文 Markdown 副本。
- Windows NSIS 安装包、应用图标和版本信息已配置；设置中支持手动检查、下载、重启安装。退出时不自动安装，无更新地址时不联网检查。
- 修复旧解析器的未完成工程被删除重建的问题。解析器 v1 的状态格式兼容 v2，保留既有节点、译文、批注、暂停并继续未解析页；未知的不兼容版本保留文件并拒绝打开。

已完成的旧工程继续使用已缓存的页面；解析修复不会自动替换其节点或修改旧批注。数字保护用于新翻译计划，旧译文不自动重译。解析器版本变化不改变 PDF 哈希确定的工程身份，也不额外复制旧工程。

## 性能结果与测量边界

本机 i9-13900HX、32 逻辑 CPU、15.81 GiB RAM，Windows 内核 10.0.26200，DPR 1.5，高刷新率；无法代表低压 CPU、8 GiB、60 Hz 办公笔记本。

100 页、30 秒、正常窗口，两种模式各覆盖 1/5/10 句每秒，叠加滚动、翻页、缩放与批注：

| 指标 | 本机原速 | Renderer CPU 限速 4 倍 |
|---|---:|---:|
| 持续 Renderer 句子呈现 p95 | 10.5 ms，160 样本 | 57.1 ms，158 样本 |
| 跟随侧滚动事件 p95 | 8.1 ms，80 样本 | 32.8 ms，79 样本 |
| 冷启动 Engine 完整句子 → DOM 呈现 p95 | 112 ms，150 样本 | 434 ms，150 样本 |
| 持续阶段 >50 ms 主线程长任务 | 0 | 9，最大 111 ms |
| 工作集求和峰值 | 约 850 MiB | 约 802 MiB |
| 句子呈现超时 | 0 | 0 |

证据：`scratch/benchmark-100-1791666520307/`、`scratch/benchmark-100-1791666609005/`，含 `hardware.json`、`metrics.json`、`acceptance.json`、截图和日志。共享内存可能在进程工作集求和中重复计入。

冷启动窗口现在从第一条可见引擎句子的 ready 时间起算两秒，以免慢设备在挂载两秒后才收到第一句而得到“零冷启动样本”。此前 148 ms 等历史报告采用挂载时间起算，不能据此直接计算本轮改善比例。呈现采用两次动画帧与可见 DOM 核对，是绘制代理，尚未证明 compositor 呈现时间或单帧 8 ms 脚本/布局预算。离线引擎使用极快的 4000 字符/秒流，另有 1/5/10 句/秒的 Renderer 阶段；网络等待另行记录。

CPU 限速只作用于 Renderer，不模拟低内存、GPU、数据库或真实低压 CPU。限速结果暴露了首次导入和快速提交的压力，冷启动目标与慢设备长任务预算尚未达标。原速持续阅读未出现长任务，不能据此宣布办公设备通过。

异步全局文本测量实验增加了重复装箱，已撤回。60 Hz 离屏 GPU 位图测试增加图像拷贝和工作集（约 1.6 GiB），也不能代替原生窗口；仅保留显式诊断入口，不作为默认基准或验收数据。GPU 位图的额外拷贝机制见 [Electron 离屏渲染文档](https://www.electronjs.org/docs/latest/tutorial/offscreen-rendering)。

复现：

```powershell
pnpm build
pnpm benchmark -- 30000 100 --acceptance
$env:BABEL_CPU_THROTTLE = '4'
pnpm benchmark -- 30000 100 --acceptance
Remove-Item Env:BABEL_CPU_THROTTLE
```

`--acceptance` 在冷启动 p95 ≥100 ms、持续呈现 p95 ≥100 ms、同步 p95 ≥50 ms 或持续长任务存在时返回失败。不带此参数时，退出码只表示测试完整运行；具体目标结果写入 `acceptance.json`。空阶段、零冷启动/同步样本或呈现超时均报错，不得作为通过。正常窗口需要保持可见，测试时避免叠加其他应用窗口；`BABEL_BENCHMARK_OFFSCREEN=1` 为另一个诊断工作负载。

## 模型延迟与质量

机械检查覆盖 ResNet 12 页 / 245 块与 Attention 15 页 / 201 块：检查框范围、唯一节点、UTF-16 边界、图注关联及论文结构。本轮均通过。复用已有 ResNet 156 块真实译文，引用标记检查通过；三个数字标记需复核，其中 `3.57%` 属于实际遗漏，另两个属于 billion → 亿的等值换算，不能一概称为错误。

新增数字保护后，经真实 Step 5、完整 Harness 与 SQLite 链路回归，三个问题段落均完成提交，字面数字全部保留，实际调用三次。证据：`scratch/numeric-regression-1791665987488/report.json`。跨页句子的中文仍有“在上具有”等不通顺之处，billion 保留字面数值后也有“3.6十亿”的表达；本轮修复的是数字遗漏，尚未解决跨页语法与单位自然表达。

长段落完整请求与前两句请求的小规模配对研究，在当前数字保护下六次均通过句子校验：

| 段落 | 完整请求首句 | 前两句请求首句 |
|---|---:|---:|
| 1 | 24.468 s | 8.380 s |
| 2 | 8.385 s | 17.495 s |
| 3 | 5.185 s | 6.275 s |

证据：`scratch/latency-study-1791665634243/report.json`。首句是第一条通过校验的完整句子，不等于第一个原始字符。两句请求仅一个配对变快，不能据三个配对声称整体 p95 改善；默认仍使用有界段落请求，避免额外调用。先前六次探索加本轮六次配对与三次回归，共新增 15 次真实请求，未重新跑完整 156 块。

人工评审包：`scratch/quality-1791666727440/human-review.md`。忠实度、术语与可读性分数留空，严重数字/引用/公式遗漏阻止验收。`report.json` 明确记录 `mechanicalPassed` 与 `translationQualityAccepted: false`，自动检查不代表人工质量通过。需要结合原 PDF 复核跨页段落、复杂图表裁剪和图注，扩充 gold set。

```powershell
pnpm quality
pnpm quality -- --evidence scratch/paper-experience-1791655418624/report.json
```

需本地 `samples/resnet.pdf`、`samples/attention.pdf`；样本 PDF 未纳入 Git。没有真实译文报告时只做结构检查，人工包注明缺少译文。延迟与数字回归工具直接解析本地样本，不依赖某个历史 scratch 目录。付费工具 `scripts/model-smoke.mjs --latency` / `--numeric-regression` 只从 stdin 接收配置与 API Key；不要将密钥写入命令行、脚本或报告。

## 安装与更新

108 项回归通过（core 8、engine 66、desktop 34），1 项人工调试解析测试跳过；类型检查与生产构建通过。新增回归先复现了数字遗漏、旋转文本丢失，以及旧工程在解析版本升级时丢失批注的失败，再验证修复。

完整离线桌面体验测试通过：等待反馈、暂停后滚动/模式切换、设置保存、继续全文、重译保留旧版本、引用卡片关闭。证据：`scratch/experience-smoke-1791666930025/report.json`；6 秒首响应、160 字符/秒的假模型，不是 API 延迟或翻译质量验收。

```powershell
pnpm package:win
pnpm package:smoke
pnpm installer:smoke
pnpm update:smoke
pnpm release:manifest
```

产物为 `release/BabelPaper-0.1.0-x64-setup.exe`、对应 blockmap 和 SHA-256/SHA-512 清单。当前是本地未签名验收包。应用通过 `--data-dir=<绝对目录>` 使用隔离测试 profile；API Key 仍使用 Windows safeStorage，不承诺可在其他电脑直接解密。

安装验收仅在没有既有 BabelPaper 安装登记的测试账户运行：当前用户静默安装、真实 PDF/画布/引擎/SQLite 验证、重启恢复、同版本覆盖安装保留原批注及暂停、卸载后保留测试工程。发现已有安装会停止，避免覆盖用户安装。覆盖测试不代表已验证不同正式版本之间的升级。

更新传输验收采用真正的 `electron-updater` NSIS 驱动和本机回环 HTTP 服务，检查不自动下载、显式下载后的 SHA-512 与最终安装包一致、错误校验和不能进入可安装状态。此测试不调用安装、不发布文件，也未验证线上 HTTPS、差分升级或证书签名链。UI 更新状态、操作分离及失败恢复另有单元回归。

本轮最终安装、同版本覆盖和卸载均通过，证据：`scratch/installer-smoke-1791667057605/report.json`；两次真实程序验证见 `scratch/package-smoke-1791667070532/`、`scratch/package-smoke-1791667102137/`。原页画布检查实际像素而非仅检查 canvas 存在，最终截图已核对原文、复用图形与批注位置。卸载结束后测试安装登记已移除，隔离工程仍在。

真正更新 SDK 的下载与坏校验和拒绝均通过：`scratch/update-smoke-1791667056037/report.json`。最终安装包为 144,297,279 字节（约 138 MiB），SHA-256 `a773b7ad1581b9a466291c47c76ac3a014b272c60d4f2bb9b94ffdf849174c6b`。完整清单见 `release/BabelPaper-0.1.0-manifest.json`；PE 证书表为空，当前包未签名。

公开分发前仍需提供代码签名证书和实际 HTTPS 更新目录：签名时调整 `electron-builder.cjs` 的 `signExecutable` 并配置签名凭据；构建时设置 `BABEL_UPDATE_URL`，上传安装包、blockmap、`latest.yml` 到同一目录。构建命令固定 `--publish never`，不会上传。没有设置目录的本地包不含更新 feed，更新 UI 显示未配置。

## 尚未完成的验收

冷启动 <100 ms 与慢设备长任务优化、实际办公笔记本 60 Hz / 8 GiB 验收、复杂论文人工质量评分、线上签名与更新分发仍未通过。模型侧延迟有明显波动；局部请求策略不足以证明解决。以上事项保留明确失败或待验收状态，不视为本轮已完成。
