/**
 * Zero-dependency ECMA-376 OOXML `.pptx` Presentation Generator & Structured
 * Walkthrough/Presentation Artifact Codec.
 *
 * Highlights:
 * - Produces standards-compliant 16:9 widescreen `.pptx` archives readable by
 *   Microsoft PowerPoint, WPS, Keynote, and LibreOffice Impress.
 * - Embeds real high-DPI cropped PNG figures extracted from source PDFs via
 *   `pdfjs-dist` + `@napi-rs/canvas`, preserving exact aspect ratio via header
 *   dimension sniffing (`sniffImageDimensions`).
 * - Includes full slide master, layout, theme, speaker notes (`notesSlideN.xml`
 *   + `notesMaster1.xml`), 3 editorial themes (`academic`, `dark`, `minimal`),
 *   and deterministic Walkthrough → Presentation conversion.
 */

import { deflateRawSync } from 'node:zlib';
import { sniffImageDimensions } from '../agent/attachmentParser';
import type {
  FigureCropSpec,
  PresentationSlide,
  PresentationSpec,
  PresentationTheme,
  WalkthroughSpec,
} from '../agent/types';

// --------------------------------------------------- Minimal ZIP Archive Writer

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface ZipInputEntry {
  path: string;
  data: Uint8Array;
  storeOnly?: boolean;
}

/** Packs files into a standard PKZIP archive (deflate method 8 for XML, store method 0 for PNGs). */
export function writeZipArchive(entries: readonly ZipInputEntry[]): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.path.replace(/\\/g, '/'));
    const raw = entry.data;
    const crc = crc32(raw);

    let method = 0;
    let payload: Uint8Array = raw;
    if (!entry.storeOnly && raw.byteLength > 64) {
      const deflated = deflateRawSync(raw, { level: 6 });
      if (deflated.byteLength < raw.byteLength) {
        method = 8;
        payload = new Uint8Array(deflated.buffer, deflated.byteOffset, deflated.byteLength);
      }
    }

    // Local File Header (30 bytes + name)
    const lfh = new Uint8Array(30 + nameBytes.byteLength);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true); // version needed 2.0
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, method, true);
    lv.setUint16(10, 0, true); // mod time
    lv.setUint16(12, 0x5421, true); // mod date
    lv.setUint32(14, crc, true);
    lv.setUint32(18, payload.byteLength, true);
    lv.setUint32(22, raw.byteLength, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    lv.setUint16(28, 0, true);
    lfh.set(nameBytes, 30);

    // Central Directory Header (46 bytes + name)
    const cdh = new Uint8Array(46 + nameBytes.byteLength);
    const cv = new DataView(cdh.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true); // version made by
    cv.setUint16(6, 20, true); // version needed
    cv.setUint16(8, 0x0800, true); // UTF-8
    cv.setUint16(10, method, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x5421, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, payload.byteLength, true);
    cv.setUint32(24, raw.byteLength, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    cdh.set(nameBytes, 46);

    localParts.push(lfh, payload);
    centralParts.push(cdh);
    offset += lfh.byteLength + payload.byteLength;
  }

  const cdStart = offset;
  let cdSize = 0;
  for (const part of centralParts) cdSize += part.byteLength;

  // End of Central Directory Record (22 bytes)
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdStart, true);
  ev.setUint16(20, 0, true);

  const totalLen = cdStart + cdSize + eocd.byteLength;
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const p of localParts) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  for (const p of centralParts) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  out.set(eocd, pos);
  return out;
}

// --------------------------------------------------- XML & Geometry Helpers

const SLIDE_W = 12_192_000; // 13.333 in (16:9 widescreen)
const SLIDE_H = 6_858_000; // 7.5 in
const INCH = 914_400;
const emu = (inches: number): number => Math.round(inches * INCH);

