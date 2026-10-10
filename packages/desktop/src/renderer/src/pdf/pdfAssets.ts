/**
 * Locations of pdf.js runtime assets copied into `public/pdfjs` by
 * `scripts/copy-pdfjs-assets.mjs`. Resolved against the page URL so they
 * work both from the dev server and from `file://` in packaged builds.
 */

import type { DocumentInitParameters } from 'pdfjs-dist/types/src/display/api';

export function pdfAssetOptions(): Partial<DocumentInitParameters> {
  if (typeof document === 'undefined') return { verbosity: 0 };
  const base = new URL('pdfjs/', document.baseURI).href;
  return {
    cMapUrl: `${base}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${base}standard_fonts/`,
    wasmUrl: `${base}wasm/`,
    iccUrl: `${base}iccs/`,
    verbosity: 0,
  };
}
