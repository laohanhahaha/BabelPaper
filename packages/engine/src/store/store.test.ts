import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { migrate, SCHEMA_VERSION } from './schema';
import { ProjectStore } from './ProjectStore';

describe('project upgrades and request history', () => {
  it('adds memory/layout tables to v1 while preserving node identities', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec('CREATE TABLE project (doc_id TEXT PRIMARY KEY); CREATE TABLE pages (page_index INTEGER PRIMARY KEY); CREATE TABLE nodes (node_id TEXT PRIMARY KEY, block TEXT); PRAGMA user_version = 1;');
      db.exec("INSERT INTO project VALUES ('original-project')");
      db.prepare('INSERT INTO nodes VALUES (?, ?)').run('stable-id', '{"sourceText":"Keep this"}');
      db.exec('INSERT INTO pages VALUES (0)');
      migrate(db);
      expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: SCHEMA_VERSION });
      expect(db.prepare('SELECT node_id, block FROM nodes').get()).toEqual({ node_id: 'stable-id', block: '{"sourceText":"Keep this"}' });
      expect(db.prepare('SELECT quality FROM pages').get()).toEqual({ quality: null });
      expect(db.prepare('SELECT doc_id, user_paused, translate_all FROM project').get()).toEqual({ doc_id: 'original-project', user_paused: 0, translate_all: 1 });
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name IN ('annotations','glossary','target_layouts')").all()).toHaveLength(3);
    } finally { db.close(); }
  });

  it('records tokens once per completed attempt without inventing usage for unknown outcomes', () => {
    const store = ProjectStore.open(':memory:');
    try {
      store.transaction(() => {
        store.createProject({ docId: 'd', title: 'Paper', fileName: 'p.pdf', fileHash: 'hash', data: new Uint8Array([1]),
          pages: [{ index: 0, width: 600, height: 800 }], sourceLang: 'en', targetLang: 'zh', analyzerVersion: 1 });
        store.insertPageBlocks(0, [{ id: 'b', kind: 'paragraph', pageIndex: 0, bbox: [0, 0, 100, 20], order: 0,
          sourceText: 'Text.', lines: [], fontSize: 10 }]);
        store.insertJob({ jobId: 'j', nodeId: 'b', status: 'running', priority: 'visible', origin: 'explicit', generation: 0 });
        store.insertAttempt({ attemptId: 'a', jobId: 'j', provider: 'p', model: 'm' });
        store.finishAttempt('a', 'unknown_outcome');
        store.insertAttempt({ attemptId: 'b', jobId: 'j', provider: 'p', model: 'm' });
        store.finishAttempt('b', 'succeeded');
        const usage = { attemptId: 'b', provider: 'p', model: 'm', inputTokens: 100, outputTokens: 20, cacheReadTokens: 0 };
        store.insertUsage(usage);
        store.insertUsage(usage);
      });
      expect(store.usageSums()).toEqual({ inputTokens: 100, outputTokens: 20 });
      expect(store.getRunningAttempts()).toEqual([]);
    } finally { store.close(); }
  });
});
