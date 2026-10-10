import { useSyncExternalStore } from 'react';
import { getFontEpoch } from './textMeasure';

function subscribe(onChange: () => void): () => void {
  if (typeof document === 'undefined' || !document.fonts) return () => {};
  document.fonts.addEventListener('loadingdone', onChange);
  return () => document.fonts.removeEventListener('loadingdone', onChange);
}

/** Re-renders when web fonts finish loading, so cached text measurements are redone. */
export function useFontEpoch(): number {
  return useSyncExternalStore(subscribe, getFontEpoch);
}
