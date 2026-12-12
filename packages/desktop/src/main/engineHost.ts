/**
 * Runs the translation engine in an Electron utility process and connects
 * renderers to it.
 *
 * The engine receives the API key from here and nowhere else; renderers get
 * a MessagePort for protocol commands and events only.
 */

import { app, MessageChannelMain, utilityProcess, type UtilityProcess, type WebContents } from 'electron';
import { join, resolve } from 'node:path';
import type { EngineConfig } from '@babelpaper/engine';
import type { HostMessage } from '../engine/main';
import { getApiKey, loadSettings } from './settings';
import { renderEvidence } from './evidenceRenderer';
import type { EvidenceRenderInput } from '@babelpaper/core';
import { normalizeTranslationConfig } from '@babelpaper/core';

import { DEFAULT_SEARCH_SETTINGS, type EngineApiInfo } from '../shared/ipc';
import {
  resolveActiveModelConfig,
  resolveEmbeddingRuntimeConfig,
  type ResolvedEmbeddingRuntimeConfig,
} from '../shared/providerResolution';

let child: UtilityProcess | null = null;
let stopping = false;
const connected = new Set<WebContents>();
let apiInfo: EngineApiInfo | null = null;
const apiWaiters: Array<(info: EngineApiInfo | null) => void> = [];

function resolveApiInfo(info: EngineApiInfo | null): void {
  apiInfo = info;
  while (apiWaiters.length > 0) apiWaiters.shift()!(info);
}

/** Returns the utilityProcess's localhost-only token-authenticated API endpoint once ready. */
export function getEngineApiInfo(): Promise<EngineApiInfo | null> {
  startEngine();
  if (apiInfo) return Promise.resolve(apiInfo);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      const idx = apiWaiters.indexOf(done);
      if (idx >= 0) apiWaiters.splice(idx, 1);
      resolve(apiInfo);
    }, 10_000);
    const done = (info: EngineApiInfo | null) => {
      clearTimeout(timer);
      resolve(info);
    };
    apiWaiters.push(done);
  });
}

/** Development aid: BABEL_FAKE_MODEL=1 translates with placeholder text and no network. */
export const fakeModel = !!process.env.BABEL_FAKE_MODEL && !app.isPackaged;

export function getDefaultLibraryDir(): string {
  return resolve(join(app.getPath('userData'), 'library'));
}

export function getActiveLibraryDir(): string {
  const custom = loadSettings().libraryDir?.trim();
  return custom ? resolve(custom) : getDefaultLibraryDir();
}

function currentConfigPayload(): { config: EngineConfig; embedding: ResolvedEmbeddingRuntimeConfig | null } {
  const { model, translation, search, embedding } = loadSettings();
  const resolved = resolveActiveModelConfig(model);
  const apiKey = getApiKey(resolved.keyScope);
  const mergedSearch = { ...DEFAULT_SEARCH_SETTINGS, ...search };
  const searchApiKeys: NonNullable<NonNullable<EngineConfig['searchConfig']>['apiKeys']> = {};
  for (const name of ['tavily', 'exa', 'brave', 'serper', 'bocha', 'semantic_scholar'] as const) {
    const key = getApiKey(`search:${name}`);
    if (key) searchApiKeys[name] = key;
  }
  const resolvedEmbedding = resolveEmbeddingRuntimeConfig(embedding, model, getApiKey);
  return {
    config: {
      profile: apiKey
        ? {
            provider: resolved.provider,
            model: resolved.translationModel,
            baseUrl: resolved.baseUrl,
            apiKey,
            contextWindowTokens: resolved.contextWindowTokens,
            executionLimits: model.executionLimits,
            effortPreset: resolved.effortPreset,
            serviceTier: resolved.serviceTier,
          }
        : null,
      layoutProfile: apiKey
        ? {
            provider: resolved.provider,
            model: resolved.layoutModel,
            baseUrl: resolved.baseUrl,
            apiKey,
            contextWindowTokens: resolved.contextWindowTokens,
            executionLimits: model.executionLimits,
            effortPreset: resolved.effortPreset,
            serviceTier: resolved.serviceTier,
          }
        : null,
      layoutEnabled: model.modelLayout ?? true,
      sourceRepairEnabled: !!model.sourceLayoutRepair,
      visualReviewEnabled: model.visualReview ?? true,
      concurrency: model.concurrency,
      translationConfig: normalizeTranslationConfig(translation),
      searchConfig: {
        webProvider: mergedSearch.webProvider,
        literatureSources: mergedSearch.literatureSources,
        maxResults: mergedSearch.maxResults,
        apiKeys: searchApiKeys,
      },
    },
    embedding: resolvedEmbedding,
  };
}

