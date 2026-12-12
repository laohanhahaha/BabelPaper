/**
 * Adaptive Multi-Agent Collaboration Runtime & Safe Deterministic Math Sandbox.
 *
 * Keeps the main `DocumentAgent` fast-path single-agent for simple queries while
 * enabling bounded parallel fan-out (`dispatch_subagents`) and zero-history-bias
 * adversarial fact-checking (`verify_answer`) for complex multi-hop, cross-table,
 * multi-document, or high-rigor numerical tasks.
 *
 * Architectural invariants:
 * 1. Least Privilege: workers only receive read-only tools matching their role.
 * 2. Zero Recursion: workers can never call `dispatch_subagents` or `verify_answer`.
 * 3. Context Isolation: each worker runs in a clean `messages[]` window and returns
 *    a compact structured Evidence Packet so the Lead Orchestrator stays noise-free.
 * 4. Shared Cancellation & Provenance: aborting the parent run cancels all workers
 *    immediately; every page/source verified by any worker bubbles up into the
 *    parent message's auditable `evidencePages` / `evidenceSources`.
 */

import type { ModelReasoningEffort } from '@babelpaper/core';
import type { ImageContent, Message, TextContent, Tool, ToolCall, ToolResultMessage } from '@earendil-works/pi-ai';
import type { ModelDriver } from '../providers/ModelDriver';
import { errorMessage, newId } from '../util';
import { computeAdaptiveBudgets, pruneStaleToolResults } from './contextManager';
import { ObservationStore } from './observationStore';
import type {
  AgentEvent,
  AgentSubagentRun,
  AgentToolTrace,
  SubagentRole,
  SubagentVerifiedFact,
} from './types';

// ---------------------------------------------------------------------------
// 1. Safe Deterministic Math Evaluator (Zero eval / Zero Function)
// ---------------------------------------------------------------------------

export interface MathEvaluationResult {
  expression: string;
  value: number;
  formatted: string;
  percentage: string;
  variables?: Record<string, number>;
}

type MathToken =
  | { type: 'num'; value: number }
  | { type: 'ident'; name: string }
  | { type: 'op'; op: '+' | '-' | '*' | '/' | '^' | '%' }
  | { type: 'lparen' }
  | { type: 'rparen' }
  | { type: 'comma' };

function tokenizeMath(input: string): MathToken[] {
  const tokens: MathToken[] = [];
  // Normalize unicode minus/multiply/divide and strip currency symbols ($)
  const s = input
    .replace(/[−–—]/g, '-')
    .replace(/[×·]/g, '*')
    .replace(/÷/g, '/')
    .replace(/\$/g, '');

  let i = 0;
  while (i < s.length) {
    const ch = s[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      let numStr = '';
      while (i < s.length && /[0-9.,]/.test(s[i]!)) {
        // Only consume comma as thousands separator when followed by 3 digits (not function argument delimiter).
        if (s[i] === ',') {
          if (/^\d{3}(?!\d)/.test(s.slice(i + 1))) {
            i++;
            continue;
          }
          break;
        }
        numStr += s[i]!;
        i++;
      }
      if (i < s.length && (s[i] === 'e' || s[i] === 'E')) {
        let expPart = s[i]!;
        let j = i + 1;
        if (j < s.length && (s[j] === '+' || s[j] === '-')) {
          expPart += s[j]!;
          j++;
        }
        let digits = '';
        while (j < s.length && /[0-9]/.test(s[j]!)) {
          digits += s[j]!;
          j++;
        }
        if (digits.length > 0) {
          numStr += expPart + digits;
          i = j;
        }
      }
      const value = Number(numStr);
      if (!Number.isFinite(value)) throw new Error(`无效数字字面量: "${numStr}"`);
      tokens.push({ type: 'num', value });
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      let name = '';
      while (i < s.length && /[a-zA-Z0-9_]/.test(s[i]!)) {
        name += s[i]!;
        i++;
      }
      tokens.push({ type: 'ident', name });
      continue;
    }
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '^' || ch === '%') {
      tokens.push({ type: 'op', op: ch });
      i++;
      continue;
    }
    if (ch === '(') {
      tokens.push({ type: 'lparen' });
      i++;
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'rparen' });
      i++;
      continue;
    }
    if (ch === ',') {
      tokens.push({ type: 'comma' });
      i++;
      continue;
    }
    throw new Error(`不支持的表达式字符: "${ch}"`);
  }
  return tokens;
}

/**
 * Evaluates an arithmetic expression deterministically using a bounded recursive-descent
 * parser. Supports `+ - * / ^`, postfix `%`, parentheses, named numeric variables, and
 * safe statistical helpers (`abs`, `round`, `floor`, `ceil`, `sqrt`, `min`, `max`, `sum`, `avg`, `pct_change`).
 */
