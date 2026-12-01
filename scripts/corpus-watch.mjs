/** Batch-local progress recorder. Exits with this batch; never schedules another cloud run. */
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
const directory = resolve(process.argv[2] ?? '');
const scripts = dirname(fileURLToPath(import.meta.url));
const readBatch = () => JSON.parse(readFileSync(resolve(directory, 'batch.json'), 'utf8'));
const original = readBatch();
const run = (script, ...args) => {
  const result = spawnSync(process.execPath, [resolve(scripts, script), directory, ...args], { encoding: 'utf8', windowsHide: true });
  if (result.error || result.status !== 0) console.error(`${script} failed: ${result.error?.message ?? result.stderr ?? result.status}`);
  return result.status ?? 1;
};
for (;;) {
  const batch = readBatch();
  if (batch.startedAt !== original.startedAt || batch.pid !== original.pid) throw new Error('Batch identity changed; recorder exits');
  let alive = true; try { process.kill(batch.pid, 0); } catch (error) { if (error.code === 'ESRCH') alive = false; else throw error; }
  const final = !alive || batch.status !== 'running';
  const progressExit = run('corpus-progress.mjs');
  const checkpointExit = run('corpus-checkpoints.mjs');
  const integrityExit = final ? run('corpus-checkpoints.mjs', '--integrity') : undefined;
  const path = resolve(directory, 'monitor.json');
  writeFileSync(`${path}.tmp`, JSON.stringify({ updatedAt: new Date().toISOString(), pid: process.pid, batchPid: batch.pid,
    status: final ? alive || batch.status !== 'running' ? 'finished' : 'batch-process-lost' : 'watching',
    batchStatus: batch.status, alive, progressExit, checkpointExit, integrityExit,
    scope: 'Progress/checkpoints only. No model calls, automatic retries of the batch, or quality certification.' }, null, 2));
  renameSync(`${path}.tmp`, path);
  if (final) break;
  await new Promise(done => setTimeout(done, 30000));
}
