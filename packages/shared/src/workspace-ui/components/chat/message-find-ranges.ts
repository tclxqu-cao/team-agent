// Map matches back to the rendered text, including phrases split by inline Markdown.
// Never replace React-owned nodes or change the user's selection.
export function messageFindRanges(history: HTMLElement, query: string): Range[] {
  const ranges: Range[] = [];
  if (!query) return ranges;
  const literal = new RegExp(query.replace(/[.*+?^$()|[\]\\]/g, "\\$&"), "giu");
  for (const body of history.querySelectorAll("[data-quote-text]")) {
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    const parts: { node: Text; offset: number }[] = [];
    let source = "";
    let block: Element | null = null;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!parent || parent.closest('button, textarea, select, script, style, [hidden], [aria-hidden="true"]')) continue;
      const container = parent.closest("p, li, pre, td, th, h1, h2, h3, h4, h5, h6");
      if (parts.length && container !== block) source += "\n";
      block = container;
      parts.push({ node: node as Text, offset: source.length });
      source += node.nodeValue;
    }
    let index = 0;
    for (const match of source.matchAll(literal)) {
      const start = match.index;
      const end = start + match[0].length;
      while (parts[index + 1]?.offset <= start) index++;
      const first = parts[index];
      while (parts[index + 1]?.offset < end) index++;
      const last = parts[index];
      const range = document.createRange();
      range.setStart(first.node, start - first.offset);
      range.setEnd(last.node, end - last.offset);
      ranges.push(range);
    }
  }
  return ranges;
}
