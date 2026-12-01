# DeepSeek Flash 接入与低推理实测

2026-10-16。按用户要求将本机翻译和排版模型切换到 `deepseek-flash`，固定 low。新安装默认选择也同步更新；已有用户保存的其他服务商配置不会被代码迁移覆盖。本机 API Key 通过 Electron safeStorage 加密保存，未写入项目或测试报告。

## 官方能力及实现

真实账户的 `GET https://api.deepseek.com/models` 返回 200：`deepseek-flash` 对应 DeepSeek-V4.1-Flash，`context_window: 1048576`，`max_output_tokens: 393216`，输入模态为 text/image，支持 low/high/max，服务端默认 high。因此请求明确发送 `thinking: {type: "enabled"}` 和 `reasoning_effort: "low"`。

- [官方模型说明](https://api-docs.deepseek.com/quick_start/pricing/)
- [思考模式与工具交互](https://api-docs.deepseek.com/guides/thinking_mode/)
- [Chat Completions 参数及图像输入](https://api-docs.deepseek.com/api/create-chat-completion/)

修复此前适配器对 Flash 沿用的 128K / 8192 限制。驱动支持 1048576 上下文、393216 输出，仍取应用设置和模型上限的较小值；输入、图片估算和输出预留共用上下文，超出时明确报错，不截断会话。截图明确使用 `detail: high`。带工具请求保留历史 assistant 的 `reasoning_content`，包括截图工具结果后的续轮。

应用可设置的输出上限扩展到 393216，通用默认仍为 64000；本机保存配置按此前最大预算要求使用 393216，翻译/排版均为固定 low。上下文默认和本机设置为 1048576；Step 5 驱动仍限制在其自身 1024000 / 64000。并发、期限和原先停止的语料批次未修改。

## 本地及真实协议验证

207 项项目测试通过（core 12、engine 156、desktop 39），1 项跳过；类型检查和生产构建通过。新增 HTTP 回归覆盖 DeepSeek 独立配置及兼容地址入口的 1M / 384K 请求、low 推理、高清截图、工具续轮推理字段，以及上下文不足时不发送请求。既有 Step 5 协议回归继续通过。

另有两次真实云端协议调用，记录在 `scratch/deepseek-flash-low-2026-10-16/protocol-smoke.json`：

- 翻译：约 1.7 秒，输出“HDNet 在平均 PSNR 上超过 DGSMP 1.71 dB。”，数字和单位保持。
- 截图工具续轮：约 0.9 秒；复用真实截图判断的 assistant 工具调用和推理字段，追加工具结果，服务端成功返回 ACK。
- 两次请求均实际发送 low 和 `max_tokens: 393216`，证实官方最大输出额度参数可以被服务接受；这不表示已生成或验证 384K 长输出。

## 针对旧失败点的 12 次对照

复用上一轮的 SFHN 标题层级和 HDNet 数字错误，各一个缺陷样本和一个正常对照，共四个样本、文本/整页/局部三种输入，固定 low，单请求 180 秒截止，3 并发，每份仅一次诊断调用，输出上限 64000，与旧诊断设置保持一致。约 11.4 秒准备截图，云端阶段约 18.1 秒；12 次全部完成，无超时或工具格式错误。

| 输入 | 按预设标签判对 | 引文可在对应文本中找到（容忍排版差异） | 判对且引文匹配 | 单次中位用时 |
|---|---:|---:|---:|---:|
| 文本 | 4/4 | 4/4 | 4/4 | 2.2 秒 |
| 整页截图 | 2/4 | 1/4 | 1/4 | 6.3 秒 |
| 局部高清图 | 3/4 | 4/4 | 3/4 | 2.7 秒 |

整页数字缺陷样本中，目标实际为 7.11 dB，模型引用为 1.71 dB，并误判没有错误；局部高清图能识别这个数字差异。标题缺陷在两个图片条件下仍被判为正常，文本条件能通过原生块类型发现。标题涉及隐藏的结构类型，单条窄裁剪也缺少字号层级上下文，因此这组标签不能独立代表通用视觉能力。整页标题回答还引用了其他节点的文字，未通过指定节点取证检查。

这轮证明 DeepSeek Flash 的接入、低推理和小样本响应均可用，没有证明全文审校质量达标，也没有证明换模型能解决之前的视觉取证问题。工程上仍应给数字核对提供原生文本、给结构判断提供块类型，截图用于可观察的布局问题。

原始快照哈希保持，原语料 STOP 仍在，未写回任何论文项目。原始输入、输出、截图、计时与独立引文检查保存在 `scratch/deepseek-flash-low-2026-10-16/`。

复测脚本支持 `--provider deepseek` 和 `--cases`，从本机加密槽读取凭据；默认 StepFun 历史入口保持。后续重跑需换一个新的输出目录：

```powershell
node scripts/modality-suite.mjs --provider deepseek --cases sample-07,sample-08,sample-11,sample-12 --output scratch/deepseek-next-run
node scripts/modality-suite-audit.mjs scratch/deepseek-next-run
```

`scripts/deepseek-smoke.mjs` 是本次目录上两次协议烟测的重放入口，会真实调用云端，要求已保存 DeepSeek / Flash / fixed low 配置及本次 `sample-11-crop` 诊断记录。