export function evaluateMathExpression(
  expression: string,
  variables?: Record<string, number>,
): MathEvaluationResult {
  const trimmed = expression.trim();
  if (!trimmed || trimmed.length > 500) {
    throw new Error('数学表达式不能为空且长度不得超过 500 字符');
  }
  const cleanVars: Record<string, number> = {};
  if (variables) {
    for (const [k, v] of Object.entries(variables)) {
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        throw new Error(`变量 "${k}" 必须为有限数字`);
      }
      cleanVars[k] = v;
      cleanVars[k.toLowerCase()] = v;
    }
  }

  const tokens = tokenizeMath(trimmed);
  if (tokens.length === 0) throw new Error('数学表达式为空');

  let pos = 0;
  let depth = 0;
  const peek = (): MathToken | undefined => tokens[pos];
  const consume = (): MathToken => {
    const t = tokens[pos++];
    if (!t) throw new Error('表达式意外结束');
    return t;
  };

  const parseAddSub = (): number => {
    let left = parseMulDiv();
    while (true) {
      const t = peek();
      if (t?.type === 'op' && (t.op === '+' || t.op === '-')) {
        consume();
        const right = parseMulDiv();
        left = t.op === '+' ? left + right : left - right;
      } else {
        break;
      }
    }
    return left;
  };

  const parseMulDiv = (): number => {
    let left = parsePower();
    while (true) {
      const t = peek();
      if (t?.type === 'op' && (t.op === '*' || t.op === '/')) {
        consume();
        const right = parsePower();
        if (t.op === '/') {
          if (right === 0) throw new Error('除数不能为 0');
          left = left / right;
        } else {
          left = left * right;
        }
      } else {
        break;
      }
    }
    return left;
  };

  const parsePower = (): number => {
    const base = parseUnary();
    const t = peek();
    if (t?.type === 'op' && t.op === '^') {
      consume();
      const exp = parsePower();
      return Math.pow(base, exp);
    }
    return base;
  };

  const parseUnary = (): number => {
    const t = peek();
    if (t?.type === 'op' && (t.op === '+' || t.op === '-')) {
      consume();
      const v = parseUnary();
      return t.op === '-' ? -v : v;
    }
    return parsePostfix();
  };

  const parsePostfix = (): number => {
    let v = parsePrimary();
    while (peek()?.type === 'op' && (peek() as { type: 'op'; op: string }).op === '%') {
      consume();
      v = v / 100;
    }
    return v;
  };

  const callBuiltin = (name: string, args: number[]): number => {
    const fn = name.toLowerCase();
    if (args.length === 0) throw new Error(`函数 ${name}() 至少需要 1 个参数`);
    switch (fn) {
      case 'abs':
        return Math.abs(args[0]!);
      case 'sqrt':
        if (args[0]! < 0) throw new Error('sqrt() 参数不能为负数');
        return Math.sqrt(args[0]!);
      case 'floor':
        return Math.floor(args[0]!);
      case 'ceil':
        return Math.ceil(args[0]!);
      case 'round': {
        const digits = args.length >= 2 ? Math.max(0, Math.min(10, Math.trunc(args[1]!))) : 0;
        const factor = Math.pow(10, digits);
        return Math.round((args[0]! + Number.EPSILON) * factor) / factor;
      }
      case 'min':
        return Math.min(...args);
      case 'max':
        return Math.max(...args);
      case 'sum':
        return args.reduce((acc, n) => acc + n, 0);
      case 'avg':
      case 'mean':
        return args.reduce((acc, n) => acc + n, 0) / args.length;
      case 'pct_change': {
        if (args.length < 2) throw new Error('pct_change(old, new) 需要 2 个参数');
        if (args[0]! === 0) throw new Error('pct_change 基期不能为 0');
        return ((args[1]! - args[0]!) / Math.abs(args[0]!)) * 100;
      }
      default:
        throw new Error(`未知数学函数: ${name}()`);
    }
  };

  const parsePrimary = (): number => {
    if (++depth > 64) throw new Error('表达式嵌套层数过深');
    try {
      const t = peek();
      if (!t) throw new Error('缺少操作数');
      if (t.type === 'num') {
        consume();
        return t.value;
      }
      if (t.type === 'lparen') {
        consume();
        const val = parseAddSub();
        if (peek()?.type !== 'rparen') throw new Error('缺少右括号 ")"');
        consume();
        return val;
      }
      if (t.type === 'ident') {
        consume();
        if (peek()?.type === 'lparen') {
          consume();
          const args: number[] = [];
          if (peek()?.type !== 'rparen') {
            args.push(parseAddSub());
            while (peek()?.type === 'comma') {
              consume();
              args.push(parseAddSub());
            }
          }
          if (peek()?.type !== 'rparen') throw new Error(`函数 ${t.name}() 缺少右括号`);
          consume();
          return callBuiltin(t.name, args);
        }
        if (Object.prototype.hasOwnProperty.call(cleanVars, t.name)) return cleanVars[t.name]!;
        if (Object.prototype.hasOwnProperty.call(cleanVars, t.name.toLowerCase())) {
          return cleanVars[t.name.toLowerCase()]!;
        }
        throw new Error(`未定义变量: "${t.name}"`);
      }
      throw new Error('表达式语法错误');
    } finally {
      depth--;
    }
  };

  const value = parseAddSub();
  if (pos < tokens.length) throw new Error('表达式末尾包含多余符号');
  if (!Number.isFinite(value)) throw new Error('计算结果溢出或非有限数');

  const rounded6 = Math.round((value + Number.EPSILON) * 1e6) / 1e6;
  const formatted = Number.isInteger(rounded6) ? String(rounded6) : String(rounded6);
  const pctVal = Math.round((value * 100 + Number.EPSILON) * 1e4) / 1e4;
  return {
    expression: trimmed,
    value,
    formatted,
    percentage: `${pctVal}%`,
    ...(variables && Object.keys(variables).length > 0 ? { variables } : {}),
  };
}

// ---------------------------------------------------------------------------
// 2. Orchestration Tool Definitions
// ---------------------------------------------------------------------------

const toolDef = (
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[] = [],
): Tool => ({
  name,
  description,
  parameters: { type: 'object', properties, required, additionalProperties: false } as Tool['parameters'],
});

export const CALCULATE_EXPRESSION_TOOL: Tool = toolDef(
  'calculate_expression',
  'Deterministic arithmetic calculator with optional PDF table-cell soft-binding (`bindings`). ALWAYS use this instead of mental arithmetic for financial ratios, margins, averages, growth rates, hardware clock/register math, and unit conversions. When computing from a table, pass `bindings` (page, row, column, optional value/unit/targetUnit) so the engine verifies the cell against the PDF, normalizes units automatically, and flags competing sibling rows (e.g. consolidated vs attributable net income) on the same page.',
  {
    expression: {
      type: 'string',
      description: 'Arithmetic expression, e.g. "net_income / avg(assets_2021, assets_2022)" or "round((1577 + 1699 + 1749) / 3, 2)".',
    },
    variables: {
      type: 'object',
      additionalProperties: { type: 'number' },
      description: 'Optional raw named numeric variables referenced in `expression` (used directly or alongside `bindings`).',
    },
    bindings: {
      type: 'object',
      description:
        'Optional map of variable name -> PDF table cell reference for programmatic grounding, unit scaling, and sibling-row ambiguity detection.',
      additionalProperties: {
        type: 'object',
        properties: {
          page: { type: 'integer', minimum: 1, description: '1-based PDF page containing the table.' },
          row: { type: 'string', description: 'Row label in the table (e.g. "NET INCOME (LOSS)" or "Total assets").' },
          column: { type: 'string', description: 'Optional column / year header (e.g. "2022", "2021", "July 29, 2023").' },
          value: { type: 'number', description: 'Optional observed numeric fallback/cross-check value.' },
          unit: {
            type: 'string',
            enum: ['ones', 'thousands', 'millions', 'billions', 'percent'],
            description: 'Optional unit override if table header omits units.',
          },
          targetUnit: {
            type: 'string',
            enum: ['ones', 'thousands', 'millions', 'billions', 'percent'],
            description: 'Optional target unit to normalize into before evaluating `expression` (e.g. "billions").',
          },
        },
        required: ['page', 'row'],
        additionalProperties: false,
      },
    },
  },
  ['expression'],
);

