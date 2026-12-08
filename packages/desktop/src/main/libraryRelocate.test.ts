import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { executeLibraryRelocation, inspectLibraryDirectory } from './libraryRelocate';

describe('libraryRelocate', () => {
  function setupTemp(): { root: string; cleanup: () => void } {
    const root = mkdtempSync(join(tmpdir(), 'bp-relocate-'));
    return {
      root,
      cleanup: () => rmSync(root, { recursive: true, force: true }),
    };
  }

  it('rejects same, nested-child, and parent directories', () => {
    const { root, cleanup } = setupTemp();
    try {
      const current = join(root, 'library');
      mkdirSync(join(current, 'docs'), { recursive: true });

      expect(inspectLibraryDirectory(current, current).conflictReason).toBeTruthy();
      expect(inspectLibraryDirectory(current, join(current, 'sub')).conflictReason).toBeTruthy();
      expect(inspectLibraryDirectory(current, root).conflictReason).toBeTruthy();
    } finally {
      cleanup();
    }
  });

  it('migrates library.sqlite and managed PDFs safely while keeping old backup by default', () => {
    const { root, cleanup } = setupTemp();
    try {
      const current = join(root, 'old-lib');
      const target = join(root, 'new-lib');
      mkdirSync(join(current, 'docs', 'doc-abc'), { recursive: true });
      mkdirSync(target, { recursive: true });
      writeFileSync(join(current, 'library.sqlite'), Buffer.from('SQLite format 3\0test-payload'));
      writeFileSync(join(current, 'library.sqlite-shm'), Buffer.from('ephemeral'));
      writeFileSync(join(current, 'docs', 'doc-abc', 'source.pdf'), Buffer.from('%PDF-1.7 sample'));

      const result = executeLibraryRelocation(current, target, { mode: 'migrate', removeOld: false });
      expect(result.copiedFiles).toBe(2);
      expect(result.removedOld).toBe(false);
      expect(existsSync(join(current, 'library.sqlite'))).toBe(true);
      expect(readFileSync(join(target, 'library.sqlite'), 'utf8')).toBe('SQLite format 3\0test-payload');
      expect(readFileSync(join(target, 'docs', 'doc-abc', 'source.pdf'), 'utf8')).toBe('%PDF-1.7 sample');
      expect(existsSync(join(target, 'library.sqlite-shm'))).toBe(false);
    } finally {
      cleanup();
    }
  });

  it('removes old directory when removeOld is explicitly enabled', () => {
    const { root, cleanup } = setupTemp();
    try {
      const current = join(root, 'old-lib');
      const target = join(root, 'new-lib');
      mkdirSync(current, { recursive: true });
      mkdirSync(target, { recursive: true });
      writeFileSync(join(current, 'library.sqlite'), Buffer.from('db-bytes-12345'));

      const result = executeLibraryRelocation(current, target, { mode: 'migrate', removeOld: true });
      expect(result.removedOld).toBe(true);
      expect(existsSync(current)).toBe(false);
      expect(readFileSync(join(target, 'library.sqlite'), 'utf8')).toBe('db-bytes-12345');
    } finally {
      cleanup();
    }
  });

  it('refuses migrating into a non-empty unrelated folder and allows switching to an existing library', () => {
    const { root, cleanup } = setupTemp();
    try {
      const current = join(root, 'lib-a');
      const unrelated = join(root, 'other-files');
      const existingLib = join(root, 'lib-b');
      mkdirSync(current, { recursive: true });
      mkdirSync(unrelated, { recursive: true });
      mkdirSync(existingLib, { recursive: true });
      writeFileSync(join(current, 'library.sqlite'), Buffer.from('lib-a'));
      writeFileSync(join(unrelated, 'notes.txt'), 'keep me');
      writeFileSync(join(existingLib, 'library.sqlite'), Buffer.from('lib-b'));

      expect(() => executeLibraryRelocation(current, unrelated, { mode: 'migrate' })).toThrow(/非空/);

      const info = inspectLibraryDirectory(current, existingLib);
      expect(info.hasExistingLibrary).toBe(true);
      expect(info.conflictReason).toBeUndefined();

      const switched = executeLibraryRelocation(current, existingLib, { mode: 'switch' });
      expect(switched.copiedFiles).toBe(0);
      expect(readFileSync(join(existingLib, 'library.sqlite'), 'utf8')).toBe('lib-b');
    } finally {
      cleanup();
    }
  });
});
