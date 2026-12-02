/**
 * Bespoke "Optical-Folio" Hierarchical Duotone Icon System for BabelPaper.
 *
 * Inspired by Apple SF Symbols (Hierarchical rendering) and precision optical /
 * editorial instruments: crisp 1.35px geometric strokes paired with 18%–22%
 * translucent glass planes — zero AI-cliché four-point sparkles or cartoon bubbles.
 */

import type { ReactNode, SVGProps } from 'react';

export type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function glyph(render: () => ReactNode, name: string, viewBox = '0 0 20 20') {
  const Icon = ({ size = 16, ...props }: IconProps) => (
    <svg
      width={size}
      height={size}
      viewBox={viewBox}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.35}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      {render()}
    </svg>
  );
  Icon.displayName = name;
  return Icon;
}

/** Signature BabelPaper Brand Emblem: Left ink leaf + right translucent refracted folio leaf. */
export const IconBrandFolio = glyph(
  () => (
    <>
      <path
        d="M3.2 5C3.2 4.34 3.74 3.8 4.4 3.8H9.65V16.2H4.4C3.74 16.2 3.2 15.66 3.2 15V5Z"
        fill="currentColor"
        fillOpacity={0.88}
        stroke="none"
      />
      <path
        d="M10.35 3.8H15.6C16.26 3.8 16.8 4.34 16.8 5V15C16.8 15.66 16.26 16.2 15.6 16.2H10.35V3.8Z"
        fill="currentColor"
        fillOpacity={0.2}
      />
    </>
  ),
  'IconBrandFolio',
);

/** Bespoke Bilingual Typographic Bridge (文 | A) — replaces cliché AI sparkles on translation actions. */
export const IconTranslateBridge = glyph(
  () => (
    <>
      <path d="M2.6 6.1H8.3M5.45 3.9V6.1M3.9 6.1C4.4 8.7 6 10.7 8.1 11.9M7.2 6.1C6.7 8.5 5.1 10.6 2.9 11.9" />
      <rect x="9.55" y="3.5" width="0.9" height="13" rx="0.45" fill="currentColor" fillOpacity={0.26} stroke="none" />
      <path d="M12 14.5L14.7 7L17.4 14.5M12.9 12.2H16.5" />
    </>
  ),
  'IconTranslateBridge',
);

/** Precision Optical Reticle — scholarly provenance & Agent focus symbol (replaces AI four-point star). */
export const IconReticle = glyph(
  () => (
    <>
      <circle cx="10" cy="10" r="6.1" />
      <circle cx="10" cy="10" r="2.3" fill="currentColor" fillOpacity={0.24} stroke="none" />
      <path d="M10 2.1V4.3M10 15.7V17.9M2.1 10H4.3M15.7 10H17.9" />
    </>
  ),
  'IconReticle',
);

/** Keep IconSparkle export aliased to IconReticle so zero ✦ stars appear anywhere. */
export const IconSparkle = IconReticle;

export const IconSidebarLeft = glyph(
  () => (
    <>
      <rect x="2.5" y="3.5" width="15" height="13" rx="3" />
      <rect x="4" y="5" width="4.5" height="10" rx="1.5" fill="currentColor" fillOpacity={0.22} stroke="none" />
    </>
  ),
  'IconSidebarLeft',
);

export const IconSidebarRight = glyph(
  () => (
    <>
      <rect x="2.5" y="3.5" width="15" height="13" rx="3" />
      <rect x="11.5" y="5" width="4.5" height="10" rx="1.5" fill="currentColor" fillOpacity={0.22} stroke="none" />
    </>
  ),
  'IconSidebarRight',
);

export const IconDockRight = glyph(
  () => (
    <>
      <rect x="2.5" y="3.5" width="15" height="13" rx="2.8" />
      <path d="M11.2 3.8V16.2" />
      <rect x="11.5" y="4.2" width="5.3" height="11.6" rx="1.6" fill="currentColor" fillOpacity={0.22} stroke="none" />
    </>
  ),
  'IconDockRight',
);

export const IconFloatSheet = glyph(
  () => (
    <>
      <rect x="2.5" y="3.5" width="13.5" height="11.5" rx="2.6" strokeOpacity={0.45} />
      <rect x="8.5" y="6.5" width="9" height="10" rx="2.4" fill="currentColor" fillOpacity={0.2} />
      <rect x="8.5" y="6.5" width="9" height="10" rx="2.4" />
    </>
  ),
  'IconFloatSheet',
);

