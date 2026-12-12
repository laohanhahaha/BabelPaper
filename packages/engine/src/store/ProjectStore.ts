/**
 * Data access for one `.babel` project.
 *
 * The engine is the project's only writer: the database is opened in
 * exclusive locking mode, so a second process cannot open it at all.
 * Every business change goes through `transaction`, which appends the
 * resulting events to the outbox in the same SQLite transaction; callers
 * publish the returned envelopes only after the commit succeeded.
 */

import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import {
  PROTOCOL_VERSION,
  type Block,
  type EngineEvent,
  type EventEnvelope,
  type OutlineEntry,
  type PageInfo,
  type ReferenceEntry,
  type Segment,
  type Annotation,
  type GlossaryEntry,
  type TargetLayoutPlan,
  type PageQuality,
  type VisualReviewReport,
} from '@babelpaper/core';
import { migrate } from './schema';
import { nowIso } from '../util';

export class ProjectBusyError extends Error {
  constructor(path: string) {
    super(`工程已被另一个程序打开：${path}`);
  }
}

export interface ProjectRow {
  docId: string;
  title: string;
  fileName: string;
  fileHash: string;
  pageCount: number;
  sourceLang: string;
  targetLang: string;
  analyzerVersion: number;
  analysisState: string | null;
  analyzed: boolean;
  outline: OutlineEntry[];
  references: ReferenceEntry[];
  lastSeq: number;
}

export type RevisionStatus = 'candidate' | 'active' | 'superseded' | 'discarded';

export interface RevisionRow {
  revisionId: string;
  nodeId: string;
  sourceRevision: number;
  generation: number;
  status: RevisionStatus;
  inputHash: string;
  provider: string;
  model: string;
  promptVersion: number;
  plan: string;
}

export interface HeadRow {
  nodeId: string;
  generation: number;
  activeRevision: string | null;
}

export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
export type JobOrigin = 'viewport' | 'explicit';

export interface JobRow {
  kind: string;
  jobId: string;
  nodeId: string;
  status: JobStatus;
  priority: string;
  origin: JobOrigin;
  generation: number;
  attempts: number;
  error: string | null;
}

export type AttemptStatus = 'running' | 'succeeded' | 'failed' | 'aborted' | 'unknown_outcome';

export interface UsageEntry {
  attemptId: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}

export interface UsageSums {
  inputTokens: number;
  outputTokens: number;
}

/** Collects events inside a transaction; they reach the outbox atomically with the data. */
export type Emit = (event: EngineEvent, requestId?: string) => void;

type Row = Record<string, unknown>;

const OUTBOX_KEEP = 5000;

export class ProjectStore {
  private readonly statements = new Map<string, StatementSync>();
  private seq = 0;
  private inTransaction = false;
  private docId: string | null = null;

  private constructor(
    private readonly db: DatabaseSync,
    readonly path: string,
  ) {}

  /** Opens (creating if needed) a project database and takes its exclusive lock. */
  static open(path: string): ProjectStore {
    const db = new DatabaseSync(path, { enableForeignKeyConstraints: true, timeout: 0 });
    try {
      try {
        // Exclusive mode must be set before WAL so no shared-memory file is used.
        db.exec('PRAGMA locking_mode = EXCLUSIVE');
        db.exec('PRAGMA journal_mode = WAL');
        // Take the write lock now; exclusive mode keeps it until close.
        db.exec('BEGIN IMMEDIATE');
        db.exec('COMMIT');
      } catch (error) {
        if ((error as { errcode?: number }).errcode === 5) throw new ProjectBusyError(path);
        throw error;
      }
      db.exec('PRAGMA synchronous = NORMAL');
      migrate(db);
    } catch (error) {
      db.close();
      throw error;
    }
    const store = new ProjectStore(db, path);
    store.seq = store.getProject()?.lastSeq ?? 0;
    return store;
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }

  get lastSeq(): number {
    return this.seq;
  }

  private stmt(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  private run(sql: string, ...params: SQLInputValue[]): void {
    this.stmt(sql).run(...params);
  }

  private get<T = Row>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.stmt(sql).get(...params) as T | undefined;
  }

