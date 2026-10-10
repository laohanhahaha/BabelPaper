import type { EngineClient } from '@babelpaper/core';
import { MockEngineClient } from './mock/MockEngineClient';

/**
 * The engine the UI talks to. Until the real engine (utilityProcess +
 * MessagePort) exists, every build uses the simulated one.
 */
export function createEngine(): EngineClient {
  return new MockEngineClient();
}