export const IconMinimizeCapsule = glyph(
  () => (
    <>
      <path d="M6 6L10 10L14 6" />
      <rect x="4.5" y="13" width="11" height="3.2" rx="1.6" fill="currentColor" fillOpacity={0.24} />
      <rect x="4.5" y="13" width="11" height="3.2" rx="1.6" />
    </>
  ),
  'IconMinimizeCapsule',
);

export const IconBook = glyph(
  () => (
    <>
      <rect x="2.5" y="3.5" width="15" height="13" rx="2.6" />
      <path d="M10 3.8V16.2" />
      <rect x="10.2" y="4.2" width="6.6" height="11.6" rx="1.6" fill="currentColor" fillOpacity={0.2} stroke="none" />
    </>
  ),
  'IconBook',
);

export const IconColumns = glyph(
  () => (
    <>
      <rect x="2.5" y="3.5" width="15" height="13" rx="2.6" />
      <path d="M9.5 3.8V16.2" />
      <rect x="11" y="5.5" width="5" height="9" rx="1.4" fill="currentColor" fillOpacity={0.22} stroke="none" />
    </>
  ),
  'IconColumns',
);

export const IconRows = glyph(
  () => (
    <>
      <rect x="2.5" y="3.5" width="15" height="13" rx="2.6" />
      <path d="M2.8 8H17.2M2.8 12.2H17.2" />
    </>
  ),
  'IconRows',
);

/** Editorial Marginalia Index Stack — replaces cartoon speech bubble. */
export const IconChat = glyph(
  () => (
    <>
      <rect x="4.8" y="3" width="11.7" height="11.5" rx="2.4" fill="currentColor" fillOpacity={0.18} stroke="none" />
      <rect x="3" y="5.2" width="12" height="11.5" rx="2.4" />
      <path d="M6 9.2H12M6 12.4H10" />
    </>
  ),
  'IconChat',
);

export const IconFile = glyph(
  () => (
    <>
      <path d="M11.8 2.8H5.8C4.92 2.8 4.2 3.52 4.2 4.4V15.6C4.2 16.48 4.92 17.2 5.8 17.2H14.2C15.08 17.2 15.8 16.48 15.8 15.6V6.8L11.8 2.8Z" />
      <path d="M11.6 3V6.9H15.6" fill="currentColor" fillOpacity={0.2} />
    </>
  ),
  'IconFile',
);

export const IconArtifact = glyph(
  () => (
    <>
      <rect x="3.8" y="2.8" width="12.4" height="14.4" rx="2.4" fill="currentColor" fillOpacity={0.14} />
      <rect x="3.8" y="2.8" width="12.4" height="14.4" rx="2.4" />
      <path d="M6.8 7.2H13.2M6.8 10.4H13.2M6.8 13.4H10.5" />
    </>
  ),
  'IconArtifact',
);

export const IconFolder = glyph(
  () => (
    <>
      <path
        d="M2.8 6.2C2.8 5.32 3.52 4.6 4.4 4.6H7.9L9.4 6.4H15.6C16.48 6.4 17.2 7.12 17.2 8V14.8C17.2 15.68 16.48 16.4 15.6 16.4H4.4C3.52 16.4 2.8 15.68 2.8 14.8V6.2Z"
        fill="currentColor"
        fillOpacity={0.16}
      />
      <path d="M2.8 6.2C2.8 5.32 3.52 4.6 4.4 4.6H7.9L9.4 6.4H15.6C16.48 6.4 17.2 7.12 17.2 8V14.8C17.2 15.68 16.48 16.4 15.6 16.4H4.4C3.52 16.4 2.8 15.68 2.8 14.8V6.2Z" />
    </>
  ),
  'IconFolder',
);

export const IconFolderPlus = glyph(
  () => (
    <>
      <path d="M2.8 6.2C2.8 5.32 3.52 4.6 4.4 4.6H7.9L9.4 6.4H15.6C16.48 6.4 17.2 7.12 17.2 8V14.8C17.2 15.68 16.48 16.4 15.6 16.4H4.4C3.52 16.4 2.8 15.68 2.8 14.8V6.2Z" />
      <path d="M10 9.4V13.8M7.8 11.6H12.2" />
    </>
  ),
  'IconFolderPlus',
);

/** Precision Tuning Sliders — replaces heavy 16-tooth mechanical cogwheel. */
export const IconSettings = glyph(
  () => (
    <>
      <path d="M3.2 6.5H16.8M3.2 13.5H16.8" />
      <circle cx="7.5" cy="6.5" r="2.1" fill="currentColor" fillOpacity={0.22} />
      <circle cx="7.5" cy="6.5" r="2.1" />
      <circle cx="12.8" cy="13.5" r="2.1" fill="currentColor" fillOpacity={0.22} />
      <circle cx="12.8" cy="13.5" r="2.1" />
    </>
  ),
  'IconSettings',
);