function xmlEsc(text: string): string {
  return text
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

interface ThemePalette {
  bg: string;
  titleBg: string;
  surface: string;
  surfaceBorder: string;
  accent: string;
  accentSoft: string;
  text: string;
  titleText: string;
  muted: string;
  titleOnDark: string;
  subOnDark: string;
}

const PALETTES: Record<PresentationTheme, ThemePalette> = {
  academic: {
    bg: 'F8FAFC',
    titleBg: '0F172A',
    surface: 'FFFFFF',
    surfaceBorder: 'E2E8F0',
    accent: '2563EB',
    accentSoft: 'EFF6FF',
    text: '1E293B',
    titleText: '0F172A',
    muted: '64748B',
    titleOnDark: 'F8FAFC',
    subOnDark: 'CBD5E1',
  },
  dark: {
    bg: '0F172A',
    titleBg: '090D16',
    surface: '1E293B',
    surfaceBorder: '334155',
    accent: '38BDF8',
    accentSoft: '172554',
    text: 'E2E8F0',
    titleText: 'F8FAFC',
    muted: '94A3B8',
    titleOnDark: 'F8FAFC',
    subOnDark: '94A3B8',
  },
  minimal: {
    bg: 'FAF9F6',
    titleBg: '1C1917',
    surface: 'FFFFFF',
    surfaceBorder: 'E7E5E4',
    accent: 'B45309',
    accentSoft: 'FEF3C7',
    text: '292524',
    titleText: '1C1917',
    muted: '78716C',
    titleOnDark: 'FAF9F6',
    subOnDark: 'D6D3D1',
  },
};

function fitImageInBox(
  imgW: number,
  imgH: number,
  box: { x: number; y: number; w: number; h: number },
): { x: number; y: number; w: number; h: number } {
  const safeW = Math.max(1, imgW);
  const safeH = Math.max(1, imgH);
  const imgRatio = safeW / safeH;
  const boxRatio = box.w / box.h;
  let w: number;
  let h: number;
  if (imgRatio >= boxRatio) {
    w = box.w;
    h = Math.round(box.w / imgRatio);
  } else {
    h = box.h;
    w = Math.round(box.h * imgRatio);
  }
  return {
    x: box.x + Math.round((box.w - w) / 2),
    y: box.y + Math.round((box.h - h) / 2),
    w: Math.max(emu(0.5), w),
    h: Math.max(emu(0.5), h),
  };
}

interface TextParaSpec {
  text: string;
  sizePt: number;
  color: string;
  bold?: boolean;
  italic?: boolean;
  align?: 'l' | 'ctr' | 'r';
  bullet?: boolean;
  spaceAfterPt?: number;
}

function buildTextParagraphXml(p: TextParaSpec): string {
  const sz = Math.round(p.sizePt * 100);
  const spcAft = p.spaceAfterPt ? `<a:spcAft><a:spcPts val="${Math.round(p.spaceAfterPt * 100)}"/></a:spcAft>` : '';
  const alignAttr = p.align ? ` algn="${p.align}"` : '';
  const bulletAttrs = p.bullet ? ` marL="228600" indent="-228600"` : '';
  const bulletTag = p.bullet ? `<a:buFont typeface="Arial"/><a:buChar char="•"/>` : '<a:buNone/>';
  const boldAttr = p.bold ? ' b="1"' : '';
  const italicAttr = p.italic ? ' i="1"' : '';
  return `<a:p><a:pPr${alignAttr}${bulletAttrs}>${spcAft}${bulletTag}</a:pPr><a:r><a:rPr lang="zh-CN" altLang="en-US" sz="${sz}"${boldAttr}${italicAttr} dirty="0"><a:solidFill><a:srgbClr val="${p.color}"/></a:solidFill><a:latin typeface="Calibri"/><a:ea typeface="Microsoft YaHei"/></a:rPr><a:t>${xmlEsc(p.text)}</a:t></a:r></a:p>`;
}

function buildShapeXml(opts: {
  id: number;
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
  geom?: 'rect' | 'roundRect';
  fillHex?: string;
  borderHex?: string;
  borderPt?: number;
  paragraphs?: TextParaSpec[];
  vAnchor?: 't' | 'ctr' | 'b';
  padInches?: { l?: number; r?: number; t?: number; b?: number };
}): string {
  const geom = opts.geom ?? 'rect';
  const fillXml = opts.fillHex
    ? `<a:solidFill><a:srgbClr val="${opts.fillHex}"/></a:solidFill>`
    : '<a:noFill/>';
  const lineXml = opts.borderHex
    ? `<a:ln w="${Math.round((opts.borderPt ?? 1) * 12700)}"><a:solidFill><a:srgbClr val="${opts.borderHex}"/></a:solidFill></a:ln>`
    : '<a:ln><a:noFill/></a:ln>';
  const adjXml = geom === 'roundRect' ? '<a:avLst><a:gd name="adj" fmla="val 6500"/></a:avLst>' : '<a:avLst/>';
  const p = opts.padInches ?? {};
  const lIns = emu(p.l ?? 0.14);
  const rIns = emu(p.r ?? 0.14);
  const tIns = emu(p.t ?? 0.08);
  const bIns = emu(p.b ?? 0.08);
  const anchor = opts.vAnchor ?? 't';
  const txBody =
    opts.paragraphs && opts.paragraphs.length > 0
      ? `<p:txBody><a:bodyPr wrap="square" lIns="${lIns}" rIns="${rIns}" tIns="${tIns}" bIns="${bIns}" anchor="${anchor}"/><a:lstStyle/>${opts.paragraphs.map(buildTextParagraphXml).join('')}</p:txBody>`
      : '';

  return `<p:sp><p:nvSpPr><p:cNvPr id="${opts.id}" name="${xmlEsc(opts.name)}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${opts.x}" y="${opts.y}"/><a:ext cx="${opts.w}" cy="${opts.h}"/></a:xfrm><a:prstGeom prst="${geom}">${adjXml}</a:prstGeom>${fillXml}${lineXml}</p:spPr>${txBody}</p:sp>`;
}

function buildPictureXml(opts: {
  id: number;
  name: string;
  relId: string;
  x: number;
  y: number;
  w: number;
  h: number;
}): string {
  return `<p:pic><p:nvPicPr><p:cNvPr id="${opts.id}" name="${xmlEsc(opts.name)}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="${opts.relId}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="${opts.x}" y="${opts.y}"/><a:ext cx="${opts.w}" cy="${opts.h}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`;
}

function wrapSlideXml(bgHex: string, bodyXml: string): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:bg><p:bgPr><a:solidFill><a:srgbClr val="${bgHex}"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
      ${bodyXml}
    </p:spTree>
  </p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sld>`;
}

function buildNotesSlideXml(slideNum: number, notesText: string): string {
  const safe = notesText.trim() || `Slide ${slideNum}`;
  const paragraphs = safe
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .map(
      (line) =>
        `<a:p><a:r><a:rPr lang="zh-CN" altLang="en-US" sz="1200" dirty="0"><a:latin typeface="Calibri"/><a:ea typeface="Microsoft YaHei"/></a:rPr><a:t>${xmlEsc(line)}</a:t></a:r></a:p>`,
    )
    .join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Notes Placeholder"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr>
        <p:spPr/>
        <p:txBody><a:bodyPr/><a:lstStyle/>${paragraphs || '<a:p><a:endParaRPr lang="en-US"/></a:p>'}</p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:notes>`;
}

