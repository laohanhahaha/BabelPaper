import type { EngineClient } from '@babelpaper/core';
import { babel, isWebDevServer } from '../platform';
import { MockEngineClient } from './mock/MockEngineClient';
import { PortEngineClient, type PortSource } from './PortEngineClient';
import { createWebPortSource } from './WebPortSource';

/** Ports to the engine utility process, delivered by the preload script. */
function electronPortSource(connect: () => void, onRestart: (listener: () => void) => void): PortSource {
  return {
    connect: () =>
      new Promise((resolve) => {
        const onMessage = (event: MessageEvent) => {
          const data = event.data as { type?: string; simulated?: boolean } | null;
          if (event.source !== window || data?.type !== 'engine:port' || !event.ports[0]) return;
          window.removeEventListener('message', onMessage);
          resolve({ port: event.ports[0], simulated: !!data.simulated });
        };
        window.addEventListener('message', onMessage);
        connect();
      }),
    onRestart,
  };
}

/**
 * The engine the UI talks to:
 * - Electron desktop: local engine utilityProcess over MessagePort
 * - Browser dev server (`pnpm web`): real local Node `DocumentHarness` over HTTP/SSE
 *   (unless `?mock=1` explicitly selects the pure in-page simulation)
 * - Plain static browser preview: in-page `MockEngineClient`
 */
export function createEngine(): EngineClient {
  if (babel.connectEngine && babel.onEngineRestart) {
    return new PortEngineClient(electronPortSource(babel.connectEngine, babel.onEngineRestart));
  }
  const forceMock = typeof location !== 'undefined' && new URLSearchParams(location.search).get('mock') === '1';
  if (isWebDevServer && !forceMock) {
    return new PortEngineClient(createWebPortSource());
  }
  return new MockEngineClient();
}