export const IconSearch = glyph(
  () => (
    <>
      <circle cx="9.2" cy="9.2" r="5.4" fill="currentColor" fillOpacity={0.12} />
      <circle cx="9.2" cy="9.2" r="5.4" />
      <path d="M13.2 13.2L17 17" />
    </>
  ),
  'IconSearch',
);

export const IconZoomIn = glyph(
  () => (
    <>
      <circle cx="9.2" cy="9.2" r="5.4" />
      <path d="M13.2 13.2L17 17M9.2 6.9V11.5M6.9 9.2H11.5" />
    </>
  ),
  'IconZoomIn',
);

export const IconZoomOut = glyph(
  () => (
    <>
      <circle cx="9.2" cy="9.2" r="5.4" />
      <path d="M13.2 13.2L17 17M6.9 9.2H11.5" />
    </>
  ),
  'IconZoomOut',
);

export const IconUpload = glyph(
  () => (
    <>
      <rect x="3.5" y="12.5" width="13" height="4.2" rx="1.8" fill="currentColor" fillOpacity={0.16} stroke="none" />
      <path d="M10 13.2V3.8M6.5 7.2L10 3.7L13.5 7.2" />
      <path d="M3.8 13.5V15C3.8 15.88 4.52 16.6 5.4 16.6H14.6C15.48 16.6 16.2 15.88 16.2 15V13.5" />
    </>
  ),
  'IconUpload',
);

export const IconDownload = glyph(
  () => (
    <>
      <path d="M10 3.6V12.8M6.5 9.5L10 13L13.5 9.5" />
      <path d="M3.8 13.5V15C3.8 15.88 4.52 16.6 5.4 16.6H14.6C15.48 16.6 16.2 15.88 16.2 15V13.5" />
    </>
  ),
  'IconDownload',
);

export const IconPaperclip = glyph(
  () => (
    <>
      <rect x="5.6" y="2.8" width="10.2" height="11.6" rx="2.1" fill="currentColor" fillOpacity={0.18} stroke="none" />
      <rect x="3.6" y="4.8" width="10.2" height="11.6" rx="2.1" />
      <path d="M8.7 8.3V12.9M6.4 10.6H11" />
    </>
  ),
  'IconPaperclip',
);

export const IconPlus = glyph(() => <path d="M10 4.2V15.8M4.2 10H15.8" />, 'IconPlus');
export const IconClose = glyph(() => <path d="M14.8 5.2L5.2 14.8M5.2 5.2L14.8 14.8" />, 'IconClose');
export const IconCheck = glyph(() => <path d="M16.2 5.5L8.1 14.2L3.8 10" />, 'IconCheck');
export const IconChevronDown = glyph(() => <path d="M5.2 7.6L10 12.4L14.8 7.6" />, 'IconChevronDown');
export const IconChevronLeft = glyph(() => <path d="M12.4 5.2L7.6 10L12.4 14.8" />, 'IconChevronLeft');
export const IconChevronRight = glyph(() => <path d="M7.6 5.2L12.4 10L7.6 14.8" />, 'IconChevronRight');
export const IconArrowUp = glyph(() => <path d="M10 15.6V4.4M5.2 9L10 4.2L14.8 9" strokeWidth={1.55} />, 'IconArrowUp');
export const IconSend = glyph(() => <path d="M4.2 10H15.6M10.8 5.2L15.8 10L10.8 14.8" />, 'IconSend');

export const IconStop = glyph(
  () => <rect x="5.4" y="5.4" width="9.2" height="9.2" rx="2" fill="currentColor" stroke="none" />,
  'IconStop',
);

export const IconPause = glyph(
  () => (
    <>
      <rect x="5.6" y="4.2" width="2.8" height="11.6" rx="1" fill="currentColor" stroke="none" />
      <rect x="11.6" y="4.2" width="2.8" height="11.6" rx="1" fill="currentColor" stroke="none" />
    </>
  ),
  'IconPause',
);

export const IconList = glyph(
  () => (
    <>
      <path d="M6.8 5.6H16.4M6.8 10H16.4M6.8 14.4H13.4" />
      <circle cx="3.8" cy="5.6" r="1" fill="currentColor" stroke="none" />
      <circle cx="3.8" cy="10" r="1" fill="currentColor" stroke="none" />
      <circle cx="3.8" cy="14.4" r="1" fill="currentColor" stroke="none" />
    </>
  ),
  'IconList',
);

