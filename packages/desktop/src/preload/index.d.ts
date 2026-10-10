import type { BabelApi } from '../shared/ipc';

declare global {
  interface Window {
    babel: BabelApi;
  }
}