// --------------------------------------------------- Slide Renderers

export interface SlideImageAsset {
  /** Raw PNG/JPEG image bytes cropped from the source PDF. */
  bytes: Uint8Array;
  mimeType?: 'image/png' | 'image/jpeg';
  caption?: string;
}

function buildSlideContentXml(
  slide: PresentationSlide,
  slideNumber: number,
  totalSlides: number,
  spec: PresentationSpec,
  palette: ThemePalette,
  imageAsset?: { relId: string; width: number; height: number; caption?: string },
): string {
  const shapes: string[] = [];
  let nextId = 2;
  const uid = () => nextId++;

  const citeText =
    slide.citations.length > 0 ? `来源：${slide.citations.slice(0, 6).map((p) => `[p.${p + 1}]`).join(' ')}` : '';

  if (slide.layout === 'title') {
    // Accent bar on left
    shapes.push(
      buildShapeXml({
        id: uid(),
        name: 'AccentBar',
        x: emu(0.85),
        y: emu(1.75),
        w: emu(0.11),
        h: emu(3.6),
        fillHex: palette.accent,
      }),
    );
    // Top pill label
    shapes.push(
      buildShapeXml({
        id: uid(),
        name: 'DocBadge',
        x: emu(1.2),
        y: emu(1.55),
        w: emu(4.4),
        h: emu(0.42),
        geom: 'roundRect',
        fillHex: palette.accent,
        vAnchor: 'ctr',
        paragraphs: [{ text: 'BabelPaper · 论文/手册结构化导读汇报', sizePt: 11.5, color: 'FFFFFF', bold: true }],
      }),
    );
    // Main Title
    shapes.push(
      buildShapeXml({
        id: uid(),
        name: 'Title',
        x: emu(1.2),
        y: emu(2.15),
        w: emu(10.8),
        h: emu(1.9),
        vAnchor: 't',
        paragraphs: [{ text: slide.title.slice(0, 110), sizePt: 34, color: palette.titleOnDark, bold: true }],
      }),
    );
    // Subtitle
    const sub = slide.subtitle || spec.subtitle || spec.docTitle;
    if (sub) {
      shapes.push(
        buildShapeXml({
          id: uid(),
          name: 'Subtitle',
          x: emu(1.2),
          y: emu(4.15),
          w: emu(10.5),
          h: emu(1.15),
          vAnchor: 't',
          paragraphs: [{ text: sub.slice(0, 180), sizePt: 17, color: palette.subOnDark }],
        }),
      );
    }
    // Metadata footer line
    const metaPieces = [
      spec.docTitle ? `源文档：${spec.docTitle.slice(0, 56)}` : null,
      spec.author ? spec.author : null,
      `共 ${totalSlides} 页`,
      new Date(spec.createdAt).toISOString().slice(0, 10),
    ].filter(Boolean);
    shapes.push(
      buildShapeXml({
        id: uid(),
        name: 'MetaFooter',
        x: emu(1.2),
        y: emu(6.25),
        w: emu(10.9),
        h: emu(0.45),
        vAnchor: 'ctr',
        paragraphs: [{ text: metaPieces.join('   ·   '), sizePt: 11.5, color: palette.subOnDark }],
      }),
    );
    return wrapSlideXml(palette.titleBg, shapes.join('\n'));
  }

  // Standard header band across non-title slides
  shapes.push(
    buildShapeXml({
      id: uid(),
      name: 'TopAccentStrip',
      x: 0,
      y: 0,
      w: SLIDE_W,
      h: emu(0.08),
      fillHex: palette.accent,
    }),
  );

  // Section badge
  const sectionLabel = slide.section || (slide.layout === 'agenda' ? '汇报路线图' : slide.layout === 'summary' ? '核心总结' : '核心要点');
  shapes.push(
    buildShapeXml({
      id: uid(),
      name: 'SectionTag',
      x: emu(0.65),
      y: emu(0.32),
      w: emu(3.2),
      h: emu(0.34),
      geom: 'roundRect',
      fillHex: palette.accentSoft,
      vAnchor: 'ctr',
      padInches: { l: 0.12, r: 0.12, t: 0.02, b: 0.02 },
      paragraphs: [{ text: sectionLabel.slice(0, 28), sizePt: 10.5, color: palette.accent, bold: true }],
    }),
  );

  // Slide Title
  shapes.push(
    buildShapeXml({
      id: uid(),
      name: 'SlideTitle',
      x: emu(0.65),
      y: emu(0.72),
      w: emu(12.0),
      h: emu(0.72),
      vAnchor: 'ctr',
      padInches: { l: 0, r: 0, t: 0, b: 0 },
      paragraphs: [{ text: slide.title.slice(0, 82), sizePt: 24, color: palette.titleText, bold: true }],
    }),
  );

  // Thin divider rule under title
  shapes.push(
    buildShapeXml({
      id: uid(),
      name: 'Divider',
      x: emu(0.65),
      y: emu(1.48),
      w: emu(12.0),
      h: emu(0.015),
      fillHex: palette.surfaceBorder,
    }),
  );

  const hasImage = Boolean(imageAsset);

  if (hasImage && imageAsset) {
    // Left column: Callout + bullets (5.85 in wide)
    let cursorY = 1.7;
    if (slide.callout) {
      shapes.push(
        buildShapeXml({
          id: uid(),
          name: 'CalloutBox',
          x: emu(0.65),
          y: emu(cursorY),
          w: emu(5.85),
          h: emu(0.88),
          geom: 'roundRect',
          fillHex: palette.accentSoft,
          borderHex: palette.accent,
          borderPt: 0.75,
          vAnchor: 'ctr',
          paragraphs: [{ text: slide.callout.slice(0, 110), sizePt: 12.5, color: palette.titleText, bold: true }],
        }),
      );
      cursorY += 1.05;
    }

    const bulletParas: TextParaSpec[] = (slide.bullets.length > 0 ? slide.bullets : ['参见右侧原文档配图与页码核验。'])
      .slice(0, 7)
      .map((b) => ({
        text: b.slice(0, 140),
        sizePt: slide.bullets.length >= 6 ? 13.5 : 15,
        color: palette.text,
        bullet: true,
        spaceAfterPt: 10,
      }));
    shapes.push(
      buildShapeXml({
        id: uid(),
        name: 'LeftBullets',
        x: emu(0.65),
        y: emu(cursorY),
        w: emu(5.85),
        h: emu(Math.max(2.5, 6.72 - cursorY)),
        vAnchor: 't',
        padInches: { l: 0.05, r: 0.1, t: 0.04, b: 0.04 },
        paragraphs: bulletParas,
      }),
    );

    // Right column: White card frame + real cropped PDF PNG + caption
    const cardX = emu(6.78);
    const cardY = emu(1.7);
    const cardW = emu(5.9);
    const cardH = emu(4.95);
    shapes.push(
      buildShapeXml({
        id: uid(),
        name: 'FigureCard',
        x: cardX,
        y: cardY,
        w: cardW,
        h: cardH,
        geom: 'roundRect',
        fillHex: 'FFFFFF',
        borderHex: palette.surfaceBorder,
        borderPt: 1,
      }),
    );

    const captionH = emu(0.56);
    const imgBox = {
      x: cardX + emu(0.14),
      y: cardY + emu(0.14),
      w: cardW - emu(0.28),
      h: cardH - captionH - emu(0.22),
    };
    const fitted = fitImageInBox(imageAsset.width, imageAsset.height, imgBox);
    shapes.push(
      buildPictureXml({
        id: uid(),
        name: `PdfFigure_${slideNumber}`,
        relId: imageAsset.relId,
        ...fitted,
      }),
    );

    const figCap =
      imageAsset.caption ||
      (slide.figureCrop ? `原文档第 ${slide.figureCrop.pageIndex + 1} 页原图裁剪` : '原文档图表');
    shapes.push(
      buildShapeXml({
        id: uid(),
        name: 'FigureCaption',
        x: cardX + emu(0.14),
        y: cardY + cardH - captionH,
        w: cardW - emu(0.28),
        h: captionH - emu(0.06),
        vAnchor: 'ctr',
        paragraphs: [{ text: figCap.slice(0, 96), sizePt: 10.5, color: '475569', align: 'ctr', italic: true }],
      }),
    );
  } else if (slide.layout === 'agenda') {
    // Numbered agenda cards in a clean 2-column grid
    const items = slide.bullets.slice(0, 6);
    const cols = items.length <= 3 ? 1 : 2;
    const rows = Math.ceil(items.length / cols);
    const colW = cols === 1 ? 11.8 : 5.8;
    const rowH = Math.min(1.45, 4.75 / Math.max(1, rows));
    for (let i = 0; i < items.length; i++) {
      const col = i % cols;
      const row = Math.floor(i / cols);
      const x = emu(0.7 + col * 6.05);
      const y = emu(1.78 + row * (rowH + 0.18));
      shapes.push(
        buildShapeXml({
          id: uid(),
          name: `AgendaCard_${i + 1}`,
          x,
          y,
          w: emu(colW),
          h: emu(rowH),
          geom: 'roundRect',
          fillHex: palette.surface,
          borderHex: palette.surfaceBorder,
          borderPt: 1,
          vAnchor: 'ctr',
          padInches: { l: 0.22, r: 0.2, t: 0.1, b: 0.1 },
          paragraphs: [
            { text: `0${i + 1}   ${items[i]!.slice(0, 88)}`, sizePt: 15.5, color: palette.titleText, bold: true },
          ],
        }),
      );
    }
  } else {
    // Full-width structured content or summary slide
    let cursorY = 1.72;
    if (slide.callout) {
      shapes.push(
        buildShapeXml({
          id: uid(),
          name: 'CalloutBanner',
          x: emu(0.65),
          y: emu(cursorY),
          w: emu(12.0),
          h: emu(0.92),
          geom: 'roundRect',
          fillHex: palette.accentSoft,
          borderHex: palette.accent,
          borderPt: 0.9,
          vAnchor: 'ctr',
          padInches: { l: 0.22, r: 0.22, t: 0.08, b: 0.08 },
          paragraphs: [{ text: slide.callout.slice(0, 160), sizePt: 14.5, color: palette.titleText, bold: true }],
        }),
      );
      cursorY += 1.12;
    }

    shapes.push(
      buildShapeXml({
        id: uid(),
        name: 'ContentCard',
        x: emu(0.65),
        y: emu(cursorY),
        w: emu(12.0),
        h: emu(Math.max(2.6, 6.72 - cursorY)),
        geom: 'roundRect',
        fillHex: palette.surface,
        borderHex: palette.surfaceBorder,
        borderPt: 1,
        vAnchor: 't',
        padInches: { l: 0.28, r: 0.28, t: 0.2, b: 0.18 },
        paragraphs: (slide.bullets.length > 0 ? slide.bullets : ['参见原文对应章节核验。']).slice(0, 8).map((b) => ({
          text: b.slice(0, 180),
          sizePt: slide.bullets.length >= 6 ? 15 : 16.5,
          color: palette.text,
          bullet: true,
          spaceAfterPt: 12,
        })),
      }),
    );
  }

  // Footer bar
  const footerLeft = [spec.docTitle.slice(0, 48), citeText].filter(Boolean).join('   ·   ');
  shapes.push(
    buildShapeXml({
      id: uid(),
      name: 'FooterLeft',
      x: emu(0.65),
      y: emu(6.92),
      w: emu(9.6),
      h: emu(0.38),
      vAnchor: 'ctr',
      padInches: { l: 0, r: 0, t: 0, b: 0 },
      paragraphs: [{ text: footerLeft, sizePt: 9.5, color: palette.muted }],
    }),
  );
  shapes.push(
    buildShapeXml({
      id: uid(),
      name: 'FooterPage',
      x: emu(10.5),
      y: emu(6.92),
      w: emu(2.15),
      h: emu(0.38),
      vAnchor: 'ctr',
      padInches: { l: 0, r: 0, t: 0, b: 0 },
      paragraphs: [{ text: `${slideNumber} / ${totalSlides}`, sizePt: 10, color: palette.muted, align: 'r', bold: true }],
    }),
  );

  return wrapSlideXml(palette.bg, shapes.join('\n'));
}

