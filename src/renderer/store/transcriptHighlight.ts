/**
 * XSS-safe DOM text highlighter using TreeWalker + DocumentFragment + <mark> elements.
 * Pure DOM node manipulation only (respects Syn v2 renderer security redlines).
 */

const HIGHLIGHT_ATTR = "data-search-highlight";

export function clearSearchHighlights(root: ParentNode | null | undefined): void {
  if (!root) return;
  const marks = root.querySelectorAll(`mark[${HIGHLIGHT_ATTR}="true"]`);
  const parents = new Set<Node>();
  for (const mark of marks) {
    const parent = mark.parentNode;
    if (!parent) continue;
    parent.replaceChild(document.createTextNode(mark.textContent ?? ""), mark);
    parents.add(parent);
  }
  for (const parent of parents) {
    if (typeof (parent as Element).normalize === "function") {
      (parent as Element).normalize();
    }
  }
}

export function highlightQueryInElement(container: HTMLElement, query: string): number {
  clearSearchHighlights(container);
  const terms = query
    .trim()
    .split(/\s+/u)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  if (!terms.length) return 0;

  const escaped = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = `(${escaped.join("|")})`;
  const testMatcher = new RegExp(pattern, "iu");
  const matcher = new RegExp(pattern, "giu");

  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest("script, style, button, mark")) {
        return NodeFilter.FILTER_REJECT;
      }
      return node.nodeValue && testMatcher.test(node.nodeValue)
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_SKIP;
    },
  });

  const textNodes: Text[] = [];
  let current = walker.nextNode();
  while (current) {
    textNodes.push(current as Text);
    current = walker.nextNode();
  }

  let hits = 0;
  for (const textNode of textNodes) {
    const value = textNode.nodeValue ?? "";
    matcher.lastIndex = 0;
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    const frag = document.createDocumentFragment();
    let changed = false;

    while ((match = matcher.exec(value)) !== null) {
      if (match[0].length === 0) {
        matcher.lastIndex += 1;
        continue;
      }
      if (match.index > lastIndex) {
        frag.appendChild(document.createTextNode(value.slice(lastIndex, match.index)));
      }
      const mark = document.createElement("mark");
      mark.setAttribute(HIGHLIGHT_ATTR, "true");
      mark.className = "rounded bg-warn/30 px-0.5 text-foreground";
      mark.textContent = match[0];
      frag.appendChild(mark);
      lastIndex = match.index + match[0].length;
      changed = true;
      hits += 1;
    }

    if (changed) {
      if (lastIndex < value.length) {
        frag.appendChild(document.createTextNode(value.slice(lastIndex)));
      }
      textNode.parentNode?.replaceChild(frag, textNode);
    }
  }

  return hits;
}
