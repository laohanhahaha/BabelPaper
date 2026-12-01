import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

function fixture(t) {
  const prefix = join(tmpdir(), 'babel-corpus-check-');
  const directory = mkdtempSync(prefix);
  t.after(() => { assert(directory.startsWith(prefix)); rmSync(directory, { recursive: true, force: true }); });
  const json = (name, value) => writeFileSync(join(directory, name), JSON.stringify(value));
  mkdirSync(join(directory, 'paper'));
  json('batch.json', { status: 'running', papers: [{ id: 'paper', name: 'fixture', status: 'translation-running', report: join(directory, 'paper/report.json') }] });
  const block = { id: 'node', pageIndex: 0, bbox: [1, 2, 30, 40], sourceText: 'Source remains unchanged.' };
  json('paper/source-snapshot.json', { pageBlocks: [[block]] });
  json('paper/snapshot.json', { pageBlocks: [[block]] });
  const run = (...args) => {
    const result = spawnSync(process.execPath, [resolve('scripts/corpus-checkpoints.mjs'), directory, ...args], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.error, undefined);
    return { status: result.status, report: JSON.parse(readFileSync(join(directory, args.includes('--integrity') ? 'independent-integrity.json' : 'independent-checkpoints.json'), 'utf8')) };
  };
  return { directory, block, json, run };
}

test('detects changed source coordinates independently of model success', t => {
  const f = fixture(t);
  f.json('paper/report.json', { translationComplete: true, visualComplete: true, translations: [] });
  f.json('paper/snapshot.json', { pageBlocks: [[{ ...f.block, bbox: [1, 2, 300, 400] }]] });
  const result = f.run();
  assert.equal(result.status, 1);
  assert.equal(result.report.papers[0].flags[0].type, 'source-block-missing-or-modified');
  assert.equal(result.report.papers[0].qualityCertifiedByThisCheck, false);
});

test('counts only committed revisions and flags empty or untranslated targets', t => {
  const f = fixture(t);
  f.json('paper/report.json', { translations: [
    { nodeId: 'pending', source: 'Source', target: '', page: 1 },
    { nodeId: 'empty', source: 'Source', target: '', page: 1, revisionId: 'r1' },
    { nodeId: 'english', source: 'English source evidence. '.repeat(8), target: 'English source evidence. '.repeat(8), page: 1, revisionId: 'r2' },
  ], requests: [{ elapsedMs: 5, stopReason: 'length' }, { stopReason: 'error', elapsedMs: 4 }] });
  const { report, status } = f.run();
  assert.equal(status, 0);
  assert.equal(report.papers[0].committed, 2);
  assert.deepEqual(report.papers[0].flags.map(flag => flag.type), ['empty-committed-target', 'possible-untranslated-english']);
  assert.equal(report.papers[0].outputTruncations, 1);
  assert.equal(report.papers[0].errors, 1);
});

test('detects modified frozen evidence and checks source hashes', t => {
  const f = fixture(t);
  f.json('paper/report.json', {});
  const file = join(f.directory, 'STOP'); writeFileSync(file, 'frozen');
  const sha256 = createHash('sha256').update('frozen').digest('hex');
  f.json('frozen-baseline.json', [{ path: file, sha256 }]);
  f.json('source-hashes.json', [{ file, sha256 }]);
  assert.equal(f.run('--integrity').report.integrityFailures.length, 0);
  writeFileSync(file, 'changed');
  const result = f.run('--integrity');
  assert.equal(result.status, 1);
  assert.equal(result.report.integrityFailures.length, 2);
});

test('detects broken extracted glyphs even when model and source identity checks succeed', t => {
  const f = fixture(t);
  f.json('paper/report.json', { translationComplete: true, visualComplete: true });
  const broken = { ...f.block, sourceText: '= \uFFFF\uFFFF (4)' };
  f.json('paper/source-snapshot.json', { pageBlocks: [[broken]] });
  f.json('paper/snapshot.json', { pageBlocks: [[broken]] });
  const { report } = f.run();
  assert.deepEqual(report.papers[0].flags, [{ nodeId: 'node', page: 1, type: 'source-glyph-loss', count: 2 }]);
  assert.equal(report.papers[0].qualityCertifiedByThisCheck, false);
});

test('flags duplicated figure labels introduced by an otherwise committed repair', t => {
  const f = fixture(t);
  f.json('paper/report.json', { translations: [{ nodeId: 'node', page: 1, source: 'as illustrated in Fig. 1', target: '如图 图1所示', revisionId: 'repaired' }] });
  const { report } = f.run();
  assert.deepEqual(report.papers[0].flags, [{ nodeId: 'node', page: 1, type: 'duplicated-reference-prefix' }]);
});
