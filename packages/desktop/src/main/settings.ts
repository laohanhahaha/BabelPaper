import { app, safeStorage } from 'electron';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { normalizeModelExecutionLimits, normalizeContextWindowTokens } from '@babelpaper/core';
import {
  DEFAULT_SETTINGS,
  type ApiKeyStatus,
  type AppSettings,
  type ProviderId,
} from '../shared/ipc';

const settingsPath = () => join(app.getPath('userData'), 'settings.json');
const secretsPath = () => join(app.getPath('userData'), 'secrets.json');

function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2), 'utf8');
}

/** Retire the legacy monetary budget when reading or saving an older profile. */
function withoutBudget(model: AppSettings['model']): AppSettings['model'] {
  const clean = { ...model } as AppSettings['model'] & { budget?: unknown };
  delete clean.budget;
  clean.executionLimits = normalizeModelExecutionLimits(model.executionLimits);
  clean.contextWindowTokens = normalizeContextWindowTokens(model.contextWindowTokens);
  return clean;
}

export function loadSettings(): AppSettings {
  const stored = readJson<Partial<AppSettings>>(settingsPath(), {});
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    model: withoutBudget({ ...DEFAULT_SETTINGS.model, ...stored.model }),
  };
}

export function saveSettings(settings: AppSettings): void {
  writeJson(settingsPath(), { ...settings, model: withoutBudget(settings.model) });
}

/**
 * Encrypted (base64) API keys per provider. Plaintext is never sent back to
 * the renderer; main passes it only to the engine process for requests.
 */
type SecretFile = Partial<Record<ProviderId, string>>;

export function getApiKey(provider: ProviderId): string | null {
  const encrypted = readJson<SecretFile>(secretsPath(), {})[provider];
  if (!encrypted || !safeStorage.isEncryptionAvailable()) return null;
  try {
    return safeStorage.decryptString(Buffer.from(encrypted, 'base64'));
  } catch {
    return null;
  }
}

export function apiKeyStatus(provider: ProviderId): ApiKeyStatus {
  const key = getApiKey(provider);
  return {
    configured: key !== null,
    hint: key ? key.slice(-4) : '',
    encryptionAvailable: safeStorage.isEncryptionAvailable(),
  };
}

export function setApiKey(provider: ProviderId, key: string): ApiKeyStatus {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('系统密钥存储不可用，无法安全保存 API Key');
  }
  const secrets = readJson<SecretFile>(secretsPath(), {});
  secrets[provider] = safeStorage.encryptString(key.trim()).toString('base64');
  writeJson(secretsPath(), secrets);
  return apiKeyStatus(provider);
}

export function clearApiKey(provider: ProviderId): ApiKeyStatus {
  const secrets = readJson<SecretFile>(secretsPath(), {});
  delete secrets[provider];
  writeJson(secretsPath(), secrets);
  return apiKeyStatus(provider);
}
