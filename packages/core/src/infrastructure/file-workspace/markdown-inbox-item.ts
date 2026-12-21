export interface InboxItemMarker {
  raw: string;
  title: string;
  summary: string;
}

export interface InboxItemMarkdownToken extends InboxItemMarker {
  type: "inbox-item";
}

const markerPattern = /^::inbox-item\{([^}\r\n]*)\}[ \t]*(?:\r?\n|$)/;
const attributePattern = /([A-Za-z][\w-]*)\s*=\s*"((?:\\.|[^"\\])*)"/g;

function unescapeAttribute(value: string): string {
  return value.replace(/\\(["\\])/g, "$1");
}

export function parseInboxItemMarker(source: string): InboxItemMarker | null {
  const match = markerPattern.exec(source);
  if (!match) return null;

  const attributes: Record<string, string> = {};
  for (const attribute of match[1].matchAll(attributePattern)) {
    attributes[attribute[1]] = unescapeAttribute(attribute[2]);
  }
  if (!Object.hasOwn(attributes, "title") && !Object.hasOwn(attributes, "summary")) return null;
  return {
    raw: match[0],
    title: attributes.title ?? "",
    summary: attributes.summary ?? "",
  };
}

export function createMarkdownInboxItemExtension(
  render: (token: InboxItemMarkdownToken) => string,
) {
  return {
    name: "inbox-item",
    level: "block" as const,
    start(source: string) {
      const index = source.indexOf("::inbox-item");
      return index < 0 ? undefined : index;
    },
    tokenizer(source: string): InboxItemMarkdownToken | undefined {
      const marker = parseInboxItemMarker(source);
      return marker ? { ...marker, type: "inbox-item" } : undefined;
    },
    renderer: (token: unknown) => render(token as InboxItemMarkdownToken),
  };
}

export const markdownInboxItemCss = `
    .markdown-inbox-item {
      margin: 1em 0;
      padding: 12px 14px;
      border: 1px solid color-mix(in srgb, currentColor 14%, transparent);
      border-radius: 10px;
      background: color-mix(in srgb, currentColor 5%, var(--md-preview-bg, Canvas));
    }
    .markdown-inbox-item-title {
      display: block;
      color: var(--md-preview-text, CanvasText);
      font-weight: 650;
      line-height: 1.4;
    }
    .markdown-inbox-item-summary {
      display: block;
      margin-top: 4px;
      color: color-mix(in srgb, var(--md-preview-text, CanvasText) 72%, transparent);
    }
`;