export const MULTI_AGENT_TOOLS: Tool[] = [
  toolDef(
    'dispatch_subagents',
    'Spawn 1–4 read-only specialist subagents IN PARALLEL with isolated contexts to investigate independent sub-questions, distinct financial statements, separate manual chapters, or multiple documents/attachments simultaneously. Use this ONLY for multi-hop, cross-table, cross-chapter, or multi-document tasks (NOT for simple single-page lookups). Each worker returns a concise structured Evidence Packet with verified [p.N] citations.',
    {
      tasks: {
        type: 'array',
        minItems: 1,
        maxItems: 4,
        description: 'Independent read-only investigation tasks to execute concurrently.',
        items: {
          type: 'object',
          properties: {
            role: {
              type: 'string',
              enum: ['researcher', 'table_analyst', 'cross_doc_analyst', 'literature_scout'],
              description:
                'Specialist role: "researcher" (prose/chapter search), "table_analyst" (dense tables/figures + vision + calculator), "cross_doc_analyst" (attachments & other library PDFs), "literature_scout" (external web/academic papers).',
            },
            title: {
              type: 'string',
              description: 'Concise 4–24 char task label shown in the UI (e.g. "利润表 FY19 营收" or "资产负债表净固定资产").',
            },
            goal: {
              type: 'string',
              description: 'Self-contained, concrete investigation brief specifying exact metrics/items/registers to extract and verify.',
            },
            startPage: { type: 'integer', minimum: 1, description: 'Optional 1-based start page hint to scope search.' },
            endPage: { type: 'integer', minimum: 1, description: 'Optional 1-based end page hint (inclusive).' },
            sourceId: {
              type: 'string',
              description: 'Optional attachment ID (`att-...`) or other library document ID (`doc-...`) for cross_doc_analyst.',
            },
          },
          required: ['role', 'title', 'goal'],
          additionalProperties: false,
        },
      },
      maxTurnsPerWorker: {
        type: 'integer',
        minimum: 2,
        maximum: 7,
        description: 'Per-worker tool loop cap (default 5).',
      },
    },
    ['tasks'],
  ),
  toolDef(
    'verify_answer',
    'Run a lightweight, zero-history-bias adversarial Verifier Agent to audit a draft answer ONLY when genuine risk of error exists: conflicting accounting/table definitions (e.g. consolidated vs attributable net income, GAAP vs Non-GAAP, Table 3 vs Table 4), subjective qualitative conclusions drawn from mixed ratios, or unverified parallel subagent claims. Skip this tool when you have already directly verified the exact unambiguous source page(s) and computed the formula with calculate_expression.',
    {
      question: { type: 'string', description: 'Original user question and exact formula/rounding/unit requirements.' },
      draftAnswer: {
        type: 'string',
        description: 'Your proposed answer including extracted raw figures, intermediate calculation, and [p.N] citations.',
      },
      claimedPages: {
        type: 'array',
        items: { type: 'integer', minimum: 1 },
        description: '1-based page numbers supporting the draft answer.',
      },
      criteria: {
        type: 'string',
        description: 'Optional specific points to audit (e.g. "Verify single-crop Table 4 vs 10-crop Table 3", "Check unit scale in millions vs billions").',
      },
      mode: {
        type: 'string',
        enum: ['auto', 'surgical', 'counter_hypothesis'],
        description:
          'Audit mode: "auto" (runs blind counter-hypothesis check for evaluative/multi-convention questions, else fast surgical check), "counter_hypothesis" (blind Phase 1 searches for alternative interpretations that could flip the answer before comparing with draft), or "surgical" (fast 1-phase check of claimed pages).',
      },
    },
    ['question', 'draftAnswer'],
  ),
];

// ---------------------------------------------------------------------------
// 3. Least-Privilege Tool Whitelists & Role Prompts
// ---------------------------------------------------------------------------

const ROLE_ALLOWED_TOOLS: Record<SubagentRole, ReadonlySet<string>> = {
  researcher: new Set([
    'search_document',
    'lookup_symbol',
    'read_pages',
    'inspect_page_image',
    'verify_quote',
    'read_observation',
    'calculate_expression',
  ]),
  table_analyst: new Set([
    'search_document',
    'lookup_symbol',
    'read_pages',
    'inspect_page_image',
    'verify_quote',
    'query_attachment_table',
    'read_attachment',
    'inspect_attachment',
    'read_observation',
    'calculate_expression',
  ]),
  cross_doc_analyst: new Set([
    'list_project_sources',
    'search_workspace_papers',
    'search_attachment',
    'read_attachment',
    'query_attachment_table',
    'inspect_attachment',
    'search_document',
    'lookup_symbol',
    'read_pages',
    'verify_quote',
    'read_observation',
    'calculate_expression',
  ]),
  literature_scout: new Set([
    'search_literature',
    'lookup_paper',
    'web_search',
    'search_document',
    'read_pages',
    'read_observation',
  ]),
  verifier: new Set([
    'read_pages',
    'inspect_page_image',
    'verify_quote',
    'search_document',
    'lookup_symbol',
    'read_attachment',
    'query_attachment_table',
    'inspect_attachment',
    'read_observation',
    'calculate_expression',
  ]),
};

export function filterToolsForSubagentRole(role: SubagentRole, parentTools: readonly Tool[]): Tool[] {
  const allowed = ROLE_ALLOWED_TOOLS[role];
  return parentTools.filter((t) => allowed.has(t.name));
}

