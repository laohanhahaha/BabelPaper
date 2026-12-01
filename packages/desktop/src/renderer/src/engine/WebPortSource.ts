/**
 * PortSource over localhost HTTP + Server-Sent Events for the browser dev
 * version (`pnpm web`). Implements the exact MessagePort surface used by
 * `PortEngineClient`, so the v2 wire protocol, snapshots, and reconnect logic
 * work identically to Electron.
 */

import type { CommandEnvelope, EngineMessage } from '@babelpaper/core';
import type { PortSource } from './PortEngineClient';

class HttpEnginePort {
  onmessage: ((event: MessageEvent<EngineMessage>) => void) | null = null;
  private source: EventSource | null = null;
  private closed = false;

  constructor(
    private readonly clientId: string,
    private readonly onRestart: () => void,
    source: EventSource,
  ) {
    this.source = source;
    source.onmessage = (event) => {
      if (this.closed || !this.onmessage) return;
      try {
        const data = JSON.parse(event.data as string) as EngineMessage;
        this.onmessage({ data } as MessageEvent<EngineMessage>);
      } catch {
        // Ignore malformed frames.
      }
    };
    source.addEventListener('restart', () => {
      if (!this.closed) this.onRestart();
    });
  }

  start(): void {}

  close(): void {
    this.closed = true;
    this.source?.close();
    this.source = null;
  }

  postMessage(envelope: CommandEnvelope): void {
    if (this.closed) return;
    const send = async () => {
      let response: Response;
      if (envelope.command.type === 'openDocument') {
        if (envelope.command.managedDocId) {
          const params = new URLSearchParams({
            clientId: this.clientId,
            requestId: envelope.requestId,
            docId: envelope.command.managedDocId,
          });
          response = await fetch(`/api/web/engine/open-managed?${params.toString()}`, { method: 'POST' });
        } else if (envelope.command.data.byteLength === 0) {
          const params = new URLSearchParams({
            clientId: this.clientId,
            requestId: envelope.requestId,
            name: envelope.command.name,
          });
          response = await fetch(`/api/web/engine/open-paper?${params.toString()}`, { method: 'POST' });
        } else {
          const params = new URLSearchParams({
            clientId: this.clientId,
            requestId: envelope.requestId,
            name: envelope.command.name,
          });
          const raw = envelope.command.data;
          const copy = new Uint8Array(raw.byteLength);
          copy.set(raw);
          response = await fetch(`/api/web/engine/open?${params.toString()}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: copy.buffer,
          });
        }
      } else {
        const params = new URLSearchParams({ clientId: this.clientId });
        response = await fetch(`/api/web/engine/command?${params.toString()}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(envelope),
        });
      }
      const text = await response.text();
      if (!response.ok) {
        let message = `HTTP ${response.status}`;
        try {
          const parsed = JSON.parse(text) as { error?: string };
          if (parsed.error) message = parsed.error;
        } catch {
          // Keep HTTP status fallback.
        }
        const fail: EngineMessage = {
          kind: 'result',
          result: {
            protocolVersion: envelope.protocolVersion,
            requestId: envelope.requestId,
            ok: false,
            error: { code: 'internal', message },
          },
        };
        if (!this.closed) this.onmessage?.({ data: fail } as MessageEvent<EngineMessage>);
        return;
      }
      const message = JSON.parse(text) as EngineMessage;
      if (!this.closed) this.onmessage?.({ data: message } as MessageEvent<EngineMessage>);
    };
    void send().catch((error: unknown) => {
      if (this.closed) return;
      const fail: EngineMessage = {
        kind: 'result',
        result: {
          protocolVersion: envelope.protocolVersion,
          requestId: envelope.requestId,
          ok: false,
          error: { code: 'internal', message: error instanceof Error ? error.message : String(error) },
        },
      };
      this.onmessage?.({ data: fail } as MessageEvent<EngineMessage>);
    });
  }
}

export function createWebPortSource(): PortSource {
  const listeners = new Set<() => void>();
  const triggerRestart = () => {
    for (const listener of listeners) listener();
  };

  return {
    connect: () =>
      new Promise((resolve, reject) => {
        const clientId =
          typeof crypto !== 'undefined' && 'randomUUID' in crypto
            ? crypto.randomUUID()
            : `web-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        const source = new EventSource(`/api/web/engine/events?clientId=${encodeURIComponent(clientId)}`);
        let settled = false;
        const timer = window.setTimeout(() => {
          if (settled) return;
          settled = true;
          source.close();
          reject(new Error('连接本地浏览器引擎超时'));
        }, 15_000);

        source.addEventListener('ready', (event) => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          let simulated = true;
          try {
            const payload = JSON.parse((event as MessageEvent).data as string) as { simulated?: boolean };
            simulated = !!payload.simulated;
          } catch {
            // Default to simulated if metadata cannot be parsed.
          }
          const port = new HttpEnginePort(clientId, triggerRestart, source);
          resolve({ port: port as unknown as MessagePort, simulated });
        });

        source.onerror = () => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          source.close();
          reject(new Error('无法连接到本地 Web 开发引擎'));
        };
      }),
    onRestart: (listener) => {
      listeners.add(listener);
    },
  };
}
