# BabelPaper

结构保持的 AI 论文翻译阅读器（桌面端）。左边原文、右边译文，流式翻译，版面贴近原文，图表沿用原图，引用可点击，批注两侧同步。

设计文档：[docs/frontend-design.md](docs/frontend-design.md)

## 运行

```bash
pnpm install          # 若 Electron 下载慢，.npmrc 已配置 npmmirror 镜像
pnpm dev              # 开发模式（热更新）
pnpm test             # 单元测试
pnpm typecheck
pnpm build            # 产物在 packages/desktop/out
```

打开文件：标题栏的文件按钮、`Ctrl+O`、或把 PDF 拖进窗口。也可以启动时指定：`BABEL_OPEN=/path/to/paper.pdf pnpm dev`。

## 目录

```
packages/
├─ core/       AST、引擎协议（EngineClient / EngineEvent）、批注与跨侧映射 —— 前后端共用
└─ desktop/    Electron 应用
   ├─ src/main/       主进程：窗口、文件对话框、设置与 API Key（safeStorage 加密）
   ├─ src/preload/    暴露给界面的最小 API
   └─ src/renderer/   React 界面
      ├─ engine/mock/    模拟引擎：启发式版面分析 + 占位译文流
      ├─ layout/         原版模式装箱/下推、锚点同步滚动（纯函数，有单测）
      ├─ store/          文档 / 界面 / 批注 / 设置状态
      ├─ controllers/    选区、高亮、导航、视口调度
      └─ components/     双栏视图、对照阅读、侧栏、面板、浮层
```

## 现状

- 后端引擎尚未接入，界面由 `MockEngineClient` 驱动：版面分析是启发式的，译文是**占位中文**（长度、分句、引用与图表引用结构都是真实的），用于验证流式、排版和交互。
- 接入真实引擎只需实现 `@babelpaper/core` 中的 `EngineClient` 接口，并在 `src/renderer/src/engine/index.ts` 中替换。

## 快捷键

| 键 | 功能 |
|---|---|
| `Ctrl+O` | 打开 PDF |
| `Ctrl+M` | 切换 原版 / 对照阅读 |
| `Ctrl+1/2/3` | 双栏 / 仅译文 / 仅原文 |
| `Ctrl+=`、`Ctrl+-`、`Ctrl+滚轮` | 缩放；`Ctrl+0` 适应宽度 |
| `Ctrl+L` | 开关同步滚动 |
| `H` / `U` / `N` | 对选中文字：高亮 / 下划线 / 批注 |
| `Alt+←` | 跳转后返回 |