export const IconGrid = glyph(
  () => (
    <>
      <rect x="3.2" y="3.2" width="5.6" height="5.6" rx="1.4" fill="currentColor" fillOpacity={0.18} />
      <rect x="3.2" y="3.2" width="5.6" height="5.6" rx="1.4" />
      <rect x="11.2" y="3.2" width="5.6" height="5.6" rx="1.4" />
      <rect x="3.2" y="11.2" width="5.6" height="5.6" rx="1.4" />
      <rect x="11.2" y="11.2" width="5.6" height="5.6" rx="1.4" />
    </>
  ),
  'IconGrid',
);

export const IconLink = glyph(
  () => (
    <>
      <path d="M8.4 11.6L11.6 8.4" />
      <path d="M11.2 13.6L14.4 10.4C15.73 9.07 15.73 6.93 14.4 5.6C13.07 4.27 10.93 4.27 9.6 5.6L6.4 8.8" />
      <path d="M8.8 6.4L5.6 9.6C4.27 10.93 4.27 13.07 5.6 14.4C6.93 15.73 9.07 15.73 10.4 14.4L13.6 11.2" />
    </>
  ),
  'IconLink',
);

export const IconHighlight = glyph(
  () => (
    <>
      <path d="M7.6 9.4L3.2 13.8V16.6H10.4L12.8 14.2" />
      <path d="M16.8 9.8L13 13.6L6.4 7L10.2 3.2L16.8 9.8Z" fill="currentColor" fillOpacity={0.18} />
      <path d="M16.8 9.8L13 13.6L6.4 7L10.2 3.2L16.8 9.8Z" />
    </>
  ),
  'IconHighlight',
);

export const IconUnderline = glyph(
  () => (
    <>
      <path d="M5.5 3.8V9.2C5.5 11.69 7.51 13.7 10 13.7C12.49 13.7 14.5 11.69 14.5 9.2V3.8" />
      <path d="M4 16.6H16" />
    </>
  ),
  'IconUnderline',
);

export const IconNote = glyph(
  () => (
    <>
      <rect x="3.2" y="3.2" width="13.6" height="12.2" rx="2.6" fill="currentColor" fillOpacity={0.14} />
      <path d="M5.8 15.4L3.8 17.4V5.8C3.8 4.36 4.96 3.2 6.4 3.2H14.2C15.64 3.2 16.8 4.36 16.8 5.8V12.8C16.8 14.24 15.64 15.4 14.2 15.4H5.8Z" />
    </>
  ),
  'IconNote',
);

export const IconCopy = glyph(
  () => (
    <>
      <rect x="6.8" y="6.8" width="9.8" height="9.8" rx="2" fill="currentColor" fillOpacity={0.14} />
      <rect x="6.8" y="6.8" width="9.8" height="9.8" rx="2" />
      <path d="M4.6 12.8H4.2C3.54 12.8 3 12.26 3 11.6V4.6C3 3.94 3.54 3.4 4.2 3.4H11.2C11.86 3.4 12.4 3.94 12.4 4.6V5" />
    </>
  ),
  'IconCopy',
);

export const IconRefresh = glyph(
  () => (
    <>
      <path d="M16.5 10A6.5 6.5 0 0 1 5.1 14.3L3.5 12.8" />
      <path d="M3.5 10A6.5 6.5 0 0 1 14.9 5.7L16.5 7.2" />
      <path d="M16.6 3.8V7.3H13.1M3.4 16.2V12.7H6.9" />
    </>
  ),
  'IconRefresh',
);

export const IconTrash = glyph(
  () => (
    <>
      <path d="M3.5 5.4H16.5M7.4 5.4V3.8C7.4 3.36 7.76 3 8.2 3H11.8C12.24 3 12.6 3.36 12.6 3.8V5.4" />
      <path d="M15 5.4L14.2 15.8C14.14 16.58 13.5 17.2 12.7 17.2H7.3C6.5 17.2 5.86 16.58 5.8 15.8L5 5.4" />
    </>
  ),
  'IconTrash',
);

export const IconAlert = glyph(
  () => (
    <>
      <path d="M10 7.6V11M10 13.8H10.01" />
      <path d="M8.7 3.6L2.3 14.8C1.78 15.72 2.44 16.86 3.5 16.86H16.5C17.56 16.86 18.22 15.72 17.7 14.8L11.3 3.6C10.76 2.66 9.24 2.66 8.7 3.6Z" />
    </>
  ),
  'IconAlert',
);

