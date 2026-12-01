/** Real renderer replay of a scripted agent; frozen source papers remain read-only. */
import { app, BrowserWindow, net } from 'electron';
import { readFileSync, writeFileSync, mkdirSync, existsSync, copyFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { isTranslatable, segmentsText, type DocumentSnapshot } from '@babelpaper/core';
import { reviewBatch } from '../packages/engine/src/layout/reviewBatch';
import { makeTargetInput, validateTargetPlan } from '../packages/engine/src/layout/targetPlan';
import { planBlock } from '../packages/engine/src/translation/plan';
import { renderEvidence } from '../packages/desktop/src/main/evidenceRenderer';
import { getApiKey } from '../packages/desktop/src/main/settings';
import { PiModelDriver } from '../packages/engine/src/providers/PiModelDriver';
import { DEFAULT_SETTINGS, type ModelSettings } from '../packages/desktop/src/shared/ipc';

let host: BrowserWindow | undefined;
async function run() {
  const root = resolve(process.argv[2]!);
  const live = process.argv.includes('--live');
  const corpus = resolve(root, 'scratch/corpus-live-2026-10-12-1791748664778');
  const paperDir = resolve(corpus, 'paper-02-a9abc846');
  const raw = readFileSync(resolve(paperDir, 'snapshot.json'));
  const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
  const snapshot: DocumentSnapshot = JSON.parse(raw.toString());
  const output = resolve(root, `scratch/layout-agent-${live ? 'live' : 'smoke'}-${Date.now()}`);
  mkdirSync(resolve(output, 'profile'), { recursive: true });
  let liveSettings: ModelSettings | undefined;
  if (live) {
    const credentialProfile = resolve(app.getPath('appData'), '@babelpaper/desktop');
    const saved = JSON.parse(readFileSync(resolve(credentialProfile, 'settings.json'), 'utf8'));
    liveSettings = { ...DEFAULT_SETTINGS.model, ...saved.model };
    const encrypted = JSON.parse(readFileSync(resolve(credentialProfile, 'secrets.json'), 'utf8'))[liveSettings.provider]; assert(encrypted);
    writeFileSync(resolve(output, 'profile/secrets.json'), JSON.stringify({ [liveSettings.provider]: encrypted }));
    copyFileSync(resolve(credentialProfile, 'Local State'), resolve(output, 'profile/Local State'));
  }
  app.setPath('userData', resolve(output, 'profile')); await app.whenReady();
  host = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
  const liveKey = liveSettings ? getApiKey(liveSettings.provider) : null;
  if (live) assert(liveKey, 'Could not decrypt selected model credential');
  const liveDriver = liveSettings ? await PiModelDriver.create({ ...liveSettings, model: liveSettings.layoutModel, apiKey: liveKey! },
    { fetch: net.fetch.bind(net) as typeof fetch }) : null;
  const data = new Uint8Array(readFileSync(JSON.parse(readFileSync(resolve(paperDir, 'report.json'), 'utf8')).file));
  const pageIndex = 2; const blocks = snapshot.pageBlocks[pageIndex]!;
  const caption = blocks.find(block => block.kind === 'caption' && block.captionOf)!;
  const figure = blocks.find(block => block.id === caption.captionOf)!; assert(figure);
  const input = makeTargetInput({ docId: snapshot.doc.docId, pageIndex, mode: 'reading', width: snapshot.pages[pageIndex]!.width,
    height: snapshot.pages[pageIndex]!.height, blocks, translations: blocks.filter(block => isTranslatable(block.kind)).map(block => ({ nodeId: block.id,
      revisionId: snapshot.translations[block.id]!.activeRevisionId!, text: segmentsText(snapshot.translations[block.id]!.segments) })) });
  const brokenOrder = [...blocks.filter(block => block.id !== caption.id).map(block => block.id), caption.id];
  assert(brokenOrder.indexOf(caption.id) - brokenOrder.indexOf(figure.id) > 1);
  const initial = validateTargetPlan(JSON.stringify({ rules: [], readingOrder: brokenOrder }), input, 'offline', 'scripted');
  snapshot.targetLayouts = [...snapshot.targetLayouts.filter(plan => !(plan.pageIndex === pageIndex && plan.mode === 'reading')), initial];
  const before = await renderEvidence({ data, snapshot, request: { pageIndex, mode: 'reading', scale: 1 } }, AbortSignal.timeout(30000), resolve(output, 'before'));
  assert(before.layoutDiagnostics?.some(issue => issue.code === 'detached-caption' && issue.nodeIds.includes(caption.id)), 'Detached-caption measurement absent');
  const plans = new Map(blocks.filter(block => isTranslatable(block.kind)).map(block => [block.id, planBlock(block, label => blocks.find(b => b.label === label && ['figure', 'table'].includes(b.kind))?.id ?? null)]));
  const events: unknown[] = []; const attempts: unknown[] = []; let calls = 0;
  const started = Date.now(); const signal = AbortSignal.timeout(live ? 600000 : 150000);
  const actions = [{ action: 'move_after', pageIndex, mode: 'reading', nodeId: caption.id, anchorId: figure.id },
    { action: 'keep_with_next', pageIndex, mode: 'reading', nodeId: figure.id, anchorId: caption.id }];
  const candidate = await reviewBatch({ snapshot, plans, inputs: [input], provider: liveDriver?.provider ?? 'offline', model: liveDriver?.model ?? 'scripted-layout-agent',
    focus: { nodeIds: [caption.id, figure.id], issues: ['Measured detached-caption: other content separates this caption from its associated figure. Restore adjacency in reading mode and keep the pair together. Source text and translations must remain unchanged.'], complex: false, maxTurns: live ? 6 : 5 },
    limits: liveSettings ? { ...liveSettings.executionLimits, requestTimeoutMs: 180000 }
      : { reasoningPolicy: 'fixed', reviewReasoningEffort: 'low', requestTimeoutMs: 45000, reviewMaxOutputTokens: 64000 },
    signal, progress() {},
    render: async (state, request) => {
      const image = await renderEvidence({ data, snapshot: state, request }, AbortSignal.timeout(30000), resolve(output, 'evidence'));
      events.push({ readingOrder: state.targetLayouts.find(plan => plan.pageIndex === pageIndex && plan.mode === 'reading')?.readingOrder,
        diagnostics: image.layoutDiagnostics, request }); return image;
    },
    call: async request => {
      calls++;
      if (liveDriver) {
        const beforeCall = Date.now();
        const result = await liveDriver.call({ ...request, signal, onText() {} });
        attempts.push({ number: calls, elapsedMs: Date.now() - beforeCall, stopReason: result.stopReason, error: result.error,
          reasoningEffort: request.reasoningEffort, inputTokens: result.inputTokens, outputTokens: result.outputTokens,
          tools: result.assistant?.content.filter(part => part.type === 'toolCall') });
        writeFileSync(resolve(output, 'attempts.json'), JSON.stringify(attempts, null, 2).replaceAll(liveKey!, '[REDACTED]'));
        return result;
      }
      const name = calls === 1 ? 'get_layout_diagnostics' : calls === 2 || calls === 4 ? 'apply_layout_actions' : calls === 3 ? 'undo_revision' : 'finish_review';
      const args = name === 'get_layout_diagnostics' ? { pageIndex, mode: 'reading' }
        : name === 'apply_layout_actions' ? { actions } : name === 'undo_revision' ? {} : { summary: 'Scripted candidate inspected; model quality is not evaluated.', unresolved: [] };
      return { stopReason: 'stop', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, assistant: { role: 'assistant', api: 'openai-completions', provider: 'offline', model: 'scripted',
        timestamp: Date.now(), stopReason: 'toolUse', content: [{ type: 'toolCall', id: `call-${calls}`, name, arguments: args }],
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } };
    } });
  const plan = candidate.plans[0]!;
  assert.equal(plan.readingOrder![plan.readingOrder!.indexOf(figure.id) + 1], caption.id);
  assert.equal(plan.rules.find(rule => rule.nodeId === figure.id)?.keepWithNext, caption.id);
  assert.equal(candidate.segments.size, 0); assert.equal(candidate.blocks!.length, 0);
  const state = { ...snapshot, targetLayouts: [...snapshot.targetLayouts.filter(p => !(p.pageIndex === pageIndex && p.mode === 'reading')), plan] };
  const after = await renderEvidence({ data, snapshot: state, request: { pageIndex, mode: 'reading', nodeIds: [figure.id, caption.id], scale: 1.5 } }, AbortSignal.timeout(30000), resolve(output, 'after'));
  assert(!after.layoutDiagnostics?.some(issue => issue.code === 'detached-caption' && issue.nodeIds.includes(caption.id)));
  const geometry = [...after.geometry!].sort((a, b) => a.rect[1] - b.rect[1]);
  assert.equal(geometry[geometry.findIndex(node => node.nodeId === figure.id) + 1]?.nodeId, caption.id);
  assert.equal(digest(readFileSync(resolve(paperDir, 'snapshot.json'))), digest(raw));
  assert(existsSync(resolve(corpus, 'STOP')));
  writeFileSync(resolve(output, 'candidate-snapshot.json'), JSON.stringify(state));
  const report = { passed: true, provider: liveDriver?.provider ?? 'offline', model: liveDriver?.model ?? 'scripted', reasoningEffort: liveSettings?.executionLimits?.reviewReasoningEffort ?? 'low',
    calls, cloudCalls: live ? calls : 0, elapsedMs: Date.now() - started, sourceUnchanged: true, corpusStopped: true, figureId: figure.id, captionId: caption.id,
    beforeReadingOrder: brokenOrder, afterReadingOrder: plan.readingOrder, events,
    limitation: live ? 'One synthetic caption-order defect on a real paper, using the saved provider/model/reasoning and <=6 calls. Geometry independently checked. Does not certify full-document quality or general model capability.'
      : 'Scripted intent/undo replay verifies actual rendering and geometry, not autonomous model quality, translation quality or cloud latency.' };
  writeFileSync(resolve(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: true, calls, cloudCalls: live ? calls : 0, elapsedMs: Date.now() - started, sourceUnchanged: true, corpusStopped: true, output }));
}
run().then(() => { host?.destroy(); app.quit(); }).catch(error => { console.error(error); host?.destroy(); app.exit(1); });
