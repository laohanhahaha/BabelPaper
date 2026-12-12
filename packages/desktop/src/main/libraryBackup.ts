/**
 * Full Managed Library `.zip` backup & restore engine.
 *
 * Caller MUST stop the engine utilityProcess before invoking backup or restore
 * so all SQLite connections and WAL journals are cleanly checkpointed and closed.
 */

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, normalize, resolve } from 'node:path';
import { readZipEntries, writeZipArchive } from '@babelpaper/engine';

export const BACKUP_FORMAT_ID = 'babelpaper-backup-v1';

export interface LibraryBackupManifest {
  format: typeof BACKUP_FORMAT_ID;
  createdAt: string;
  appVersion: string;
  includePdfs: boolean;
  fileCount: number;
  totalBytes: number;
}

export interface CreateBackupResult {
  zipBuffer: Buffer;
  manifest: LibraryBackupManifest;
}

export interface RestoreBackupResult {
  restoredFiles: number;
  includePdfs: boolean;
  safetySnapshotDir?: string;
}

function collectFiles(
  rootDir: string,
  includePdfs: boolean,
): Array<{ relPath: string; absPath: string; size: number }> {
  if (!existsSync(rootDir)) return [];
  const results: Array<{ relPath: string; absPath: string; size: number }> = [];

  const walk = (currentDir: string, prefix: string) => {
    for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
      const lower = entry.name.toLowerCase();
      if (lower.endsWith('-shm')) continue;
      const fullPath = join(currentDir, entry.name);
      const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!includePdfs && prefix === '' && lower === 'attachments') continue;
        walk(fullPath, relPath);
      } else if (entry.isFile()) {
        if (!includePdfs && lower === 'source.pdf') continue;
        const size = statSync(fullPath).size;
        results.push({ relPath, absPath: fullPath, size });
      }
    }
  };

  walk(rootDir, '');
  return results;
}

export function createLibraryBackupArchive(
  libraryDir: string,
  options: { includePdfs: boolean; appVersion: string },
): CreateBackupResult {
  const resolvedRoot = resolve(libraryDir);
  const files = collectFiles(resolvedRoot, options.includePdfs);
  const totalBytes = files.reduce((sum, f) => sum + f.size, 0);

  const manifest: LibraryBackupManifest = {
    format: BACKUP_FORMAT_ID,
    createdAt: new Date().toISOString(),
    appVersion: options.appVersion,
    includePdfs: options.includePdfs,
    fileCount: files.length,
    totalBytes,
  };

  const zipEntries: Array<{ path: string; data: Uint8Array }> = [
    {
      path: 'backup-manifest.json',
      data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'),
    },
  ];

  for (const file of files) {
    zipEntries.push({
      path: `library/${file.relPath}`,
      data: new Uint8Array(readFileSync(file.absPath)),
    });
  }

  return {
    zipBuffer: Buffer.from(writeZipArchive(zipEntries)),
    manifest,
  };
}

function isSafeRelativePath(rel: string): boolean {
  if (!rel || rel.startsWith('/') || rel.startsWith('\\') || rel.includes(':') || rel.includes('\0')) {
    return false;
  }
  const parts = rel.split(/[\\/]+/);
  return parts.every((p) => p.length > 0 && p !== '.' && p !== '..');
}

export function restoreLibraryBackupArchive(
  libraryDir: string,
  zipBytes: Uint8Array,
  options: { snapshotParentDir?: string } = {},
): RestoreBackupResult {
  const entries = readZipEntries(zipBytes);
  const manifestBytes = entries.get('backup-manifest.json');
  if (!manifestBytes) {
    throw new Error('无效的备份文件：缺少 backup-manifest.json');
  }

  let manifest: LibraryBackupManifest;
  try {
    manifest = JSON.parse(Buffer.from(manifestBytes).toString('utf8')) as LibraryBackupManifest;
  } catch {
    throw new Error('无效的备份文件：清单 JSON 解析失败');
  }
  if (manifest.format !== BACKUP_FORMAT_ID) {
    throw new Error(`不支持的备份格式版本：${String((manifest as { format?: unknown }).format)}`);
  }

  const resolvedRoot = resolve(libraryDir);
  let safetySnapshotDir: string | undefined;

  // Save a pre-restore safety snapshot of existing SQLite databases before overwriting.
  if (existsSync(join(resolvedRoot, 'library.sqlite')) && options.snapshotParentDir) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const snapTarget = resolve(options.snapshotParentDir, `pre-restore-${stamp}`);
    mkdirSync(snapTarget, { recursive: true });
    cpSync(resolvedRoot, snapTarget, {
      recursive: true,
      force: true,
      filter: (src) => {
        const lower = src.toLowerCase();
        // Snapshot databases, skills, and artifacts without duplicating gigabytes of PDFs.
        return !lower.endsWith('source.pdf') && !lower.endsWith('-shm');
      },
    });
    safetySnapshotDir = snapTarget;
  }

  mkdirSync(resolvedRoot, { recursive: true });
  let restoredFiles = 0;

  for (const [entryPath, data] of entries.entries()) {
    if (entryPath === 'backup-manifest.json') continue;
    if (!entryPath.startsWith('library/')) continue;
    const rel = entryPath.slice('library/'.length);
    if (!isSafeRelativePath(rel)) {
      throw new Error(`备份包内包含非法路径：${entryPath}`);
    }
    const dest = resolve(resolvedRoot, normalize(rel));
    const normRoot = process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
    const normDest = process.platform === 'win32' ? dest.toLowerCase() : dest;
    if (!normDest.startsWith(`${normRoot}\\`) && !normDest.startsWith(`${normRoot}/`)) {
      throw new Error(`备份路径越界：${entryPath}`);
    }
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, data);
    restoredFiles++;
  }

  return {
    restoredFiles,
    includePdfs: Boolean(manifest.includePdfs),
    safetySnapshotDir,
  };
}