const ROLE_INSTRUCTIONS: Record<SubagentRole, string> = {
  researcher:
    'You are a focused Read-Only Document Researcher subagent. Locate exact pages, read verbatim passages, rewrite domain synonyms/abbreviations if an initial search misses, verify critical facts with `verify_quote`, and return a compact structured Evidence Packet.',
  table_analyst:
    'You are a precision Table & Quantitative Analyst subagent. Locate exact financial statements, benchmark tables, or hardware bitfield tables. Prefer `inspect_page_image` when table columns are dense or misaligned in extracted text, note exact units/scales (thousands/millions/billions/percentages), and use `calculate_expression` for any arithmetic.',
  cross_doc_analyst:
    'You are a Cross-Document & Attachment Analyst subagent. Use `list_project_sources`, `search_attachment`, `read_attachment`, `query_attachment_table`, and `inspect_attachment` to extract verified evidence from supplementary files or other library PDFs, keeping source attributions strictly separate.',
  literature_scout:
    'You are an Academic Literature & Web Scout subagent. Search external academic databases (`search_literature`, `lookup_paper`) or web sources to cross-check claims, find cited baselines, or retrieve comparative metrics with exact paper titles and URLs.',
  verifier: `You are an independent, fast, surgical Adversarial Fact-Check Verifier Agent. You have NOT seen the lead agent's reasoning history — audit ONLY against primary document evidence in 1–2 tool turns.
Your checklist:
1. Issue ONE parallel batch of \`read_pages\` (for claimed pages) + \`calculate_expression\` (to recompute ratios/formulas) in your first turn.
2. Only call \`inspect_page_image\` if extracted page text is garbled, column-misaligned, or contradicts a claimed figure; avoid redundant \`verify_quote\` calls when the exact line is clearly legible in \`read_pages\`.
3. Focus aggressively on high-impact bugs: wrong line item (e.g. consolidated vs attributable net income, GAAP vs Non-GAAP, Table 3 vs Table 4), unit/scale mismatch (thousands vs millions vs billions), wrong year column, rounding/decimal vs percentage format, or inverted qualitative conclusions.
4. End with a strict JSON object inside \`\`\`json ... \`\`\` matching:
{"verdict":"verified"|"needs_revision"|"unverifiable","confidence":0.0-1.0,"verifiedClaims":[{"claim":"...","page":1,"quote":"..."}],"discrepancies":["..."],"alternativeInterpretations":[{"convention":"...","result":"...","page":1,"flipsConclusion":true}],"shouldReportDualConventions":false,"suggestedCorrections":"..."}`,
};

const WORKER_OUTPUT_FORMAT = `
When you have gathered sufficient verified evidence, stop calling tools and output ONLY a compact Evidence Packet in \`\`\`json ... \`\`\` format:
{
  "summary": "Concise factual findings with [p.N] citations",
  "citedPages": [1, 2],
  "verifiedFacts": [
    { "claim": "Exact metric/fact with unit & period", "page": 1, "quote": "short verbatim snippet from page" }
  ],
  "warnings": ["Any ambiguity, missing data, or unit caveat"]
}
Never fabricate numbers or page numbers. If the requested fact does not exist in the document, say so explicitly in "summary" and "warnings".`;

// ---------------------------------------------------------------------------
// 4. Structured Parsing Helpers
// ---------------------------------------------------------------------------

export interface SubagentEvidencePacket {
  summary: string;
  citedPages: number[]; // 1-based from JSON, normalized to 0-based on AgentSubagentRun
  verifiedFacts: SubagentVerifiedFact[];
  warnings: string[];
}

export interface VerifierAlternativeInterpretation {
  convention: string;
  result: string;
  page?: number;
  flipsConclusion: boolean;
}

export interface VerifierAuditResult {
  verdict: 'verified' | 'needs_revision' | 'unverifiable';
  confidence: number;
  verifiedClaims: SubagentVerifiedFact[];
  discrepancies: string[];
  alternativeInterpretations?: VerifierAlternativeInterpretation[];
  shouldReportDualConventions?: boolean;
  blindCounterHypothesisSummary?: string;
  suggestedCorrections: string;
  citedPages: number[]; // 1-based
}

function extractFirstJsonObject(text: string): Record<string, unknown> | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidates = [fenced?.[1]?.trim(), text.trim()].filter((x): x is string => Boolean(x));
  for (const cand of candidates) {
    try {
      const parsed = JSON.parse(cand) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      const start = cand.indexOf('{');
      const end = cand.lastIndexOf('}');
      if (start >= 0 && end > start) {
        try {
          const parsed = JSON.parse(cand.slice(start, end + 1)) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
          }
        } catch {
          // continue
        }
      }
    }
  }
  return null;
}

function extractCited1BasedPages(text: string, maxPages: number): number[] {
  const set = new Set<number>();
  const re = /\[p\.(\d+)(?:\s*[-–—]\s*(?:p\.)?(\d+))?\]/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : a;
    if (Number.isInteger(a) && a >= 1 && a <= maxPages) {
      const hi = Math.min(maxPages, Math.max(a, Number.isInteger(b) ? b : a));
      for (let p = a; p <= Math.min(hi, a + 10); p++) set.add(p);
    }
  }
  return [...set].sort((a, b) => a - b);
}

export function parseSubagentEvidencePacket(rawText: string, pageCount: number): SubagentEvidencePacket {
  const obj = extractFirstJsonObject(rawText);
  if (obj) {
    const summary = typeof obj.summary === 'string' && obj.summary.trim() ? obj.summary.trim() : rawText.trim().slice(0, 1200);
    const pageSet = new Set<number>();
    if (Array.isArray(obj.citedPages)) {
      for (const n of obj.citedPages) {
        const p = Number(n);
        if (Number.isInteger(p) && p >= 1 && p <= pageCount) pageSet.add(p);
      }
    }
    const verifiedFacts: SubagentVerifiedFact[] = [];
    if (Array.isArray(obj.verifiedFacts)) {
      for (const f of obj.verifiedFacts.slice(0, 20)) {
        if (!f || typeof f !== 'object') continue;
        const rec = f as Record<string, unknown>;
        const claim = typeof rec.claim === 'string' ? rec.claim.trim() : '';
        if (!claim) continue;
        const page = typeof rec.page === 'number' && Number.isInteger(rec.page) && rec.page >= 1 && rec.page <= pageCount
          ? rec.page
          : undefined;
        if (page) pageSet.add(page);
        verifiedFacts.push({
          claim,
          ...(page !== undefined ? { page } : {}),
          ...(typeof rec.quote === 'string' && rec.quote.trim() ? { quote: rec.quote.trim().slice(0, 300) } : {}),
          ...(typeof rec.sourceLabel === 'string' && rec.sourceLabel.trim() ? { sourceLabel: rec.sourceLabel.trim() } : {}),
        });
      }
    }
    for (const p of extractCited1BasedPages(summary, pageCount)) pageSet.add(p);
    const warnings = Array.isArray(obj.warnings)
      ? obj.warnings.filter((w): w is string => typeof w === 'string' && w.trim().length > 0).slice(0, 8)
      : [];
    return {
      summary,
      citedPages: [...pageSet].sort((a, b) => a - b),
      verifiedFacts,
      warnings,
    };
  }
  const summary = rawText.trim().slice(0, 1600) || '子 Agent 未返回有效内容。';
  return {
    summary,
    citedPages: extractCited1BasedPages(summary, pageCount),
    verifiedFacts: [],
    warnings: [],
  };
}

