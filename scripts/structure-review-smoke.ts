/** Scripted structural repair on a real, read-only paper snapshot; zero cloud requests. */
import { app, BrowserWindow } from 'electron';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { isTranslatable, segmentsText, type DocumentSnapshot } from '@babelpaper/core';
import { reviewDefects } from '../packages/engine/src/layout/reviewDefects';
import { makeTargetInput } from '../packages/engine/src/layout/targetPlan';
import { planBlock } from '../packages/engine/src/translation/plan';
import { fakeTranslation } from '../packages/engine/src/providers/FakeModelDriver';
import { renderEvidence } from '../packages/desktop/src/main/evidenceRenderer';
import { pdfLoader, createAnalysisState } from '../packages/engine/src/pdf/source';

let host: BrowserWindow | undefined;
async function run() {
  const root = resolve(process.argv[2]!);
  const corpus = resolve(root, 'scratch/corpus-live-2026-10-12-1791748664778');
  const baseline = resolve(root, 'scratch/review-compare-2026-10-13/ordinary/baseline-snapshot.json');
  const raw = readFileSync(baseline); const snapshot = JSON.parse(raw.toString()) as DocumentSnapshot;
  const sourceSnapshot = resolve(corpus, 'paper-12-3bf796aa/snapshot.json');
  const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
  const sourceHash = digest(readFileSync(sourceSnapshot));
  const output = resolve(root, `scratch/structure-review-smoke-${Date.now()}`);
  mkdirSync(resolve(output, 'profile'), { recursive: true });
  app.setPath('userData', resolve(output, 'profile')); await app.whenReady();
  host = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
  const paper = JSON.parse(readFileSync(resolve(corpus, 'paper-12-3bf796aa/report.json'), 'utf8'));
  const data = new Uint8Array(readFileSync(paper.file));
  const source = await pdfLoader.load(data, paper.name);
  try {
    const fresh = await source.analyzePage(0, createAnalysisState());
    const frontMatter = fresh.filter(block => /^(?:Abstract\.|Keywords:)/.test(block.sourceText));
    assert.equal(frontMatter.length, 2);
    assert(frontMatter.every(block => isTranslatable(block.kind)), 'Fresh parsing must keep abstract and keywords translatable');
  } finally { await source.close(); }
  const blocks = snapshot.pageBlocks[0]!;
  const omitted = blocks.filter(block => /^(?:Abstract\.|Keywords:)/.test(block.sourceText));
  assert.equal(omitted.length, 2); assert(omitted.every(block => block.kind === 'authors'));
  const plans = new Map(blocks.filter(block => isTranslatable(block.kind)).map(block => [block.id, planBlock(block,
    label => blocks.find(b => b.label === label && ['figure', 'table'].includes(b.kind))?.id ?? null, snapshot.glossary)]));
  const inputs = (['faithful', 'reading'] as const).map(mode => makeTargetInput({ docId: snapshot.doc.docId, pageIndex: 0, mode,
    width: snapshot.pages[0]!.width, height: snapshot.pages[0]!.height, blocks,
    translations: blocks.filter(block => isTranslatable(block.kind)).map(block => ({ nodeId: block.id,
      revisionId: snapshot.translations[block.id]!.activeRevisionId!, text: segmentsText(snapshot.translations[block.id]!.segments) })) }));
  let calls = 0;
  const candidate = await reviewDefects({ snapshot, plans, inputs, provider: 'offline', model: 'scripted-structure-repair', signal: AbortSignal.timeout(120_000), progress() {},
    render: (state, request) => renderEvidence({ data, snapshot: state, request }, AbortSignal.timeout(30_000), resolve(output, 'evidence')),
    call: async request => {
      calls++; const task = JSON.parse(request.messages![0]!.content as string);
      const first = !request.messages!.some(message => message.role === 'assistant');
      const focus = task.currentPage.blocks.filter((block: { nodeId: string }) => task.focus?.nodeIds.includes(block.nodeId));
      const name = task.phase === 'scan' ? 'finish_scan' : first ? 'propose_revision' : 'finish_review';
      const args = task.phase === 'scan' ? { summary: 'Empty scan deliberately exercises independent coverage detection', defects: [] }
        : first ? { structure: focus.map((block: { nodeId: string }) => ({ nodeId: block.nodeId, kind: 'paragraph' })),
          translations: focus.map((block: { nodeId: string; sentences: Array<{ id: string; source: string }> }) => ({ nodeId: block.nodeId,
            sentences: block.sentences.map(sentence => ({ sentenceId: sentence.id, target: fakeTranslation(sentence.source) })) })) }
        : { summary: 'Scripted verification; translation quality is not evaluated', unresolved: [] };
      return { stopReason: 'stop', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, assistant: {
        role: 'assistant', api: 'openai-completions', provider: 'offline', model: 'scripted', timestamp: Date.now(), stopReason: 'toolUse',
        content: [{ type: 'toolCall', id: `call-${calls}`, name, arguments: args }],
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } };
    } });
  const changed = new Map(candidate.blocks!.map(block => [block.id, block]));
  const translations = { ...snapshot.translations };
  for (const [id, segments] of candidate.segments) translations[id] = { state: 'committed', segments };
  const state: DocumentSnapshot = { ...snapshot, translations, pageBlocks: snapshot.pageBlocks.map(page => page?.map(block => changed.get(block.id) ?? block) ?? null), targetLayouts: candidate.plans };
  assert.equal(changed.size, 2);
  for (const block of omitted) {
    assert.equal(changed.get(block.id)!.kind, 'paragraph');
    assert.deepEqual(changed.get(block.id)!.bbox, block.bbox);
    assert.equal(candidate.segments.get(block.id)!.length, candidate.translationPlans!.get(block.id)!.sentences.length);
  }
  for (const mode of ['faithful', 'reading'] as const) {
    const image = await renderEvidence({ data, snapshot: state, request: { pageIndex: 0, mode } }, AbortSignal.timeout(30_000), resolve(output, 'final'));
    for (const block of omitted) assert(image.nodes.some(node => node.nodeId === block.id), 'New translation must appear in actual renderer');
  }
  assert.equal(digest(readFileSync(baseline)), digest(raw));
  assert.equal(digest(readFileSync(sourceSnapshot)), sourceHash);
  assert(existsSync(resolve(corpus, 'STOP')));
  writeFileSync(resolve(output, 'candidate-snapshot.json'), JSON.stringify(state));
  const report = { passed: true, calls, cloudCalls: 0, freshParseVerified: true, sourceUnchanged: true, corpusStopped: true, nodeIds: [...changed.keys()],
    limitation: 'Deterministic fake translations verify structure, protected tokens and real rendering only; not model accuracy, translation quality or cloud latency.' };
  writeFileSync(resolve(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ...report, output }));
}
run().then(() => { host?.destroy(); app.quit(); }).catch(error => { console.error(error); host?.destroy(); app.exit(1); });