// --------------------------------------------------- OOXML Boilerplate Parts

const ROOT_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`;

const SLIDE_MASTER_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
    </p:spTree>
  </p:cSld>
  <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
  <p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>
</p:sldMaster>`;

const SLIDE_MASTER_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>
</Relationships>`;

const SLIDE_LAYOUT_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank" preserve="1">
  <p:cSld name="Blank">
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
    </p:spTree>
  </p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sldLayout>`;

const SLIDE_LAYOUT_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>
</Relationships>`;

const NOTES_MASTER_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:notesMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
    </p:spTree>
  </p:cSld>
  <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
</p:notesMaster>`;

const NOTES_MASTER_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>
</Relationships>`;

const THEME_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="BabelPaperTheme">
  <a:themeElements>
    <a:clrScheme name="BabelPaper">
      <a:dk1><a:srgbClr val="0F172A"/></a:dk1>
      <a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
      <a:dk2><a:srgbClr val="334155"/></a:dk2>
      <a:lt2><a:srgbClr val="F8FAFC"/></a:lt2>
      <a:accent1><a:srgbClr val="2563EB"/></a:accent1>
      <a:accent2><a:srgbClr val="0EA5E9"/></a:accent2>
      <a:accent3><a:srgbClr val="10B981"/></a:accent3>
      <a:accent4><a:srgbClr val="F59E0B"/></a:accent4>
      <a:accent5><a:srgbClr val="8B5CF6"/></a:accent5>
      <a:accent6><a:srgbClr val="EC4899"/></a:accent6>
      <a:hlink><a:srgbClr val="2563EB"/></a:hlink>
      <a:folHlink><a:srgbClr val="7C3AED"/></a:folHlink>
    </a:clrScheme>
    <a:fontScheme name="BabelPaperFonts">
      <a:majorFont><a:latin typeface="Calibri"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface=""/></a:majorFont>
      <a:minorFont><a:latin typeface="Calibri"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface=""/></a:minorFont>
    </a:fontScheme>
    <a:fmtScheme name="BabelPaperFmt">
      <a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>
      <a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="28575"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>
      <a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>
      <a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>
    </a:fmtScheme>
  </a:themeElements>
</a:theme>`;

