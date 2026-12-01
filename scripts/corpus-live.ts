/** Saved cloud model + production harness + production evidence renderer. No fake model. */
import { app, net, BrowserWindow } from 'electron';
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync, copyFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createConnection } from 'node:net';
import { createHash } from 'node:crypto';
import { DocumentHarness, PiModelDriver, type ModelProfile, type ModelDriver, type HarnessClient } from '@babelpaper/engine';
import { PROTOCOL_VERSION, isTranslatable, segmentsText, normalizeModelExecutionLimits, normalizeContextWindowTokens, type DocumentSnapshot, type EngineCommand } from '@babelpaper/core';
import { renderEvidence } from '../packages/desktop/src/main/evidenceRenderer';
import { getApiKey, setApiKey } from '../packages/desktop/src/main/settings';
import { runBounded } from './bounded-pool.mjs';
import { RequestGate } from '../packages/engine/src/harness/scheduling';
import { DEFAULT_SETTINGS } from '../packages/desktop/src/shared/ipc';
// Keep a strong module reference throughout long waits, rather than an unused local window.
let hostWindow: BrowserWindow | null = null;
async function run() {
const root = process.argv[2]!;
const option = (name: string, fallback: string) => { const i = process.argv.indexOf(name); return i < 0 ? fallback : process.argv[i + 1]!; };
const inventoryPath = option('--inventory', '');
if (!inventoryPath) throw new Error('--inventory is required');
const inventory = JSON.parse(readFileSync(resolve(root, inventoryPath), 'utf8'));
const output = resolve(root, option('--output', resolve(inventory.output, `live-${Date.now()}`))); mkdirSync(output, { recursive: true });
if (existsSync(resolve(output, 'batch.json')) && !process.argv.includes('--resume')) throw new Error('Existing batch requires --resume; use a fresh output directory for a new model');
const isolatedProfile = resolve(output, 'electron-profile');
let savedProfile: ModelProfile | undefined;
if (process.argv.includes('--saved-settings')) {
  const primary = resolve(app.getPath('appData'), '@babelpaper/desktop');
  const settings = { ...DEFAULT_SETTINGS.model, ...JSON.parse(readFileSync(resolve(primary, 'settings.json'), 'utf8')).model };
  if (settings.translationModel !== settings.layoutModel) throw new Error('Corpus runner requires the same translation and layout model');
  const encrypted = JSON.parse(readFileSync(resolve(primary, 'secrets.json'), 'utf8'))[settings.provider];
  if (!encrypted) throw new Error('Selected provider has no encrypted credential');
  mkdirSync(isolatedProfile, { recursive: true });
  writeFileSync(resolve(isolatedProfile, 'secrets.json'), JSON.stringify({ [settings.provider]: encrypted }));
  copyFileSync(resolve(primary, 'Local State'), resolve(isolatedProfile, 'Local State'));
  savedProfile = { provider: settings.provider, baseUrl: settings.baseUrl, model: settings.translationModel, apiKey: '',
    contextWindowTokens: settings.contextWindowTokens, executionLimits: settings.executionLimits };
}
app.setPath('userData', isolatedProfile);
await app.whenReady();
const profile = savedProfile ?? JSON.parse(await new Promise<string>((done, reject) => {
  const socket = createConnection({ host: '127.0.0.1', port: Number(option('--profile-port', '0')) }); let text = '';
  socket.setTimeout(15000, () => socket.destroy(new Error('Credential transfer timeout')));
  socket.on('connect', () => socket.write(option('--profile-nonce', '') + '\n'));
  socket.on('data', chunk => { text += chunk.toString(); }); socket.on('end', () => done(text)); socket.on('error', reject);
})) as ModelProfile;
if (!profile.apiKey) profile.apiKey = getApiKey(profile.provider) ?? '';
if (!profile.apiKey || !profile.model || !profile.provider) throw new Error('A configured model and decryptable credential are required');
profile.contextWindowTokens = normalizeContextWindowTokens(profile.contextWindowTokens);
profile.executionLimits = normalizeModelExecutionLimits(profile.executionLimits);
setApiKey(profile.provider, profile.apiKey);
const clean = (text: string) => text.replaceAll(profile.apiKey, '[REDACTED]');
const save = (path: string, value: unknown) => { writeFileSync(`${path}.tmp`, clean(JSON.stringify(value, null, 2))); renameSync(`${path}.tmp`, path); };
save(resolve(output, 'profile.json'), { ...profile, apiKey: undefined });
if (process.argv.includes('--probe-model')) {
  const response = await net.fetch(`${profile.baseUrl.replace(/\/$/, '')}/models`, {
    headers: { Authorization: `Bearer ${profile.apiKey}` }, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Official model catalog returned HTTP ${response.status}`);
  const data = await response.json() as { data?: Array<Record<string, unknown>> };
  const found = data.data?.find(model => model.id === profile.model);
  if (!found) throw new Error('Selected model absent from this account model catalog');
  const model = Object.fromEntries(['id', 'max_input_tokens', 'max_output_tokens', 'context_length', 'reasoning_effort_support_list']
    .filter(key => found[key] !== undefined).map(key => [key, found[key]]));
  const result = { fetchedAt: new Date().toISOString(), endpoint: `${profile.baseUrl}/models`, model };
  save(resolve(output, 'model-capabilities.json'), result); console.log(JSON.stringify(result)); app.quit(); return;
}
const pass = option('--phase', 'all');
if (!['all', 'translation', 'visualReview'].includes(pass)) throw new Error('--phase must be all, translation or visualReview');
const pipeline = process.argv.includes('--pipeline');
if (pipeline && pass !== 'all') throw new Error('--pipeline requires --phase all');
const concurrency = Math.max(1, Math.min(16, Number(option('--concurrency', '4')) || 4));
// This is an account-wide model-request ceiling, shared by all paper workers.
const reviewConcurrency = Math.max(1, Math.min(concurrency, Number(option('--review-concurrency', String(concurrency))) || 1));
const selectedIds = option('--ids', '').split(',').filter(Boolean);
const selected = inventory.papers.filter((p: any) => (!selectedIds.length || selectedIds.includes(p.id)) && p.parsed && p.translatable > 0 && p.language !== 'zh-or-mixed')
  .sort((a: any, b: any) => a.pageCount - b.pageCount || a.translatable - b.translatable);
if (selectedIds.some(id => !selected.some((p: any) => p.id === id))) throw new Error('Selected ID is missing or not translatable');
if (process.argv.includes('--reuse-projects') && selected.length !== 1) throw new Error('Project reuse requires exactly one selected paper');
const sourceHashes = selected.map((paper: any) => {
  const sha256 = createHash('sha256').update(readFileSync(paper.file)).digest('hex');
  if (sha256 !== paper.sha256) throw new Error(`Source changed after inventory: ${paper.id}`);
  return { id: paper.id, file: paper.file, sha256 };
});
save(resolve(output, 'source-hashes.json'), sourceHashes);
const summary: any = { startedAt: new Date().toISOString(), output, provider: profile.provider, model: profile.model, baseUrl: profile.baseUrl, contextWindowTokens: profile.contextWindowTokens,
  executionLimits: profile.executionLimits, concurrency, reviewConcurrency, activePapers: [], pid: process.pid, status: 'running',
  scope: 'Real cloud translation and screenshot review; independent Codex audit remains separate',
  plannedPapers: selected.length, plannedPages: selected.reduce((n: number, p: any) => n + p.pageCount, 0),
  plannedBlocks: selected.reduce((n: number, p: any) => n + p.translatable, 0),
  skipped: inventory.papers.filter((p: any) => !selected.includes(p)).map((p: any) => ({ id: p.id, name: p.name,
    reason: selectedIds.length && !selectedIds.includes(p.id) ? 'not-selected' : !p.parsed ? 'source-parse-failed' : !p.translatable ? 'no-native-text' : 'source-language-not-selected' })),
  papers: selected.map((p: any) => ({ id: p.id, name: p.name, report: resolve(output, p.id, 'report.json'), status: 'queued' })) };
const saveSummary = () => save(resolve(output, 'batch.json'), summary);
saveSummary();
// Match the desktop's persistent host window. Destroying an evidence window
// must not trigger Electron default_app's last-window shutdown mid-review.
hostWindow = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
const wire: unknown[] = [];
const driver = await PiModelDriver.create(profile, { fetch: async (input, init) => {
  if (typeof init?.body === 'string') {
    const body = JSON.parse(init.body);
    wire.push({ at: new Date().toISOString(), path: new URL(String(input)).pathname, model: body.model,
      reasoning: body.reasoning ?? body.reasoning_effort, maxOutputTokens: body.max_output_tokens ?? body.max_tokens,
      tools: body.tools?.length ?? 0 });
    save(resolve(output, 'wire.json'), wire);
  }
  return net.fetch(input, init);
} });
const accountGate = new RequestGate(concurrency);
let stopped = false;
async function processPaper(paper: any, phase: string): Promise<void> {
  if (stopped || existsSync(resolve(output, 'STOP'))) { stopped = true; return; }
  const directory = resolve(output, paper.id); mkdirSync(directory, { recursive: true });
  const reportPath = resolve(directory, 'report.json');
  const previous = existsSync(reportPath) && (phase === 'visualReview' || process.argv.includes('--resume')) ? JSON.parse(readFileSync(reportPath, 'utf8')) : {};
  const report: any = { ...previous, id: paper.id, name: paper.name, file: paper.file, startedAt: previous.startedAt ?? new Date().toISOString(),
    requests: previous.requests ?? [], errors: previous.errors ?? [], qualityAccepted: false, phase, status: 'running' };
  if (phase === 'translation' && previous.translationComplete === true) {
    Object.assign(summary.papers.find((p: any) => p.id === paper.id), {
      status: previous.visualComplete ? 'ready-for-independent-audit' : 'translated-awaiting-review',
      translatedBlocks: previous.translations?.filter((t: any) => t.revisionId).length, reviews: previous.reviews?.length });
    saveSummary(); return;
  }
  if (phase === 'visualReview' && previous.translationComplete === false) { summary.papers.find((p: any) => p.id === paper.id).status = 'translation-incomplete'; saveSummary(); return; }
  if (phase === 'visualReview' && previous.visualComplete === true) {
    Object.assign(summary.papers.find((p: any) => p.id === paper.id), { status: previous.status, translatedBlocks: previous.translations?.filter((t: any) => t.revisionId).length, reviews: previous.reviews?.length });
    saveSummary(); return;
  }
  if (previous.finishedAt) { mkdirSync(resolve(directory, 'attempt-history'), { recursive: true }); save(resolve(directory, 'attempt-history', `${Date.now()}.json`), previous); }
  delete report.finishedAt; delete report.failure;
  const summaryPaper = summary.papers.find((p: any) => p.id === paper.id);
  summaryPaper.status = `${phase}-running`; summary.phase = pipeline ? 'pipeline' : phase;
  summary.activePapers.push(paper.id); summary.currentPaper = summary.activePapers[0]; saveSummary();
  const persist = () => save(resolve(directory, 'report.json'), report);
  const currentPhase = phase;
  const measured: ModelDriver = { provider: driver.provider, model: driver.model, async call(request) {
    if (!await accountGate.acquire(request.signal)) throw new Error('Model request cancelled while waiting for the account slot');
    try {
    let task: any;
    if (request.tools && typeof request.messages?.[0]?.content === 'string') {
      try { task = JSON.parse(request.messages[0].content); } catch { /* Only visual tasks carry JSON metadata. */ }
    }
    const row: any = { index: report.requests.length + 1, phase: currentPhase, tools: !!request.tools, startedAt: Date.now(), text: '',
      maxOutputTokens: request.maxOutputTokens, reasoningEffort: request.reasoningEffort, contextWindowTokens: profile.contextWindowTokens,
      reviewWorkflow: task?.workflow, reviewPhase: task?.phase, assignedViews: task?.assignedViews, interaction: task ? (request.messages?.filter(message => message.role === 'assistant').length ?? 0) + 1 : undefined };
    report.requests.push(row); persist();
    const result = await driver.call({ ...request, onText(delta) { row.firstTextMs ??= Date.now() - row.startedAt; row.text += delta; request.onText(delta); } });
    const { assistant, ...metadata } = result; Object.assign(row, metadata, { elapsedMs: Date.now() - row.startedAt,
      toolCalls: assistant?.content.filter(c => c.type === 'toolCall').map(c => ({ name: c.name, arguments: c.arguments })) });
    row.observedOutputTokensPerSecond = row.elapsedMs > 0 ? result.outputTokens * 1000 / row.elapsedMs : null;
    persist(); console.log(clean(`${paper.id} request ${row.index}: ${row.phase} ${result.stopReason} ${row.elapsedMs}ms`)); return result;
    } finally { accountGate.release(); }
  } };
  const projectsDir = resolve(root, option('--reuse-projects', resolve(directory, 'projects')));
  report.projectsDir = projectsDir;
  const harness = new DocumentHarness({ projectsDir, driverFactory: async () => measured,
    renderEvidence: (input, signal) => renderEvidence(input, signal, resolve(directory, 'evidence')) });
  // Each visual-review worker owns one document and one request slot. Papers never share SQLite stores.
  const paperConcurrency = phase === 'visualReview' ? 1 : concurrency;
  harness.configure({ profile, layoutProfile: profile, concurrency: paperConcurrency, layoutEnabled: false, visualReviewEnabled: true });
  const client: HarnessClient = { send(message) { if (message.kind === 'event' && message.envelope.event.type === 'error') {
    report.errors.push(message.envelope.event); persist(); } } };
  let seq = 0; let docId = '';
  const command = async (command: EngineCommand) => { const result = await harness.dispatch({ protocolVersion: PROTOCOL_VERSION, requestId: `corpus-${seq++}`, command }, client);
    if (!result.ok) throw new Error(result.error?.message); return result.value; };
  const snapshot = async (): Promise<DocumentSnapshot> => { const result = await command({ type: 'getSnapshot', docId }); if (result?.type !== 'snapshot') throw new Error('snapshot absent'); return result.snapshot; };
  const exportState = (s: DocumentSnapshot) => { save(resolve(directory, 'snapshot.json'), s); report.pages = s.pages.length;
    report.translations = s.pageBlocks.flatMap(page => (page ?? []).filter(b => isTranslatable(b.kind)).map(b => ({ nodeId: b.id, page: b.pageIndex + 1, kind: b.kind,
      source: b.sourceText, target: segmentsText(s.translations[b.id]?.segments ?? []), state: s.translations[b.id]?.state, revisionId: s.translations[b.id]?.activeRevisionId })));
    report.reviews = s.visualReviews; report.usage = s.usage;
    summaryPaper.translatedBlocks = report.translations.filter((t: any) => t.revisionId).length;
    summaryPaper.reviews = s.visualReviews?.length ?? 0; persist(); };
  const wait = async (predicate: (s: DocumentSnapshot) => boolean, milliseconds = Infinity) => { const until = Date.now() + milliseconds; let previous = ''; let lastProgress = Date.now(); let lastSave = 0;
    while (Date.now() < until) { const s = await snapshot(); const done = Object.values(s.translations).filter(t => t.activeRevisionId).length;
      if (stopped || existsSync(resolve(output, 'STOP'))) throw new Error('Batch stop requested');
      const layout = s.activity?.layout;
      const scope = layout?.pageIndices?.length ? layout.pageIndices.map(page => page + 1).join(',') : layout ? String(layout.pageIndex + 1) : '';
      const state = `${done} blocks, ${s.visualReviews?.length ?? 0} views, ${layout ? `pages ${scope} ${(layout.modes ?? [layout.mode]).join('+')} interaction ${layout.round ?? 0}` : 'idle'}`;
      const progressKey = `${state}/${report.requests.length}/${report.requests.reduce((n: number, r: any) => n + r.text.length + (r.elapsedMs ? 1 : 0), 0)}`;
      if (progressKey !== previous) { lastProgress = Date.now(); previous = progressKey; }
      if (Date.now() - lastProgress > Math.max(3600_000, profile.executionLimits!.requestTimeoutMs! * 2)) throw new Error('No batch progress for the configured stall interval');
      if (Date.now() - lastSave > 30_000) { lastSave = Date.now(); console.log(`${paper.id}: ${state}`); exportState(s);
        summaryPaper.activity = { state, updatedAt: new Date().toISOString() };
        summaryPaper.translatedBlocks = done; summaryPaper.reviews = s.visualReviews?.length ?? 0; summary.updatedAt = new Date().toISOString(); saveSummary(); }
      if (s.activity?.paused) throw new Error(`Engine paused: ${s.activity.paused}`);
      if (predicate(s)) return s;
      await new Promise(r => setTimeout(r, 1000));
    } throw new Error('Paper phase deadline reached'); };
  try {
    console.log(`START ${phase} ${paper.id}: ${paper.name}`);
    const sourceData = new Uint8Array(readFileSync(paper.file));
    if (createHash('sha256').update(sourceData).digest('hex') !== paper.sha256) throw new Error('Source changed during batch');
    const opened = await command({ type: 'openDocument', name: paper.name, data: sourceData });
    if (opened?.type !== 'opened') throw new Error('open failed'); docId = opened.doc.docId;
    await command({ type: 'subscribe', docId, afterSeq: 0 });
    await command({ type: 'resume', docId });
    const original = await wait(s => s.analyzed, 120_000);
    if (!existsSync(resolve(directory, 'source-snapshot.json'))) save(resolve(directory, 'source-snapshot.json'), original);
    if (phase === 'translation') await command({ type: 'requestTranslation', docId, nodeIds: 'all', priority: 'background' });
    const translated = await wait(s => !s.activity?.queued && !s.activity?.requests.length); exportState(translated);
    if (!existsSync(resolve(directory, 'initial-translations.json'))) save(resolve(directory, 'initial-translations.json'), report.translations);
    report.translationComplete = report.translations.length > 0 && report.translations.every((t: any) => t.revisionId);
    if (!report.translationComplete) throw new Error('Untranslated or failed blocks remain');
    if (phase === 'translation') { report.status = 'translated-awaiting-review'; summaryPaper.status = report.status; return; }
    harness.configure({ profile, layoutProfile: profile, concurrency: paperConcurrency, layoutEnabled: true, visualReviewEnabled: true });
    // Drain all scheduled pages, allowing explicit fallbacks to be recorded.
    const reviewed = await wait(s => !s.activity?.layout && !s.activity?.queued && !s.activity?.requests.length);
    exportState(reviewed);
    const expected = new Set(original.pageBlocks.flatMap(p => (p ?? []).filter(b => isTranslatable(b.kind)).map(b => b.pageIndex))).size * 2;
    report.expectedReviews = expected; report.visualComplete = (reviewed.visualReviews?.length ?? 0) === expected;
    report.unresolved = reviewed.visualReviews?.flatMap(r => r.unresolved.map(issue => ({ page: r.pageIndex + 1, mode: r.mode, issue })));
    report.status = report.visualComplete ? 'ready-for-independent-audit' : 'review-incomplete';
    summaryPaper.status = report.status;
  } catch (error) { report.failure = clean(String(error)); stopped ||= report.failure.includes('Engine paused') || report.failure.includes('Batch stop requested');
    if (phase === 'translation') report.translationComplete = false;
    report.status = stopped ? 'stopped' : 'failed'; summaryPaper.status = report.status; console.log(`${paper.id}: ${report.failure}`); }
  finally { if (docId) { await command({ type: 'cancel', docId }).catch(() => undefined); await snapshot().then(exportState).catch(() => undefined); }
    await harness.close(); report.finishedAt = new Date().toISOString(); persist();
    summary.activePapers = summary.activePapers.filter((id: string) => id !== paper.id);
    summary.currentPaper = summary.activePapers[0]; delete summaryPaper.activity; saveSummary(); }
}
if (pipeline) {
  summary.phase = 'pipeline'; saveSummary();
  await runBounded(selected, reviewConcurrency, async (paper: any) => {
    await processPaper(paper, 'translation');
    if (!stopped && !existsSync(resolve(output, 'STOP'))) await processPaper(paper, 'visualReview');
  }, () => stopped || existsSync(resolve(output, 'STOP')));
} else for (const phase of pass === 'all' ? ['translation', 'visualReview'] : [pass]) {
  summary.phase = phase; saveSummary();
  await runBounded(selected, phase === 'visualReview' ? reviewConcurrency : 1,
    (paper: any) => processPaper(paper, phase), () => stopped || existsSync(resolve(output, 'STOP')));
  if (stopped || existsSync(resolve(output, 'STOP'))) { stopped = true; break; }
}
stopped ||= existsSync(resolve(output, 'STOP'));
summary.status = stopped ? 'stopped' : summary.papers.some((p: any) => ['failed', 'translation-incomplete', 'review-incomplete'].includes(p.status)) ? 'completed-with-failures' : pass === 'translation' ? 'translation-complete' : 'ready-for-independent-audit';
summary.finishedAt = new Date().toISOString(); delete summary.currentPaper; saveSummary(); console.log(`Batch artifacts: ${output}`);
if (hostWindow && !hostWindow.isDestroyed()) hostWindow.destroy(); hostWindow = null;
app.quit();
}
// Do not block Electron's ESM bootstrap on app.whenReady or credential IO.
void run().catch(error => { console.error('Batch startup failed:', String(error)); app.exit(1); });
