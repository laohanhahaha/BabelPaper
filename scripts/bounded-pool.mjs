/** Drain active work before returning; each item is owned by exactly one worker. */
export async function runBounded(items, concurrency, run, shouldStop = () => false) {
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error('Invalid pool concurrency');
  let next = 0;
  const errors = [];
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (!errors.length && !shouldStop() && next < items.length) {
      const index = next++;
      try { await run(items[index], index); } catch (error) { errors.push(error); }
    }
  }));
  if (errors.length) throw new AggregateError(errors, 'Pool worker failed');
}
