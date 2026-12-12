import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  ManagedLibrary,
  docToCitationRecord,
  enrichAcademicMetadata,
  extractIdentifiersFromText,
  formatBibTeX,
  formatRIS,
  importFromZotero,
  inspectZoteroLibrary,
  parseBibTeX,
  parseRIS,
} from '../src/index';

function makeTempDir(prefix: string): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dir,
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
      } catch {
        // Ignore Windows SQLite WAL handle lag.
      }
    },
  };
}

/** Builds a realistic minimal Zotero SQLite database + storage/<key>/*.pdf fixture. */
function buildSyntheticZoteroDir(root: string): string {
  const zoteroDir = join(root, 'Zotero');
  mkdirSync(join(zoteroDir, 'storage', 'ATTKEY01'), { recursive: true });
  mkdirSync(join(zoteroDir, 'storage', 'ATTKEY02'), { recursive: true });
  writeFileSync(join(zoteroDir, 'storage', 'ATTKEY01', 'attention-2017.pdf'), '%PDF-1.4\nAttention dummy bytes 1');
  writeFileSync(join(zoteroDir, 'storage', 'ATTKEY02', 'resnet-2016.pdf'), '%PDF-1.4\nResNet dummy bytes 2');

  const db = new DatabaseSync(join(zoteroDir, 'zotero.sqlite'));
  db.exec(`
    CREATE TABLE items (itemID INTEGER PRIMARY KEY, itemTypeID INTEGER, key TEXT NOT NULL);
    CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY);
    CREATE TABLE fields (fieldID INTEGER PRIMARY KEY, fieldName TEXT NOT NULL);
    CREATE TABLE itemDataValues (valueID INTEGER PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE itemData (itemID INTEGER, fieldID INTEGER, valueID INTEGER);
    CREATE TABLE creators (creatorID INTEGER PRIMARY KEY, firstName TEXT, lastName TEXT);
    CREATE TABLE itemCreators (itemID INTEGER, creatorID INTEGER, orderIndex INTEGER);
    CREATE TABLE itemAttachments (itemID INTEGER PRIMARY KEY, parentItemID INTEGER, contentType TEXT, path TEXT);
    CREATE TABLE tags (tagID INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE itemTags (itemID INTEGER, tagID INTEGER);
    CREATE TABLE collections (collectionID INTEGER PRIMARY KEY, collectionName TEXT NOT NULL, parentCollectionID INTEGER, key TEXT NOT NULL);
    CREATE TABLE collectionItems (collectionID INTEGER, itemID INTEGER);

    INSERT INTO fields VALUES (1, 'title'), (2, 'date'), (3, 'DOI'), (4, 'publicationTitle'), (5, 'abstractNote');
    INSERT INTO items VALUES
      (10, 1, 'ITEMKEY1'), (11, 2, 'ATTKEY01'),
      (20, 1, 'ITEMKEY2'), (21, 2, 'ATTKEY02');
    INSERT INTO itemAttachments VALUES
      (11, 10, 'application/pdf', 'storage:attention-2017.pdf'),
      (21, 20, 'application/pdf', 'storage:resnet-2016.pdf');
    INSERT INTO itemDataValues VALUES
      (1, 'Attention Is All You Need'), (2, '2017-06-12'), (3, '10.48550/arXiv.1706.03762'), (4, 'NeurIPS'),
      (5, 'Deep Residual Learning for Image Recognition'), (6, '2016'), (7, '10.1109/CVPR.2016.90'), (8, 'CVPR');
    INSERT INTO itemData VALUES
      (10, 1, 1), (10, 2, 2), (10, 3, 3), (10, 4, 4),
      (20, 1, 5), (20, 2, 6), (20, 3, 7), (20, 4, 8);
    INSERT INTO creators VALUES (1, 'Ashish', 'Vaswani'), (2, 'Noam', 'Shazeer'), (3, 'Kaiming', 'He');
    INSERT INTO itemCreators VALUES (10, 1, 0), (10, 2, 1), (20, 3, 0);
    INSERT INTO tags VALUES (1, 'Transformer'), (2, 'Vision');
    INSERT INTO itemTags VALUES (10, 1), (20, 2);
    INSERT INTO collections VALUES (1, 'LLM Classics', NULL, 'COLKEY01'), (2, 'CV Backbones', NULL, 'COLKEY02');
    INSERT INTO collectionItems VALUES (1, 10), (2, 20);
  `);
  db.close();
  return zoteroDir;
}

