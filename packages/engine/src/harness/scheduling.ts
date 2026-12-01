/**
 * Scheduling primitives: the engine-wide request gate and a document's
 * job queue.
 */

import type { NodeId, TranslationPriority } from '@babelpaper/core';
import type { JobOrigin } from '../store/ProjectStore';

/**
 * Limits concurrent model requests across all documents. Every model call,
 * including retries and repairs, runs while holding a slot.
 */
export class RequestGate {
  private active = 0;
  private readonly listeners = new Set<() => void>();

  constructor(private limit: number) {}

  setLimit(limit: number): void {
    this.limit = Math.max(1, limit);
    this.notify();
  }

  get available(): number {
    return Math.max(0, this.limit - this.active);
  }

  tryAcquire(): boolean {
    if (this.active >= this.limit) return false;
    this.active += 1;
    return true;
  }

  /** Waits for one shared slot without polling; cancellation also removes the listener. */
  acquire(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    if (this.tryAcquire()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const finish = (acquired: boolean) => { this.listeners.delete(check); signal.removeEventListener('abort', abort); resolve(acquired); };
      const check = () => { if (this.tryAcquire()) finish(true); };
      const abort = () => finish(false);
      this.listeners.add(check); signal.addEventListener('abort', abort, { once: true });
    });
  }

  release(): void {
    this.active = Math.max(0, this.active - 1);
    this.notify();
  }

  /** Called whenever capacity may have become available. */
  onAvailable(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}

export interface QueuedJob {
  jobId: string;
  nodeId: NodeId;
  generation: number;
  /** Legacy request label retained in the job history; not used for ordering. */
  priority: TranslationPriority;
  origin: JobOrigin;
  pageIndex: number;
  /** Reading order within the page. */
  order: number;
}

/** Pending translation jobs of one document, at most one per block. */
export class JobQueue {
  private readonly jobs = new Map<NodeId, QueuedJob>();

  get size(): number {
    return this.jobs.size;
  }

  get(nodeId: NodeId): QueuedJob | undefined {
    return this.jobs.get(nodeId);
  }

  add(job: QueuedJob): void {
    this.jobs.set(job.nodeId, job);
  }

  delete(nodeId: NodeId): void {
    this.jobs.delete(nodeId);
  }

  values(): QueuedJob[] {
    return [...this.jobs.values()];
  }

  clear(): QueuedJob[] {
    const all = this.values();
    this.jobs.clear();
    return all;
  }

  /** Removes the earliest remaining block, independent of viewport or request labels. */
  take(): QueuedJob | null {
    let best: QueuedJob | null = null;
    for (const job of this.jobs.values()) {
      if (!best || job.pageIndex < best.pageIndex || (job.pageIndex === best.pageIndex && job.order < best.order)) {
        best = job;
      }
    }
    if (best) this.jobs.delete(best.nodeId);
    return best;
  }
}