// --------------------------------------------------- Public PPTX Builder

/**
 * Generates a real 16:9 widescreen `.pptx` binary buffer from a `PresentationSpec`
 * and an optional map of slide index (1-based) -> cropped PNG/JPEG image bytes.
 */
export function generatePptxBuffer(
  spec: PresentationSpec,
  slideImages: ReadonlyMap<number, SlideImageAsset> = new Map(),
): Uint8Array {
  const encoder = new TextEncoder();
  const xmlBytes = (str: string): Uint8Array => encoder.encode(str);
  const palette = PALETTES[spec.theme] ?? PALETTES.academic;
  const slides = spec.slides.length > 0 ? spec.slides : [
    {
      index: 1,
      layout: 'title' as const,
      title: spec.title || spec.docTitle || 'BabelPaper Presentation',
      subtitle: spec.subtitle,
      bullets: [],
      citations: [],
    },
  ];

  const entries: ZipInputEntry[] = [];
  const contentTypeOverrides: string[] = [
    '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>',
    '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>',
    '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>',
    '<Override PartName="/ppt/notesMasters/notesMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesMaster+xml"/>',
    '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>',
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>',
    '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>',
  ];

  const presRels: string[] = [
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>',
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesMaster" Target="notesMasters/notesMaster1.xml"/>',
    '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>',
  ];
  const slideIdTags: string[] = [];

  let mediaCounter = 0;

  for (let i = 0; i < slides.length; i++) {
    const slide = slides[i]!;
    const slideNum = i + 1;
    const presRelId = `rId${slideNum + 3}`;
    presRels.push(
      `<Relationship Id="${presRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${slideNum}.xml"/>`,
    );
    slideIdTags.push(`<p:sldId id="${256 + i}" r:id="${presRelId}"/>`);
    contentTypeOverrides.push(
      `<Override PartName="/ppt/slides/slide${slideNum}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`,
    );

    const slideRels: string[] = [
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>',
    ];
    let nextSlideRel = 2;

    // Optional speaker notes slide
    if (slide.speakerNotes?.trim()) {
      const notesRelId = `rId${nextSlideRel++}`;
      slideRels.push(
        `<Relationship Id="${notesRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide${slideNum}.xml"/>`,
      );
      contentTypeOverrides.push(
        `<Override PartName="/ppt/notesSlides/notesSlide${slideNum}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`,
      );
      entries.push({
        path: `ppt/notesSlides/notesSlide${slideNum}.xml`,
        data: xmlBytes(buildNotesSlideXml(slideNum, slide.speakerNotes)),
      });
      entries.push({
        path: `ppt/notesSlides/_rels/notesSlide${slideNum}.xml.rels`,
        data: xmlBytes(
          `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesMaster" Target="../notesMasters/notesMaster1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="../slides/slide${slideNum}.xml"/>
</Relationships>`,
        ),
      });
    }

    // Optional embedded cropped PDF figure image
    let imageMeta: { relId: string; width: number; height: number; caption?: string } | undefined;
    const asset = slideImages.get(slide.index) ?? slideImages.get(slideNum);
    if (asset && asset.bytes.byteLength > 0) {
      mediaCounter++;
      const ext = asset.mimeType === 'image/jpeg' ? 'jpeg' : 'png';
      const mediaFile = `image${mediaCounter}.${ext}`;
      const imgRelId = `rId${nextSlideRel++}`;
      slideRels.push(
        `<Relationship Id="${imgRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${mediaFile}"/>`,
      );
      entries.push({
        path: `ppt/media/${mediaFile}`,
        data: asset.bytes,
        storeOnly: true,
      });
      const dims = sniffImageDimensions(asset.bytes) ?? { width: 1200, height: 800 };
      imageMeta = {
        relId: imgRelId,
        width: dims.width,
        height: dims.height,
        caption: asset.caption ?? slide.figureCrop?.caption,
      };
    }

    const slideXml = buildSlideContentXml(slide, slideNum, slides.length, spec, palette, imageMeta);
    entries.push({
      path: `ppt/slides/slide${slideNum}.xml`,
      data: xmlBytes(slideXml),
    });
    entries.push({
      path: `ppt/slides/_rels/slide${slideNum}.xml.rels`,
      data: xmlBytes(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${slideRels.join('')}</Relationships>`,
      ),
    });
  }

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Default Extension="jpeg" ContentType="image/jpeg"/>
  <Default Extension="jpg" ContentType="image/jpeg"/>
  ${contentTypeOverrides.join('\n  ')}
</Types>`;

  const presentationXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>
  <p:notesMasterIdLst><p:notesMasterId r:id="rId2"/></p:notesMasterIdLst>
  <p:sldIdLst>${slideIdTags.join('')}</p:sldIdLst>
  <p:sldSz cx="${SLIDE_W}" cy="${SLIDE_H}"/>
  <p:notesSz cx="6858000" cy="9144000"/>
</p:presentation>`;

  const presentationRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${presRels.join('\n  ')}
</Relationships>`;

  const createdIso = spec.createdAt || new Date().toISOString();
  const coreXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:title>${xmlEsc(spec.title)}</dc:title>
  <dc:creator>${xmlEsc(spec.author || 'BabelPaper Document Agent')}</dc:creator>
  <dcterms:created xsi:type="dcterms:W3CDTF">${xmlEsc(createdIso)}</dcterms:created>
  <dcterms:modified xsi:type="dcterms:W3CDTF">${xmlEsc(createdIso)}</dcterms:modified>
</cp:coreProperties>`;

  const appXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">
  <Application>BabelPaper Document Agent</Application>
  <Slides>${slides.length}</Slides>
</Properties>`;

  entries.unshift(
    { path: '[Content_Types].xml', data: xmlBytes(contentTypesXml) },
    { path: '_rels/.rels', data: xmlBytes(ROOT_RELS_XML) },
    { path: 'docProps/core.xml', data: xmlBytes(coreXml) },
    { path: 'docProps/app.xml', data: xmlBytes(appXml) },
    { path: 'ppt/presentation.xml', data: xmlBytes(presentationXml) },
    { path: 'ppt/_rels/presentation.xml.rels', data: xmlBytes(presentationRelsXml) },
    { path: 'ppt/slideMasters/slideMaster1.xml', data: xmlBytes(SLIDE_MASTER_XML) },
    { path: 'ppt/slideMasters/_rels/slideMaster1.xml.rels', data: xmlBytes(SLIDE_MASTER_RELS_XML) },
    { path: 'ppt/slideLayouts/slideLayout1.xml', data: xmlBytes(SLIDE_LAYOUT_XML) },
    { path: 'ppt/slideLayouts/_rels/slideLayout1.xml.rels', data: xmlBytes(SLIDE_LAYOUT_RELS_XML) },
    { path: 'ppt/notesMasters/notesMaster1.xml', data: xmlBytes(NOTES_MASTER_XML) },
    { path: 'ppt/notesMasters/_rels/notesMaster1.xml.rels', data: xmlBytes(NOTES_MASTER_RELS_XML) },
    { path: 'ppt/theme/theme1.xml', data: xmlBytes(THEME_XML) },
  );

  return writeZipArchive(entries);
}

// --------------------------------------------------- Walkthrough ↔ PPTX Codec

const WALKTHROUGH_BLOCK_START = '<!-- babelpaper:walkthrough-json';
const PRESENTATION_BLOCK_START = '<!-- babelpaper:presentation-json';

export function serializeWalkthroughArtifact(spec: WalkthroughSpec): string {
  const lines: string[] = [
    `# ${spec.title}`,
    '',
    spec.subtitle ? `> ${spec.subtitle}` : '',
    `- **导读文档**：${spec.docTitle}`,
    `- **步骤数量**：${spec.steps.length} 步 · 预计 ${spec.estimatedMinutes} 分钟`,
    spec.audience ? `- **目标读者**：${spec.audience}` : '',
    '',
  ].filter((l) => l !== '');

  for (const step of spec.steps) {
    lines.push(`## Step ${step.index}. ${step.title} [p.${step.pageIndex + 1}]`, '');
    if (step.badge) lines.push(`*阶段：${step.badge}*`, '');
    if (step.summary) lines.push(`**一句话要点**：${step.summary}`, '');
    if (step.explanation) lines.push(step.explanation.trim(), '');
    if (step.keyPoints.length > 0) {
      for (const kp of step.keyPoints) lines.push(`- ${kp}`);
      lines.push('');
    }
    if (step.quote) {
      lines.push(`> 原文锚点：“${step.quote}” [p.${step.pageIndex + 1}]`, '');
    }
    if (step.question) {
      lines.push(`**自测问题**：${step.question}`);
      if (step.answer) lines.push(`**参考解析**：${step.answer}`);
      lines.push('');
    }
  }

  lines.push(`${WALKTHROUGH_BLOCK_START}\n${JSON.stringify(spec)}\n-->`);
  return lines.join('\n');
}

export function parseWalkthroughArtifact(markdown: string): WalkthroughSpec | null {
  const start = markdown.indexOf(WALKTHROUGH_BLOCK_START);
  if (start === -1) return null;
  const jsonStart = markdown.indexOf('\n', start);
  const end = markdown.indexOf('\n-->', jsonStart);
  if (jsonStart === -1 || end === -1) return null;
  try {
    const parsed = JSON.parse(markdown.slice(jsonStart + 1, end)) as WalkthroughSpec;
    if (parsed && parsed.version === 1 && Array.isArray(parsed.steps)) return parsed;
  } catch {
    return null;
  }
  return null;
}

export function serializePresentationArtifact(spec: PresentationSpec): string {
  const lines: string[] = [
    `# ${spec.title}`,
    '',
    spec.subtitle ? `> ${spec.subtitle}` : '',
    `- **源文档**：${spec.docTitle}`,
    `- **幻灯片页数**：${spec.slides.length} 页 · 主题：\`${spec.theme}\` · 嵌入 PDF 原图：${spec.embeddedFigureCount} 张`,
    spec.pptxFilePath ? `- **PPTX 文件**：\`${spec.pptxFilePath}\`` : '',
    '',
  ].filter((l) => l !== '');

  for (const s of spec.slides) {
    const citeStr = s.citations.length > 0 ? ` ${s.citations.map((p) => `[p.${p + 1}]`).join(' ')}` : '';
    lines.push(`## Slide ${s.index}. ${s.title}${citeStr}`, '');
    if (s.callout) lines.push(`> ${s.callout}`, '');
    for (const b of s.bullets) lines.push(`- ${b}`);
    if (s.figureCrop) {
      lines.push(
        `- *[嵌入原图：p.${s.figureCrop.pageIndex + 1}${s.figureCrop.caption ? ` — ${s.figureCrop.caption}` : ''}]*`,
      );
    }
    if (s.speakerNotes) {
      lines.push('', `> **演讲备注**：${s.speakerNotes}`);
    }
    lines.push('');
  }

  lines.push(`${PRESENTATION_BLOCK_START}\n${JSON.stringify(spec)}\n-->`);
  return lines.join('\n');
}

export function parsePresentationArtifact(markdown: string): PresentationSpec | null {
  const start = markdown.indexOf(PRESENTATION_BLOCK_START);
  if (start === -1) return null;
  const jsonStart = markdown.indexOf('\n', start);
  const end = markdown.indexOf('\n-->', jsonStart);
  if (jsonStart === -1 || end === -1) return null;
  try {
    const parsed = JSON.parse(markdown.slice(jsonStart + 1, end)) as PresentationSpec;
    if (parsed && parsed.version === 1 && Array.isArray(parsed.slides)) return parsed;
  } catch {
    return null;
  }
  return null;
}

/** Deterministically converts any Guided Walkthrough into a structured 16:9 PresentationSpec. */
export function buildPresentationSpecFromWalkthrough(
  wt: WalkthroughSpec,
  theme: PresentationTheme = 'academic',
): PresentationSpec {
  const slides: PresentationSlide[] = [];
  let idx = 1;

  slides.push({
    index: idx++,
    layout: 'title',
    title: wt.title,
    subtitle: wt.subtitle || `${wt.docTitle} · ${wt.steps.length} 步核心逻辑导读`,
    bullets: [],
    citations: [],
    speakerNotes: `今天带大家快速梳理《${wt.docTitle}》，共分 ${wt.steps.length} 个核心部分，预计 ${wt.estimatedMinutes} 分钟。`,
  });

  if (wt.steps.length >= 3) {
    slides.push({
      index: idx++,
      layout: 'agenda',
      section: '导读路线图',
      title: '核心内容一览',
      bullets: wt.steps.slice(0, 6).map((s) => `${s.title} [p.${s.pageIndex + 1}]`),
      citations: wt.steps.map((s) => s.pageIndex),
      speakerNotes: `本次分享按以下 ${wt.steps.length} 个关键环节依次展开。`,
    });
  }

  for (const step of wt.steps) {
    const hasFig = Boolean(step.figureCrop);
    slides.push({
      index: idx++,
      layout: hasFig ? 'figure_split' : 'content',
      section: step.badge || `Step ${step.index}`,
      title: step.title,
      callout: step.summary,
      bullets: step.keyPoints.length > 0 ? step.keyPoints : [step.explanation.slice(0, 140)],
      figureCrop: step.figureCrop,
      citations: [step.pageIndex],
      speakerNotes: [step.explanation, step.question ? `互动思考：${step.question}` : '']
        .filter(Boolean)
        .join('\n\n'),
    });
  }

  const allCites = [...new Set(wt.steps.map((s) => s.pageIndex))].sort((a, b) => a - b);
  slides.push({
    index: idx++,
    layout: 'summary',
    section: '总结与要点回顾',
    title: '核心收获与关键结论',
    callout: wt.subtitle || `《${wt.docTitle}》核心脉络回顾`,
    bullets: wt.steps.slice(0, 6).map((s) => `${s.title}：${s.summary}`),
    citations: allCites.slice(0, 8),
    speakerNotes: '以上是全文的核心脉络总结，欢迎结合对应原文页码进一步讨论细节。',
  });

  return {
    version: 1,
    docId: wt.docId,
    docTitle: wt.docTitle,
    title: wt.title,
    subtitle: wt.subtitle,
    theme,
    slides,
    embeddedFigureCount: slides.filter((s) => Boolean(s.figureCrop)).length,
    createdAt: new Date().toISOString(),
  };
}

/**
 * Renders every `figureCrop` in `spec` through `loadFigurePng`, builds the real
 * `.pptx` binary buffer, and returns both the buffer and exact embedded image count.
 */
export async function renderPresentationAndBuildPptx(
  spec: PresentationSpec,
  loadFigurePng: (crop: FigureCropSpec) => Promise<{ bytes: Uint8Array; mimeType?: 'image/png' | 'image/jpeg' } | null>,
): Promise<{ buffer: Uint8Array; embeddedFigureCount: number }> {
  const imageMap = new Map<number, SlideImageAsset>();
  for (const slide of spec.slides) {
    if (!slide.figureCrop) continue;
    try {
      const rendered = await loadFigurePng(slide.figureCrop);
      if (rendered && rendered.bytes.byteLength > 0) {
        imageMap.set(slide.index, {
          bytes: rendered.bytes,
          mimeType: rendered.mimeType ?? 'image/png',
          caption: slide.figureCrop.caption,
        });
      }
    } catch {
      // Non-fatal: slide degrades cleanly to full-width content layout if crop fails.
    }
  }
  const buffer = generatePptxBuffer(spec, imageMap);
  return { buffer, embeddedFigureCount: imageMap.size };
}
