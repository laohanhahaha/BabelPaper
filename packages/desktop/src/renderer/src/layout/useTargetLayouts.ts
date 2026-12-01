/**
 * Target-page layouts for the open document, recomputed only for pages
 * whose blocks or translations changed (tracked by `pageVersions`).
 */

import { useMemo } from 'react';
import type { PageInfo } from '@babelpaper/core';
import { useDocumentStore } from '../store/documentStore';
import { clearBlockMeasurements, emptyPageLayout, estimateTextHeight, layoutFaithfulPage, type PageLayout } from './faithful';
import { measureTextHeight } from './textMeasure';
import { useFontEpoch } from './useFontEpoch';

interface CacheEntry {
  version: number;
  epoch: number;
  exact: boolean;
  layout: PageLayout;
}

let cacheDoc: string | null = null;
let cache = new Map<number, CacheEntry>();
let cacheEpoch = -1;

function layoutPage(page: PageInfo, version: number, epoch: number, exact: boolean): PageLayout {
  const hit = cache.get(page.index);
  if (hit && hit.version === version && hit.epoch === epoch && hit.exact === exact) return hit.layout;
  const { pageBlocks, translations, targetLayouts } = useDocumentStore.getState();
  const blocks = pageBlocks[page.index];
  const layout = blocks ? layoutFaithfulPage(page, blocks, translations, exact ? measureTextHeight : estimateTextHeight, targetLayouts[`${page.index}:faithful`]) : emptyPageLayout(page);
  cache.set(page.index, { version, epoch, exact, layout });
  return layout;
}

export function useTargetLayouts(mounted: ReadonlySet<number>): PageLayout[] {
  const docId = useDocumentStore((s) => s.doc?.docId ?? null);
  const pages = useDocumentStore((s) => s.pages);
  const versions = useDocumentStore((s) => s.pageVersions);
  const epoch = useFontEpoch();
  if (cacheEpoch !== epoch) {
    clearBlockMeasurements();
    cacheEpoch = epoch;
  }
  return useMemo(() => {
    if (cacheDoc !== docId) {
      cacheDoc = docId;
      cache = new Map();
    }
    return pages.map((page) => layoutPage(page, versions[page.index] ?? 0, epoch, mounted.has(page.index)));
  }, [docId, pages, versions, epoch, mounted]);
}
