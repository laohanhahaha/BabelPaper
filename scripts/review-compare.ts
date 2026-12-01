/** Bounded paid-model comparison. Reads the stopped corpus; never opens a writable user project. */
import { app, BrowserWindow, net } from 'electron';
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync, renameSync, copyFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { isTranslatable, normalizeModelExecutionLimits, segmentsText, mapSpan,
  type DocumentSnapshot, type EvidenceRequest, type RenderedEvidence } from '@babelpaper/core';
import { PiModelDriver, type ModelProfile } from '@babelpaper/engine';
import { reviewDefects } from '../packages/engine/src/layout/reviewDefects';
import { makeTargetInput } from '../packages/engine/src/layout/targetPlan';
import type { TranslationPlan } from '../packages/engine/src/translation/plan';
import { renderEvidence } from '../packages/desktop/src/main/evidenceRenderer';
import { getApiKey } from '../packages/desktop/src/main/settings';
import { runBounded } from './bounded-pool.mjs';

let host: BrowserWindow | null = null;
async function run() {
  const root = resolve(process.argv[2]!);
  const option = (name: string, fallback: string) => { const index = process.argv.indexOf(name); return index >= 0 ? process.argv[index + 1]! : fallback; };
  const corpus = resolve(root, option('--corpus', 'scratch/corpus-live-2026-10-12-1791748664778'));
  const output = resolve(root, option('--output', `scratch/review-compare-${Date.now()}`));
  const callLimit = 4; const caseDeadlineMs = 240_000;
  const reasoningEffort = option('--reasoning-effort', 'low');
  if (!['low', 'medium', 'high'].includes(reasoningEffort)) throw new Error('Invalid reasoning effort');
  const policies = [...new Set(option('--policies', 'adaptive').split(','))];
  if (!policies.length || policies.some(policy => !['fixed', 'adaptive'].includes(policy))) throw new Error('Invalid reasoning policies');
  if (existsSync(resolve(output, 'batch.json'))) throw new Error('Comparison output already contains a batch; choose a new output directory');
  mkdirSync(resolve(output, 'profile'), { recursive: true });
  // Copy only the existing encrypted StepFun slot. No plaintext credential is persisted or passed in argv.
  const encrypted = JSON.parse(readFileSync(resolve(corpus, 'electron-profile/secrets.json'), 'utf8')).stepfun;
  if (!encrypted) throw new Error('Encrypted StepFun credential absent');
  writeFileSync(resolve(output, 'profile/secrets.json'), JSON.stringify({ stepfun: encrypted }));
  // Windows Chromium encrypts strings with a profile-specific master key protected by DPAPI.
  // Preserve its encrypted Local State alongside the encrypted secret; no decryption output is written.
  copyFileSync(resolve(corpus, 'electron-profile/Local State'), resolve(output, 'profile/Local State'));
  app.setPath('userData', resolve(output, 'profile')); await app.whenReady();
  host = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
  const apiKey = getApiKey('stepfun'); if (!apiKey) throw new Error('StepFun credential could not be decrypted');
  const profile = JSON.parse(readFileSync(resolve(corpus, 'profile.json'), 'utf8')) as ModelProfile;
  if (profile.model !== 'step-5-preview' || new URL(profile.baseUrl).hostname !== 'api.stepfun.com') throw new Error('Unexpected Step 5 profile');
  profile.apiKey = apiKey;
  const clean = (value: string) => value.replaceAll(apiKey, '[REDACTED]');
  const save = (path: string, value: unknown) => { writeFileSync(`${path}.tmp`, clean(JSON.stringify(value, null, 2))); renameSync(`${path}.tmp`, path); };
  const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
  const definitions = [
    { id: 'ordinary', paper: 'paper-12-3bf796aa', pages: [0, 1], purpose: 'Introduction with ordinary paragraphs and figures' },
    { id: 'continuation', paper: 'paper-02-a9abc846', pages: [0, 1], purpose: 'Source word prac- / tical crosses page boundary' },
    { id: 'layout', paper: 'paper-14-c097d4a0', pages: [1, 2], purpose: 'Two-column paragraphs, equations and natural layout defects' },
  ];
  const originals: Array<{ path: string; sha256: string }> = [];
  const prepared = [];
  const prepareStarted = Date.now();
  for (const definition of definitions) {
    const directory = resolve(corpus, definition.paper);
    const snapshotPath = resolve(directory, 'snapshot.json');
    const raw = readFileSync(snapshotPath); originals.push({ path: snapshotPath, sha256: digest(raw) });
    const state = JSON.parse(raw.toString()) as DocumentSnapshot;
    const paperReport = JSON.parse(readFileSync(resolve(directory, 'report.json'), 'utf8'));
    const initial: Array<{ nodeId: string; revisionId: string }> = JSON.parse(readFileSync(resolve(directory, 'initial-translations.json'), 'utf8'));
    const project = resolve(directory, 'projects', readdirSync(resolve(directory, 'projects')).find(name => name.endsWith('.babel'))!);
    const db = new DatabaseSync(project, { readOnly: true });
    const plans = new Map<string, TranslationPlan>();
    try {
      for (const row of initial) {
        const revision = db.prepare('SELECT plan FROM translation_revisions WHERE revision_id=?').get(row.revisionId) as { plan: string } | undefined;
        const segments = db.prepare('SELECT segment FROM translation_segments WHERE revision_id=? ORDER BY seg_index').all(row.revisionId).map(row => JSON.parse(row.segment as string));
        if (!revision || !segments.length) throw new Error(`Initial revision unavailable: ${row.nodeId}`);
        plans.set(row.nodeId, JSON.parse(revision.plan));
        state.translations[row.nodeId] = { ...state.translations[row.nodeId]!, state: 'committed', activeRevisionId: row.revisionId, segments };
      }
    } finally { db.close(); }
    state.targetLayouts = []; state.visualReviews = []; state.activity = undefined;
    const inputs = definition.pages.flatMap(pageIndex => (['faithful', 'reading'] as const).map(mode => {
      const page = state.pages[pageIndex]!; const blocks = state.pageBlocks[pageIndex]!;
      return makeTargetInput({ docId: state.doc.docId, pageIndex, mode, width: page.width, height: page.height, blocks,
        translations: blocks.filter(b => isTranslatable(b.kind)).map(b => ({ nodeId: b.id, revisionId: state.translations[b.id]!.activeRevisionId!, text: segmentsText(state.translations[b.id]!.segments) })) });
    }));
    const data = new Uint8Array(readFileSync(paperReport.file));
    const groupDirectory = resolve(output, definition.id); mkdirSync(groupDirectory, { recursive: true });
    save(resolve(groupDirectory, 'baseline-snapshot.json'), state);
    const cache = new Map<string, RenderedEvidence>();
    for (const pageIndex of definition.pages) for (const mode of ['source', 'faithful', 'reading'] as const) {
      cache.set(`${pageIndex}:${mode}`, await renderEvidence({ data, snapshot: state, request: { pageIndex, mode } }, AbortSignal.timeout(30_000), resolve(groupDirectory, 'baseline-evidence')));
    }
    prepared.push({ ...definition, state, plans, inputs, data, cache, name: paperReport.name, directory: groupDirectory });
    console.log(`[comparison] prepared ${definition.id}: pages ${definition.pages.map(n => n + 1).join(',')}`);
  }
  const batch: any = { status: 'running', pid: process.pid, startedAt: new Date().toISOString(),
    model: profile.model, reasoningEffort, policies, callLimit, caseDeadlineMs, concurrency: 3, preparationMs: Date.now() - prepareStarted,
    comparison: 'Current structure/coverage tools and prompt v1, frozen initial translations. Only requested policies run, with the same requested effort ceiling. Historical comparison cannot isolate prompt effects from tool changes.',
    budgetDisclosure: 'Same four-call/four-minute ceiling as the prior comparison; the harness now receives the actual call ceiling so its turn guidance is accurate.',
    originalCorpusStopped: existsSync(resolve(corpus, 'STOP')), cases: [] };
  const jobs = prepared.flatMap(group => policies.map(policy => ({ group, policy: policy as 'fixed' | 'adaptive' })));
  batch.cases = jobs.map(job => ({ id: `${job.group.id}-${job.policy}`, status: 'queued' }));
  save(resolve(output, 'batch.json'), batch);
  const controllers = new Set<AbortController>();
  let stopRequested = false;
  const stopMonitor = setInterval(() => { if (existsSync(resolve(output, 'STOP'))) { stopRequested = true; for (const controller of controllers) controller.abort(); } }, 500);
  await runBounded(jobs, 3, async ({ group, policy }) => {
    if (stopRequested) return;
    const directory = resolve(group.directory, policy); mkdirSync(directory, { recursive: true });
    const id = `${group.id}-${policy}`; const entry = batch.cases.find((item: any) => item.id === id);
    const controller = new AbortController(); controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), caseDeadlineMs);
    const start = Date.now();
    const report: any = { id, paper: group.name, pages: group.pages.map(n => n + 1), policy, status: 'running', startedAt: new Date().toISOString(),
      reasoningEffort, requests: [], qualityAccepted: false, callLimit, caseDeadlineMs, renderMs: 0, renderCalls: 0, baselineCacheHits: 0 };
    entry.status = 'running'; save(resolve(directory, 'report.json'), report); save(resolve(output, 'batch.json'), batch);
    const limits = normalizeModelExecutionLimits({ ...profile.executionLimits, reasoningPolicy: policy,
      reviewReasoningEffort: reasoningEffort as 'low' | 'medium' | 'high', translationReasoningEffort: reasoningEffort as 'low' | 'medium' | 'high',
      reviewMaxTurns: callLimit, reviewTimeoutMs: caseDeadlineMs });
    const driver = await PiModelDriver.create({ ...profile, executionLimits: limits }, { fetch: net.fetch as typeof fetch });
    let limitHit = false;
    try {
      const candidate = await reviewDefects({ inputs: group.inputs, snapshot: group.state, plans: group.plans,
        provider: driver.provider, model: driver.model, limits, maxModelCalls: callLimit, signal: controller.signal, progress() {},
        call: async request => {
          if (controller.signal.aborted) throw new Error('Comparison cancelled or deadline reached');
          if (report.requests.length >= callLimit) { limitHit = true; throw new Error('Comparison call limit reached'); }
          const task = JSON.parse(request.messages![0]!.content as string);
          const row: any = { index: report.requests.length + 1, phase: task.phase, promptVersion: task.promptVersion, reasoningEffort: request.reasoningEffort,
            startedAt: Date.now(), inputTextChars: request.messages!.reduce((n, message) => n + (typeof message.content === 'string' ? message.content.length
              : message.content.filter(c => c.type === 'text').map(c => c.text).join('').length), 0),
            imageCount: request.messages!.reduce((n, message) => n + (Array.isArray(message.content) ? message.content.filter(c => c.type === 'image').length : 0), 0) };
          report.requests.push(row); save(resolve(directory, 'report.json'), report);
          const result = await driver.call({ ...request, signal: controller.signal,
            timeoutMs: Math.max(1000, caseDeadlineMs - (Date.now() - start)), onText() { row.firstTextMs ??= Date.now() - row.startedAt; } });
          Object.assign(row, { elapsedMs: Date.now() - row.startedAt, stopReason: result.stopReason, inputTokens: result.inputTokens,
            outputTokens: result.outputTokens, cacheReadTokens: result.cacheReadTokens, error: result.error,
            toolCalls: result.assistant?.content.filter(part => part.type === 'toolCall').map(part => ({ name: part.name, arguments: part.arguments })) });
          save(resolve(directory, 'report.json'), report);
          console.log(`[comparison] ${id} ${row.phase} #${row.index}: ${row.stopReason}, ${Math.round(row.elapsedMs / 1000)}s`);
          return result;
        },
        render: async (snapshot, request: EvidenceRequest) => {
          const renderStart = Date.now();
          if (controller.signal.aborted) throw new Error('Comparison deadline reached');
          if (snapshot === group.state && !request.nodeIds && !request.region && !request.scale) {
            const cached = group.cache.get(`${request.pageIndex}:${request.mode}`);
            if (cached) { report.baselineCacheHits++; return cached; }
          }
          const image = await renderEvidence({ data: group.data, snapshot, request }, controller.signal, resolve(directory, 'evidence'));
          report.renderCalls++; report.renderMs += Date.now() - renderStart;
          return image;
        } });
      const translations = { ...group.state.translations };
      for (const [nodeId, segments] of candidate.segments) translations[nodeId] = { ...translations[nodeId]!, state: 'committed', segments };
      const changedBlocks = new Map((candidate.blocks ?? []).map(block => [block.id, block]));
      const state = { ...group.state, translations, pageBlocks: group.state.pageBlocks.map(page => page?.map(block => changedBlocks.get(block.id) ?? block) ?? null), targetLayouts: candidate.plans, visualReviews: candidate.reports,
        annotations: group.state.annotations.map(note => note.side === 'target' && candidate.segments.has(note.nodeId)
          ? { ...note, span: mapSpan(note.sourceSpan ?? null, 'source', candidate.segments.get(note.nodeId)!).span, reanchored: true } : note) };
      save(resolve(directory, 'candidate-snapshot.json'), state);
      report.reviews = candidate.reports;
      report.changes = [...candidate.segments].map(([nodeId, segments]) => ({ nodeId,
        source: group.state.pageBlocks.flatMap(page => page ?? []).find(block => block.id === nodeId)!.sourceText,
        before: segmentsText(group.state.translations[nodeId]?.segments ?? []), after: segmentsText(segments) }));
      report.structureChanges = candidate.blocks ?? [];
      report.status = limitHit ? 'call-limit' : candidate.reports.some(r => r.unresolved.length) ? 'completed-with-unresolved' : 'ready-for-independent-audit';
    } catch (error) { report.status = controller.signal.aborted || Date.now() - start >= caseDeadlineMs
      ? stopRequested ? 'stopped' : 'deadline' : 'failed'; report.error = clean(String(error)); }
    finally {
      clearTimeout(timer); controllers.delete(controller);
      report.elapsedMs = Date.now() - start; report.finishedAt = new Date().toISOString();
      report.inputTokens = report.requests.reduce((n: number, r: any) => n + (r.inputTokens ?? 0), 0);
      report.outputTokens = report.requests.reduce((n: number, r: any) => n + (r.outputTokens ?? 0), 0);
      entry.status = report.status; entry.elapsedMs = report.elapsedMs; entry.calls = report.requests.length;
      entry.inputTokens = report.inputTokens; entry.outputTokens = report.outputTokens; entry.report = resolve(directory, 'report.json');
      save(resolve(directory, 'report.json'), report); save(resolve(output, 'batch.json'), batch);
      console.log(`[comparison] ${id} finished: ${report.status}, ${Math.round(report.elapsedMs / 1000)}s, ${entry.calls} calls`);
    }
  }, () => stopRequested);
  clearInterval(stopMonitor);
  batch.status = stopRequested ? 'stopped' : 'finished'; batch.finishedAt = new Date().toISOString();
  batch.originalSnapshotsUnchanged = originals.every(item => digest(readFileSync(item.path)) === item.sha256);
  batch.originalCorpusStopped = existsSync(resolve(corpus, 'STOP'));
  save(resolve(output, 'batch.json'), batch);
  console.log(`[comparison] artifacts: ${output}`);
  host.destroy(); host = null; app.quit();
}
void run().catch(error => { console.error('Comparison failed:', String(error)); app.exit(1); });
