/** Deterministic regression replay on saved real failures. No model provider or network client is constructed. */
import { readFileSync, readdirSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { isTranslatable, segmentsText, type DocumentSnapshot } from '@babelpaper/core';
import { reviewDefects } from '../packages/engine/src/layout/reviewDefects';
import { makeTargetInput } from '../packages/engine/src/layout/targetPlan';
import { planBlock } from '../packages/engine/src/translation/plan';

const root = resolve(process.argv[2]!);
const batch = resolve(root, process.argv[3] ?? 'scratch/corpus-live-2026-10-12-1791748664778');
const output = resolve(root, 'scratch', `defect-replay-${Date.now()}`);
mkdirSync(output, { recursive: true });
const cases = [
  { id: 'paper-03-f933ac3b', kind: 'protected-object', pattern: /superscript exponents/i },
  { id: 'paper-07-df9cf583', kind: 'source-structure', pattern: /classified as 'footer'/i },
  { id: 'paper-24-7bba7e0e', kind: 'table-structure', pattern: /Table 7.*linear sequence/i },
];
const results = [];
for (const test of cases) {
  const directory = resolve(batch, test.id);
  const original = readFileSync(resolve(directory, 'snapshot.json'));
  const snapshot = JSON.parse(original.toString()) as DocumentSnapshot;
  const report = JSON.parse(readFileSync(resolve(directory, 'report.json'), 'utf8'));
  const finding = report.unresolved.find((issue: { issue: string }) => test.pattern.test(issue.issue));
  assert(finding, `Recorded failure missing: ${test.id}`);
  const pageIndex = finding.page - 1;
  const blocks = snapshot.pageBlocks[pageIndex]!;
  const mentioned = blocks.find(block => finding.issue.includes(block.id.slice(0, 8)));
  const block = mentioned ?? blocks.find(block => test.kind === 'source-structure' ? block.kind === 'footer' : isTranslatable(block.kind));
  assert(block, 'Replay anchor absent');
  const inputs = (['faithful', 'reading'] as const).map(mode => makeTargetInput({ docId: snapshot.doc.docId, pageIndex, mode,
    width: snapshot.pages[pageIndex]!.width, height: snapshot.pages[pageIndex]!.height, blocks,
    translations: blocks.filter(b => isTranslatable(b.kind)).map(b => ({ nodeId: b.id, revisionId: snapshot.translations[b.id]!.activeRevisionId!, text: segmentsText(snapshot.translations[b.id]!.segments) })) }));
  let calls = 0; let images = 0;
  const modelInputs: Array<{ phase: string; reasoningEffort?: string; textChars: number }> = [];
  const cached = readdirSync(resolve(directory, 'evidence')).filter(name => name.endsWith('.json')).sort().reverse();
  const candidate = await reviewDefects({ inputs, snapshot, plans: new Map(blocks.filter(b => isTranslatable(b.kind)).map(b => [b.id, planBlock(b, () => null)])),
    provider: 'offline-replay', model: 'recorded-failure', signal: new AbortController().signal, progress() {},
    render: async (_state, request) => {
      const file = cached.find(name => name.includes(`-p${request.pageIndex}-${request.mode}`) && !JSON.parse(readFileSync(resolve(directory, 'evidence', name), 'utf8')).request.region);
      assert(file, `Cached screenshot missing: ${request.pageIndex}/${request.mode}`);
      images++;
      const metadata = JSON.parse(readFileSync(resolve(directory, 'evidence', file), 'utf8'));
      return { ...metadata, data: readFileSync(resolve(directory, 'evidence', file.replace(/\.json$/, '.png'))).toString('base64'), mimeType: 'image/png' };
    },
    call: async request => {
      calls++;
      const task = JSON.parse(request.messages![0]!.content as string);
      modelInputs.push({ phase: task.phase, reasoningEffort: request.reasoningEffort,
        textChars: request.messages!.reduce((n, m) => n + (typeof m.content === 'string' ? m.content.length : m.content.filter(c => c.type === 'text').map(c => c.text).join('').length), 0) });
      return { stopReason: 'stop', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, assistant: {
        role: 'assistant', api: 'openai-completions', provider: 'offline-replay', model: 'recorded-failure', timestamp: Date.now(), stopReason: 'toolUse',
        content: [{ type: 'toolCall', id: 'recorded-scan', name: task.phase === 'scan' ? 'finish_scan' : 'finish_review', arguments: task.phase === 'scan'
          ? { summary: 'Replay of a previously reported defect; no new quality judgement',
            defects: [{ nodeIds: [block.id], mode: test.kind === 'source-structure' ? 'faithful' : finding.mode, kind: test.kind, description: finding.issue }] }
          : { summary: 'Routing replay only; no candidate rendered', unresolved: ['Offline replay leaves repair unverified'] } }],
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } };
    } });
  assert.equal(candidate.segments.size, 0);
  const expected = test.kind === 'source-structure' ? 'unresolved' : 'unsupported';
  assert(candidate.reports.some(r => r.defects?.some(d => d.kind === test.kind && d.status === expected) && r.unresolved.length));
  const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
  assert.equal(digest(readFileSync(resolve(directory, 'snapshot.json'))), digest(original));
  results.push({ paper: report.name, kind: test.kind, page: pageIndex + 1, nodeId: block.id, recordedFinding: finding.issue,
    calls, images, repairCalls: modelInputs.filter(input => input.phase === 'repair').length, modelInputs, preservedSnapshot: true });
}
const result = { passed: true, cloudCalls: 0, stoppedBatchUntouched: existsSync(resolve(batch, 'STOP')), cases: results,
  limitation: 'Recorded defect labels and cached screenshots drive deterministic responses. This checks routing and preservation, not model accuracy or wall-clock improvement.' };
writeFileSync(resolve(output, 'report.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify({ passed: true, cases: results.length, cloudCalls: 0, report: resolve(output, 'report.json') }));
