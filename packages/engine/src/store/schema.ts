/**
 * Schema of a `.babel` project: one SQLite database per document.
 *
 * Migrations run inside a transaction and are keyed by `PRAGMA user_version`.
 */

import type { DatabaseSync } from 'node:sqlite';

const MIGRATIONS: readonly string[] = [
  // 1: initial schema
  `
  CREATE TABLE project (
    doc_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    file_name TEXT NOT NULL,
    file_hash TEXT NOT NULL,
    page_count INTEGER NOT NULL,
    source_lang TEXT NOT NULL,
    target_lang TEXT NOT NULL,
    analyzer_version INTEGER NOT NULL,
    -- AnalysisState after the last analysed page, so analysis can resume
    analysis_state TEXT,
    analyzed INTEGER NOT NULL DEFAULT 0,
    outline TEXT NOT NULL DEFAULT '[]',
    refs TEXT NOT NULL DEFAULT '[]',
    last_seq INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  CREATE TABLE assets (
    hash TEXT PRIMARY KEY,
    media_type TEXT NOT NULL,
    data BLOB NOT NULL
  );

  CREATE TABLE pages (
    page_index INTEGER PRIMARY KEY,
    width REAL NOT NULL,
    height REAL NOT NULL,
    analyzed INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE nodes (
    node_id TEXT PRIMARY KEY,
    page_index INTEGER NOT NULL REFERENCES pages(page_index),
    reading_order INTEGER NOT NULL,
    kind TEXT NOT NULL,
    source_revision INTEGER NOT NULL DEFAULT 1,
    block TEXT NOT NULL
  );
  CREATE INDEX nodes_by_order ON nodes(reading_order);

  CREATE TABLE translation_revisions (
    revision_id TEXT PRIMARY KEY,
    node_id TEXT NOT NULL REFERENCES nodes(node_id),
    source_revision INTEGER NOT NULL,
    generation INTEGER NOT NULL,
    -- candidate | active | superseded | discarded
    status TEXT NOT NULL,
    input_hash TEXT NOT NULL,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    prompt_version INTEGER NOT NULL,
    -- sentence plan: ids, source ranges and protected objects
    plan TEXT NOT NULL,
    created_at TEXT NOT NULL,
    completed_at TEXT
  );
  CREATE INDEX revisions_by_node ON translation_revisions(node_id, status);

  CREATE TABLE node_heads (
    node_id TEXT PRIMARY KEY REFERENCES nodes(node_id),
    generation INTEGER NOT NULL DEFAULT 0,
    active_revision TEXT REFERENCES translation_revisions(revision_id)
  );

  CREATE TABLE translation_segments (
    revision_id TEXT NOT NULL REFERENCES translation_revisions(revision_id),
    sentence_id TEXT NOT NULL,
    seg_index INTEGER NOT NULL,
    segment TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (revision_id, sentence_id)
  );

  CREATE TABLE jobs (
    job_id TEXT PRIMARY KEY,
    node_id TEXT NOT NULL REFERENCES nodes(node_id),
    kind TEXT NOT NULL,
    -- queued | running | succeeded | failed | cancelled
    status TEXT NOT NULL,
    priority TEXT NOT NULL,
    -- viewport | explicit
    origin TEXT NOT NULL,
    generation INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX jobs_by_status ON jobs(status);
  CREATE INDEX jobs_by_node ON jobs(node_id);

  CREATE TABLE job_attempts (
    attempt_id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL REFERENCES jobs(job_id),
    -- running | succeeded | failed | aborted | unknown_outcome
    status TEXT NOT NULL,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    response_id TEXT,
    -- legacy monetary metadata; no longer used by the engine
    reserved_micro_usd INTEGER NOT NULL,
    error TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE INDEX attempts_by_status ON job_attempts(status);

  CREATE TABLE usage_ledger (
    entry_id INTEGER PRIMARY KEY AUTOINCREMENT,
    attempt_id TEXT NOT NULL UNIQUE REFERENCES job_attempts(attempt_id),
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cost_micro_usd INTEGER NOT NULL,
    cost_known INTEGER NOT NULL,
    price_version TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE event_outbox (
    seq INTEGER PRIMARY KEY,
    request_id TEXT,
    event TEXT NOT NULL,
    emitted_at TEXT NOT NULL
  );
  `,
  // 2: annotations and document terminology travel with the project.
  `
  CREATE TABLE annotations (
    annotation_id TEXT PRIMARY KEY,
    node_id TEXT NOT NULL REFERENCES nodes(node_id),
    annotation TEXT NOT NULL
  );
  CREATE INDEX annotations_by_node ON annotations(node_id);
  CREATE TABLE glossary (
    entry_id TEXT PRIMARY KEY,
    source_key TEXT NOT NULL UNIQUE,
    entry TEXT NOT NULL
  );
  `,
  // 3: validated target layout advice, keyed by page/mode and input revisions.
  `
  CREATE TABLE target_layouts (
    page_index INTEGER NOT NULL REFERENCES pages(page_index),
    mode TEXT NOT NULL,
    input_hash TEXT NOT NULL,
    plan TEXT NOT NULL,
    PRIMARY KEY (page_index, mode)
  );
  `,
  // 4: source quality, including pages without usable native text.
  `ALTER TABLE pages ADD COLUMN quality TEXT;`,
  // 5: an explicit pause survives an engine restart or reopening the document.
  `ALTER TABLE project ADD COLUMN user_paused INTEGER NOT NULL DEFAULT 0;`,
  // 6: whole-document translation includes future pages and survives reopening.
  // Existing projects adopt sequential continuation before old queued jobs resume.
  // A new database has no project row yet; its first request still waits for the renderer.
  `ALTER TABLE project ADD COLUMN translate_all INTEGER NOT NULL DEFAULT 0;
   UPDATE project SET translate_all = 1;`,
  // 7: completed visual checks and unresolved issues survive reopening.
  `CREATE TABLE visual_reviews (page_index INTEGER NOT NULL REFERENCES pages(page_index),
    mode TEXT NOT NULL, report TEXT NOT NULL, PRIMARY KEY (page_index, mode));`,
];

export const SCHEMA_VERSION = MIGRATIONS.length;

export function migrate(db: DatabaseSync): void {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number };
  const current = row.user_version;
  if (current > SCHEMA_VERSION) {
    throw new Error(`工程文件版本 ${current} 高于当前程序支持的 ${SCHEMA_VERSION}，请升级程序`);
  }
  for (let version = current; version < SCHEMA_VERSION; version++) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(MIGRATIONS[version]!);
      db.exec(`PRAGMA user_version = ${version + 1}`);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}
