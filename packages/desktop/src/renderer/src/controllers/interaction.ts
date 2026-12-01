/** Geometry advice waits for a quiet scroll boundary; text continues streaming. */
let scrollingUntil = 0;
export function markScrollActivity(): void { scrollingUntil = performance.now() + 160; }
export function scrollQuietIn(): number { return Math.max(0, scrollingUntil - performance.now()); }