export function parseVerifierAuditResult(rawText: string, pageCount: number): VerifierAuditResult {
  const obj = extractFirstJsonObject(rawText);
  const pageSet = new Set<number>(extractCited1BasedPages(rawText, pageCount));
  if (obj) {
    const rawVerdict = String(obj.verdict ?? '').trim().toLowerCase();
    const verdict: VerifierAuditResult['verdict'] =
      rawVerdict === 'verified' || rawVerdict === 'needs_revision' || rawVerdict === 'unverifiable'
        ? rawVerdict
        : 'unverifiable';
    const rawConf = Number(obj.confidence);
    const confidence = Number.isFinite(rawConf) ? Math.max(0, Math.min(1, rawConf)) : 0.5;
    const verifiedClaims: SubagentVerifiedFact[] = [];
    if (Array.isArray(obj.verifiedClaims)) {
      for (const f of obj.verifiedClaims.slice(0, 20)) {
        if (!f || typeof f !== 'object') continue;
        const rec = f as Record<string, unknown>;
        const claim = typeof rec.claim === 'string' ? rec.claim.trim() : '';
        if (!claim) continue;
        const page = typeof rec.page === 'number' && Number.isInteger(rec.page) && rec.page >= 1 && rec.page <= pageCount
          ? rec.page
          : undefined;
        if (page) pageSet.add(page);
        verifiedClaims.push({
          claim,
          ...(page !== undefined ? { page } : {}),
          ...(typeof rec.quote === 'string' && rec.quote.trim() ? { quote: rec.quote.trim().slice(0, 300) } : {}),
        });
      }
    }
    const discrepancies = Array.isArray(obj.discrepancies)
      ? obj.discrepancies.filter((d): d is string => typeof d === 'string' && d.trim().length > 0).slice(0, 12)
      : [];
    const alternativeInterpretations: VerifierAlternativeInterpretation[] = [];
    if (Array.isArray(obj.alternativeInterpretations)) {
      for (const item of obj.alternativeInterpretations.slice(0, 6)) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const convention = typeof rec.convention === 'string' ? rec.convention.trim() : '';
        const result = typeof rec.result === 'string' ? rec.result.trim() : '';
        if (!convention || !result) continue;
        const p =
          typeof rec.page === 'number' && Number.isInteger(rec.page) && rec.page >= 1 && rec.page <= pageCount
            ? rec.page
            : undefined;
        if (p) pageSet.add(p);
        alternativeInterpretations.push({
          convention,
          result,
          ...(p !== undefined ? { page: p } : {}),
          flipsConclusion: Boolean(rec.flipsConclusion),
        });
      }
    }
    const shouldReportDualConventions =
      Boolean(obj.shouldReportDualConventions) || alternativeInterpretations.some((a) => a.flipsConclusion);
    const suggestedCorrections =
      typeof obj.suggestedCorrections === 'string' ? obj.suggestedCorrections.trim() : '';
    return {
      verdict,
      confidence,
      verifiedClaims,
      discrepancies,
      ...(alternativeInterpretations.length > 0 ? { alternativeInterpretations } : {}),
      ...(shouldReportDualConventions ? { shouldReportDualConventions: true } : {}),
      suggestedCorrections,
      citedPages: [...pageSet].sort((a, b) => a - b),
    };
  }
  return {
    verdict: 'unverifiable',
    confidence: 0.3,
    verifiedClaims: [],
    discrepancies: ['核验 Agent 未返回结构化 JSON 结论'],
    suggestedCorrections: rawText.trim().slice(0, 800),
    citedPages: [...pageSet].sort((a, b) => a - b),
  };
}

// ---------------------------------------------------------------------------
// 5. Subagent Loop Execution Engine (Parallel Fan-Out + Verifier)
// ---------------------------------------------------------------------------

export interface SubagentToolExecutorResult {
  content: (TextContent | ImageContent)[];
  preview: string;
}

export interface SubagentRuntimeBridge {
  runId: string;
  pageCount: number;
  pinnedDocumentSkeleton: string;
  /** Optional TOC summary already retrieved by the Lead Agent so workers skip redundant overview lookups. */
  sharedTocContext?: () => string;
  parentTools: readonly Tool[];
  driver: ModelDriver;
  /** Optional faster/cheaper driver for parallel read-only researchers; defaults to `driver`. */
  workerDriver?: ModelDriver;
  contextWindowTokens: number;
  reasoningEffort: ModelReasoningEffort;
  signal: AbortSignal;
  emit: (event: AgentEvent) => void;
  summarizeToolCall: (name: string, args: Record<string, unknown>) => string;
  executeReadOnlyTool: (name: string, args: Record<string, unknown>) => Promise<SubagentToolExecutorResult>;
  onSubagentRecorded: (run: AgentSubagentRun) => void;
}

export interface DispatchSubagentTaskInput {
  role: Exclude<SubagentRole, 'verifier'>;
  title: string;
  goal: string;
  startPage?: number;
  endPage?: number;
  sourceId?: string;
}

export interface SubagentExecutionOutput {
  run: AgentSubagentRun;
  rawText: string;
}

function clampWorkerEffort(parentEffort: ModelReasoningEffort): ModelReasoningEffort {
  if (parentEffort === 'off' || parentEffort === 'minimal' || parentEffort === 'low') return parentEffort;
  return 'low';
}

