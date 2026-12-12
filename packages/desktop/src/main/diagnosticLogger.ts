/**
 * Redacted rolling file logger, exponential engine crash circuit-breaker, and
 * sanitized `.zip` diagnostic bundle builder for open-source issue reporting.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { arch, platform, release } from 'node:os';
import { join } from 'node:path';
import { writeZipArchive } from '@babelpaper/engine';

const DEFAULT_MAX_LOG_BYTES = 1.5 * 1024 * 1024; // 1.5 MiB per file (max ~6 MiB total across main + engine)

/**
 * Scrubs API keys, bearer tokens, local bridge tokens, and secret JSON fields
 * from log lines before anything touches disk or leaves in a diagnostic export.
 */
export function redactSecrets(input: string): string {
  if (!input) return '';
  return input
    .replace(/\bsk-[A-Za-z0-9_-]{10,}\b/g, 'sk-[REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, 'AIza[REDACTED]')
    .replace(/\b(tvly|exa|BSA)-[A-Za-z0-9_-]{8,}\b/g, '$1-[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]')
    .replace(/([?&]token=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(
      /("?(?:apiKey|api_key|secret|password|x-babel-token|authorization)"?\s*[:=]\s*"?)([^"\s,}\]]+)/gi,
      '$1[REDACTED]',
    );
}

function formatLogArg(value: unknown): string {
  if (value instanceof Error) {
    return `${value.name}: ${value.message}${value.stack ? `\n${value.stack}` : ''}`;
  }
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export class RollingFileLogger {
  readonly filePath: string;
  readonly rotatedPath: string;
  private readonly maxBytes: number;
  private ready = false;

  constructor(
    readonly logsDir: string,
    readonly name: 'main' | 'engine',
    options: { maxBytes?: number } = {},
  ) {
    this.filePath = join(logsDir, `${name}.log`);
    this.rotatedPath = join(logsDir, `${name}.1.log`);
    this.maxBytes = Math.max(16 * 1024, options.maxBytes ?? DEFAULT_MAX_LOG_BYTES);
  }

  private ensureDir(): boolean {
    if (this.ready) return true;
    try {
      mkdirSync(this.logsDir, { recursive: true });
      this.ready = true;
      return true;
    } catch {
      return false;
    }
  }

  private rotateIfNeeded(): void {
    try {
      if (!existsSync(this.filePath)) return;
      const size = statSync(this.filePath).size;
      if (size < this.maxBytes) return;
      if (existsSync(this.rotatedPath)) rmSync(this.rotatedPath, { force: true });
      renameSync(this.filePath, this.rotatedPath);
    } catch {
      // Never throw from diagnostic logging.
    }
  }

  write(level: 'INFO' | 'WARN' | 'ERROR', scope: string, ...args: unknown[]): void {
    if (!this.ensureDir()) return;
    this.rotateIfNeeded();
    const raw = args.map(formatLogArg).join(' ');
    const safe = redactSecrets(raw);
    const line = `[${new Date().toISOString()}] [${level}] [${scope}] ${safe}\n`;
    try {
      appendFileSync(this.filePath, line, 'utf8');
    } catch {
      // Never crash the app if disk is full or read-only.
    }
  }

  info(scope: string, ...args: unknown[]): void {
    this.write('INFO', scope, ...args);
  }

  warn(scope: string, ...args: unknown[]): void {
    this.write('WARN', scope, ...args);
  }

  error(scope: string, ...args: unknown[]): void {
    this.write('ERROR', scope, ...args);
  }
}

export function installProcessErrorHooks(logger: RollingFileLogger, scope: string): void {
  process.on('uncaughtException', (err) => {
    logger.error(scope, 'uncaughtException:', err);
  });
  process.on('unhandledRejection', (reason) => {
    logger.error(scope, 'unhandledRejection:', reason);
  });
}

const BACKOFF_STEPS_MS = [250, 1000, 2500, 5000] as const;

/**
 * Sliding-window exponential backoff & circuit breaker preventing infinite
 * 100%-CPU utilityProcess restart loops on fatal startup crashes.
 */
export class EngineCrashGuard {
  private timestamps: number[] = [];
  private readonly windowMs: number;
  private readonly maxCrashes: number;

  constructor(options: { windowMs?: number; maxCrashes?: number } = {}) {
    this.windowMs = options.windowMs ?? 30_000;
    this.maxCrashes = options.maxCrashes ?? 5;
  }

  recordCrash(now = Date.now()): { shouldRestart: boolean; delayMs: number; crashCount: number } {
    this.timestamps = this.timestamps.filter((t) => now - t <= this.windowMs);
    this.timestamps.push(now);
    const crashCount = this.timestamps.length;
    if (crashCount >= this.maxCrashes) {
      return { shouldRestart: false, delayMs: 0, crashCount };
    }
    const delayMs = BACKOFF_STEPS_MS[Math.min(crashCount - 1, BACKOFF_STEPS_MS.length - 1)] ?? 5000;
    return { shouldRestart: true, delayMs, crashCount };
  }

  reset(): void {
    this.timestamps = [];
  }
}

export interface DiagnosticEnvironmentSummary {
  appVersion: string;
  electronVersion?: string;
  nodeVersion: string;
  platform: string;
  arch: string;
  osRelease: string;
  exportedAt: string;
  proxyMode: string;
  activeProviderProtocol: string;
  embeddingProtocol: string;
  embeddingEnabled: boolean;
  customLibraryDir: boolean;
}

export function buildDiagnosticZipBuffer(input: {
  logsDir: string;
  summary: Omit<DiagnosticEnvironmentSummary, 'nodeVersion' | 'platform' | 'arch' | 'osRelease' | 'exportedAt'>;
}): Buffer {
  const envPayload: DiagnosticEnvironmentSummary = {
    ...input.summary,
    nodeVersion: process.versions.node,
    electronVersion: input.summary.electronVersion ?? process.versions.electron,
    platform: platform(),
    arch: arch(),
    osRelease: release(),
    exportedAt: new Date().toISOString(),
  };

  const entries: Array<{ path: string; data: Uint8Array }> = [
    {
      path: 'environment.json',
      data: Buffer.from(JSON.stringify(envPayload, null, 2), 'utf8'),
    },
  ];

  for (const logFile of ['main.log', 'main.1.log', 'engine.log', 'engine.1.log']) {
    const full = join(input.logsDir, logFile);
    if (!existsSync(full)) continue;
    try {
      const content = redactSecrets(readFileSync(full, 'utf8'));
      entries.push({
        path: `logs/${logFile}`,
        data: Buffer.from(content, 'utf8'),
      });
    } catch {
      // Skip unreadable file.
    }
  }

  return Buffer.from(writeZipArchive(entries));
}
