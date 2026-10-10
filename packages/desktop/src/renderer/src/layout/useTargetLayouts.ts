/**
 * Target-page layouts for the open document, recomputed only for pages
 * whose blocks or translations changed (tracked by `pageVersions`).
 */

import { useMemo } from 'react';
import type { PageInfo } from '@babelpaper/core';
import { useDocumentStore } from '../store/documentStore';
import { emptyPageLayout, layoutFaithfulPage, type PageLayout } from './faithful';
import { measureTextHeight } from './textMeasure';
import { useFontEpoch } from './useFontEpoch';

interface CacheEntry {
  version: number;
  epoch: number;
  layout: PageLayout;
}

let cacheDoc: string | null = null;
let cache = new Map<number, CacheEntry>();

function layoutPage(page: PageInfo, version: number, epoch: number): PageLayout {
  const hit = cache.get(page.index);
  if (hit && hit.version === version && hit.epoch === epoch) return hit.layout;
  const { pageBlocks, translations } = useDocumentStore.getState();
  const blocks = pageBlocks[page.index];
  const layout = blocks ? layoutFaithfulPage(page, blocks, translations, measureTextHeight) : emptyPageLayout(page);
  cache.set(page.index, { version, epoch, layout });
  return layout;
}

export function useTargetLayouts(): PageLayout[] {
  const docId = useDocumentStore((s) => s.doc?.docId ?? null);
  const pages = useDocumentStore((s) => s.pages);
  const versions = useDocumentStore((s) => s.pageVersions);
  const epoch = useFontEpoch();
  return useMemo(() => {
    if (cacheDoc !== docId) {
      cacheDoc = docId;
      cache = new Map();
    }
    return pages.map((page) => layoutPage(page, versions[page.index] ?? 0, epoch));
  }, [docId, pages, versions, epoch]);
}
