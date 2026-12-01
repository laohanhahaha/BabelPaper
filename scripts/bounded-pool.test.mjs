import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runBounded } from './bounded-pool.mjs';

test('bounds simultaneous papers and processes every paper exactly once', async () => {
  let active = 0; let peak = 0;
  const started = []; const finished = [];
  await runBounded(Array.from({ length: 24 }, (_, i) => i), 5, async item => {
    started.push(item); peak = Math.max(peak, ++active);
    await new Promise(setImmediate);
    finished.push(item); active--;
  });
  assert.equal(peak, 5); assert.equal(active, 0);
  assert.deepEqual(started, Array.from({ length: 24 }, (_, i) => i));
  assert.equal(new Set(finished).size, 24);
});

test('stop prevents new work while allowing active papers to drain', async () => {
  let stopped = false; const seen = [];
  await runBounded([0, 1, 2, 3, 4], 2, async item => {
    seen.push(item); await new Promise(setImmediate); stopped = true;
  }, () => stopped);
  assert.deepEqual(seen, [0, 1]);
});

test('worker failure drains active work and does not silently launch the remaining papers', async () => {
  let finished = false; const seen = [];
  await assert.rejects(runBounded([0, 1, 2, 3], 2, async item => {
    seen.push(item); await new Promise(setImmediate);
    if (item === 0) throw new Error('failed');
    finished = true;
  }), AggregateError);
  assert.equal(finished, true); assert.deepEqual(seen, [0, 1]);
});
