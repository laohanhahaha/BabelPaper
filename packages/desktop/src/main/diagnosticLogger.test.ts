import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readZipEntries } from '@babelpaper/engine';
import { describe, expect, it } from 'vitest';
import {
  EngineCrashGuard,
  RollingFileLogger,
  buildDiagnosticZipBuffer,
  redactSecrets,
} from './diagnosticLogger';

describe('diagnosticLogger & EngineCrashGuard', () => {
  it('redacts OpenAI, Gemini, search keys, bearer tokens, and URL bridge tokens', () => {
    const dirty = [
      'Authorization: Bearer sk-proj-1234567890abcdefghijklmnop',
      'geminiKey=AIzaSyA1234567890abcdefghijklmnopqr',
      'url=http://127.0.0.1:54123/api/web/doc?token=9f8e7d6c5b4a3210&page=1',
      '{"apiKey":"sk-ant-api03-secretvalue123456"}',
      'tavily=tvly-abcdef1234567890',
    ].join(' | ');

    const clean = redactSecrets(dirty);
    expect(clean).not.toContain('1234567890abcdef');
    expect(clean).not.toContain('9f8e7d6c5b4a3210');
    expect(clean).not.toContain('secretvalue123456');
    expect(clean).toContain('[REDACTED]');
  });

  it('rotates rolling log files and exports a sanitized diagnostic .zip bundle', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bp-diag-test-'));
    try {
      const mainLogger = new RollingFileLogger(dir, 'main', { maxBytes: 16 * 1024 });
      const engineLogger = new RollingFileLogger(dir, 'engine', { maxBytes: 16 * 1024 });

      mainLogger.info('boot', 'Started app with key sk-1234567890abcdefghij');
      for (let i = 0; i < 250; i++) {
        engineLogger.warn('worker', `line-${i}-${'x'.repeat(80)}`);
      }

      const mainDisk = readFileSync(mainLogger.filePath, 'utf8');
      expect(mainDisk).not.toContain('sk-1234567890abcdefghij');
      expect(mainDisk).toContain('sk-[REDACTED]');

      const zipBuf = buildDiagnosticZipBuffer({
        logsDir: dir,
        summary: {
          appVersion: '0.1.0',
          proxyMode: 'system',
          activeProviderProtocol: 'openai',
          embeddingProtocol: 'local-onnx',
          embeddingEnabled: true,
          customLibraryDir: false,
        },
      });

      const entries = readZipEntries(new Uint8Array(zipBuf));
      expect(entries.has('environment.json')).toBe(true);
      expect(entries.has('logs/main.log')).toBe(true);
      expect(entries.has('logs/engine.log')).toBe(true);
      expect(entries.has('logs/engine.1.log')).toBe(true);

      const envJson = JSON.parse(Buffer.from(entries.get('environment.json')!).toString('utf8'));
      expect(envJson.appVersion).toBe('0.1.0');
      expect(envJson.proxyMode).toBe('system');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('applies exponential backoff and circuit-breaks after rapid consecutive crashes', () => {
    const guard = new EngineCrashGuard({ windowMs: 30_000, maxCrashes: 5 });
    expect(guard.recordCrash(1_000)).toEqual({ shouldRestart: true, delayMs: 250, crashCount: 1 });
    expect(guard.recordCrash(2_000)).toEqual({ shouldRestart: true, delayMs: 1000, crashCount: 2 });
    expect(guard.recordCrash(3_000)).toEqual({ shouldRestart: true, delayMs: 2500, crashCount: 3 });
    expect(guard.recordCrash(4_000)).toEqual({ shouldRestart: true, delayMs: 5000, crashCount: 4 });
    expect(guard.recordCrash(5_000)).toEqual({ shouldRestart: false, delayMs: 0, crashCount: 5 });

    // After sliding window expires (40s > 30s), crashes recover cleanly
    expect(guard.recordCrash(40_000)).toEqual({ shouldRestart: true, delayMs: 250, crashCount: 1 });

    guard.reset();
    expect(guard.recordCrash(41_000)).toEqual({ shouldRestart: true, delayMs: 250, crashCount: 1 });
  });
});
