/** Small helpers shared across the engine. */

import { createHash, randomUUID } from 'node:crypto';

export function newId(): string {
  return randomUUID();
}

export function sha256(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Hash of a JSON-serialisable value; key order is significant. */
export function hashOf(value: unknown): string {
  return sha256(JSON.stringify(value)).slice(0, 32);
}

export function nowIso(): string {
  return new Date().toISOString();
}

export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
  });

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
