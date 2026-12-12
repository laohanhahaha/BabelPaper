import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createLibraryBackupArchive, restoreLibraryBackupArchive } from './libraryBackup';

describe('libraryBackup', () => {
  it('creates and restores full & metadata-only backups with pre-restore safety snapshot', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'bp-backup-test-'));
    try {
      const srcLib = join(tmp, 'src-lib');
      mkdirSync(join(srcLib, 'docs', 'doc-1'), { recursive: true });
      mkdirSync(join(srcLib, 'skills'), { recursive: true });
      writeFileSync(join(srcLib, 'library.sqlite'), 'SQLITE-LIB-V1');
      writeFileSync(join(srcLib, 'docs', 'doc-1', 'project.sqlite'), 'PROJECT-TRANSLATIONS-V1');
      writeFileSync(join(srcLib, 'docs', 'doc-1', 'source.pdf'), '%PDF-1.4-ORIGINAL');
      writeFileSync(join(srcLib, 'skills', 'custom.md'), '# Custom Skill');

      // 1. Metadata-only backup skips source.pdf
      const lite = createLibraryBackupArchive(srcLib, { includePdfs: false, appVersion: '0.1.0' });
      expect(lite.manifest.includePdfs).toBe(false);
      expect(lite.manifest.fileCount).toBe(3);

      // 2. Full backup includes source.pdf
      const full = createLibraryBackupArchive(srcLib, { includePdfs: true, appVersion: '0.1.0' });
      expect(full.manifest.includePdfs).toBe(true);
      expect(full.manifest.fileCount).toBe(4);

      // 3. Restore over an existing library creates a safety snapshot first
      const dstLib = join(tmp, 'dst-lib');
      mkdirSync(dstLib, { recursive: true });
      writeFileSync(join(dstLib, 'library.sqlite'), 'OLD-LIB-STATE');

      const snapRoot = join(tmp, 'snapshots');
      const restored = restoreLibraryBackupArchive(dstLib, new Uint8Array(full.zipBuffer), {
        snapshotParentDir: snapRoot,
      });
      expect(restored.restoredFiles).toBe(4);
      expect(restored.includePdfs).toBe(true);
      expect(restored.safetySnapshotDir).toBeTruthy();
      expect(readFileSync(join(restored.safetySnapshotDir!, 'library.sqlite'), 'utf8')).toBe('OLD-LIB-STATE');

      expect(readFileSync(join(dstLib, 'library.sqlite'), 'utf8')).toBe('SQLITE-LIB-V1');
      expect(readFileSync(join(dstLib, 'docs', 'doc-1', 'project.sqlite'), 'utf8')).toBe('PROJECT-TRANSLATIONS-V1');
      expect(existsSync(join(dstLib, 'docs', 'doc-1', 'source.pdf'))).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
