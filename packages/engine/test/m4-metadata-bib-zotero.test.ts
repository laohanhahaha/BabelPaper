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
  importCitationLibrary,
  importFromZotero,
  importLocalPdfFolder,
  inspectLocalPdfFolder,
  inspectZoteroLibrary,
  parseBibFileField,
  parseBibTeX,
  parseEndNoteXml,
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

  it('parses JabRef/Mendeley BibTeX file fields, RIS L1, and EndNote XML attachments', () => {
    expect(parseBibFileField(':C\\:/Users/Alice/Papers/transformer.pdf:PDF;Notes:notes.txt:TXT')).toEqual([
      'C:/Users/Alice/Papers/transformer.pdf',
    ]);
    expect(parseBibFileField('Full Text:files/12/attention.pdf:application/pdf')).toEqual([
      'files/12/attention.pdf',
    ]);

    const bib = `
@inproceedings{vaswani2017attention,
  title = {Attention Is All You Need},
  author = {Vaswani, Ashish and Shazeer, Noam},
  year = {2017},
  booktitle = {NeurIPS},
  doi = {10.48550/arXiv.1706.03762},
  file = {:sub/attention.pdf:PDF}
}`;
    const parsedBib = parseBibTeX(bib);
    expect(parsedBib).toHaveLength(1);
    expect(parsedBib[0]!.attachmentPaths).toEqual(['sub/attention.pdf']);

    const ris = [
      'TY  - JOUR',
      'TI  - Deep Residual Learning for Image Recognition',
      'AU  - He, Kaiming',
      'PY  - 2016',
      'DO  - 10.1109/CVPR.2016.90',
      'L1  - internal-pdf://0123456/resnet.pdf',
      'ER  - ',
    ].join('\n');
    const parsedRis = parseRIS(ris);
    expect(parsedRis).toHaveLength(1);
    expect(parsedRis[0]!.attachmentPaths).toEqual(['internal-pdf://0123456/resnet.pdf']);

    const endnoteXml = `<?xml version="1.0" encoding="UTF-8"?>
<xml><records><record>
  <ref-type name="Conference Paper">47</ref-type>
  <contributors><authors><author><style face="normal">Kaiming He</style></author></authors></contributors>
  <titles>
    <title><style face="normal">Masked Autoencoders Are Scalable Vision Learners</style></title>
    <secondary-title><style face="normal">CVPR</style></secondary-title>
  </titles>
  <dates><year>2022</year></dates>
  <electronic-resource-num>10.1109/CVPR52688.2022.01553</electronic-resource-num>
  <keywords><keyword>Self-Supervised</keyword><keyword>ViT</keyword></keywords>
  <urls><pdf-urls><url>internal-pdf://9988/mae.pdf</url></pdf-urls></urls>
</record></records></xml>`;
    const parsedXml = parseEndNoteXml(endnoteXml);
    expect(parsedXml).toHaveLength(1);
    expect(parsedXml[0]!.title).toBe('Masked Autoencoders Are Scalable Vision Learners');
    expect(parsedXml[0]!.year).toBe(2022);
    expect(parsedXml[0]!.venue).toBe('CVPR');
    expect(parsedXml[0]!.doi).toBe('10.1109/CVPR52688.2022.01553');
    expect(parsedXml[0]!.tags).toEqual(['Self-Supervised', 'ViT']);
    expect(parsedXml[0]!.attachmentPaths).toEqual(['internal-pdf://9988/mae.pdf']);
  });

  it('imports EndNote XML / RIS attached PDFs via pdfBaseDir with SHA-256 dedup & collections', async () => {
    const { dir, cleanup } = makeTempDir('bp-ext-cit-');
    try {
      const endnoteData = join(dir, 'MyLib.Data');
      const pdfSub = join(endnoteData, 'PDF', '9988');
      mkdirSync(pdfSub, { recursive: true });
      writeFileSync(join(pdfSub, 'mae.pdf'), Buffer.from('%PDF-1.4\n%MAE-PAPER-BYTES-0001\n%%EOF'));

      const xml = `<xml><records><record>
        <contributors><authors><author>Kaiming He</author></authors></contributors>
        <titles><title>Masked Autoencoders Are Scalable Vision Learners</title><secondary-title>CVPR</secondary-title></titles>
        <dates><year>2022</year></dates>
        <electronic-resource-num>10.1109/CVPR52688.2022.01553</electronic-resource-num>
        <keywords><keyword>Vision</keyword></keywords>
        <urls><pdf-urls><url>internal-pdf://9988/mae.pdf</url></pdf-urls></urls>
      </record></records></xml>`;

      const lib = ManagedLibrary.open(join(dir, 'lib'));
      try {
        const res1 = await importCitationLibrary(lib, {
          content: xml,
          format: 'xml',
          pdfBaseDir: endnoteData,
          collectionName: 'EndNote 综述',
          skipPdfProbe: true,
        });
        expect(res1.parsed).toBe(1);
        expect(res1.importedPdfs).toBe(1);
        expect(res1.deduplicatedPdfs).toBe(0);
        expect(res1.collectionsCreated).toBe(1);

        const docs = lib.store.listWorkspaceTree();
        expect(docs).toHaveLength(1);
        expect(docs[0]!.title).toBe('Masked Autoencoders Are Scalable Vision Learners');
        expect(docs[0]!.metadata?.doi).toBe('10.1109/CVPR52688.2022.01553');
        expect(docs[0]!.tags).toContain('Vision');
        expect(docs[0]!.collectionIds).toHaveLength(1);

        // Re-importing same PDF deduplicates cleanly
        const res2 = await importCitationLibrary(lib, {
          content: xml,
          format: 'xml',
          pdfBaseDir: endnoteData,
          collectionName: 'EndNote 综述',
          skipPdfProbe: true,
        });
        expect(res2.importedPdfs).toBe(0);
        expect(res2.deduplicatedPdfs).toBe(1);
        expect(lib.store.listWorkspaceTree()).toHaveLength(1);
      } finally {
        lib.close();
      }
    } finally {
      cleanup();
    }
  });

  it('scans and imports local PDF folders with subfolder collections and sibling BibTeX enrichment', async () => {
    const { dir, cleanup } = makeTempDir('bp-ext-folder-');
    try {
      const papersRoot = join(dir, 'Papers');
      mkdirSync(join(papersRoot, 'LLM'), { recursive: true });
      mkdirSync(join(papersRoot, 'Vision'), { recursive: true });
      writeFileSync(join(papersRoot, 'LLM', 'Attention Is All You Need.pdf'), Buffer.from('%PDF-1.4\n%ATTN-001\n%%EOF'));
      writeFileSync(join(papersRoot, 'Vision', 'ResNet.pdf'), Buffer.from('%PDF-1.4\n%RESNET-002\n%%EOF'));
      writeFileSync(
        join(papersRoot, 'refs.bib'),
        `@inproceedings{vaswani2017attention,\n  title = {Attention Is All You Need},\n  author = {Ashish Vaswani and Noam Shazeer},\n  year = {2017},\n  booktitle = {NeurIPS},\n  doi = {10.48550/arXiv.1706.03762}\n}`,
      );

      const inspected = inspectLocalPdfFolder(papersRoot);
      expect(inspected.pdfItems).toHaveLength(2);
      expect(inspected.subfolders.map((s) => s.name)).toEqual(['LLM', 'Vision']);
      expect(inspected.citationFiles).toHaveLength(1);

      const lib = ManagedLibrary.open(join(dir, 'lib'));
      try {
        const res = await importLocalPdfFolder(lib, {
          folderDir: papersRoot,
          preserveSubfolders: true,
          enrichFromSiblingCitations: true,
          skipPdfProbe: true,
        });
        expect(res.imported).toBe(2);
        expect(res.deduplicated).toBe(0);
        expect(res.collectionsCreated).toBe(2);
        expect(res.metadataEnriched).toBe(1);

        const cols = lib.store.listCollections().map((c) => c.name);
        expect(cols).toEqual(expect.arrayContaining(['LLM', 'Vision']));

        const attn = lib.store.listWorkspaceTree().find((d) => d.title.includes('Attention'))!;
        expect(attn.metadata?.doi).toBe('10.48550/arXiv.1706.03762');
        expect(attn.metadata?.year).toBe(2017);
      } finally {
        lib.close();
      }
    } finally {
      cleanup();
    }
  });
});