function send(message: HostMessage, ports?: Electron.MessagePortMain[]): void {
  child?.postMessage(message, ports);
}

function start(): UtilityProcess {
  const proc = utilityProcess.fork(join(__dirname, 'engine.js'), [], {
    serviceName: 'BabelPaper Engine',
    stdio: 'inherit',
  });
  child = proc;
  const captures = new Map<string, AbortController>();
  proc.on('message', (message: { type: string; requestId?: string; input?: EvidenceRenderInput; baseUrl?: string; token?: string }) => {
    if (message.type === 'apiReady' && message.baseUrl && message.token) {
      resolveApiInfo({ baseUrl: message.baseUrl, token: message.token });
      return;
    }
    if (message.type === 'cancelEvidence' && message.requestId) { captures.get(message.requestId)?.abort(); return; }
    if (message.type !== 'renderEvidence' || !message.requestId || !message.input) return;
    const requestId = message.requestId;
    const controller = new AbortController(); captures.set(requestId, controller);
    void renderEvidence(message.input, controller.signal).then(
      (result) => { if (child === proc) proc.postMessage({ type: 'evidenceResult', requestId, result }); },
      (error) => { if (child === proc) proc.postMessage({ type: 'evidenceResult', requestId, error: String(error) }); },
    ).finally(() => captures.delete(requestId));
  });
  send({
    type: 'init',
    projectsDir: join(app.getPath('userData'), 'projects'),
    libraryDir: getActiveLibraryDir(),
    onnxCacheDir: join(app.getPath('userData'), 'models', 'onnx'),
    fakeModel,
  });
  const payload = currentConfigPayload();
  send({ type: 'configure', config: payload.config, embedding: payload.embedding });
  proc.on('exit', (code) => {
    for (const controller of captures.values()) controller.abort();
    if (child === proc) {
      child = null;
      apiInfo = null;
    }
    if (stopping) return;
    console.error(`[engine] exited with code ${code}; restarting`);
    start();
    // Renderers reconnect and restore their documents from the project store.
    for (const contents of connected) if (!contents.isDestroyed()) contents.send('engine:restarted');
  });
  return proc;
}

export function startEngine(): void {
  if (!child) start();
}

/** Pushes changed settings or keys to the engine. */
export function reconfigureEngine(): void {
  const payload = currentConfigPayload();
  send({ type: 'configure', config: payload.config, embedding: payload.embedding });
}

/** Stops the current engine cleanly, starts a fresh one (e.g. after library relocation), and notifies renderers. */
export async function restartEngine(): Promise<void> {
  await stopEngine();
  stopping = false;
  start();
  for (const contents of connected) {
    if (!contents.isDestroyed()) contents.send('engine:restarted');
  }
}

/** Gives a renderer a fresh port to the engine. */
export function connectRenderer(contents: WebContents): void {
  startEngine();
  const { port1, port2 } = new MessageChannelMain();
  send({ type: 'connect' }, [port1]);
  contents.postMessage('engine:port', { simulated: fakeModel }, [port2]);
  if (!connected.has(contents)) {
    connected.add(contents);
    contents.once('destroyed', () => connected.delete(contents));
  }
}

export async function stopEngine(): Promise<void> {
  stopping = true;
  const proc = child;
  if (!proc) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      proc.kill();
      resolve();
    }, 3000);
    proc.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    send({ type: 'shutdown' });
  });
}
