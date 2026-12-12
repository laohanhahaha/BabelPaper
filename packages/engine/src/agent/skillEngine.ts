/**
 * Progressive Disclosure Skills Engine for DocumentAgent.
 *
 * Two-tier loading prevents system-prompt bloat while giving the Agent deep,
 * domain-specific Standard Operating Procedures (SOPs):
 * - Tier 0 (Metadata Index, ~220 tokens): Compact skill catalog embedded once
 *   inside the Prompt-Cache-pinned `system` prefix (`id`, `/slash`, 1-line summary).
 * - Tier 1 (Full Playbook): Loaded on demand ONLY when the user triggers a
 *   `/slash` command / UI skill chip OR the Agent explicitly calls `load_skill`.
 *
 * Supports 6 curated built-in academic/hardware skills PLUS user-authored
 * Markdown skill files (`<libraryRoot>/skills/*.md`) with YAML frontmatter.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { AgentStore } from './AgentStore';
import type { SkillCategory, SkillDefinition, SkillSummary } from './types';

export interface SaveCustomSkillInput {
  id?: string;
  name: string;
  slashCommand?: string;
  category?: SkillCategory;
  description: string;
  triggerHints?: string[];
  recommendedTools?: string[];
  instructions: string;
  enabled?: boolean;
}

const VALID_CATEGORIES = new Set<SkillCategory>([
  'reading',
  'writing',
  'presentation',
  'hardware',
  'research',
  'custom',
]);

const BUILTIN_SKILLS: readonly SkillDefinition[] = [
  {
    id: 'guided-walkthrough',
    name: '交互式流程导读',
    slashCommand: '/walkthrough',
    category: 'reading',
    description: '将整篇论文或技术手册拆解为 4–8 步交互式导读卡片（联动翻页、原图裁剪预览与自测问答），适合快速建立全局直觉。',
    triggerHints: ['导读', '流程讲解', '简要讲解', '速览', 'notebooklm', 'walkthrough', '带我读'],
    recommendedTools: ['get_document_overview', 'read_pages', 'inspect_page_image', 'create_walkthrough'],
    builtIn: true,
    enabled: true,
    instructions: `# 技能 SOP：交互式流程导读（Guided Walkthrough）

目标：用最省心、直觉清晰的方式带用户走完当前文档的完整逻辑脉络，并调用 \`create_walkthrough\` 生成可交互的导读播放器（支持一键联动翻页与一键转 PPT）。

执行步骤：
1. **建立全篇骨架**：先利用 L0 骨架或 \`get_document_overview\` 摸清章节结构，再用 \`read_pages\` 精读首页（摘要/引言）、核心方法/架构页、关键实验/参数页与结论页（控制总调用次数高效完成，单次 ≤5 页）。
2. **定位关键配图/核心表格**：挑选 2–4 张最具代表性的原理图、架构图、实验曲线或关键参数表，调用 \`inspect_page_image\` 核对图像位置，估算出合理的归一化裁剪框 \`region: [x0, y0, x1, y1]\`（留少许白边，避免截断图题）。
3. **编排 5–7 步叙事路径**：
   - 第 1 步：核心问题与痛点（为什么现有方案不够好？）
   - 第 2–4 步：核心思路、架构拆解或关键机制（结合公式直觉与图示）
   - 第 5 步：关键实验数据 / 性能指标 / 消融结论
   - 第 6 步：工程落地注意点、局限与启示
   - 每一步必须锚定真实 1-based \`page\`、\`quote\`（可选）、3–4 条精炼 \`keyPoints\`，并至少为 3 个核心步骤配备 \`question\` + \`answer\` 苏格拉底自测问答。
4. **调用 \`create_walkthrough\` 产出**：生成交互式导读产物后，在主对话中用 3–5 句简短导语告知用户导读卡片已打开，并提醒可点击右上角一键导出为含原图的 \`.pptx\`。`,
  },
  {
    id: 'ppt-deck',
    name: '学术/技术汇报 PPT 生成',
    slashCommand: '/ppt',
    category: 'presentation',
    description: '策划结构化 16:9 演示文稿，自动从 PDF 高清裁剪原始架构图与实验图表嵌入幻灯片，并输出可下载的真实 .pptx 文件。',
    triggerHints: ['ppt', 'pptx', '幻灯片', '汇报', '组会', 'slides', '演示文稿', '做个ppt'],
    recommendedTools: ['get_document_overview', 'read_pages', 'inspect_page_image', 'create_presentation'],
    builtIn: true,
    enabled: true,
    instructions: `# 技能 SOP：学术/技术汇报 PPT 一键生成

目标：为用户制作一份可直接用于组会、论文分享或技术评审的 16:9 宽屏 \`.pptx\` 演示文稿，真实裁剪嵌入 PDF 原图与演讲备注。

执行步骤：
1. **高效采集事实**：结合 L0 骨架与 \`read_pages\` 读取摘要、方法、实验和结论页，确保所有指标数字、基线对比与消融结果均来自原页核验（严禁编造数字）。
2. **视觉定位原图裁剪框**：找出 2–5 张高信息密度图表（如整体架构图 Fig.1、对比柱状图/折线图、关键主表 Table 1），调用 \`inspect_page_image\` 查看页面布局并确定精准的归一化 \`region: [x0, y0, x1, y1]\`（坐标范围 0..1，左上为原点）。
3. **设计 7–11 页节奏合理的幻灯片**：
   - Slide 1（\`title\`）：主标题 + 副标题（核心一句话贡献）
   - Slide 2（\`agenda\`）：汇报路线图（3–5 个核心模块）
   - Slide 3（\`content\`）：研究背景与核心痛点（含 callout 核心洞察）
   - Slide 4–7（优先 \`figure_split\`）：方法架构拆解与关键图表解析（左文右图，每页 3–5 条精简要点，每条 ≤35 字，绝不堆大段文字！）
   - Slide 8–9（\`figure_split\` 或 \`content\`）：核心实验结果、基线对比与消融分析
   - Slide 10（\`summary\`）：核心结论、局限性与后续思考
   - **每页必写** \`speakerNotes\`（口语化汇报讲稿，80–160 字）和 \`citations\`（1-based 页码）。
4. **调用 \`create_presentation\` 生成真实 \`.pptx\`**：等待工具自动完成高清原图裁剪与 OOXML 打包后，在对话中给出页数、嵌入原图数量与汇报重点提示。`,
  },
  {
    id: 'paper-deep-dive',
    name: '顶会论文三遍精读法',
    slashCommand: '/deep-dive',
    category: 'reading',
    description: '按 Keshav 三遍读法深度拆解论文：问题动机 → 方法与公式推导 → 实验基线与消融复盘，同步沉淀精读笔记与术语表。',
    triggerHints: ['精读', '三遍', '深度拆解', 'deep dive', '公式推导', '复现'],
    recommendedTools: ['get_document_overview', 'read_pages', 'inspect_page_image', 'verify_quote', 'upsert_glossary', 'create_artifact'],
    builtIn: true,
    enabled: true,
    instructions: `# 技能 SOP：顶会论文三遍精读法

目标：帮助研究者彻底吃透论文的“为什么做、怎么做、凭什么有效、哪里还脆弱”，输出高密度结构化精读笔记。

执行步骤：
1. **第一遍（鸟瞰）**：定位标题、摘要、引言与结论，提炼核心 Research Question、3 个主要贡献与核心前提假设。
2. **第二遍（方法与视觉核验）**：精读方法论章节，调用 \`inspect_page_image\` 核对核心架构图与关键公式符号定义，用通俗直觉解释每个数学项的物理/统计含义。
3. **第三遍（实验与复现细节）**：核对主实验表、消融实验、超参数、算力成本与失败案例；关键数字用 \`verify_quote\` 二次核验。
4. **知识沉淀**：
   - 将本文核心专有名词通过 \`upsert_glossary\` 写入文档术语表；
   - 调用 \`create_artifact\`（\`kind: "analysis"\`）沉淀完整三遍精读报告（严格带 \`[p.N]\` 页码引用）；
   - 如发现值得跨会话记住的关键洞察，可选调用 \`save_memory\`（\`layer: "document"\`）留存。`,
  },
  {
    id: 'reviewer-critique',
    name: '审稿人视角批判评估',
    slashCommand: '/critique',
    category: 'research',
    description: '以 NeurIPS / ICML / IEEE 严苛审稿人视角撰写结构化审稿报告：优势、漏洞、缺失消融、可复现性风险与质询问题。',
    triggerHints: ['审稿', '批判', '缺点', '局限', 'review', 'critique', 'weakness', '挑刺'],
    recommendedTools: ['get_document_overview', 'read_pages', 'search_document', 'verify_quote', 'create_artifact'],
    builtIn: true,
    enabled: true,
    instructions: `# 技能 SOP：顶级会议审稿人批判评估

目标：客观、犀利、有据可查地评估论文质量，所有批评必须锚定原页 \`[p.N]\`，严禁空泛套话。

输出结构（同时通过 \`create_artifact\` 保存为 \`kind: "analysis"\`）：
1. **Summary（核心总结）**：用 3–4 句话准确复述论文解决的问题、核心方法与宣称的增益。
2. **Strengths（亮点与贡献）**：创新性、理论完备度、工程实用性、实验覆盖面。
3. **Weaknesses & Technical Gaps（核心弱点与技术隐患）**：
   - 检查是否存在未验证的强假设、不公平的基线对比（算力/数据量/参数量不对等）、缺失的关键消融变量、统计显著性缺失（无标准差/多次运行）或外推边界不清晰。
4. **Reproducibility & Clarity Check（可复现性核查）**：是否披露超参数、训练成本、代码/数据开源情况、边界失效案例。
5. **Questions for Authors（给作者的 3–5 个关键质询问题）**。`,
  },
  {
    id: 'chip-register-audit',
    name: '芯片手册寄存器与初始化核查',
    slashCommand: '/register-audit',
    category: 'hardware',
    description: '面向千页芯片/MCU 手册的零幻觉工程核查流：符号索引定位 → 位域图视觉核对 → 字面校验 → 寄存器速查表与初始化顺序。',
    triggerHints: ['寄存器', '位域', '初始化', '外设', 'register', 'spi', 'dma', 'i2c', 'uart', '时钟树', 'datasheet'],
    recommendedTools: ['get_document_overview', 'lookup_symbol', 'search_document', 'read_pages', 'inspect_page_image', 'verify_quote', 'create_artifact'],
    builtIn: true,
    enabled: true,
    instructions: `# 技能 SOP：千页芯片手册寄存器与初始化零幻觉核查

目标：为嵌入式/固件工程师输出可直接照着写驱动的寄存器清单与初始化配置序列。

强制核查闭环：
1. **锁定外设章节边界**：先通过目录或 \`lookup_symbol\` 查明目标外设（如 SPI/DMA/I2C/RCC）的起止页码，后续 \`search_document\` 必须带 \`startPage\`/\`endPage\`，避免串章污染。
2. **读全续页 + 看图核对位域**：用 \`read_pages\` 连读寄存器定义及其续页，并调用 \`inspect_page_image\` 亲眼核对 Bit 31..0 位域图、Reserved 保留位、复位值（Reset value）与读写权限（rw/rc_w0/r）。
3. **关键数值字面校验**：对基地址、偏移量、复位值与关键使能条件调用 \`verify_quote\` 二次确认。
4. **产物输出**：调用 \`create_artifact\`（\`kind: "table"\`）生成标准 Markdown 寄存器速查表（寄存器名 | 偏移 | 复位值 | 关键位域 \`[hi:lo]\` | 约束条件 | 页码 \`[p.N]\`）+ 严格按手册要求排序的初始化步骤（含时钟使能顺序与注意事项）。`,
  },
  {
    id: 'literature-survey',
    name: '跨文献对比与技术脉络综述',
    slashCommand: '/survey',
    category: 'research',
    description: '结合当前论文、本地文档库与在线学术数据库（arXiv / OpenAlex / Semantic Scholar）梳理前后代演进脉络并输出对比矩阵。',
    triggerHints: ['综述', '对比', '相关工作', 'survey', '脉络', '演进', 'baseline', '最新进展'],
    recommendedTools: ['get_document_overview', 'list_project_sources', 'search_attachment', 'search_literature', 'lookup_paper', 'create_artifact'],
    builtIn: true,
    enabled: true,
    instructions: `# 技能 SOP：跨文献对比与技术脉络综述

目标：把当前论文放到整个领域的时间轴与方法谱系中定位，输出清晰的多维度横向对比表。

执行步骤：
1. **提取当前论文坐标**：确认本文提出的核心范式、关键对比基线（Baselines）和评价指标（Metrics）。
2. **检索本地库 + 在线文献库**：
   - 调用 \`list_project_sources\` 检查用户本地文档库是否已有相关论文，若有则用 \`search_attachment\` / \`read_attachment\` 提取实测数据；
   - 若已开启联网，调用 \`search_literature\` 或 \`lookup_paper\`（开启 \`includeCitations\` / \`includeReferences\`）追踪奠基前作与最新后续工作。
3. **构建对比矩阵 Artifact**：调用 \`create_artifact\`（\`kind: "table"\`）生成 Markdown 对比表（工作与年份 | 核心思路 | 关键优势 | 主要局限 | 代表指标 | 出处链接或 \`[p.N]\`），并总结当前领域的演进趋势与尚未解决的开放问题。`,
  },
  {
    id: 'multi-paper-compare',
    name: '多论文条件对齐对比矩阵',
    slashCommand: '/compare',
    category: 'research',
    description: '围绕当前研究专题中的多篇本地 PDF，并行检索并构建严格条件对齐的实验/架构对比矩阵、共识与分歧分析以及缺失证据清单。',
    triggerHints: ['多篇对比', '对比矩阵', '横向对比', 'compare', '专题对比', '比较这几篇', '实验对齐'],
    recommendedTools: ['search_workspace_papers', 'list_project_sources', 'read_attachment', 'inspect_attachment', 'dispatch_subagents', 'create_artifact'],
    builtIn: true,
    enabled: true,
    instructions: `# 技能 SOP：多论文条件对齐对比矩阵（Multi-Paper Comparison）

目标：对当前研究专题工作区（或本地库选定多篇文献）中的 2–10 篇论文/芯片手册做**严格条件对齐**的横向对比，杜绝跨条件乱比或遗漏关键假设。

执行步骤：
1. **清点专题文献集合**：核对当前激活的 Research Workspace 成员论文列表（或调用 \`list_project_sources\` 列出目标 \`docId\`）。
2. **跨文献并行取证**：
   - 使用 \`search_workspace_papers\` 按方法、数据集/测试条件、核心指标、消融与局限分维度跨全部专题论文并发检索；
   - 对每篇论文的关键页调用 \`read_attachment\`（或当前文档用 \`read_pages\`）核对原始数字、实验配置、硬件/芯片参数与前提条件；
   - 论文数量 ≥3 篇时，可用 \`dispatch_subagents\`（\`role: "cross_doc_analyst"\`）并行扇出提取各篇论文的结构化事实包。
3. **输出严格带跨文档引用的对比产物**：
   - 调用 \`create_artifact\`（\`kind: "comparison"\`）生成完整 Markdown 报告，包含：
     1. **条件对齐核心对比表**：论文/年份 | 核心架构/机制 | 实验/测试条件（数据集/分辨率/主频/算力） | 关键指标（保留原单位） | 关键局限 | 精准溯源 \`[doc:<docId> p.N]\`
     2. **共识（Agreements）与分歧（Disagreements）**：各篇结论一致处与存在矛盾/口径差异处（指明原因）
     3. **缺失证据清单（Missing Evidence）**：哪些论文未报告可比指标或缺少消融，绝不脑补填表！
   - 所有跨文档页码必须使用 \`[doc:<docId> p.N]\`（当前文档可直接用 \`[p.N]\`）以便用户一键跳回原页核验。`,
  },
];

function slugifySkillId(raw: string): string {
  const clean = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return clean || `custom-skill-${Date.now().toString(36)}`;
}

function normalizeSlashCommand(raw: string | undefined, fallbackId: string): string {
  const clean = (raw ?? '').trim().replace(/^\/+/, '').replace(/\s+/g, '-').toLowerCase().slice(0, 32);
  return `/${clean || fallbackId}`;
}

function parseInlineStringArray(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed.map((v) => String(v).trim()).filter(Boolean);
    } catch {
      // Fall through to comma-split parser
    }
    return trimmed
      .slice(1, -1)
      .split(',')
      .map((s) => s.trim().replace(/^["']|["']$/g, ''))
      .filter(Boolean);
  }
  return trimmed
    .split(',')
    .map((s) => s.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean);
}

/** Parses a `SKILL.md`-style Markdown file with YAML frontmatter. */
export function parseSkillMarkdown(raw: string, fallbackId: string, filePath?: string): SkillDefinition {
  const normalized = raw.replace(/\r\n/g, '\n');
  const meta: Record<string, string> = {};
  let body = normalized.trim();

  if (normalized.startsWith('---\n')) {
    const endIdx = normalized.indexOf('\n---\n', 4);
    if (endIdx !== -1) {
      const frontmatter = normalized.slice(4, endIdx);
      body = normalized.slice(endIdx + 5).trim();
      for (const line of frontmatter.split('\n')) {
        const colon = line.indexOf(':');
        if (colon <= 0) continue;
        const key = line.slice(0, colon).trim();
        const val = line.slice(colon + 1).trim().replace(/^["']|["']$/g, '');
        if (key) meta[key] = val;
      }
    }
  }

  const id = slugifySkillId(meta.id || fallbackId);
  const name = meta.name?.trim() || id;
  const slashCommand = normalizeSlashCommand(meta.slashCommand || meta.slash, id);
  const rawCat = (meta.category ?? 'custom').trim().toLowerCase() as SkillCategory;
  const category: SkillCategory = VALID_CATEGORIES.has(rawCat) ? rawCat : 'custom';
  const description = meta.description?.trim() || body.split('\n').find((l) => l.trim() && !l.startsWith('#'))?.slice(0, 140) || name;
  const triggerHints = parseInlineStringArray(meta.triggerHints ?? '');
  const recommendedTools = parseInlineStringArray(meta.recommendedTools ?? '');
  const enabled = meta.enabled === undefined ? true : meta.enabled.toLowerCase() !== 'false';

  return {
    id,
    name,
    slashCommand,
    category,
    description,
    triggerHints,
    recommendedTools,
    builtIn: false,
    enabled,
    ...(filePath ? { filePath } : {}),
    instructions: body || `# ${name}\n\n${description}`,
  };
}

export function formatSkillMarkdown(skill: {
  id: string;
  name: string;
  slashCommand: string;
  category: SkillCategory;
  description: string;
  triggerHints: string[];
  recommendedTools: string[];
  enabled: boolean;
  instructions: string;
}): string {
  return [
    '---',
    `id: ${skill.id}`,
    `name: ${JSON.stringify(skill.name)}`,
    `slashCommand: ${skill.slashCommand}`,
    `category: ${skill.category}`,
    `description: ${JSON.stringify(skill.description)}`,
    `triggerHints: ${JSON.stringify(skill.triggerHints)}`,
    `recommendedTools: ${JSON.stringify(skill.recommendedTools)}`,
    `enabled: ${skill.enabled ? 'true' : 'false'}`,
    '---',
    '',
    skill.instructions.trim(),
    '',
  ].join('\n');
}

export class SkillRegistry {
  private readonly skillsDir?: string;
  private readonly store?: AgentStore;

  constructor(options: { skillsDir?: string; store?: AgentStore } = {}) {
    this.skillsDir = options.skillsDir;
    this.store = options.store;
  }

  private loadCustomSkills(): SkillDefinition[] {
    if (!this.skillsDir || !existsSync(this.skillsDir)) return [];
    const out: SkillDefinition[] = [];
    for (const entry of readdirSync(this.skillsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue;
      const fullPath = join(this.skillsDir, entry.name);
      try {
        const raw = readFileSync(fullPath, 'utf8');
        const fallbackId = entry.name.replace(/\.md$/i, '');
        const parsed = parseSkillMarkdown(raw, fallbackId, `skills/${entry.name}`);
        const st = statSync(fullPath);
        parsed.updatedAt = st.mtime.toISOString();
        out.push(parsed);
      } catch {
        // Skip unreadable skill file without breaking registry.
      }
    }
    return out;
  }

  listDefinitions(): SkillDefinition[] {
    const prefs = this.store?.getSkillPrefs() ?? {};
    const byId = new Map<string, SkillDefinition>();
    for (const b of BUILTIN_SKILLS) {
      byId.set(b.id, {
        ...b,
        enabled: prefs[b.id] !== undefined ? prefs[b.id]! : b.enabled,
      });
    }
    for (const custom of this.loadCustomSkills()) {
      // Custom skills cannot overwrite built-in IDs silently unless explicitly named differently;
      // if same ID exists, custom overrides instructions while keeping builtIn=false.
      const enabled = prefs[custom.id] !== undefined ? prefs[custom.id]! : custom.enabled;
      byId.set(custom.id, { ...custom, enabled });
    }
    return [...byId.values()];
  }

  listSummaries(options: { enabledOnly?: boolean } = {}): SkillSummary[] {
    const defs = this.listDefinitions();
    const filtered = options.enabledOnly ? defs.filter((d) => d.enabled) : defs;
    return filtered.map(({ instructions: _ins, updatedAt: _u, ...summary }) => summary);
  }

  getSkill(idOrSlash: string): SkillDefinition | null {
    const clean = idOrSlash.trim().toLowerCase();
    if (!clean) return null;
    const withSlash = clean.startsWith('/') ? clean : `/${clean}`;
    const noSlash = clean.replace(/^\/+/, '');
    const all = this.listDefinitions();
    return (
      all.find((s) => s.id.toLowerCase() === noSlash) ??
      all.find((s) => s.slashCommand.toLowerCase() === withSlash) ??
      all.find((s) => s.name.toLowerCase() === clean) ??
      null
    );
  }

  /**
   * Detects when a user begins their prompt with an explicit `/command` skill
   * trigger (e.g. `/walkthrough 帮我梳理这篇论文`), returning the matched enabled
   * skill and cleaned prompt.
   */
  detectExplicitSlashSkill(prompt: string): { skill: SkillDefinition; cleanedPrompt: string } | null {
    const m = /^(\/[a-z0-9_-]{2,32})(?:\s+([\s\S]*))?$/i.exec(prompt.trim());
    if (!m) return null;
    const slash = m[1]!.toLowerCase();
    const skill = this.listDefinitions().find((s) => s.enabled && s.slashCommand.toLowerCase() === slash);
    if (!skill) return null;
    const rest = (m[2] ?? '').trim();
    const cleanedPrompt = rest || `请使用技能「${skill.name}」为当前文档执行完整分析与产出。`;
    return { skill, cleanedPrompt };
  }

  /**
   * Tier 0 Progressive Disclosure catalog for the Prompt-Cache-pinned `system`
   * prefix. Compact (~220 tokens): exposes ONLY skill metadata & trigger cues.
   */
  buildTier0PromptCatalog(): string {
    const enabled = this.listSummaries({ enabledOnly: true });
    if (enabled.length === 0) return '';
    const lines: string[] = [
      '## 可用领域技能索引（Progressive Disclosure · Tier 0）',
      '以下技能仅列出了轻量目录。**仅当用户任务明确匹配某项技能时**，先调用 `load_skill({ skillId })` 按需载入完整操作 SOP，再按步骤执行：',
    ];
    for (const s of enabled) {
      lines.push(`- \`${s.id}\` (${s.slashCommand}) · **${s.name}**：${s.description}`);
    }
    return lines.join('\n');
  }

  /** Creates or updates a user-authored Markdown skill under `<libraryRoot>/skills/`. */
  saveCustomSkill(input: SaveCustomSkillInput): SkillDefinition {
    if (!this.skillsDir) {
      throw new Error('当前环境未配置技能存储目录，无法保存自定义技能');
    }
    const name = input.name.trim();
    const description = input.description.trim();
    const instructions = input.instructions.trim();
    if (!name) throw new Error('技能名称不能为空');
    if (!description) throw new Error('技能简介不能为空');
    if (!instructions) throw new Error('技能指令（SOP）不能为空');

    let id = slugifySkillId(input.id || name);
    if (BUILTIN_SKILLS.some((b) => b.id === id)) {
      id = `custom-${id}`;
    }
    const slashCommand = normalizeSlashCommand(input.slashCommand, id);
    const category: SkillCategory =
      input.category && VALID_CATEGORIES.has(input.category) ? input.category : 'custom';
    const triggerHints = (input.triggerHints ?? []).map((s) => s.trim()).filter(Boolean).slice(0, 12);
    const recommendedTools = (input.recommendedTools ?? []).map((s) => s.trim()).filter(Boolean).slice(0, 12);
    const enabled = input.enabled !== false;

    mkdirSync(this.skillsDir, { recursive: true });
    const fileName = `${basename(id).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')}.md`;
    const fullPath = resolve(this.skillsDir, fileName);
    if (!fullPath.startsWith(resolve(this.skillsDir))) {
      throw new Error('非法的技能文件路径');
    }

    const md = formatSkillMarkdown({
      id,
      name,
      slashCommand,
      category,
      description,
      triggerHints,
      recommendedTools,
      enabled,
      instructions,
    });
    writeFileSync(fullPath, md, 'utf8');
    this.store?.setSkillEnabled(id, enabled);

    return {
      id,
      name,
      slashCommand,
      category,
      description,
      triggerHints,
      recommendedTools,
      builtIn: false,
      enabled,
      filePath: `skills/${fileName}`,
      instructions,
      updatedAt: new Date().toISOString(),
    };
  }

  setSkillEnabled(skillId: string, enabled: boolean): SkillDefinition | null {
    const existing = this.getSkill(skillId);
    if (!existing) return null;
    this.store?.setSkillEnabled(existing.id, enabled);
    return { ...existing, enabled };
  }

  deleteCustomSkill(skillId: string): boolean {
    const existing = this.getSkill(skillId);
    if (!existing || existing.builtIn || !this.skillsDir) return false;
    const fileName = existing.filePath ? basename(existing.filePath) : `${basename(existing.id)}.md`;
    const fullPath = resolve(this.skillsDir, fileName);
    if (fullPath.startsWith(resolve(this.skillsDir)) && existsSync(fullPath)) {
      unlinkSync(fullPath);
      return true;
    }
    return false;
  }
}
