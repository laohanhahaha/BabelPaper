import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, type Block, type EngineMessage } from '@babelpaper/core';
import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai';
import {
  DocumentAgent,
  DocumentHarness,
  ManagedLibrary,
  SearchIndex,
  SkillRegistry,
  type AgentEvent,
  type DocumentLoader,
  type ModelCall,
  type ModelCallResult,
  type ModelDriver,
} from '../src/index';

function makeFakeAssistant(text: string, toolCalls: ToolCall[] = []): AssistantMessage {
  return {
    role: 'assistant',
    api: 'openai-responses',
    provider: 'openai',
    model: 'test-agent-model',
    timestamp: Date.now(),
    stopReason: toolCalls.length > 0 ? 'toolUse' : 'stop',
    content: [...(text ? [{ type: 'text' as const, text }] : []), ...toolCalls],
    usage: {
      input: 120,
      output: 40,
      cacheRead: 80,
      cacheWrite: 0,
      totalTokens: 160,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

function makeTempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'bp-m5-'));
  return {
    dir,
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
      } catch {
        // Ignore Windows SQLite WAL handle lag.
      }
    },
  };
}

describe('M5: multi-paper Research Workspaces, cross-doc Agent search, and /compare skill', () => {
  it('persists multi-paper Research Workspaces and registers built-in /compare skill', () => {
    const { dir, cleanup } = makeTempDir();
    try {
      const lib = ManagedLibrary.open(dir);
      try {
        const ws = lib.store.upsertResearchWorkspace({
          title: 'Attention vs ResNet Study',
          researchQuestion: 'Compare architecture depth, inductive bias, and ImageNet/WMT benchmarks.',
          docIds: ['doc-a', 'doc-b', 'doc-a'],
        });
        expect(ws.docIds).toEqual(['doc-a', 'doc-b']);
        expect(lib.store.listResearchWorkspaces()).toHaveLength(1);

        const registry = new SkillRegistry({ store: lib.store, skillsDir: join(dir, 'skills') });
        const compare = registry.getSkill('multi-paper-compare');
        expect(compare).not.toBeNull();
        expect(compare?.slashCommand).toBe('/compare');
        expect(registry.detectExplicitSlashSkill('/compare 对比这两篇论文')?.skill.id).toBe('multi-paper-compare');

        expect(lib.store.deleteResearchWorkspace(ws.id)).toBe(true);
        expect(lib.store.listResearchWorkspaces()).toHaveLength(0);
      } finally {
        lib.close();
      }
    } finally {
      cleanup();
    }
  });

  it('injects active Research Workspace context into DocumentAgent and executes search_workspace_papers + comparison artifact', async () => {
    const { dir, cleanup } = makeTempDir();
    try {
      const lib = ManagedLibrary.open(join(dir, 'library'));
      try {
        const loader: DocumentLoader = {
          async load(_bytes, fileName) {
            const isB = fileName.includes('resnet');
            const blocks: Block[] = [
              {
                id: isB ? 'b-res-0' : 'b-att-0',
                kind: 'paragraph',
                pageIndex: 0,
                order: 0,
                bbox: [40, 40, 500, 100],
                fontSize: 11,
                sourceText: isB
                  ? 'ResNet-152 achieves 3.57% top-5 error on ImageNet using residual skip connections.'
                  : 'Transformer achieves 28.4 BLEU on WMT 2014 English-to-German using multi-head self-attention.',
                lines: [],
              },
            ];
            return {
              title: isB ? 'Deep Residual Learning' : 'Attention Is All You Need',
              pages: [{ index: 0, width: 600, height: 800 }],
              async analyzePage() {
                return blocks;
              },
              async close() {},
            };
          },
        };

        let turn = 0;
        let capturedFirstTurnUserText = '';
        const mockDriver: ModelDriver = {
          provider: 'openai',
          model: 'test-agent-model',
          async call(input: ModelCall): Promise<ModelCallResult> {
            turn++;
            if (turn === 1) {
              const lastMsg = input.messages?.[input.messages.length - 1];
              capturedFirstTurnUserText =
                typeof lastMsg?.content === 'string'
                  ? lastMsg.content
                  : Array.isArray(lastMsg?.content)
                    ? lastMsg.content.map((c) => ('text' in c ? c.text : '')).join('\n')
                    : input.user;
              const assistant = makeFakeAssistant('', [
                {
                  type: 'toolCall',
                  id: 'tc-1',
                  name: 'search_workspace_papers',
                  arguments: { query: 'ImageNet BLEU residual attention' },
                },
              ]);
              return { stopReason: 'stop', inputTokens: 100, outputTokens: 25, cacheReadTokens: 0, assistant };
            }
            if (turn === 2) {
              const assistant = makeFakeAssistant('', [
                {
                  type: 'toolCall',
                  id: 'tc-2',
                  name: 'create_artifact',
                  arguments: {
                    title: '多论文条件对齐对比矩阵',
                    kind: 'comparison',
                    markdown: '| 论文 | 指标 | 溯源 |\n|---|---|---|\n| Transformer | 28.4 BLEU | [p.1] |\n| ResNet-152 | 3.57% top-5 error | [doc:doc-resnet p.1] |',
                    citations: [1],
                  },
                },
              ]);
              return { stopReason: 'stop', inputTokens: 150, outputTokens: 60, cacheReadTokens: 80, assistant };
            }
            const finalText = '已完成专题两篇论文的跨文献对比矩阵，请查看右侧对比产物。';
            input.onText?.(finalText);
            return {
              stopReason: 'stop',
              inputTokens: 180,
              outputTokens: 30,
              cacheReadTokens: 120,
              assistant: makeFakeAssistant(finalText),
            };
          },
        };

        const harness = new DocumentHarness({
          projectsDir: lib.docsDir,
          resolveProjectPath: (id) => lib.projectDbPath(id),
          resolveSearchIndexPath: (id) => lib.searchIndexPath(id),
          loader,
          driverFactory: async () => mockDriver,
        });
        harness.configure({
          profile: { provider: 'openai', model: 'test-agent-model', baseUrl: '', apiKey: 'test-key' },
          concurrency: 1,
        });

        const events: EngineMessage[] = [];
        const openA = await harness.dispatch(
          {
            protocolVersion: PROTOCOL_VERSION,
            requestId: 'open-a',
            command: { type: 'openDocument', name: 'attention.pdf', data: new Uint8Array([37, 80, 68, 70, 1]) },
          },
          { send: (m) => events.push(m) },
        );
        expect(openA.ok).toBe(true);
        const docAId = openA.value?.type === 'opened' ? openA.value.doc.docId : '';
        lib.store.upsertDocument({
          docId: docAId,
          fileName: 'attention.pdf',
          title: 'Attention Is All You Need',
          pageCount: 1,
          sizeBytes: 5,
        });
        const idxA = SearchIndex.open(lib.searchIndexPath(docAId));
        idxA.indexPages([
          { pageIndex: 0, heading: 'Results', text: 'Transformer achieves 28.4 BLEU on WMT 2014 using self-attention.' },
        ]);
        idxA.close();

        // Add sibling paper B to managed library with its own search index.
        const docBId = 'doc-resnet';
        lib.store.upsertDocument({
          docId: docBId,
          fileName: 'resnet.pdf',
          title: 'Deep Residual Learning',
          pageCount: 1,
          sizeBytes: 5,
        });
        const idxB = SearchIndex.open(lib.searchIndexPath(docBId));
        idxB.indexPages([
          { pageIndex: 0, heading: 'Experiments', text: 'ResNet-152 achieves 3.57% top-5 error on ImageNet using residual skip connections.' },
        ]);
        idxB.close();

        const ws = lib.store.upsertResearchWorkspace({
          title: '经典深度学习架构对比',
          researchQuestion: '对比注意力机制与残差网络的核心指标',
          docIds: [docAId, docBId],
        });

        const agent = new DocumentAgent(harness, lib.store, { library: lib, pdfLoader: loader });
        const session = lib.store.createSession(docAId, '专题对比会话');
        const agentEvents: AgentEvent[] = [];

        await agent.run(
          {
            sessionId: session.id,
            docId: docAId,
            workspaceId: ws.id,
            prompt: '/compare 对比专题里的两篇论文',
            multiAgentMode: 'off',
          },
          (ev) => agentEvents.push(ev),
        );

        expect(capturedFirstTurnUserText).toContain('经典深度学习架构对比');
        expect(capturedFirstTurnUserText).toContain('Deep Residual Learning');
        expect(capturedFirstTurnUserText).toContain('/compare');

        const toolEnds = agentEvents.filter((e) => e.type === 'tool_end');
        expect(toolEnds.some((e) => e.type === 'tool_end' && e.trace.name === 'search_workspace_papers' && e.trace.status === 'done')).toBe(true);
        const artSaved = agentEvents.find((e) => e.type === 'artifact_saved');
        expect(artSaved?.type === 'artifact_saved' && artSaved.artifact.kind).toBe('comparison');

        await harness.close();
      } finally {
        lib.close();
      }
    } finally {
      cleanup();
    }
  });
});
