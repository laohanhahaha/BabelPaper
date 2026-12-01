/**
 * Measures translated text with the same CSS the target pane uses.
 * One hidden element is reused; results are cached because layout runs on
 * every streamed segment.
 */

export interface TextStyle {
  fontSize: number;
  lineHeight: number;
  width: number;
  bold?: boolean;
  serif?: boolean;
}

let probe: HTMLDivElement | null = null;
const cache = new Map<string, number>();
let fontEpoch = 0;
let warmedEpoch = -1;

/** Prepare both target font families before the first model job. The original
 * page remains readable while the browser initializes its CJK font fallback. */
export function warmTargetFonts(): void {
  if (warmedEpoch === fontEpoch) return;
  measureTextHeight('中文论文', { width: 100, fontSize: 12, lineHeight: 1.3, serif: true });
  measureTextHeight('中文论文', { width: 100, fontSize: 16, lineHeight: 1.3, serif: false, bold: true });
  warmedEpoch = fontEpoch;
}

/** Bumped when web fonts finish loading; layouts keyed on it recompute. */
export function getFontEpoch(): number {
  return fontEpoch;
}

if (typeof document !== 'undefined' && document.fonts) {
  document.fonts.addEventListener('loadingdone', () => {
    fontEpoch += 1;
    cache.clear();
  });
}

function getProbe(): HTMLDivElement {
  if (probe) return probe;
  probe = document.createElement('div');
  probe.className = 'text-measure-probe tgt-text';
  probe.setAttribute('aria-hidden', 'true');
  Object.assign(probe.style, {
    position: 'absolute',
    left: '-10000px',
    top: '0',
    visibility: 'hidden',
    pointerEvents: 'none',
    contain: 'layout style',
  } satisfies Partial<CSSStyleDeclaration>);
  document.body.appendChild(probe);
  return probe;
}

/** Height in CSS px (= points at zoom 1) of `text` laid out with `style`. */
function measurementKey(text: string, style: TextStyle): string {
  return `${style.width.toFixed(1)}|${style.fontSize.toFixed(2)}|${style.lineHeight.toFixed(2)}|${style.bold ? 1 : 0}|${style.serif === false ? 0 : 1}|${text}`;
}

export function measureTextHeight(text: string, style: TextStyle): number {
  const key = measurementKey(text, style);
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  const el = getProbe();
  el.style.width = `${style.width}px`;
  el.style.fontSize = `${style.fontSize}px`;
  el.style.lineHeight = String(style.lineHeight);
  el.style.fontWeight = style.bold ? '600' : '400';
  el.classList.toggle('sans', style.serif === false);
  el.textContent = text;
  const height = el.getBoundingClientRect().height;
  if (cache.size > 20000) cache.clear();
  cache.set(key, height);
  return height;
}
