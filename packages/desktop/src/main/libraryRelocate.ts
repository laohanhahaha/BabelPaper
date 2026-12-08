/**
 * Safe Managed Library directory inspection and cross-drive relocation/migration.
 *
 * Designed so the user never loses data when moving their local PDF library
 * off the system drive (e.g. `C:\Users\...\AppData\Roaming\BabelPaper\library`
 * -> `D:\BabelPaper-Library`):
 * - Rejects self/parent/child overlapping paths to prevent recursive copy bugs.
 * - Uses cross-drive-safe `cpSync` (never fails with `EXDEV` across Windows drives).
 * - Verifies `library.sqlite` exists & matches byte size after copy before touching
 *   settings or optionally cleaning up the old copy.
 */

import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, normalize, relative, resolve } from 'node:path';
import type { DirectoryInspectResult, LibraryRelocateMode } from '../shared/ipc';

function normalizeCompare(dirPath: string): string {
  const abs = normalize(resolve(dirPath));
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function isNestedPath(parentDir: string, childDir: string): boolean {
  const rel = relative(normalizeCompare(parentDir), normalizeCompare(childDir));
  return rel !== '' && !rel.startsWith('..') && !rel.includes(':');
}

function countFiles(dir: string): number {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) total += countFiles(full);
    else total += 1;
  }
  return total;
}

export function inspectLibraryDirectory(currentDir: string, targetDir: string): DirectoryInspectResult {
  const resolvedCurrent = resolve(currentDir);
  const resolvedTarget = resolve(targetDir);
  const sameAsCurrent = normalizeCompare(resolvedCurrent) === normalizeCompare(resolvedTarget);
  const exists = existsSync(resolvedTarget);
  const entries = exists ? readdirSync(resolvedTarget) : [];
  const isEmpty = entries.length === 0;
  const hasExistingLibrary = exists && existsSync(join(resolvedTarget, 'library.sqlite'));

  let conflictReason: string | undefined;
  if (sameAsCurrent) {
    conflictReason = '所选目录与当前文档库目录相同。';
  } else if (isNestedPath(resolvedCurrent, resolvedTarget)) {
    conflictReason = '新目录不能位于当前文档库目录内部。';
  } else if (isNestedPath(resolvedTarget, resolvedCurrent)) {
    conflictReason = '新目录不能是当前文档库的上级目录。';
  }

  return {
    path: resolvedTarget,
    exists,
    isEmpty,
    hasExistingLibrary,
    sameAsCurrent,
    conflictReason,
  };
}

export interface RelocateExecutionResult {
  copiedFiles: number;
  removedOld: boolean;
}

/**
 * Copies (for `migrate`) or validates (for `switch`) a Managed Library move.
 * Caller MUST stop the engine first so all SQLite connections & WAL files are flushed and closed.
 */
export function executeLibraryRelocation(
  currentDir: string,
  targetDir: string,
  options: { mode: LibraryRelocateMode; removeOld?: boolean },
): RelocateExecutionResult {
  const info = inspectLibraryDirectory(currentDir, targetDir);
  if (info.conflictReason) {
    throw new Error(info.conflictReason);
  }

  const resolvedCurrent = resolve(currentDir);
  const resolvedTarget = resolve(targetDir);
  mkdirSync(resolvedTarget, { recursive: true });

  if (options.mode === 'switch') {
    return { copiedFiles: 0, removedOld: false };
  }

  if (!info.isEmpty && !info.hasExistingLibrary) {
    throw new Error('目标目录非空且不含已有 BabelPaper 文档库，请选择空目录或新建子文件夹（如 BabelPaper-Library）以防覆盖其他文件。');
  }

  let copiedFiles = 0;
  if (existsSync(resolvedCurrent)) {
    const sourceDb = join(resolvedCurrent, 'library.sqlite');
    const sourceDbSize = existsSync(sourceDb) ? statSync(sourceDb).size : null;

    cpSync(resolvedCurrent, resolvedTarget, {
      recursive: true,
      force: true,
      preserveTimestamps: true,
      filter: (src) => {
        const lower = src.toLowerCase();
        // Skip ephemeral SQLite lock sidecars if any lingered; main DB was cleanly closed before copy.
        return !lower.endsWith('-shm');
      },
    });

    copiedFiles = countFiles(resolvedTarget);

    if (sourceDbSize !== null) {
      const targetDb = join(resolvedTarget, 'library.sqlite');
      if (!existsSync(targetDb) || statSync(targetDb).size !== sourceDbSize) {
        throw new Error('迁移校验失败：目标目录中的 library.sqlite 大小与原库不一致，已保留原目录。');
      }
    }
  }

  let removedOld = false;
  if (options.removeOld && existsSync(resolvedCurrent)) {
    try {
      rmSync(resolvedCurrent, { recursive: true, force: true });
      removedOld = true;
    } catch {
      // Non-fatal: data is already safely copied & verified at the new directory.
      removedOld = false;
    }
  }

  return { copiedFiles, removedOld };
}
