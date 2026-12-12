import { app, safeStorage } from 'electron';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { normalizeModelExecutionLimits, normalizeContextWindowTokens, normalizeTranslationConfig } from '@babelpaper/core';
import {
  DEFAULT_DARK_BRIGHTNESS,
  DEFAULT_EMBEDDING_SETTINGS,
  DEFAULT_LIGHT_BRIGHTNESS,
  DEFAULT_PROXY_SETTINGS,
  DEFAULT_SEARCH_SETTINGS,
  DEFAULT_SETTINGS,
  clampBrightness,
  type ApiKeyStatus,
  type AppSettings,
} from '../shared/ipc';
import { normalizeProxySettings } from '../shared/proxyConfig';
import { isValidKeyScope, normalizeEmbeddingSettings } from '../shared/providerResolution';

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
  const libraryDir = typeof stored.libraryDir === 'string' && stored.libraryDir.trim() ? stored.libraryDir.trim() : undefined;
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    model: withoutBudget({ ...DEFAULT_SETTINGS.model, ...stored.model }),
    translation: normalizeTranslationConfig(stored.translation),
    search: { ...DEFAULT_SEARCH_SETTINGS, ...stored.search },
    embedding: normalizeEmbeddingSettings(stored.embedding ?? DEFAULT_EMBEDDING_SETTINGS),
    proxy: normalizeProxySettings(stored.proxy ?? DEFAULT_PROXY_SETTINGS),
    libraryDir,
    lightBrightness: clampBrightness(stored.lightBrightness, DEFAULT_LIGHT_BRIGHTNESS),
    darkBrightness: clampBrightness(stored.darkBrightness, DEFAULT_DARK_BRIGHTNESS),
  };
}

export function saveSettings(settings: AppSettings): void {
  const libraryDir = typeof settings.libraryDir === 'string' && settings.libraryDir.trim() ? settings.libraryDir.trim() : undefined;
  writeJson(settingsPath(), {
    ...settings,
    model: withoutBudget(settings.model),
    translation: normalizeTranslationConfig(settings.translation),
    search: { ...DEFAULT_SEARCH_SETTINGS, ...settings.search },
    embedding: normalizeEmbeddingSettings(settings.embedding ?? DEFAULT_EMBEDDING_SETTINGS),
    proxy: normalizeProxySettings(settings.proxy ?? DEFAULT_PROXY_SETTINGS),
    libraryDir,
    lightBrightness: clampBrightness(settings.lightBrightness, DEFAULT_LIGHT_BRIGHTNESS),
    darkBrightness: clampBrightness(settings.darkBrightness, DEFAULT_DARK_BRIGHTNESS),
  });
}

/**
 * Encrypted (base64) API keys keyed by provider or profile scope. Plaintext is
 * never sent back to the renderer; main passes it only to the engine process.
 */
type SecretFile = Record<string, string>;

export function getApiKey(scope: string): string | null {
  if (!isValidKeyScope(scope)) return null;
  const encrypted = readJson<SecretFile>(secretsPath(), {})[scope];
  if (!encrypted || !safeStorage.isEncryptionAvailable()) return null;
  try {
    return safeStorage.decryptString(Buffer.from(encrypted, 'base64'));
  } catch {
    return null;
  }
}

export function apiKeyStatus(scope: string): ApiKeyStatus {
  const key = getApiKey(scope);
  return {
    configured: key !== null,
    hint: key ? key.slice(-4) : '',
    encryptionAvailable: safeStorage.isEncryptionAvailable(),
  };
}

export function setApiKey(scope: string, key: string): ApiKeyStatus {
  if (!isValidKeyScope(scope)) {
    throw new Error('无效的密钥作用域标识');
  }
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('系统密钥存储不可用，无法安全保存 API Key');
  }
  const secrets = readJson<SecretFile>(secretsPath(), {});
  secrets[scope] = safeStorage.encryptString(key.trim()).toString('base64');
  writeJson(secretsPath(), secrets);
  return apiKeyStatus(scope);
}

export function clearApiKey(scope: string): ApiKeyStatus {
  if (!isValidKeyScope(scope)) {
    return { configured: false, hint: '', encryptionAvailable: safeStorage.isEncryptionAvailable() };
  }
  const secrets = readJson<SecretFile>(secretsPath(), {});
  delete secrets[scope];
  writeJson(secretsPath(), secrets);
  return apiKeyStatus(scope);
}