describe('M4: academic metadata, BibTeX/RIS, DOI/arXiv lookup, and read-only local Zotero import', () => {
  it('round-trips BibTeX and RIS formats with authors, DOI, arXiv, venue, and tags', () => {
    const bib = `
@inproceedings{vaswani2017attention,
  title = {{Attention Is All You Need}},
  author = {Ashish Vaswani and Noam Shazeer},
  year = {2017},
  booktitle = {Advances in Neural Information Processing Systems (NeurIPS)},
  doi = {https://doi.org/10.48550/arXiv.1706.03762},
  eprint = {1706.03762},
  keywords = {Transformer, Attention}
}`;
    const parsedBib = parseBibTeX(bib);
    expect(parsedBib).toHaveLength(1);
    expect(parsedBib[0]).toMatchObject({
      citationKey: 'vaswani2017attention',
      title: 'Attention Is All You Need',
      authors: ['Ashish Vaswani', 'Noam Shazeer'],
      year: 2017,
      doi: '10.48550/arXiv.1706.03762',
      arxivId: '1706.03762',
    });

    const formattedBib = formatBibTeX(parsedBib);
    expect(parseBibTeX(formattedBib)[0]?.doi).toBe('10.48550/arXiv.1706.03762');

    const ris = formatRIS(parsedBib);
    const parsedRis = parseRIS(ris);
    expect(parsedRis).toHaveLength(1);
    expect(parsedRis[0]?.title).toBe('Attention Is All You Need');
    expect(parsedRis[0]?.authors).toEqual(['Ashish Vaswani', 'Noam Shazeer']);
    expect(parsedRis[0]?.year).toBe(2017);
    expect(parsedRis[0]?.doi).toBe('10.48550/arXiv.1706.03762');
  });

  it('extracts DOI/arXiv identifiers from PDF leading text and enriches metadata via mocked Crossref fetch', async () => {
    const ids = extractIdentifiersFromText(
      'Published in CVPR 2016. Digital Object Identifier 10.1109/CVPR.2016.90. Preprint arXiv:1512.03385v1.',
    );
    expect(ids.doi).toBe('10.1109/CVPR.2016.90');
    expect(ids.arxivId).toBe('1512.03385');

    const mockFetch: typeof globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.includes('api.crossref.org/works/')) {
        return new Response(
          JSON.stringify({
            message: {
              DOI: '10.1109/CVPR.2016.90',
              title: ['Deep Residual Learning for Image Recognition'],
              author: [
                { given: 'Kaiming', family: 'He' },
                { given: 'Xiangyu', family: 'Zhang' },
              ],
              issued: { 'date-parts': [[2016]] },
              'container-title': ['IEEE Conference on Computer Vision and Pattern Recognition'],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };

    const enriched = await enrichAcademicMetadata(
      { leadingText: 'See 10.1109/CVPR.2016.90 for full proof.' },
      { fetch: mockFetch },
    );
    expect(enriched).not.toBeNull();
    expect(enriched?.title).toBe('Deep Residual Learning for Image Recognition');
    expect(enriched?.metadata.authors).toEqual(['Kaiming He', 'Xiangyu Zhang']);
    expect(enriched?.metadata.year).toBe(2016);
    expect(enriched?.metadata.citationKey).toBe('he2016deep');
  });

  it('inspects and imports a local Zotero directory read-only with collections, metadata, and BibTeX export', async () => {
    const { dir, cleanup } = makeTempDir('bp-m4-zotero-');
    try {
      const zoteroDir = buildSyntheticZoteroDir(dir);
      const inspected = inspectZoteroLibrary(zoteroDir);
      expect(inspected.pdfItems).toHaveLength(2);
      expect(inspected.collections).toHaveLength(2);

      const lib = ManagedLibrary.open(join(dir, 'managed'));
      try {
        const summary = await importFromZotero(lib, zoteroDir, {
          preserveCollections: true,
          skipPdfProbe: true,
        });
        expect(summary.imported).toBe(2);
        expect(summary.collectionsCreated).toBe(2);
        expect(summary.errors).toEqual([]);

        // Re-importing the same directory deduplicates cleanly by SHA-256.
        const second = await importFromZotero(lib, zoteroDir, {
          preserveCollections: true,
          skipPdfProbe: true,
        });
        expect(second.imported).toBe(0);
        expect(second.deduplicated).toBe(2);

        const docs = lib.store.listWorkspaceTree();
        expect(docs).toHaveLength(2);
        const attn = docs.find((d) => d.title.includes('Attention'))!;
        expect(attn.metadata?.authors).toEqual(['Ashish Vaswani', 'Noam Shazeer']);
        expect(attn.metadata?.doi).toBe('10.48550/arXiv.1706.03762');
        expect(attn.tags).toContain('Transformer');
        expect(attn.collectionIds?.length).toBe(1);

        // Export BibTeX from library & verify roundtrip import enrichment.
        const exported = lib.exportCitations('bib');
        expect(exported.count).toBe(2);
        expect(exported.content).toContain('@inproceedings{vaswani2017attention');
        expect(docToCitationRecord(attn).venue).toBe('NeurIPS');

        const importRes = lib.importCitationMetadata(
          `@inproceedings{he2016resnet, title={Deep Residual Learning for Image Recognition}, author={Kaiming He}, year={2016}, keywords={SkipConnection}}`,
          'bib',
        );
        expect(importRes.matched).toBe(1);
        const resnet = lib.store.listWorkspaceTree().find((d) => d.title.includes('Residual'))!;
        expect(resnet.tags).toContain('SkipConnection');
      } finally {
        lib.close();
      }
    } finally {
      cleanup();
    }
  });
});
