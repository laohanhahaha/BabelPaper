/**
 * Entry of the Electron engine utility process.
 *
 * Main sends configuration (including the API key, which never reaches the
 * renderer) and one MessagePort per renderer connection over `parentPort`.
 * Each port speaks the v2 wire protocol from `@babelpaper/core`, and a
 * localhost-only token-authenticated HTTP/SSE bridge serves Managed Library,
 * FTS5 search, Document Agent SSE runs, and HTTP 206 PDF streaming.
 */

import { net, type MessagePortMain } from 'electron';
import { randomUUID } from 'node:crypto';
import type { CommandEnvelope, EngineMessage, EvidenceRenderInput, RenderedEvidence } from '@babelpaper/core';
import {
  DocumentAgent,
  DocumentHarness,
  FakeModelDriver,
  HttpEmbeddingProvider,
  LocalOnnxEmbeddingProvider,
  ManagedLibrary,
  type EngineConfig,
  type HarnessClient,
} from '@babelpaper/engine';
import type { ProxyMode } from '../shared/proxyConfig';
import { applyNodeEnvProxy } from '../shared/proxyConfig';
import type { ResolvedEmbeddingRuntimeConfig } from '../shared/providerResolution';
import { RollingFileLogger, installProcessErrorHooks } from '../main/diagnosticLogger';
import { startLocalApiServer, type LocalApiHandle } from './localApiServer';

export type HostMessage =
  | { type: 'init'; projectsDir: string; libraryDir: string; onnxCacheDir?: string; logsDir?: string; fakeModel: boolean }
  | {
      type: 'configure';
      config: EngineConfig;
      embedding?: ResolvedEmbeddingRuntimeConfig | null;
      proxy?: { mode: ProxyMode; effectiveUrl: string | null };
    }
  | { type: 'connect' }
  | { type: 'evidenceResult'; requestId: string; result?: RenderedEvidence; error?: string }
  /** Settle in-flight attempts, close the project databases and exit. */
  | { type: 'shutdown' };

let harness: DocumentHarness | null = null;
let library: ManagedLibrary | null = null;
let agent: DocumentAgent | null = null;
let apiHandle: LocalApiHandle | null = null;
let pendingConfig: EngineConfig | null = null;
let onnxCacheDir: string | undefined;
let engineLogger: RollingFileLogger | null = null;
let activeProxyMode: ProxyMode = 'system';
const rawNodeFetch = globalThis.fetch.bind(globalThis);
const electronNetFetch = net.fetch as unknown as typeof globalThis.fetch;

/**
 * Dynamic outbound fetch wrapper:
 * - `'system'` delegates to `electron.net.fetch` (native OS WinINET/macOS/PAC support)
 * - `'custom'` and `'direct'` delegate to Node 24 `fetch` backed by live-updated `EnvHttpProxyAgent`
 */
const routedFetch: typeof globalThis.fetch = (input, init) => {
  if (activeProxyMode === 'custom' || activeProxyMode === 'direct') {
    return rawNodeFetch(input, init);
  }
  return electronNetFetch(input, init);
};
const evidenceRuns = new Map<string, { resolve(value: RenderedEvidence): void; reject(error: Error): void }>();

function renderEvidence(input: EvidenceRenderInput, signal: AbortSignal): Promise<RenderedEvidence> {
  if (signal.aborted) return Promise.reject(new Error('截图已取消'));
  const requestId = randomUUID();
  return new Promise((resolve, reject) => {
    const abort = () => {
      finish();
      evidenceRuns.delete(requestId);
      process.parentPort.postMessage({ type: 'cancelEvidence', requestId });
      reject(new Error('截图已取消'));
    };
    const timer = setTimeout(abort, 35_000);
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    };
    evidenceRuns.set(requestId, {
      resolve: (value) => {
        finish();
        resolve(value);
      },
      reject: (error) => {
        finish();
        reject(error);
      },
    });
    signal.addEventListener('abort', abort, { once: true });
    process.parentPort.postMessage({ type: 'renderEvidence', requestId, input });
  });
}

function connect(port: MessagePortMain): void {
  const client: HarnessClient = {
    send: (message: EngineMessage) => port.postMessage(message),
  };
  port.on('message', (event) => {
    let envelope = event.data as CommandEnvelope;
    if (!harness) return;
    let managedBytes: Uint8Array | null = null;
    if (envelope.command.type === 'openDocument') {
      if (envelope.command.managedDocId && envelope.command.data.byteLength === 0 && library) {
        const diskBytes = library.readSourcePdf(envelope.command.managedDocId);
        if (diskBytes) {
          managedBytes = diskBytes;
          envelope = {
            ...envelope,
            command: { ...envelope.command, data: diskBytes },
          };
        }
      } else if (envelope.command.data.byteLength > 0) {
        managedBytes = envelope.command.data;
      }
    }
    const openCommand = envelope.command.type === 'openDocument' ? envelope.command : null;
    void harness.dispatch(envelope, client).then((result) => {
      if (openCommand && managedBytes && library && result.ok && result.value?.type === 'opened') {
        const doc = result.value.doc;
        library.ensureSourcePdf(doc.docId, managedBytes);
        const existing = library.store.getDocument(doc.docId);
        library.store.upsertDocument({
          docId: doc.docId,
          fileName: existing?.fileName || openCommand.name,
          title: existing?.title || doc.title || openCommand.name.replace(/\.pdf$/i, ''),
          source: existing?.source ?? 'upload',
          pageCount: doc.pageCount,
          sizeBytes: managedBytes.byteLength,
        });
      }
      client.send({ kind: 'result', result });
    });
  });
  port.on('close', () => harness?.disconnect(client));
  port.start();
}

