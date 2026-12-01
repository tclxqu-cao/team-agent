export const MARKDOWN_PREVIEW_THEME_PARAMS = {
  background: "md-bg",
  text: "md-text",
  accent: "md-accent",
  scheme: "md-scheme",
} as const;

// Accept colors serialized by getComputedStyle, with no CSS delimiters or URLs.
const CSS_COLOR = /^(?:#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})|rgba?\([\d.% ,/+\-]+\)|color\((?:srgb|srgb-linear|display-p3) [\d.% /+\-]+\))$/i;

function isCssColor(value: string | null | undefined): value is string {
  return typeof value === "string" && value.length <= 100 && CSS_COLOR.test(value);
}

export function markdownPreviewThemeCss(params?: URLSearchParams): string {
  const background = params?.get(MARKDOWN_PREVIEW_THEME_PARAMS.background);
  const text = params?.get(MARKDOWN_PREVIEW_THEME_PARAMS.text);
  const accent = params?.get(MARKDOWN_PREVIEW_THEME_PARAMS.accent);
  const scheme = params?.get(MARKDOWN_PREVIEW_THEME_PARAMS.scheme);
  if (!isCssColor(background) || !isCssColor(text)) return "";

  return `:root {
    --md-preview-bg: ${background};
    --md-preview-text: ${text};
    ${isCssColor(accent) ? `--md-preview-accent: ${accent};` : ""}
    --md-preview-scheme: ${scheme === "light" || scheme === "dark" ? scheme : "light dark"};
  }`;
}
