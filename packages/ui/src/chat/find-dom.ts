import { findInSegments } from "@fabdesk/client-core";

/**
 * DOM half of find-in-chat. The message list renders every message (it is not virtualized),
 * so the search walks its text nodes and marks matches with the CSS Custom Highlight API:
 * no wrapper elements, nothing React has to reconcile around.
 */

export const FIND_HIGHLIGHT = "fd-find";
export const FIND_CURRENT_HIGHLIGHT = "fd-find-current";

/** Enough for any real conversation; keeps a one-letter query cheap in a very long one. */
const MAX_MATCHES = 5000;

/** Text inside these never belongs to the conversation's readable text. */
const SKIP = ".sr-only,[hidden],[aria-hidden='true'],.fd-message-actions,script,style,textarea,input,select";

/** A match may run across these (bold, links, inline code), but never across a block. */
const INLINE = new Set(["A", "ABBR", "B", "BDI", "BDO", "CITE", "CODE", "DEL", "DFN", "EM", "I", "INS", "KBD", "MARK", "Q", "S", "SAMP", "SMALL", "SPAN", "STRONG", "SUB", "SUP", "TIME", "U", "VAR"]);

function blockOf(node: Text, root: HTMLElement): Element {
  let element: Element = node.parentElement ?? root;
  while (element !== root && INLINE.has(element.tagName)) element = element.parentElement ?? root;
  return element;
}

/** Every match of `query` in the text rendered under `root`, in document order. */
export function findRanges(root: HTMLElement, query: string): Range[] {
  if (!query) return [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => (node.parentElement?.closest(SKIP) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  const ranges: Range[] = [];
  let block: Element | null = null;
  let nodes: Text[] = [];
  const flush = () => {
    if (nodes.length > 0 && ranges.length < MAX_MATCHES) {
      for (const match of findInSegments(nodes.map((node) => node.data), query, MAX_MATCHES - ranges.length)) {
        const range = document.createRange();
        range.setStart(nodes[match.start.segment]!, match.start.offset);
        range.setEnd(nodes[match.end.segment]!, match.end.offset);
        ranges.push(range);
      }
    }
    nodes = [];
  };
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const owner = blockOf(node as Text, root);
    if (owner !== block) {
      flush();
      block = owner;
    }
    nodes.push(node as Text);
  }
  flush();
  return ranges;
}

function highlights(): HighlightRegistry | null {
  return typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined" ? CSS.highlights : null;
}

/** Highlight all matches, the current one in its own (stronger) highlight. */
export function paintFind(ranges: readonly Range[], current: number): void {
  const registry = highlights();
  if (!registry) return;
  const rest = ranges.filter((_, index) => index !== current);
  if (rest.length > 0) registry.set(FIND_HIGHLIGHT, new Highlight(...rest));
  else registry.delete(FIND_HIGHLIGHT);
  const active = ranges[current];
  if (active) registry.set(FIND_CURRENT_HIGHLIGHT, new Highlight(active));
  else registry.delete(FIND_CURRENT_HIGHLIGHT);
}

export function clearFind(): void {
  const registry = highlights();
  registry?.delete(FIND_HIGHLIGHT);
  registry?.delete(FIND_CURRENT_HIGHLIGHT);
}

/** The first match at or below the top of what is on screen, so typing does not jump back to the start. */
export function firstVisibleIndex(scroller: HTMLElement, ranges: readonly Range[]): number {
  if (ranges.length === 0) return -1;
  const top = scroller.getBoundingClientRect().top;
  for (let index = 0; index < ranges.length; index++) {
    const rect = ranges[index]!.getBoundingClientRect();
    // A match inside a collapsed section has no box.
    if ((rect.width > 0 || rect.height > 0) && rect.bottom >= top) return index;
  }
  return 0;
}

/** Open any collapsed section around the match and scroll it into view. */
export function revealRange(scroller: HTMLElement, range: Range): void {
  const start = range.startContainer.parentElement;
  for (let element = start; element && element !== scroller; element = element.parentElement) {
    if (element instanceof HTMLDetailsElement && !element.open) element.open = true;
  }
  // Inner scrollers first (a wide code block, a tall tool result), then the message list.
  for (let element = start; element; element = element.parentElement) {
    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return;
    const view = element.getBoundingClientRect();
    if (element.scrollHeight > element.clientHeight + 1) {
      const margin = Math.min(72, view.height / 4);
      if (rect.top < view.top + margin || rect.bottom > view.bottom - margin) element.scrollTop += rect.top - view.top - view.height / 3;
    }
    if (element.scrollWidth > element.clientWidth + 1 && (rect.left < view.left || rect.right > view.right)) {
      element.scrollLeft += rect.left - view.left - 24;
    }
    if (element === scroller) return;
  }
}