async function runIsolatedSubagent(
  bridge: SubagentRuntimeBridge,
  spec: {
    role: SubagentRole;
    title: string;
    goal: string;
    userPrompt: string;
    scope?: { startPage?: number; endPage?: number; sourceId?: string };
    maxTurns: number;
    usePrimaryDriver?: boolean;
  },
): Promise<SubagentExecutionOutput> {
  const startedAt = Date.now();
  const subId = `sub-${newId()}`;
  const workerDriver = spec.usePrimaryDriver ? bridge.driver : (bridge.workerDriver ?? bridge.driver);
  const workerTools = filterToolsForSubagentRole(spec.role, bridge.parentTools);
  const budgets = computeAdaptiveBudgets(bridge.contextWindowTokens);
  const localObs = new ObservationStore({ maxInlineChars: budgets.maxInlineToolChars });
  const workerEffort = spec.role === 'verifier' ? bridge.reasoningEffort : clampWorkerEffort(bridge.reasoningEffort);

  const state: AgentSubagentRun = {
    id: subId,
    role: spec.role,
    title: spec.title.trim().slice(0, 48) || spec.role,
    goal: spec.goal.trim(),
    status: 'running',
    ...(spec.scope ? { scope: spec.scope } : {}),
    currentStep: '规划检索策略…',
    citedPages: [],
    toolTraces: [],
    turns: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
  };

  const emitUpdate = () => {
    bridge.emit({
      type: 'subagent_update',
      runId: bridge.runId,
      subagent: {
        ...state,
        citedPages: [...state.citedPages],
        toolTraces: state.toolTraces.map((t) => ({ ...t })),
        ...(state.verifiedFacts ? { verifiedFacts: [...state.verifiedFacts] } : {}),
      },
    });
  };
  emitUpdate();

  const tocFromLead = bridge.sharedTocContext?.().trim() ?? '';
  const systemParts = [
    ROLE_INSTRUCTIONS[spec.role],
    spec.role === 'verifier' ? '' : WORKER_OUTPUT_FORMAT,
    bridge.pinnedDocumentSkeleton,
    tocFromLead ? `## Lead Agent Pre-Fetched TOC / Outline\n${tocFromLead}` : '',
  ].filter(Boolean);
  const pinnedSystem = systemParts.join('\n\n');

  const messages: Message[] = [
    {
      role: 'user',
      timestamp: Date.now(),
      content: spec.userPrompt,
    },
  ];

  let finalText = '';
  let completedWithFinalAnswer = false;

  try {
    for (let turn = 0; turn < spec.maxTurns; turn++) {
      if (bridge.signal.aborted) throw new Error('已取消本次 Agent 运行');
      state.turns = turn + 1;

      if (turn > 0) {
        const pruned = pruneStaleToolResults(messages, {
          keepRecentToolResults: 3,
          softTokenBudget: Math.floor(budgets.loopSoftWatermarkTokens * 0.7),
          observationStore: localObs,
        });
        if (pruned.prunedCount > 0) {
          messages.splice(0, messages.length, ...pruned.messages);
        }
      }

      let turnText = '';
      const res = await workerDriver.call({
        system: pinnedSystem,
        user: '',
        messages,
        tools: workerTools,
        webSearch: false,
        reasoningEffort: workerEffort,
        maxOutputTokens: 4096,
        timeoutMs: 120_000,
        signal: bridge.signal,
        onText: (delta) => {
          turnText += delta;
        },
      });

      if (res.stopReason === 'aborted' || bridge.signal.aborted) {
        throw new Error('已取消本次 Agent 运行');
      }
      if (res.stopReason === 'error') {
        throw new Error(res.error?.message ?? '子 Agent 模型调用失败');
      }

      state.inputTokens += res.inputTokens ?? 0;
      state.outputTokens += res.outputTokens ?? 0;
      state.cacheReadTokens += res.cacheReadTokens ?? 0;

      const assistantMsg = res.assistant;
      const toolCalls = assistantMsg?.content.filter((p): p is ToolCall => p.type === 'toolCall') ?? [];
      if (assistantMsg) messages.push(assistantMsg);

      if (toolCalls.length === 0) {
        finalText = turnText.trim();
        completedWithFinalAnswer = true;
        break;
      }

      // Execute all read-only tool calls emitted in the same worker turn concurrently
      // while preserving exact toolResult ordering for provider wire protocols.
      const prepared = toolCalls.map((call) => {
        const args = (call.arguments ?? {}) as Record<string, unknown>;
        const summary = bridge.summarizeToolCall(call.name, args);
        const trace: AgentToolTrace = {
          id: call.id || `stc-${newId()}`,
          name: call.name,
          args,
          status: 'running',
          summary,
        };
        state.toolTraces.push(trace);
        return { call, args, summary, trace };
      });
      state.currentStep = prepared.map((p) => p.summary).slice(0, 2).join(' · ');
      emitUpdate();

      const workerResults = await Promise.all(
        prepared.map(async ({ call, args, trace }): Promise<ToolResultMessage> => {
          if (bridge.signal.aborted) {
            return {
              role: 'toolResult',
              toolCallId: call.id,
              toolName: call.name,
              timestamp: Date.now(),
              isError: true,
              content: [{ type: 'text', text: 'Error: 已取消本次 Agent 运行' }],
            };
          }
          const t0 = Date.now();
          try {
            if (!ROLE_ALLOWED_TOOLS[spec.role].has(call.name)) {
              throw new Error(`权限拒绝：只读子 Agent (${spec.role}) 无权调用工具 ${call.name}`);
            }
            const exec =
              call.name === 'read_observation'
                ? (() => {
                    const refId = String(args.refId ?? '').trim();
                    const startLine = typeof args.startLine === 'number' ? args.startLine : undefined;
                    const maxLines = typeof args.maxLines === 'number' ? args.maxLines : undefined;
                    const query = typeof args.query === 'string' ? args.query : undefined;
                    const chunk = localObs.read(refId, { startLine, maxLines, query });
                    if (!chunk) throw new Error(`未找到观测句柄：${refId}`);
                    return {
                      content: [{ type: 'text' as const, text: JSON.stringify(chunk, null, 2) }],
                      preview: `读取片段 ${refId} (${chunk.content.length} 字)`,
                    };
                  })()
                : await bridge.executeReadOnlyTool(call.name, args);

            let finalContent = exec.content;
            let finalPreview = exec.preview;
            if (call.name !== 'read_observation' && exec.content.length === 1 && exec.content[0]!.type === 'text') {
              const offloaded = localObs.maybeOffload(call.name, exec.content[0]!.text, {
                maxInlineChars: budgets.maxInlineToolChars,
              });
              if (offloaded.offloaded && offloaded.refId) {
                finalContent = [{ type: 'text', text: offloaded.text }];
                finalPreview = `${exec.preview} · 已卸载至 ${offloaded.refId}`;
              }
            }
            trace.status = 'done';
            trace.durationMs = Date.now() - t0;
            trace.resultPreview = finalPreview;
            return {
              role: 'toolResult',
              toolCallId: call.id,
              toolName: call.name,
              timestamp: Date.now(),
              isError: false,
              content: finalContent,
            };
          } catch (err) {
            const msg = errorMessage(err);
            trace.status = 'error';
            trace.durationMs = Date.now() - t0;
            trace.resultPreview = msg;
            return {
              role: 'toolResult',
              toolCallId: call.id,
              toolName: call.name,
              timestamp: Date.now(),
              isError: true,
              content: [{ type: 'text', text: `Error: ${msg}` }],
            };
          }
        }),
      );
      if (bridge.signal.aborted) throw new Error('已取消本次 Agent 运行');
      emitUpdate();
      for (const toolMsg of workerResults) messages.push(toolMsg);
    }

    // Mandatory Final Synthesis Turn for worker if tool budget ran out.
    if (!completedWithFinalAnswer && !bridge.signal.aborted && state.toolTraces.length > 0) {
      state.currentStep = '正在整理结构化证据包…';
      emitUpdate();
      messages.push({
        role: 'user',
        timestamp: Date.now(),
        content:
          spec.role === 'verifier'
            ? '工具调用轮次已达上限，请立即基于以上工具返回的全部已核验原文、图表和计算结果，严格按 JSON 格式输出最终核验结论。'
            : '工具调用轮次已达上限，请立即基于以上已收集的原文、图表和核验结果，严格按 JSON Evidence Packet 格式返回最终汇总。',
      });
      let synthText = '';
      const synthRes = await workerDriver.call({
        system: pinnedSystem,
        user: '',
        messages,
        tools: [],
        webSearch: false,
        reasoningEffort: workerEffort,
        maxOutputTokens: 4096,
        timeoutMs: 90_000,
        signal: bridge.signal,
        onText: (delta) => {
          synthText += delta;
        },
      });
      if (synthRes.stopReason !== 'error' && synthRes.stopReason !== 'aborted' && synthText.trim()) {
        state.turns += 1;
        state.inputTokens += synthRes.inputTokens ?? 0;
        state.outputTokens += synthRes.outputTokens ?? 0;
        state.cacheReadTokens += synthRes.cacheReadTokens ?? 0;
        finalText = synthText.trim();
      }
    }

    state.status = 'done';
    state.currentStep = undefined;
    state.durationMs = Date.now() - startedAt;

    if (spec.role === 'verifier') {
      const audit = parseVerifierAuditResult(finalText, bridge.pageCount);
      state.verdict = audit.verdict;
      state.citedPages = audit.citedPages.map((p) => p - 1);
      state.verifiedFacts = audit.verifiedClaims;
      state.summary =
        audit.verdict === 'verified'
          ? `核验通过（置信度 ${Math.round(audit.confidence * 100)}%）`
          : audit.discrepancies[0] || audit.suggestedCorrections.slice(0, 120) || '发现待修正差异';
    } else {
      const packet = parseSubagentEvidencePacket(finalText, bridge.pageCount);
      state.citedPages = packet.citedPages.map((p) => p - 1);
      state.verifiedFacts = packet.verifiedFacts;
      state.summary = packet.summary.slice(0, 260);
    }

    emitUpdate();
    bridge.onSubagentRecorded(state);
    return { run: state, rawText: finalText };
  } catch (err) {
    state.status = 'error';
    state.error = errorMessage(err);
    state.currentStep = undefined;
    state.durationMs = Date.now() - startedAt;
    emitUpdate();
    bridge.onSubagentRecorded(state);
    return { run: state, rawText: '' };
  }
}

