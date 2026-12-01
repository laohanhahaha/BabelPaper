/** Independent read-only checkpoint checks. Flags are review leads, never quality certification. */
import { readFileSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';

const directory = resolve(process.argv[2] ?? '');
const read = path => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
const batch = read(resolve(directory, 'batch.json'));
const integrity = process.argv.includes('--integrity');
const report = { checkedAt: new Date().toISOString(), batchStatus: batch.status,
  scope: 'Checkpoint coverage and source integrity only; numeric and language flags require human/screenshot inspection.',
  integrityChecked: integrity, integrityFailures: [], papers: [] };
if (integrity) {
  for (const baseline of ['source-hashes.json', 'frozen-baseline.json']) {
    const path = resolve(directory, baseline);
    if (!existsSync(path)) { report.integrityFailures.push({ path, reason: 'baseline-missing' }); continue; }
    for (const item of read(path)) {
      const file = item.file ?? item.path;
      if (!existsSync(file) || createHash('sha256').update(readFileSync(file)).digest('hex').toLowerCase() !== item.sha256.toLowerCase()) {
        report.integrityFailures.push({ path: file, reason: 'missing-or-modified' });
      }
    }
  }
}
for (const paper of batch.papers) {
  if (!existsSync(paper.report)) continue;
  const state = read(paper.report);
  const blocks = state.translations ?? [];
  const committed = blocks.filter(block => block.revisionId);
  const flags = [];
  for (const block of committed) {
    if (!block.target?.trim()) flags.push({ nodeId: block.nodeId, page: block.page, type: 'empty-committed-target' });
    if (/(?:图\s*图|表\s*表)\s*\d/u.test(block.target)) flags.push({ nodeId: block.nodeId, page: block.page, type: 'duplicated-reference-prefix' });
    if (block.source.length > 100 && (block.source.match(/[A-Za-z]/g) ?? []).length > 60
      && (block.target.match(/\p{Script=Han}/gu) ?? []).length < 4) {
      flags.push({ nodeId: block.nodeId, page: block.page, type: 'possible-untranslated-english' });
    }
  }
  const snapshotPath = resolve(directory, paper.id, 'snapshot.json');
  const originalPath = resolve(directory, paper.id, 'source-snapshot.json');
  if (existsSync(snapshotPath) && existsSync(originalPath)) {
    const original = new Map(read(originalPath).pageBlocks.flatMap(page => page ?? []).map(block => [block.id, block]));
    const current = new Map(read(snapshotPath).pageBlocks.flatMap(page => page ?? []).map(block => [block.id, block]));
    for (const [id, block] of original) {
      const lostGlyphs = (block.sourceText.match(/[\uFFFD\uFFFE\uFFFF]/g) ?? []).length;
      if (lostGlyphs) flags.push({ nodeId: id, page: block.pageIndex + 1, type: 'source-glyph-loss', count: lostGlyphs });
      const candidate = current.get(id);
      if (!candidate || candidate.sourceText !== block.sourceText || JSON.stringify(candidate.bbox) !== JSON.stringify(block.bbox)) {
        flags.push({ nodeId: id, page: block.pageIndex + 1, type: 'source-block-missing-or-modified' });
      }
    }
  }
  const requests = state.requests ?? [];
  report.papers.push({ id: paper.id, name: paper.name, status: paper.status, blocks: blocks.length, committed: committed.length,
    translationComplete: state.translationComplete === true, visualComplete: state.visualComplete === true,
    requests: requests.length, returned: requests.filter(request => request.elapsedMs !== undefined).length,
    errors: requests.filter(request => request.stopReason === 'error').length,
    outputTruncations: requests.filter(request => request.stopReason === 'length').length,
    unresolved: state.unresolved ?? [], flags, qualityCertifiedByThisCheck: false });
}
const path = resolve(directory, integrity ? 'independent-integrity.json' : 'independent-checkpoints.json');
writeFileSync(`${path}.tmp`, JSON.stringify(report, null, 2)); renameSync(`${path}.tmp`, path);
console.log(JSON.stringify({ checkedPapers: report.papers.length, committed: report.papers.reduce((n, paper) => n + paper.committed, 0),
  errors: report.papers.reduce((n, paper) => n + paper.errors, 0), flags: report.papers.reduce((n, paper) => n + paper.flags.length, 0),
  integrityChecked: integrity, integrityFailures: report.integrityFailures.length, report: path }));
if (report.integrityFailures.length || report.papers.some(paper => paper.flags.some(flag => flag.type === 'source-block-missing-or-modified'))) process.exitCode = 1;