  private all<T = Row>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.stmt(sql).all(...params) as T[];
  }

  /**
   * Runs `fn` in one write transaction. Events passed to `emit` are appended
   * to the outbox with consecutive sequence numbers and returned as
   * envelopes, to be published after the commit.
   */
  transaction<T>(fn: (emit: Emit) => T): { value: T; envelopes: EventEnvelope[] } {
    if (this.inTransaction) throw new Error('nested transaction');
    const envelopes: EventEnvelope[] = [];
    const startSeq = this.seq;
    const emit: Emit = (event, requestId) => {
      this.docId ??= this.getProject()?.docId ?? null;
      const docId = this.docId;
      if (!docId) throw new Error('no project');
      const seq = this.seq + 1;
      const emittedAt = nowIso();
      this.run(
        'INSERT INTO event_outbox (seq, request_id, event, emitted_at) VALUES (?, ?, ?, ?)',
        seq,
        requestId ?? null,
        JSON.stringify(event),
        emittedAt,
      );
      this.seq = seq;
      envelopes.push({ protocolVersion: PROTOCOL_VERSION, docId, seq, requestId, emittedAt, event });
    };
    this.db.exec('BEGIN IMMEDIATE');
    this.inTransaction = true;
    try {
      const value = fn(emit);
      if (this.seq !== startSeq) this.run('UPDATE project SET last_seq = ?', this.seq);
      this.db.exec('COMMIT');
      return { value, envelopes };
    } catch (error) {
      this.db.exec('ROLLBACK');
      this.seq = startSeq;
      throw error;
    } finally {
      this.inTransaction = false;
    }
  }

  // ---------------------------------------------------------------- project

  getTranslateAll(): boolean {
    return this.get<{ translate_all: number }>('SELECT translate_all FROM project LIMIT 1')?.translate_all === 1;
  }

  setTranslateAll(): void {
    this.run('UPDATE project SET translate_all = 1');
  }

  getUserPaused(): boolean {
    return this.get<{ user_paused: number }>('SELECT user_paused FROM project LIMIT 1')?.user_paused === 1;
  }

  setUserPaused(paused: boolean): void {
    this.run('UPDATE project SET user_paused = ?', paused ? 1 : 0);
  }

  getProject(): ProjectRow | null {
    const row = this.get<Row>('SELECT * FROM project LIMIT 1');
    if (!row) return null;
    return {
      docId: row.doc_id as string,
      title: row.title as string,
      fileName: row.file_name as string,
      fileHash: row.file_hash as string,
      pageCount: row.page_count as number,
      sourceLang: row.source_lang as string,
      targetLang: row.target_lang as string,
      analyzerVersion: row.analyzer_version as number,
      analysisState: row.analysis_state as string | null,
      analyzed: row.analyzed === 1,
      outline: JSON.parse(row.outline as string) as OutlineEntry[],
      references: JSON.parse(row.refs as string) as ReferenceEntry[],
      lastSeq: row.last_seq as number,
    };
  }

  /** Creates the project with its source file and page sizes (the "import" + "inspect" steps); call inside `transaction`. */
  createProject(input: {
    docId: string;
    title: string;
    fileName: string;
    fileHash: string;
    data: Uint8Array;
    pages: PageInfo[];
    sourceLang: string;
    targetLang: string;
    analyzerVersion: number;
  }): void {
    this.run(
      `INSERT INTO project (doc_id, title, file_name, file_hash, page_count, source_lang, target_lang, analyzer_version, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.docId,
      input.title,
      input.fileName,
      input.fileHash,
      input.pages.length,
      input.sourceLang,
      input.targetLang,
      input.analyzerVersion,
      nowIso(),
    );
    this.run('INSERT INTO assets (hash, media_type, data) VALUES (?, ?, ?)', input.fileHash, 'application/pdf', input.data);
    for (const page of input.pages) {
      this.run('INSERT INTO pages (page_index, width, height) VALUES (?, ?, ?)', page.index, page.width, page.height);
    }
  }

  getAsset(hash: string): Uint8Array | null {
    const row = this.get<{ data: Uint8Array }>('SELECT data FROM assets WHERE hash = ?', hash);
    return row ? row.data : null;
  }

  setAnalysisState(state: string): void {
    this.run('UPDATE project SET analysis_state = ?', state);
  }

  setAnalyzed(outline: OutlineEntry[], references: ReferenceEntry[]): void {
    this.run('UPDATE project SET analyzed = 1, outline = ?, refs = ?', JSON.stringify(outline), JSON.stringify(references));
  }

  // ------------------------------------------------------------ pages, nodes

  getPages(): Array<PageInfo & { analyzed: boolean; quality: PageQuality | null }> {
    return this.all<Row>('SELECT * FROM pages ORDER BY page_index').map((r) => ({
      index: r.page_index as number,
      width: r.width as number,
      height: r.height as number,
      analyzed: r.analyzed === 1,
      quality: r.quality ? JSON.parse(r.quality as string) as PageQuality : null,
    }));
  }

  /** Updates stored page dimensions when a lazily opened mixed-size page (e.g. landscape table) is inspected. */
  updatePageSize(pageIndex: number, width: number, height: number): void {
    this.run('UPDATE pages SET width = ?, height = ? WHERE page_index = ?', width, height, pageIndex);
  }

  /** Stores a page's blocks (with their final ids) and marks it analysed. */
  insertPageBlocks(pageIndex: number, blocks: readonly Block[], analyzed = true): void {
    for (const block of blocks) {
      this.run(
        `INSERT INTO nodes (node_id, page_index, reading_order, kind, block) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(node_id) DO UPDATE SET reading_order = excluded.reading_order, kind = excluded.kind, block = excluded.block`,
        block.id,
        pageIndex,
        block.order,
        block.kind,
        JSON.stringify(block),
      );
      this.run('INSERT OR IGNORE INTO node_heads (node_id) VALUES (?)', block.id);
    }
    this.run('UPDATE pages SET analyzed = ? WHERE page_index = ?', analyzed ? 1 : 0, pageIndex);
  }

  /** Replaces all stored blocks on a single page (e.g. after BYOK VLM scanned-page transcription). */
  replacePageBlocks(pageIndex: number, blocks: readonly Block[]): void {
    const oldNodes = this.all<{ node_id: string }>('SELECT node_id FROM nodes WHERE page_index = ?', pageIndex).map(
      (r) => r.node_id,
    );
    for (const nodeId of oldNodes) {
      this.run('DELETE FROM annotations WHERE node_id = ?', nodeId);
      this.run('UPDATE node_heads SET active_revision = NULL WHERE node_id = ?', nodeId);
      this.run('DELETE FROM node_heads WHERE node_id = ?', nodeId);
      this.run(
        'DELETE FROM translation_segments WHERE revision_id IN (SELECT revision_id FROM translation_revisions WHERE node_id = ?)',
        nodeId,
      );
      this.run('DELETE FROM translation_revisions WHERE node_id = ?', nodeId);
      this.run(
        'DELETE FROM usage_ledger WHERE attempt_id IN (SELECT attempt_id FROM job_attempts WHERE job_id IN (SELECT job_id FROM jobs WHERE node_id = ?))',
        nodeId,
      );
      this.run('DELETE FROM job_attempts WHERE job_id IN (SELECT job_id FROM jobs WHERE node_id = ?)', nodeId);
      this.run('DELETE FROM jobs WHERE node_id = ?', nodeId);
      this.run('DELETE FROM nodes WHERE node_id = ?', nodeId);
    }
    this.run('DELETE FROM target_layouts WHERE page_index = ?', pageIndex);
    this.run('DELETE FROM visual_reviews WHERE page_index = ?', pageIndex);
    this.insertPageBlocks(pageIndex, blocks, true);
  }

  setPageQuality(pageIndex: number, quality: PageQuality): void {
    this.run('UPDATE pages SET quality = ? WHERE page_index = ?', JSON.stringify(quality), pageIndex);
  }

  getBlocks(): Block[] {
    return this.all<{ block: string }>('SELECT block FROM nodes ORDER BY reading_order').map(
      (r) => JSON.parse(r.block) as Block,
    );
  }

  getHeads(): HeadRow[] {
    return this.all<Row>('SELECT * FROM node_heads').map((r) => ({
      nodeId: r.node_id as string,
      generation: r.generation as number,
      activeRevision: r.active_revision as string | null,
    }));
  }

  setHeadGeneration(nodeId: string, generation: number): void {
    this.run('UPDATE node_heads SET generation = ? WHERE node_id = ?', generation, nodeId);
  }

  // -------------------------------------------------------------- revisions

  private revisionFrom(r: Row): RevisionRow {
    return {
      revisionId: r.revision_id as string,
      nodeId: r.node_id as string,
      sourceRevision: r.source_revision as number,
      generation: r.generation as number,
      status: r.status as RevisionStatus,
      inputHash: r.input_hash as string,
      provider: r.provider as string,
      model: r.model as string,
      promptVersion: r.prompt_version as number,
      plan: r.plan as string,
    };
  }

  insertRevision(rev: RevisionRow): void {
    this.run(
      `INSERT INTO translation_revisions
         (revision_id, node_id, source_revision, generation, status, input_hash, provider, model, prompt_version, plan, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      rev.revisionId,
      rev.nodeId,
      rev.sourceRevision,
      rev.generation,
      rev.status,
      rev.inputHash,
      rev.provider,
      rev.model,
      rev.promptVersion,
      rev.plan,
      nowIso(),
    );
  }

  getRevision(revisionId: string): RevisionRow | null {
    const row = this.get<Row>('SELECT * FROM translation_revisions WHERE revision_id = ?', revisionId);
    return row ? this.revisionFrom(row) : null;
  }

  /** The open candidate for a node's generation, if any. */
  findCandidate(nodeId: string, generation: number): RevisionRow | null {
    const row = this.get<Row>(
      `SELECT * FROM translation_revisions WHERE node_id = ? AND generation = ? AND status = 'candidate'
       ORDER BY created_at DESC LIMIT 1`,
      nodeId,
      generation,
    );
    return row ? this.revisionFrom(row) : null;
  }

  /** Every open candidate, keyed by node. */
  getCandidates(): RevisionRow[] {
    return this.all<Row>(`SELECT * FROM translation_revisions WHERE status = 'candidate'`).map((r) => this.revisionFrom(r));
  }

  setRevisionStatus(revisionId: string, status: RevisionStatus): void {
    this.run(
      'UPDATE translation_revisions SET status = ?, completed_at = ? WHERE revision_id = ?',
      status,
      status === 'candidate' ? null : nowIso(),
      revisionId,
    );
  }

  /** Makes `revisionId` the node's active translation; the previous one is superseded. */
  activateRevision(nodeId: string, revisionId: string): void {
    const head = this.get<{ active_revision: string | null }>('SELECT active_revision FROM node_heads WHERE node_id = ?', nodeId);
    if (head?.active_revision && head.active_revision !== revisionId) {
      this.setRevisionStatus(head.active_revision, 'superseded');
    }
    this.setRevisionStatus(revisionId, 'active');
    this.run('UPDATE node_heads SET active_revision = ? WHERE node_id = ?', revisionId, nodeId);
  }

  /** Inserts a sentence; returns false when it was already stored (idempotent replay). */
  insertSegment(revisionId: string, segment: Segment): boolean {
    const result = this.stmt(
      `INSERT OR IGNORE INTO translation_segments (revision_id, sentence_id, seg_index, segment, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(revisionId, segment.sentenceId ?? `s${segment.index}`, segment.index, JSON.stringify(segment), nowIso());
    return Number(result.changes) > 0;
  }

  getSegments(revisionId: string): Segment[] {
    return this.all<{ segment: string }>(
      'SELECT segment FROM translation_segments WHERE revision_id = ? ORDER BY seg_index',
      revisionId,
    ).map((r) => JSON.parse(r.segment) as Segment);
  }

  /** Returns active committed translation segments keyed by `nodeId` in a single query. */
  getActiveSegmentsByNode(): Map<string, Segment[]> {
    const rows = this.all<{ node_id: string; segment: string }>(
      `SELECT h.node_id, s.segment
       FROM node_heads h
       JOIN translation_segments s ON s.revision_id = h.active_revision
       WHERE h.active_revision IS NOT NULL
       ORDER BY h.node_id, s.seg_index`,
    );
    const out = new Map<string, Segment[]>();
    for (const row of rows) {
      let list = out.get(row.node_id);
      if (!list) {
        list = [];
        out.set(row.node_id, list);
      }
      list.push(JSON.parse(row.segment) as Segment);
    }
    return out;
  }

  // -------------------------------------------------------- document memory

  getAnnotations(nodeId?: string): Annotation[] {
    const rows = nodeId
      ? this.all<{ annotation: string }>('SELECT annotation FROM annotations WHERE node_id = ? ORDER BY rowid', nodeId)
      : this.all<{ annotation: string }>('SELECT annotation FROM annotations ORDER BY rowid');
    return rows.map((r) => JSON.parse(r.annotation) as Annotation);
  }

  saveAnnotation(annotation: Annotation): void {
    this.run(`INSERT INTO annotations (annotation_id, node_id, annotation) VALUES (?, ?, ?)
      ON CONFLICT(annotation_id) DO UPDATE SET node_id = excluded.node_id, annotation = excluded.annotation`,
      annotation.id, annotation.nodeId, JSON.stringify(annotation));
  }

  deleteAnnotation(id: string): void {
    this.run('DELETE FROM annotations WHERE annotation_id = ?', id);
  }

  getGlossary(): GlossaryEntry[] {
    return this.all<{ entry: string }>('SELECT entry FROM glossary ORDER BY source_key')
      .map((r) => JSON.parse(r.entry) as GlossaryEntry);
  }

  saveGlossaryEntry(entry: GlossaryEntry): void {
    this.run(`INSERT INTO glossary (entry_id, source_key, entry) VALUES (?, ?, ?)
      ON CONFLICT(entry_id) DO UPDATE SET source_key = excluded.source_key, entry = excluded.entry`,
      entry.id, entry.source.toLocaleLowerCase('en-US'), JSON.stringify(entry));
  }

  deleteGlossaryEntry(id: string): void {
    this.run('DELETE FROM glossary WHERE entry_id = ?', id);
  }

  getTargetLayouts(): TargetLayoutPlan[] {
    return this.all<{ plan: string }>('SELECT plan FROM target_layouts ORDER BY page_index, mode')
      .map((r) => JSON.parse(r.plan) as TargetLayoutPlan);
  }

  getVisualReviews(): VisualReviewReport[] {
    return this.all<Row>('SELECT report FROM visual_reviews ORDER BY page_index, mode').map((r) => JSON.parse(r.report as string));
  }

  saveVisualReview(report: VisualReviewReport): void {
    this.run('INSERT OR REPLACE INTO visual_reviews (page_index, mode, report) VALUES (?, ?, ?)', report.pageIndex, report.mode, JSON.stringify(report));
  }

  saveTargetLayout(plan: TargetLayoutPlan): void {
    this.run(`INSERT INTO target_layouts (page_index, mode, input_hash, plan) VALUES (?, ?, ?, ?)
      ON CONFLICT(page_index, mode) DO UPDATE SET input_hash = excluded.input_hash, plan = excluded.plan`,
      plan.pageIndex, plan.mode, plan.layoutInputHash, JSON.stringify(plan));
  }

  // ------------------------------------------------------------------- jobs

  private jobFrom(r: Row): JobRow {
    return {
      jobId: r.job_id as string,
      kind: r.kind as string,
      nodeId: r.node_id as string,
      status: r.status as JobStatus,
      priority: r.priority as string,
      origin: r.origin as JobOrigin,
      generation: r.generation as number,
      attempts: r.attempts as number,
      error: r.error as string | null,
    };
  }

  insertJob(job: Omit<JobRow, 'attempts' | 'error' | 'kind'> & { kind?: string }): void {
    const now = nowIso();
    this.run(
      `INSERT INTO jobs (job_id, node_id, kind, status, priority, origin, generation, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      job.jobId,
      job.nodeId,
      job.kind ?? 'translate',
      job.status,
      job.priority,
      job.origin,
      job.generation,
      now,
      now,
    );
  }

  updateJob(jobId: string, patch: { status?: JobStatus; priority?: string; origin?: JobOrigin; attempts?: number; error?: string | null }): void {
    const current = this.get<Row>('SELECT * FROM jobs WHERE job_id = ?', jobId);
    if (!current) return;
    const job = this.jobFrom(current);
    this.run(
      'UPDATE jobs SET status = ?, priority = ?, origin = ?, attempts = ?, error = ?, updated_at = ? WHERE job_id = ?',
      patch.status ?? job.status,
      patch.priority ?? job.priority,
      patch.origin ?? job.origin,
      patch.attempts ?? job.attempts,
      patch.error === undefined ? job.error : patch.error,
      nowIso(),
      jobId,
    );
  }

  getJobsByStatus(...statuses: JobStatus[]): JobRow[] {
    const marks = statuses.map(() => '?').join(', ');
    return this.all<Row>(`SELECT * FROM jobs WHERE status IN (${marks}) ORDER BY created_at`, ...statuses).map((r) =>
      this.jobFrom(r),
    );
  }

  /** The most recent job per node, for deriving block states. */
  getLatestJobs(): JobRow[] {
    return this.all<Row>(
      `SELECT j.* FROM jobs j
       JOIN (SELECT node_id, MAX(rowid) AS last FROM jobs GROUP BY node_id) l ON j.rowid = l.last`,
    ).map((r) => this.jobFrom(r));
  }

  // -------------------------------------------------------- attempts, tokens

  insertAttempt(input: { attemptId: string; jobId: string; provider: string; model: string }): void {
    this.run(
      `INSERT INTO job_attempts (attempt_id, job_id, status, provider, model, reserved_micro_usd, started_at)
       VALUES (?, ?, 'running', ?, ?, ?, ?)`,
      input.attemptId,
      input.jobId,
      input.provider,
      input.model,
      0, // Legacy column retained for existing projects; no money is reserved.
      nowIso(),
    );
  }

  finishAttempt(attemptId: string, status: AttemptStatus, input: { responseId?: string | null; error?: string | null } = {}): void {
    this.run(
      'UPDATE job_attempts SET status = ?, response_id = ?, error = ?, finished_at = ? WHERE attempt_id = ?',
      status,
      input.responseId ?? null,
      input.error ?? null,
      nowIso(),
      attemptId,
    );
  }

  getRunningAttempts(): Array<{ attemptId: string; provider: string; model: string }> {
    return this.all<Row>(`SELECT * FROM job_attempts WHERE status = 'running'`).map((r) => ({
      attemptId: r.attempt_id as string,
      provider: r.provider as string,
      model: r.model as string,
    }));
  }

  insertUsage(entry: UsageEntry): void {
    this.run(
      `INSERT OR IGNORE INTO usage_ledger
         (attempt_id, provider, model, input_tokens, output_tokens, cache_read_tokens, cost_micro_usd, cost_known, price_version, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      entry.attemptId,
      entry.provider,
      entry.model,
      entry.inputTokens,
      entry.outputTokens,
      entry.cacheReadTokens,
      0, // Legacy monetary columns are inert; historical rows stay intact.
      0,
      'disabled',
      nowIso(),
    );
  }

  usageSums(): UsageSums {
    const row = this.get<Row>(
      `SELECT COALESCE(SUM(input_tokens), 0) AS input, COALESCE(SUM(output_tokens), 0) AS output
       FROM usage_ledger`,
    )!;
    return {
      inputTokens: row.input as number,
      outputTokens: row.output as number,
    };
  }

  // ----------------------------------------------------------------- outbox

  /**
   * Persisted events after `afterSeq`, or null when the outbox no longer
   * covers that range (the client must take a fresh snapshot).
   */
  eventsAfter(afterSeq: number): EventEnvelope[] | null {
    if (afterSeq > this.seq) return null;
    if (afterSeq === this.seq) return [];
    const first = this.get<{ seq: number | null }>('SELECT MIN(seq) AS seq FROM event_outbox');
    if (first?.seq == null || first.seq > afterSeq + 1) return null;
    const docId = this.getProject()!.docId;
    return this.all<Row>('SELECT * FROM event_outbox WHERE seq > ? ORDER BY seq', afterSeq).map((r) => ({
      protocolVersion: PROTOCOL_VERSION,
      docId,
      seq: r.seq as number,
      requestId: (r.request_id as string | null) ?? undefined,
      emittedAt: r.emitted_at as string,
      event: JSON.parse(r.event as string) as EngineEvent,
    }));
  }

  pruneOutbox(keep = OUTBOX_KEEP): void {
    this.run('DELETE FROM event_outbox WHERE seq <= ?', this.seq - keep);
  }
}
