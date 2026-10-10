/**
 * Character offsets inside rendered translation text.
 *
 * Each translated block renders its text under one element marked
 * `data-text-root`, containing nothing but the segment text (inline nodes
 * render their display text), so DOM text offsets equal offsets into
 * `segmentsText(segments)`.
 */

export const TEXT_ROOT_SELECTOR = '[data-text-root]';

function textNodes(root: Node): Text[] {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text);
  return nodes;
}

/** Offset of DOM position (node, offset) within `root`'s text. */
export function textOffset(root: Element, node: Node, offset: number): number {
  if (node.nodeType !== Node.TEXT_NODE) {
    // Element position: count the text of the children before `offset`.
    const range = document.createRange();
    range.setStart(root, 0);
    range.setEnd(node, offset);
    return range.toString().length;
  }
  let total = 0;
  for (const text of textNodes(root)) {
    if (text === node) return total + offset;
    total += text.data.length;
  }
  return total;
}

/** DOM Range covering text offsets [start, end) of `root`, or null when out of bounds. */
export function rangeForOffsets(root: Element, start: number, end: number): Range | null {
  const nodes = textNodes(root);
  const range = document.createRange();
  let pos = 0;
  let startSet = false;
  for (const node of nodes) {
    const len = node.data.length;
    if (!startSet && start <= pos + len) {
      range.setStart(node, Math.max(0, start - pos));
      startSet = true;
    }
    if (startSet && end <= pos + len) {
      range.setEnd(node, Math.max(0, end - pos));
      return range;
    }
    pos += len;
  }
  if (!startSet) return null;
  const last = nodes[nodes.length - 1];
  if (last) range.setEnd(last, last.data.length);
  return range;
}

/** Text offset under a viewport point, if it falls in a text root. */
export function offsetAtPoint(x: number, y: number): { root: Element; offset: number } | null {
  const doc = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  };
  let node: Node | null = null;
  let offset = 0;
  const pos = doc.caretPositionFromPoint?.(x, y);
  if (pos) {
    node = pos.offsetNode;
    offset = pos.offset;
  } else {
    const range = document.caretRangeFromPoint?.(x, y);
    if (range) {
      node = range.startContainer;
      offset = range.startOffset;
    }
  }
  if (!node) return null;
  const element = node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as Element);
  const root = element?.closest(TEXT_ROOT_SELECTOR);
  return root ? { root, offset: textOffset(root, node, offset) } : null;
}