export async function dispatchParallelSubagents(
  bridge: SubagentRuntimeBridge,
  tasks: readonly DispatchSubagentTaskInput[],
  maxTurnsPerWorker = 5,
): Promise<{
  results: Array<{
    subagentId: string;
    role: SubagentRole;
    title: string;
    status: 'done' | 'error';
    packet?: SubagentEvidencePacket;
    error?: string;
    turns: number;
    toolCalls: number;
    durationMs: number;
  }>;
  totalTokens: { input: number; output: number; cacheRead: number };
  wallClockMs: number;
}> {
  const wallStart = Date.now();
  const boundedTasks = tasks.slice(0, 4);
  const clampedTurns = Math.max(2, Math.min(7, Math.trunc(maxTurnsPerWorker || 5)));

  const settled = await Promise.all(
    boundedTasks.map((task) => {
      const scopeLines: string[] = [];
      if (task.startPage || task.endPage) {
        scopeLines.push(`Suggested 1-based page scope: p.${task.startPage ?? 1}–p.${task.endPage ?? bridge.pageCount}`);
      }
      if (task.sourceId) {
        scopeLines.push(`Target supplementary sourceId: ${task.sourceId}`);
      }
      const userPrompt = [
        `[Subagent Assignment: ${task.title}]`,
        `Role: ${task.role}`,
        ...scopeLines,
        '',
        `Goal:\n${task.goal}`,
      ].join('\n');

      return runIsolatedSubagent(bridge, {
        role: task.role,
        title: task.title,
        goal: task.goal,
        userPrompt,
        scope:
          task.startPage || task.endPage || task.sourceId
            ? {
                ...(task.startPage ? { startPage: task.startPage } : {}),
                ...(task.endPage ? { endPage: task.endPage } : {}),
                ...(task.sourceId ? { sourceId: task.sourceId } : {}),
              }
            : undefined,
        maxTurns: clampedTurns,
        usePrimaryDriver: false,
      });
    }),
  );

  let input = 0;
  let output = 0;
  let cacheRead = 0;
  const results = settled.map(({ run, rawText }) => {
    input += run.inputTokens;
    output += run.outputTokens;
    cacheRead += run.cacheReadTokens;
    if (run.status === 'error') {
      return {
        subagentId: run.id,
        role: run.role,
        title: run.title,
        status: 'error' as const,
        error: run.error ?? '子 Agent 执行失败',
        turns: run.turns,
        toolCalls: run.toolTraces.length,
        durationMs: run.durationMs ?? 0,
      };
    }
    return {
      subagentId: run.id,
      role: run.role,
      title: run.title,
      status: 'done' as const,
      packet: parseSubagentEvidencePacket(rawText, bridge.pageCount),
      turns: run.turns,
      toolCalls: run.toolTraces.length,
      durationMs: run.durationMs ?? 0,
    };
  });

  return {
    results,
    totalTokens: { input, output, cacheRead },
    wallClockMs: Date.now() - wallStart,
  };
}