process.parentPort.on('message', (event) => {
  const message = event.data as HostMessage;
  switch (message.type) {
    case 'init': {
      onnxCacheDir = message.onnxCacheDir;
      if (message.logsDir && !engineLogger) {
        engineLogger = new RollingFileLogger(message.logsDir, 'engine');
        installProcessErrorHooks(engineLogger, 'engine');
        const origWarn = console.warn.bind(console);
        const origErr = console.error.bind(console);
        console.warn = (...args: unknown[]) => {
          engineLogger?.warn('console', ...args);
          origWarn(...args);
        };
        console.error = (...args: unknown[]) => {
          engineLogger?.error('console', ...args);
          origErr(...args);
        };
        engineLogger.info('init', `Engine utilityProcess booted (Node ${process.versions.node})`);
      }
      const requestedLatency = Number(process.env.BABEL_FAKE_LATENCY_MS);
      const latencyMs =
        process.env.BABEL_FAKE_LATENCY_MS !== undefined && Number.isFinite(requestedLatency)
          ? Math.max(0, Math.min(60_000, requestedLatency))
          : process.env.BABEL_BENCHMARK === '1'
            ? 40
            : 400;
      const fake = message.fakeModel
        ? new FakeModelDriver({
            charsPerSecond: Number(process.env.BABEL_FAKE_SPEED ?? 90),
            latencyMs,
            visualExercise: process.env.BABEL_FAKE_VISUAL_EXERCISE === '1',
          })
        : null;
      const activeLib = ManagedLibrary.open(message.libraryDir, {
        legacyProjectsDir: message.projectsDir,
      });
      library = activeLib;
      harness = new DocumentHarness({
        projectsDir: activeLib.docsDir,
        resolveProjectPath: (docId) => activeLib.projectDbPath(docId),
        resolveSearchIndexPath: (docId) => activeLib.searchIndexPath(docId),
        getGlobalGlossary: (targetLang) => activeLib.store.listGlobalGlossaryForTarget(targetLang),
        driverFactory: fake ? async () => fake : undefined,
        // Routed fetch honours system OS proxy, custom HTTP(S) proxy, or explicit direct mode.
        piOptions: { fetch: routedFetch },
        renderEvidence,
      });
      if (pendingConfig) harness.configure(pendingConfig);
      agent = new DocumentAgent(harness, activeLib.store, { library: activeLib });
      void startLocalApiServer({ harness, library: activeLib, agent })
        .then((handle) => {
          apiHandle = handle;
          engineLogger?.info('localApi', `Local API listening on ${handle.baseUrl}`);
          process.parentPort.postMessage({ type: 'apiReady', baseUrl: handle.baseUrl, token: handle.token });
        })
        .catch((error) => {
          console.error('[engine] failed to start local API bridge:', error);
        });
      break;
    }
    case 'configure': {
      if (message.proxy) {
        activeProxyMode = message.proxy.mode;
        applyNodeEnvProxy(message.proxy.mode, message.proxy.effectiveUrl);
        engineLogger?.info(
          'proxy',
          `Proxy configured: mode=${message.proxy.mode}${message.proxy.effectiveUrl ? ` url=${message.proxy.effectiveUrl}` : ''}`,
        );
      }
      const embeddingProvider = message.embedding
        ? message.embedding.protocol === 'local-onnx'
          ? new LocalOnnxEmbeddingProvider({
              model: message.embedding.model,
              cacheDir: onnxCacheDir,
              remoteHost: message.embedding.remoteHost,
            })
          : new HttpEmbeddingProvider({
              protocol: message.embedding.protocol,
              baseUrl: message.embedding.baseUrl,
              model: message.embedding.model,
              apiKey: message.embedding.apiKey,
              fetch: routedFetch,
            })
        : null;
      const cfg: EngineConfig = {
        ...message.config,
        embeddingProvider,
        ...(message.config.searchConfig
          ? {
              searchConfig: {
                ...message.config.searchConfig,
                fetch: routedFetch,
              },
            }
          : {}),
      };
      pendingConfig = cfg;
      harness?.configure(cfg);
      break;
    }
    case 'connect': {
      const port = event.ports[0];
      if (port) connect(port);
      break;
    }
    case 'evidenceResult': {
      const run = evidenceRuns.get(message.requestId);
      evidenceRuns.delete(message.requestId);
      if (message.result) run?.resolve(message.result);
      else run?.reject(new Error(message.error ?? '截图失败'));
      break;
    }
    case 'shutdown':
      void shutdown();
      break;
  }
});

async function shutdown(): Promise<void> {
  await apiHandle?.close().catch(() => undefined);
  await harness?.close().catch(() => undefined);
  library?.close();
  process.exit(0);
}

process.parentPort.postMessage({ type: 'ready' });