export const IconKey = glyph(
  () => (
    <>
      <circle cx="6.8" cy="13.2" r="3.8" fill="currentColor" fillOpacity={0.16} />
      <circle cx="6.8" cy="13.2" r="3.8" />
      <path d="M9.5 10.5L16.4 3.6M13.6 6.4L15.8 8.6M15.6 4.4L17.4 6.2" />
    </>
  ),
  'IconKey',
);

export const IconSun = glyph(
  () => (
    <>
      <circle cx="10" cy="10" r="3.8" fill="currentColor" fillOpacity={0.2} />
      <circle cx="10" cy="10" r="3.8" />
      <path d="M10 2.2V3.8M10 16.2V17.8M4.48 4.48L5.62 5.62M14.38 14.38L15.52 15.52M2.2 10H3.8M16.2 10H17.8M4.48 15.52L5.62 14.38M14.38 5.62L15.52 4.48" />
    </>
  ),
  'IconSun',
);

export const IconMoon = glyph(
  () => (
    <path
      d="M16.4 11.2A6.6 6.6 0 1 1 8.8 3.6A5.2 5.2 0 0 0 16.4 11.2Z"
      fill="currentColor"
      fillOpacity={0.16}
    />
  ),
  'IconMoon',
);

export const IconCpu = glyph(
  () => (
    <>
      <rect x="5" y="5" width="10" height="10" rx="2" />
      <rect x="7.6" y="7.6" width="4.8" height="4.8" rx="1" fill="currentColor" fillOpacity={0.22} stroke="none" />
      <path d="M7.8 2.4V5M12.2 2.4V5M7.8 15V17.6M12.2 15V17.6M15 7.8H17.6M15 12.2H17.6M2.4 7.8H5M2.4 12.2H5" />
    </>
  ),
  'IconCpu',
);

export const IconFilter = glyph(
  () => <path d="M3.2 5.8H16.8M5.8 10H14.2M8.4 14.2H11.6" />,
  'IconFilter',
);

export const IconMore = glyph(
  () => (
    <>
      <circle cx="5.2" cy="10" r="1.15" fill="currentColor" stroke="none" />
      <circle cx="10" cy="10" r="1.15" fill="currentColor" stroke="none" />
      <circle cx="14.8" cy="10" r="1.15" fill="currentColor" stroke="none" />
    </>
  ),
  'IconMore',
);

export const IconImage = glyph(
  () => (
    <>
      <rect x="3" y="3.4" width="14" height="13.2" rx="2.4" />
      <circle cx="7.2" cy="7.6" r="1.4" fill="currentColor" fillOpacity={0.28} stroke="none" />
      <path d="M16.8 13.2L12.6 9.4L5.2 16.4" />
    </>
  ),
  'IconImage',
);

export const IconTable = glyph(
  () => (
    <>
      <rect x="3" y="3.4" width="14" height="13.2" rx="2.4" />
      <rect x="3.2" y="3.6" width="13.6" height="3.8" rx="1.8" fill="currentColor" fillOpacity={0.18} stroke="none" />
      <path d="M3.2 7.6H16.8M3.2 12H16.8M8.2 3.6V16.4" />
    </>
  ),
  'IconTable',
);

export const IconGlobe = glyph(
  () => (
    <>
      <circle cx="10" cy="10" r="6.8" fill="currentColor" fillOpacity={0.14} />
      <circle cx="10" cy="10" r="6.8" />
      <ellipse cx="10" cy="10" rx="3.1" ry="6.8" />
      <path d="M3.5 10H16.5M4.6 6.8H15.4M4.6 13.2H15.4" />
    </>
  ),
  'IconGlobe',
);

export const IconExternalLink = glyph(
  () => (
    <>
      <path d="M11.6 3.6H16.4V8.4" />
      <path d="M9.4 10.6L16.2 3.8" />
      <path d="M14.8 11.4V14.8C14.8 15.68 14.08 16.4 13.2 16.4H5.2C4.32 16.4 3.6 15.68 3.6 14.8V6.8C3.6 5.92 4.32 5.2 5.2 5.2H8.6" />
    </>
  ),
  'IconExternalLink',
);

/** Half-lumen optical brightness dial (distinct from Sun/Moon theme icons). */
export const IconBrightness = glyph(
  () => (
    <>
      <circle cx="10" cy="10" r="6.6" />
      <path d="M10 3.4A6.6 6.6 0 0 0 10 16.6Z" fill="currentColor" fillOpacity={0.28} stroke="none" />
      <path d="M10 3.4V16.6" />
      <path d="M10 7.2H13.4M10 10H14.2M10 12.8H13.4" strokeWidth={1.35} />
    </>
  ),
  'IconBrightness',
);
