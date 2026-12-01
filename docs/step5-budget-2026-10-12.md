# Step 5 官方能力与最大预算配置

2026-10-12 按用户要求核对官方文档并提高预算。本轮不开发上下文压缩。

来源：

- [Step 5 模型规格](https://platform.stepfun.com/docs/zh/guides/models/step-5-preview)：1M 上下文，最大输出 64K，推理强度 low / medium / high。
- [Chat Completions 参数](https://platform.stepfun.ai/docs/en/api-reference/chat/chat-completion-create)：使用 max_tokens 和 reasoning_effort；输入与输出共用模型上下文。
- [图片理解](https://platform.stepfun.ai/docs/en/guides/developer/image-chat)：最多 60 张图片，精细截图应明确指定 detail=high。
- [Step Plan](https://platform.stepfun.ai/docs/en/step-plan/overview)：与标准 API 分开计量，未给出统一的最大并发数或应用审校轮数。
- 此账户实际请求 `https://api.stepfun.com/step_plan/v1/models` 的结果保存于批次的 `model-capabilities.json`：Step 5 的 max_input_tokens 为 1024000，推理档位为 low / medium / high。目录未返回 max_output_tokens，输出上限采用模型文档的 64000。

## 当前配置

| 配置 | 之前 | 当前 | 依据 |
|---|---:|---:|---|
| 上下文 | 500000 | 1024000 | 官方目录；输入与输出预算合计不得超限 |
| 翻译单次输出预算 | 根据片段估算，通常 4608 起 | 64000 | 官方 64K 最大输出，包含思考和正文 |
| 审校单轮输出预算 | 8192 | 64000 | 官方 64K 最大输出 |
| Step 5 驱动输出硬上限 | 8192 | 64000 | 移除应用误设的较小上限 |
| 翻译 / 审校推理强度 | low / low | high / high | 官方最高档位 |
| 截图精细度 | 未明确指定 | high | 官方精细视觉任务建议 |
| 单请求图片数 | 无模型专用校验 | 不超过 60 | 官方图片限制；超限明确失败，不删除历史 |
| 每页每模式截图预算 | 48 | 60 | 应用预算与单请求官方限制匹配 |
| 每页每模式累计图像字节 | 64 MiB | 128 MiB | 应用可配置上限 |
| 单次请求时间 | 10 分钟 | 30 分钟 | 应用可配置上限，非厂商规定 |
| 每页每模式审校轮数 | 40 | 100 | 应用可配置上限，非厂商规定 |
| 每页每模式审校总时长 | 2 小时 | 8 小时 | 应用可配置上限，非厂商规定 |
| 此批次翻译并发 | 4，后曾设为 16 | 5 | 实际账户响应明确 limit: 5；采用账户已验证上限 |

上限是允许的容量，模型提前完成时不会填满。更高推理档位可能延长响应，并增加实际输出用量；不依据名义 TPS 判定模型失败。其他模型的输出和上下文仍取自身支持的较小值。既有用户较小的显式设置可继续保存，新设置界面可调整输出、推理、截图和等待预算。

运行后修正：曾将并发设为应用上限 16，但真实 Step Plan 响应明确 `429 concurrency reached, current: 6, limit: 5`。最后两篇共 623 块因此耗尽重试，不是输出截断（部分引擎终止提示误称截断，须以请求的原始错误为准）。已保存审校状态，以并发 5 恢复补译，保留旧失败记录；官方文档未公开统一并发值，并不意味着账户无限并发。修正时 22 篇初译完成，第一篇已生成 3 份页面审校报告，独立质量验收仍未通过。

## 实测切换

原批次目录：`scratch/corpus-live-2026-10-12-1791748664778`。通过 STOP 正常取消活动请求并保存项目，再更新无密钥的 profile.json，以加密凭据恢复。切换前已提交 6193 块、19 篇初译完成；保留 batch-before-budget-update.json、profile-before-budget-update.json 和每篇 attempt-history，区分前后配置。已提交译文不会重新生成；缺失块继续重试。每次新请求记录输出预算、推理强度、上下文上限，便于验收。

核验包含真实 HTTP 请求参数、超过 500K 的上下文、64K 输出限制、高推理、高清图片、60 张图片边界、独立翻译/审校预算和既有译文持久化。最大预算并不构成论文质量通过；最终仍需截图和独立审核。
