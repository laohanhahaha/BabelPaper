/**
 * Tests for BabelPaper's Adaptive Multi-Agent Collaboration Runtime:
 * 1. Safe deterministic math sandbox (`evaluateMathExpression` — zero eval).
 * 2. Least-privilege role tool filtering & zero-recursion enforcement.
 * 3. End-to-end parallel subagent fan-out (`dispatch_subagents`) + model-tier routing
 *    (`workerDriver`) + adversarial independent `verify_answer` + evidence bubbling
 *    + SQLite persistence of `AgentMessage.subagents`.
 * 4. Strict single-agent mode (`multiAgentMode: 'off'`).
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, type Block, type CommandResult } from '@babelpaper/core';
import type { Tool, ToolCall, ToolResultMessage } from '@earendil-works/pi-ai';
import {
  AgentStore,
  DocumentAgent,
  DocumentHarness,
  MULTI_AGENT_TOOLS,
  CALCULATE_EXPRESSION_TOOL,
  SearchIndex,
  detectCounterHypothesisRisk,
  evaluateMathExpression,
  extractEvidenceFacets,
  filterToolsForSubagentRole,
  hybridSearch,
  isDetailNoteQuery,
  parsePageTables,
  resolveTableCellBinding,
  type AgentEvent,
  type DocumentLoader,
  type ModelCall,
  type ModelCallResult,
  type ModelDriver,
} from '../src';
import { createFilteredPagesDocumentLoader } from '../../../benchmarks/rag-eval/counterfactual';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'babel-multi-agent-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeFinancialLoader(): DocumentLoader {
  return {
    async load() {
      const pageTexts = [
        'Consolidated Statements of Operations. FY2019 Total Net Revenues: $6,489 million. Operating Income: $1,607 million.',
        'Consolidated Balance Sheets. Property and equipment, net: FY2018 = $253 million, FY2019 = $282 million.',
      ];
      return {
        title: 'Synthetic 10-K Annual Filing',
        pages: pageTexts.map((_, index) => ({ index, width: 612, height: 792 })),
        nativeOutline: [
          { title: 'Consolidated Statements of Operations', level: 1, pageIndex: 0 },
          { title: 'Consolidated Balance Sheets', level: 1, pageIndex: 1 },
        ],
        async extractPageText(pageIndex) {
          return pageTexts[pageIndex] ?? '';
        },
        async analyzePage(pageIndex): Promise<Block[]> {
          const text = pageTexts[pageIndex] ?? '';
          return [
            {
              id: `b-p${pageIndex}-0`,
              pageIndex,
              kind: 'paragraph',
              order: 0,
              bbox: [40, 60, 560, 140],
              fontSize: 10,
              sourceText: text,
              lines: [{ text, bbox: [40, 60, 560, 140], offset: 0 }],
            },
          ];
        },
        async close() {},
      };
    },
  };
}

const zeroUsage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

describe('evaluateMathExpression (deterministic math sandbox)', () => {
  it('computes multi-step financial ratios, named variables, commas, percentages, and helpers', () => {
    const turnover = evaluateMathExpression('round(revenue / avg(ppe_2018, ppe_2019), 2)', {
      revenue: 6489,
      ppe_2018: 253,
      ppe_2019: 282,
    });
    expect(turnover.value).toBe(24.26);
    expect(turnover.formatted).toBe('24.26');

    const comma = evaluateMathExpression('$6,489 / 267.5');
    expect(comma.value).toBeCloseTo(24.257944, 5);

    const pct = evaluateMathExpression('12.5% * 800');
    expect(pct.value).toBe(100);

    const growth = evaluateMathExpression('round(pct_change(100, 165.4), 1)');
    expect(growth.value).toBe(65.4);
  });

  it('rejects arbitrary JS code, unknown identifiers, and division by zero', () => {
    expect(() => evaluateMathExpression('process.exit(1)')).toThrow();
    expect(() => evaluateMathExpression('10 / (5 - 5)')).toThrow(/0/);
    expect(() => evaluateMathExpression('unknownVar + 1')).toThrow(/未定义变量/);
    expect(() => evaluateMathExpression('')).toThrow();
  });
});

describe('multi-agent least-privilege tool filtering', () => {
  it('strips mutation and recursive orchestration tools from every worker role', () => {
    const sampleParentTools: Tool[] = [
      ...MULTI_AGENT_TOOLS,
      CALCULATE_EXPRESSION_TOOL,
      { name: 'read_pages', description: '', parameters: {} as Tool['parameters'] },
      { name: 'search_document', description: '', parameters: {} as Tool['parameters'] },
      { name: 'inspect_page_image', description: '', parameters: {} as Tool['parameters'] },
      { name: 'verify_quote', description: '', parameters: {} as Tool['parameters'] },
      { name: 'query_attachment_table', description: '', parameters: {} as Tool['parameters'] },
      { name: 'search_literature', description: '', parameters: {} as Tool['parameters'] },
      { name: 'translate_pages', description: '', parameters: {} as Tool['parameters'] },
      { name: 'create_artifact', description: '', parameters: {} as Tool['parameters'] },
      { name: 'upsert_glossary', description: '', parameters: {} as Tool['parameters'] },
      { name: 'control_reader_view', description: '', parameters: {} as Tool['parameters'] },
      { name: 'save_memory', description: '', parameters: {} as Tool['parameters'] },
    ];

    const forbidden = [
      'dispatch_subagents',
      'verify_answer',
      'translate_pages',
      'create_artifact',
      'upsert_glossary',
      'control_reader_view',
      'save_memory',
    ];

    for (const role of ['researcher', 'table_analyst', 'cross_doc_analyst', 'literature_scout', 'verifier'] as const) {
      const allowedNames = filterToolsForSubagentRole(role, sampleParentTools).map((t) => t.name);
      for (const bad of forbidden) {
        expect(allowedNames).not.toContain(bad);
      }
    }

    expect(filterToolsForSubagentRole('table_analyst', sampleParentTools).map((t) => t.name)).toContain(
      'calculate_expression',
    );
    expect(filterToolsForSubagentRole('literature_scout', sampleParentTools).map((t) => t.name)).toContain(
      'search_literature',
    );
  });
});

describe('DocumentAgent end-to-end multi-agent parallel fan-out & adversarial verifier', () => {
  it('dispatches parallel workers on workerDriver, runs independent verifier on primary driver, merges evidence, and persists subagents', async () => {
    const dir = makeTmp();
    const primaryCalls: string[] = [];
    const workerCalls: string[] = [];
    let activeWorkerConcurrency = 0;
    let peakWorkerConcurrency = 0;

    // Fast/cheap worker driver simulating 2 concurrent read-only table analysts
    const workerDriver: ModelDriver = {
      provider: 'mock-worker',
      model: 'worker-flash-v1',
      async call(req: ModelCall): Promise<ModelCallResult> {
        const msgs = req.messages ?? [];
        const firstUser = String(msgs[0]?.content ?? '');
        workerCalls.push(firstUser.slice(0, 60));

        // Verify zero-recursion invariant at wire level
        const toolNames = (req.tools ?? []).map((t) => t.name);
        expect(toolNames).not.toContain('dispatch_subagents');
        expect(toolNames).not.toContain('verify_answer');
        expect(toolNames).not.toContain('create_artifact');

        const isIncome = firstUser.includes('营收');
        const targetPage = isIncome ? 1 : 2;
        const hasRead = msgs.some((m) => m.role === 'toolResult' && m.toolName === 'read_pages');

        if (!hasRead) {
          activeWorkerConcurrency++;
          peakWorkerConcurrency = Math.max(peakWorkerConcurrency, activeWorkerConcurrency);
          await new Promise((r) => setTimeout(r, 25));
          activeWorkerConcurrency--;

          // Also verify runtime blocks disallowed tool calls if a worker ever attempts one
          const calls: ToolCall[] = isIncome
            ? [
                { type: 'toolCall', id: 'w-read-1', name: 'read_pages', arguments: { startPage: 1, endPage: 1 } },
                { type: 'toolCall', id: 'w-bad-1', name: 'dispatch_subagents', arguments: { tasks: [] } },
              ]
            : [{ type: 'toolCall', id: 'w-read-2', name: 'read_pages', arguments: { startPage: 2, endPage: 2 } }];

          return {
            stopReason: 'stop',
            inputTokens: 120,
            outputTokens: 30,
            cacheReadTokens: 80,
            assistant: {
              role: 'assistant',
              api: 'openai-responses',
              provider: 'mock-worker',
              model: 'worker-flash-v1',
              timestamp: Date.now(),
              stopReason: 'toolUse',
              content: calls,
              usage: zeroUsage,
            },
          };
        }

        // Confirm the disallowed recursive call returned a permission error
        if (isIncome) {
          const badRes = msgs.find(
            (m): m is ToolResultMessage => m.role === 'toolResult' && m.toolName === 'dispatch_subagents',
          );
          expect(badRes?.isError).toBe(true);
        }

        const packet = isIncome
          ? {
              summary: 'FY2019 Total Net Revenues 为 $6,489 million [p.1]。',
              citedPages: [1],
              verifiedFacts: [{ claim: 'FY2019 Net Revenue = $6,489M', page: 1, quote: 'Total Net Revenues: $6,489 million' }],
              warnings: [],
            }
          : {
              summary: 'Property and equipment, net 为 FY2018 $253M、FY2019 $282M [p.2]。',
              citedPages: [2],
              verifiedFacts: [{ claim: 'Net PP&E FY18=$253M, FY19=$282M', page: 2, quote: 'FY2018 = $253 million, FY2019 = $282 million' }],
              warnings: [],
            };

        const json = `\`\`\`json\n${JSON.stringify(packet)}\n\`\`\``;
        req.onText(json);
        return {
          stopReason: 'stop',
          inputTokens: 150,
          outputTokens: 60,
          cacheReadTokens: 100,
          assistant: {
            role: 'assistant',
            api: 'openai-responses',
            provider: 'mock-worker',
            model: 'worker-flash-v1',
            timestamp: Date.now(),
            stopReason: 'stop',
            content: [{ type: 'text', text: json }],
            usage: zeroUsage,
          },
        };
      },
    };

    // Primary driver handles Lead Orchestrator AND independent adversarial Verifier
    let leadStep = 0;
    const primaryDriver: ModelDriver = {
      provider: 'mock-primary',
      model: 'orchestrator-pro-v1',
      async call(req: ModelCall): Promise<ModelCallResult> {
        const isVerifier = req.system.includes('Adversarial Fact-Check Verifier Agent');
        const msgs = req.messages ?? [];

        if (isVerifier) {
          primaryCalls.push('verifier');
          const hasVerify = msgs.some((m) => m.role === 'toolResult' && m.toolName === 'verify_quote');
          if (!hasVerify) {
            return {
              stopReason: 'stop',
              inputTokens: 200,
              outputTokens: 40,
              cacheReadTokens: 120,
              assistant: {
                role: 'assistant',
                api: 'openai-responses',
                provider: 'mock-primary',
                model: 'orchestrator-pro-v1',
                timestamp: Date.now(),
                stopReason: 'toolUse',
                content: [
                  {
                    type: 'toolCall',
                    id: 'v-quote-1',
                    name: 'verify_quote',
                    arguments: { page: 1, phrase: '$6,489 million' },
                  },
                ],
                usage: zeroUsage,
              },
            };
          }
          const verdictJson = `\`\`\`json\n${JSON.stringify({
            verdict: 'verified',
            confidence: 0.98,
            verifiedClaims: [{ claim: 'Fixed asset turnover = 24.26x', page: 1, quote: '$6,489 million' }],
            discrepancies: [],
            suggestedCorrections: '',
          })}\n\`\`\``;
          req.onText(verdictJson);
          return {
            stopReason: 'stop',
            inputTokens: 220,
            outputTokens: 70,
            cacheReadTokens: 150,
            assistant: {
              role: 'assistant',
              api: 'openai-responses',
              provider: 'mock-primary',
              model: 'orchestrator-pro-v1',
              timestamp: Date.now(),
              stopReason: 'stop',
              content: [{ type: 'text', text: verdictJson }],
              usage: zeroUsage,
            },
          };
        }

        // Lead Orchestrator turns
        leadStep++;
        primaryCalls.push(`lead-${leadStep}`);

        if (leadStep === 1) {
          return {
            stopReason: 'stop',
            inputTokens: 300,
            outputTokens: 50,
            cacheReadTokens: 0,
            assistant: {
              role: 'assistant',
              api: 'openai-responses',
              provider: 'mock-primary',
              model: 'orchestrator-pro-v1',
              timestamp: Date.now(),
              stopReason: 'toolUse',
              content: [
                {
                  type: 'toolCall',
                  id: 'lead-dispatch',
                  name: 'dispatch_subagents',
                  arguments: {
                    tasks: [
                      { role: 'table_analyst', title: '利润表 FY19 营收', goal: '提取 FY2019 总营收', startPage: 1, endPage: 1 },
                      { role: 'table_analyst', title: '资产负债表净固定资产', goal: '提取 FY18 与 FY19 净固定资产', startPage: 2, endPage: 2 },
                    ],
                  },
                },
              ],
              usage: zeroUsage,
            },
          };
        }

        if (leadStep === 2) {
          return {
            stopReason: 'stop',
            inputTokens: 400,
            outputTokens: 60,
            cacheReadTokens: 250,
            assistant: {
              role: 'assistant',
              api: 'openai-responses',
              provider: 'mock-primary',
              model: 'orchestrator-pro-v1',
              timestamp: Date.now(),
              stopReason: 'toolUse',
              content: [
                {
                  type: 'toolCall',
                  id: 'lead-calc',
                  name: 'calculate_expression',
                  arguments: {
                    expression: 'round(revenue / avg(ppe_2018, ppe_2019), 2)',
                    variables: { revenue: 6489, ppe_2018: 253, ppe_2019: 282 },
                  },
                },
                {
                  type: 'toolCall',
                  id: 'lead-verify',
                  name: 'verify_answer',
                  arguments: {
                    question: 'Compute FY2019 fixed asset turnover ratio.',
                    draftAnswer: 'FY2019 revenue is $6,489M [p.1]; average net PP&E is $267.5M [p.2]; fixed asset turnover = 24.26x.',
                    claimedPages: [1, 2],
                  },
                },
              ],
              usage: zeroUsage,
            },
          };
        }

        const finalAnswer = 'FY2019 营收为 $6,489M [p.1]，FY2018–FY2019 平均净固定资产为 $267.5M [p.2]，固定资产周转率为 **24.26x**。';
        req.onText(finalAnswer);
        return {
          stopReason: 'stop',
          inputTokens: 450,
          outputTokens: 80,
          cacheReadTokens: 300,
          assistant: {
            role: 'assistant',
            api: 'openai-responses',
            provider: 'mock-primary',
            model: 'orchestrator-pro-v1',
            timestamp: Date.now(),
            stopReason: 'stop',
            content: [{ type: 'text', text: finalAnswer }],
            usage: zeroUsage,
          },
        };
      },
    };

    const harness = new DocumentHarness({
      projectsDir: dir,
      loader: makeFinancialLoader(),
      driverFactory: async () => primaryDriver,
    });
    harness.configure({ profile: null, concurrency: 2 });
    cleanups.push(() => harness.close());

    const store = AgentStore.open(join(dir, 'agent.sqlite'));
    cleanups.push(() => store.close());

    const agent = new DocumentAgent(harness, store, {
      pdfLoader: makeFinancialLoader(),
      workerDriver: async () => workerDriver,
    });

    const opened = (await harness.dispatch(
      {
        protocolVersion: PROTOCOL_VERSION,
        requestId: 'open-1',
        command: { type: 'openDocument', name: 'filing.pdf', data: new Uint8Array([1, 2, 3]) },
      },
      { send() {} },
    )) as CommandResult;
    expect(opened.ok && opened.value?.type === 'opened').toBe(true);
    const docId = opened.ok && opened.value?.type === 'opened' ? opened.value.doc.docId : '';
    const session = store.createSession(docId, 'Multi-Agent Test');

    const events: AgentEvent[] = [];
    const reply = await agent.run(
      {
        sessionId: session.id,
        docId,
        prompt: '计算 FY2019 固定资产周转率并复核数据。',
        multiAgentMode: 'auto',
      },
      (ev) => events.push(ev),
    );

    // 1. True parallel fan-out occurred on workerDriver
    expect(peakWorkerConcurrency).toBe(2);
    expect(workerCalls.length).toBe(4); // 2 workers * 2 turns each
    expect(primaryCalls).toEqual(['lead-1', 'lead-2', 'verifier', 'verifier', 'lead-3']);

    // 2. Live subagent_update SSE events emitted for all 3 subagents (2 workers + 1 verifier)
    const subEvents = events.filter((e): e is Extract<AgentEvent, { type: 'subagent_update' }> => e.type === 'subagent_update');
    const uniqueSubIds = new Set(subEvents.map((e) => e.subagent.id));
    expect(uniqueSubIds.size).toBe(3);

    // 3. Evidence verified inside workers & verifier bubbled cleanly to parent message
    const evPages = (reply.evidencePages ?? []).map((e) => e.pageIndex).sort((a, b) => a - b);
    expect(evPages).toEqual([0, 1]);
    expect(reply.evidencePages?.find((e) => e.pageIndex === 0)?.methods).toContain('verify');

    // 4. Subagents and telemetry persisted in SQLite and reload cleanly
    expect(reply.subagents?.length).toBe(3);
    expect(reply.subagents?.find((s) => s.role === 'verifier')?.verdict).toBe('verified');
    expect(reply.contextStats?.subagentRuns).toBe(2);
    expect(reply.contextStats?.verifierRuns).toBe(1);
    expect(reply.content).toContain('24.26x');

    const reloaded = store.listMessages(session.id);
    const savedAssistant = reloaded.find((m) => m.role === 'assistant');
    expect(savedAssistant?.subagents?.length).toBe(3);
    expect(savedAssistant?.subagents?.find((s) => s.role === 'verifier')?.verdict).toBe('verified');
  });

  it('omits multi-agent orchestration tools when multiAgentMode is off', async () => {
    const dir = makeTmp();
    let seenTools: string[] = [];

    const driver: ModelDriver = {
      provider: 'mock',
      model: 'single-v1',
      async call(req: ModelCall): Promise<ModelCallResult> {
        seenTools = (req.tools ?? []).map((t) => t.name);
        req.onText('单 Agent 直接回复 [p.1]。');
        return {
          stopReason: 'stop',
          inputTokens: 100,
          outputTokens: 20,
          cacheReadTokens: 0,
          assistant: {
            role: 'assistant',
            api: 'openai-responses',
            provider: 'mock',
            model: 'single-v1',
            timestamp: Date.now(),
            stopReason: 'stop',
            content: [{ type: 'text', text: '单 Agent 直接回复 [p.1]。' }],
            usage: zeroUsage,
          },
        };
      },
    };

    const harness = new DocumentHarness({
      projectsDir: dir,
      loader: makeFinancialLoader(),
      driverFactory: async () => driver,
    });
    harness.configure({ profile: null, concurrency: 2 });
    cleanups.push(() => harness.close());

    const store = AgentStore.open(join(dir, 'agent.sqlite'));
    cleanups.push(() => store.close());

    const agent = new DocumentAgent(harness, store, { pdfLoader: makeFinancialLoader() });
    const opened = (await harness.dispatch(
      {
        protocolVersion: PROTOCOL_VERSION,
        requestId: 'open-2',
        command: { type: 'openDocument', name: 'filing.pdf', data: new Uint8Array([1, 2, 3]) },
      },
      { send() {} },
    )) as CommandResult;
    const docId = opened.ok && opened.value?.type === 'opened' ? opened.value.doc.docId : '';
    const session = store.createSession(docId, 'Single Mode');

    await agent.run(
      {
        sessionId: session.id,
        docId,
        prompt: '简单问题',
        multiAgentMode: 'off',
      },
      () => {},
    );

    expect(seenTools).not.toContain('dispatch_subagents');
    expect(seenTools).not.toContain('verify_answer');
    expect(seenTools).toContain('calculate_expression');
  });

  it('grounds table cells with automatic unit conversion and surfaces sibling-row ambiguity warnings (AES p.132 & AWW p.86)', () => {
    const aesP132 = [
      'Consolidated Statements of Operations',
      'Years ended December 31, 2022, 2021, and 2020',
      '2022 2021 2020',
      '(in millions, except per share amounts)',
      'Total revenue 12,617 11,141 9,660',
      'NET INCOME (LOSS) (505) (951) 152',
      'Less: Net loss (income) attributable to noncontrolling interests (41) 542 (106)',
      'NET INCOME (LOSS) ATTRIBUTABLE TO THE AES CORPORATION $ (546) $ (409) $ 46',
    ].join('\n');

    const parsed = parsePageTables(132, aesP132);
    expect(parsed.detectedUnit).toBe('millions');
    expect(parsed.columnHeaders).toEqual(['2022', '2021', '2020']);

    // Binding consolidated NET INCOME (LOSS) automatically surfaces the attributable sibling row (-546)!
    const boundNet = resolveTableCellBinding(
      'net_income',
      { page: 132, row: 'NET INCOME (LOSS)', column: '2022', value: -505 },
      aesP132,
    );
    expect(boundNet.numericValue).toBe(-505);
    expect(boundNet.sourceUnit).toBe('millions');
    expect(boundNet.status).toBe('verified_with_warning');
    expect(boundNet.siblingRows.some((s) => s.value === -546 && s.attributionScope === 'attributable')).toBe(true);
    expect(boundNet.warnings.some((w) => w.includes('-546') || w.includes('(546)'))).toBe(true);

    // Automatic unit normalization: $389M in `(In millions)` table -> 0.389 billions
    const awwP86 = [
      'Consolidated Statements of Cash Flows',
      '(In millions)',
      '2020 2019 2018',
      'Dividends paid (389) (355) (325)',
    ].join('\n');
    const boundDiv = resolveTableCellBinding(
      'dividends_b',
      { page: 86, row: 'Dividends paid', column: '2020', targetUnit: 'billions' },
      awwP86,
    );
    expect(boundDiv.status).toBe('grounded');
    expect(boundDiv.rawNumericValue).toBe(-389);
    expect(boundDiv.numericValue).toBeCloseTo(-0.389, 6);

    // Graceful soft-fallback when a page has non-tabular text
    const fallback = resolveTableCellBinding(
      'custom_metric',
      { page: 5, row: 'Nonexistent Row', value: 42.5, unit: 'millions' },
      'Pure narrative paragraph with no table rows.',
    );
    expect(fallback.status).toBe('unverified_fallback');
    expect(fallback.numericValue).toBe(42.5);
  });

  it('promotes footnote disclosures on detail queries and covers multiple orthogonal evidence facets in Top-5', async () => {
    expect(isDetailNoteQuery('Are there any product categories representing >20% of revenue?')).toBe(true);
    expect(isDetailNoteQuery('What is FY2022 total revenue?')).toBe(false);

    const { facets, years } = extractEvidenceFacets(
      'What is ROA? ROA is defined as: FY2022 net income / average total assets between FY2021 and FY2022. Use statement of income and balance sheet.',
      'What is ROA? ROA is defined as: 2022 net income / average total assets between 2021 and 2022. Use statement of income and balance sheet.',
    );
    expect(facets.length).toBeGreaterThanOrEqual(2);
    expect(years).toEqual(['2022', '2021']);

    const dir = makeTmp();
    const idx = SearchIndex.open(join(dir, 'hybrid-cov.sqlite'));
    cleanups.push(() => idx.close());
    idx.indexPages([
      {
        pageIndex: 0,
        heading: 'Consolidated Statements of Operations',
        text: 'Consolidated Statements of Operations 2022 2021 Net income 1,500 1,200 Total revenue 10,000 9,000',
      },
      {
        pageIndex: 1,
        heading: 'Management Discussion of Net Income Drivers',
        text: 'Net income rose in 2022 due to margin expansion across operations and net income growth.',
      },
      {
        pageIndex: 2,
        heading: 'Consolidated Statements of Operations Supplement',
        text: 'Net income reconciliation and net income summary for 2022 and 2021.',
      },
      {
        pageIndex: 3,
        heading: 'Consolidated Balance Sheets',
        text: 'Consolidated Balance Sheets 2022 2021 Total assets 25,000 23,000 Total liabilities 12,000 11,000',
      },
      {
        pageIndex: 4,
        heading: 'NOTE 15. Segment and Product Category Revenue Disaggregation',
        text: 'NOTE 15. Disaggregation of revenue by product categories: Commercial Aircraft 38%, Defense Services 35%, Global Services 27%.',
      },
    ]);

    const multiHopRes = await hybridSearch(
      idx,
      'What is FY2022 ROA? ROA is defined as: FY2022 net income / average total assets between FY2021 and FY2022.',
      { maxResults: 3, pageCount: 5 },
    );
    const top3Pages = multiHopRes.hits.map((h) => h.pageIndex + 1);
    expect(top3Pages).toContain(1); // Income statement
    expect(top3Pages).toContain(4); // Balance sheet

    const detailRes = await hybridSearch(
      idx,
      'Which product categories represent more than 20% of revenue?',
      { maxResults: 3, pageCount: 5 },
    );
    expect(detailRes.hits[0]?.pageIndex).toBe(4); // NOTE 15 promoted to #1 on detail intent!
  });

  it('runs a truly blind Phase 1 counter-hypothesis check before reconciling against the draft answer', async () => {
    expect(detectCounterHypothesisRisk('Which Best Buy product category performed the best in domestic market?')).toBe(true);
    expect(detectCounterHypothesisRisk('What was FY2022 total revenue in USD millions?')).toBe(false);

    const dir = makeTmp();
    const seenVerifierUserPrompts: string[] = [];
    let leadStep = 0;
    let verifierPhase = 0;

    const driver: ModelDriver = {
      provider: 'mock-blind',
      model: 'blind-v1',
      async call(req: ModelCall): Promise<ModelCallResult> {
        const isVerifier = req.system.includes('Adversarial Fact-Check Verifier Agent');
        const firstUser = String(req.messages?.[0]?.content ?? '');

        if (isVerifier) {
          verifierPhase++;
          seenVerifierUserPrompts.push(firstUser);
          if (verifierPhase === 1) {
            // Phase 1 MUST be blind: must NOT leak Lead's draft answer!
            expect(firstUser).toContain('BLIND COUNTER-HYPOTHESIS PASS');
            expect(firstUser).not.toContain('Computing and Mobile Phones led at 41.3%');
            const blindNote = 'Alternative convention: by comparable sales growth, Entertainment led at +9.0% [p.2].';
            req.onText(blindNote);
            return {
              stopReason: 'stop',
              inputTokens: 100,
              outputTokens: 40,
              cacheReadTokens: 0,
              assistant: {
                role: 'assistant',
                api: 'openai-responses',
                provider: 'mock-blind',
                model: 'blind-v1',
                timestamp: Date.now(),
                stopReason: 'stop',
                content: [{ type: 'text', text: blindNote }],
                usage: zeroUsage,
              },
            };
          }
          // Phase 2 sees both Phase 1 blind findings AND Lead's draft!
          expect(firstUser).toContain('Phase 1 Blind Counter-Hypothesis Findings');
          expect(firstUser).toContain('Computing and Mobile Phones led at 41.3%');
          const auditJson = `\`\`\`json\n${JSON.stringify({
            verdict: 'needs_revision',
            confidence: 0.92,
            verifiedClaims: [{ claim: 'Computing & Mobile Phones share = 41.3%', page: 1, quote: '41.3%' }],
            discrepancies: ['Top-line performance can be measured by revenue share (Computing 41.3%) or growth rate (Entertainment +9.0%).'],
            alternativeInterpretations: [
              { convention: 'Comparable sales growth rate', result: 'Entertainment (+9.0%)', page: 2, flipsConclusion: true },
            ],
            shouldReportDualConventions: true,
            suggestedCorrections: 'Report both revenue share leader (Computing 41.3%) and growth leader (Entertainment +9.0%).',
          })}\n\`\`\``;
          req.onText(auditJson);
          return {
            stopReason: 'stop',
            inputTokens: 150,
            outputTokens: 70,
            cacheReadTokens: 0,
            assistant: {
              role: 'assistant',
              api: 'openai-responses',
              provider: 'mock-blind',
              model: 'blind-v1',
              timestamp: Date.now(),
              stopReason: 'stop',
              content: [{ type: 'text', text: auditJson }],
              usage: zeroUsage,
            },
          };
        }

        leadStep++;
        if (leadStep === 1) {
          return {
            stopReason: 'stop',
            inputTokens: 120,
            outputTokens: 40,
            cacheReadTokens: 0,
            assistant: {
              role: 'assistant',
              api: 'openai-responses',
              provider: 'mock-blind',
              model: 'blind-v1',
              timestamp: Date.now(),
              stopReason: 'toolUse',
              content: [
                {
                  type: 'toolCall',
                  id: 'call-ver-ch',
                  name: 'verify_answer',
                  arguments: {
                    question: 'Which Best Buy product category performed the best in domestic market?',
                    draftAnswer: 'Computing and Mobile Phones led at 41.3% of domestic revenue [p.1].',
                    claimedPages: [1],
                  },
                },
              ],
              usage: zeroUsage,
            },
          };
        }

        const finalText = '按营收占比，Computing and Mobile Phones 居首（41.3%）[p.1]；按同比增速，Entertainment 居首（+9.0%）[p.2]。';
        req.onText(finalText);
        return {
          stopReason: 'stop',
          inputTokens: 180,
          outputTokens: 50,
          cacheReadTokens: 0,
          assistant: {
            role: 'assistant',
            api: 'openai-responses',
            provider: 'mock-blind',
            model: 'blind-v1',
            timestamp: Date.now(),
            stopReason: 'stop',
            content: [{ type: 'text', text: finalText }],
            usage: zeroUsage,
          },
        };
      },
    };

    const harness = new DocumentHarness({
      projectsDir: dir,
      loader: makeFinancialLoader(),
      driverFactory: async () => driver,
    });
    harness.configure({ profile: null, concurrency: 2 });
    cleanups.push(() => harness.close());

    const store = AgentStore.open(join(dir, 'blind.sqlite'));
    cleanups.push(() => store.close());
    const agent = new DocumentAgent(harness, store, { pdfLoader: makeFinancialLoader() });

    const opened = (await harness.dispatch(
      {
        protocolVersion: PROTOCOL_VERSION,
        requestId: 'open-blind',
        command: { type: 'openDocument', name: 'bestbuy.pdf', data: new Uint8Array([1, 2, 3]) },
      },
      { send() {} },
    )) as CommandResult;
    const docId = opened.ok && opened.value?.type === 'opened' ? opened.value.doc.docId : '';
    const session = store.createSession(docId, 'Blind Verifier');

    const reply = await agent.run(
      {
        sessionId: session.id,
        docId,
        prompt: 'Which Best Buy product category performed the best in domestic market?',
      },
      () => {},
    );

    expect(verifierPhase).toBe(2);
    expect(seenVerifierUserPrompts.length).toBe(2);
    expect(reply.content).toContain('41.3%');
    expect(reply.content).toContain('+9.0%');
  });

  it('filters out removed evidence pages cleanly across metadata, outline, and text extraction in counterfactual loader', async () => {
    const filteredLoader = createFilteredPagesDocumentLoader(makeFinancialLoader(), new Set([1]));
    const opened = await filteredLoader.load(new Uint8Array([1]), 'cf.pdf');
    try {
      expect(opened.pages.length).toBe(1);
      expect(opened.pages[0]?.index).toBe(0);
      expect(opened.nativeOutline?.length).toBe(1);
      expect(opened.nativeOutline?.[0]?.title).toContain('Balance Sheets');
      expect(opened.nativeOutline?.[0]?.pageIndex).toBe(0);
      const txt = await opened.extractPageText?.(0);
      expect(txt).toContain('Balance Sheets');
      expect(txt).not.toContain('6,489');
    } finally {
      await opened.close();
    }
  });
});