/**
 * Detects whether a question contains open-ended evaluative language or
 * multi-convention metric ambiguity where a blind counter-hypothesis pass
 * (before seeing Lead's draft) can uncover an alternative valid interpretation
 * or overlooked page that would flip or materially alter the answer.
 */
export function detectCounterHypothesisRisk(question: string, criteria?: string): boolean {
  const combined = `${question} ${criteria ?? ''}`;
  return /\b(?:best|healthy|capital[- ]?intensive|improving|deteriorat\w*|meaningful|relevant|quick\s+ratio|working\s+capital|return\s+on\s+assets|\broa\b|inventory\s+turnover|performed\s+the\s+best|most\s+profitable|primary\s+driver|spin[- ]?off|acquisition|store\s+count|number\s+of\s+stores|fiscal\s+year|attributable|noncontrolling|sibling|ambigu)\b/i.test(
    combined,
  );
}

export async function runAdversarialVerifier(
  bridge: SubagentRuntimeBridge,
  input: {
    question: string;
    draftAnswer: string;
    claimedPages?: number[];
    criteria?: string;
    mode?: 'auto' | 'surgical' | 'counter_hypothesis';
  },
): Promise<{
  subagentId: string;
  audit: VerifierAuditResult;
  tokens: { input: number; output: number; cacheRead: number };
  durationMs: number;
}> {
  const startedAt = Date.now();
  const claimedStr =
    input.claimedPages && input.claimedPages.length > 0
      ? input.claimedPages.map((p) => `p.${p}`).join(', ')
      : '(extract [p.N] citations from draftAnswer)';

  const effectiveMode: 'surgical' | 'counter_hypothesis' =
    input.mode === 'surgical'
      ? 'surgical'
      : input.mode === 'counter_hypothesis' || detectCounterHypothesisRisk(input.question, input.criteria)
        ? 'counter_hypothesis'
        : 'surgical';

  let blindFindings = '';
  let totalIn = 0;
  let totalOut = 0;
  let totalCache = 0;

  if (effectiveMode === 'counter_hypothesis') {
    // Phase 1 (BLIND): deliberately withhold `draftAnswer` and `claimedPages` so the verifier
    // cannot anchor on Lead's framing; ask it to discover alternative valid definitions,
    // competing scope/period conventions, or overlooked pages that could flip the conclusion.
    const blindPrompt = [
      `[Original Question — BLIND COUNTER-HYPOTHESIS PASS]`,
      input.question.trim(),
      ...(input.criteria?.trim() ? ['', `[Risk Hint]\n${input.criteria.trim()}`] : []),
      '',
      'You have deliberately NOT been shown the draft answer yet.',
      'Your task in 1–2 tool turns: independently search/read the document to find the strongest plausible ALTERNATIVE interpretation, metric convention, attribution scope (e.g. consolidated vs attributable, domestic vs total, revenue share vs comparable growth, operating vs total working capital, fiscal-year label offset), or competing table/page that could materially change or flip the answer.',
      'Output a concise bullet summary (<=250 words) citing exact [p.N] pages and numbers for any alternative convention you find (or state "No competing convention found" if unambiguous).',
    ].join('\n');

    const blind = await runIsolatedSubagent(bridge, {
      role: 'verifier',
      title: '盲态反假设探索',
      goal: '不看草稿，独立寻找可能改变结论的替代口径、漏读附注或相反证据',
      userPrompt: blindPrompt,
      maxTurns: 2,
      usePrimaryDriver: false,
    });
    totalIn += blind.run.inputTokens;
    totalOut += blind.run.outputTokens;
    totalCache += blind.run.cacheReadTokens;
    if (blind.run.status === 'done' && blind.rawText.trim()) {
      blindFindings = blind.rawText.trim().slice(0, 1800);
    }
  }

  const userPrompt = [
    `[Original Question]\n${input.question.trim()}`,
    '',
    `[Claimed Supporting Pages]\n${claimedStr}`,
    ...(input.criteria?.trim() ? ['', `[Audit Focus]\n${input.criteria.trim()}`] : []),
    ...(blindFindings ? ['', `[Phase 1 Blind Counter-Hypothesis Findings]\n${blindFindings}`] : []),
    '',
    `[Draft Answer to Audit]\n${input.draftAnswer.trim()}`,
    '',
    blindFindings
      ? 'Compare the Draft Answer against both the primary pages and the Phase 1 Blind Counter-Hypothesis Findings. If a competing reasonable convention or overlooked page materially changes or flips the answer, mark `shouldReportDualConventions: true` and list it in `alternativeInterpretations` + `discrepancies`. Return the strict JSON audit object.'
      : 'Perform a fast 1–2 turn surgical audit: issue parallel `read_pages` on the claimed pages + `calculate_expression` to recompute math first; only call `inspect_page_image` if extracted text is ambiguous or contradicts the draft. Return the strict JSON audit object.',
  ].join('\n');

  const { run, rawText } = await runIsolatedSubagent(bridge, {
    role: 'verifier',
    title: effectiveMode === 'counter_hypothesis' ? '反假设交叉核验官' : '独立事实核验官',
    goal: `核验草稿中的数值、公式、替代口径与 [p.N] 引用是否与原文完全一致`,
    userPrompt,
    maxTurns: blindFindings ? 2 : 3,
    usePrimaryDriver: true,
  });

  totalIn += run.inputTokens;
  totalOut += run.outputTokens;
  totalCache += run.cacheReadTokens;

  const audit: VerifierAuditResult =
    run.status === 'error'
      ? {
          verdict: 'unverifiable' as const,
          confidence: 0,
          verifiedClaims: [],
          discrepancies: [run.error ?? '核验 Agent 运行失败'],
          suggestedCorrections: '',
          citedPages: [],
        }
      : {
          ...parseVerifierAuditResult(rawText, bridge.pageCount),
          ...(blindFindings ? { blindCounterHypothesisSummary: blindFindings } : {}),
        };

  return {
    subagentId: run.id,
    audit,
    tokens: { input: totalIn, output: totalOut, cacheRead: totalCache },
    durationMs: Date.now() - startedAt,
  };
}
