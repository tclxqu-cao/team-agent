import { randomBytes } from "node:crypto";

export const MARKDOWN_MERMAID_RUNTIME_QUERY = "markdown-mermaid";

export const markdownMermaidCss = `
    .md-mermaid { display: grid; grid-template-columns: minmax(0, 1fr) auto; column-gap: .5em; align-items: start; margin: 0 0 1em; }
    .md-mermaid > :is(details[open], .md-mermaid-diagram, .md-mermaid-error) { grid-column: 1 / -1; }
    .md-mermaid summary { display: none; }
    .md-mermaid-rendered summary { display: list-item; width: fit-content; margin: 0 0 .4em auto; padding: .15em .5em; cursor: pointer; color: var(--md-preview-accent, LinkText); font-size: .875em; }
    .md-mermaid details[open] summary span:first-child,
    .md-mermaid details:not([open]) summary span:last-child,
    .md-mermaid details[open] ~ :is(.md-mermaid-diagram, .md-mermaid-fullscreen-open) { display: none; }
    .md-mermaid-fullscreen-open, .md-mermaid-fullscreen-close { border: 1px solid color-mix(in srgb, currentColor 18%, transparent); border-radius: 5px; background: transparent; color: inherit; padding: .15em .6em; font: inherit; font-size: .875em; cursor: pointer; }
    .md-mermaid-fullscreen-open { grid-column: 2; }
    .md-mermaid-diagram { overflow: auto; padding: 12px; border: 1px solid color-mix(in srgb, currentColor 12%, transparent); border-radius: 6px; }
    .md-mermaid-diagram img { max-width: none; margin: 0 auto; }
    .md-mermaid-error { font-size: .875em; }
    .md-mermaid-fullscreen { inset: 0; width: 100%; height: 100%; max-width: none; max-height: none; margin: 0; padding: 0; border: 0; }
    .md-mermaid-fullscreen-panel { display: grid; grid-template-rows: auto minmax(0, 1fr); width: 100%; height: 100%; background: var(--md-preview-bg, Canvas); color: var(--md-preview-text, CanvasText); }
    .md-mermaid-fullscreen-toolbar { display: flex; align-items: center; justify-content: space-between; padding: 12px 16px; border-bottom: 1px solid color-mix(in srgb, currentColor 12%, transparent); font-size: .9em; }
    .md-mermaid-fullscreen-image { min-width: 0; min-height: 0; padding: 16px; }
    .md-mermaid-fullscreen-image img { width: 100%; height: 100%; margin: 0; object-fit: contain; }
`;

const renderScript = String.raw`
  document.addEventListener("DOMContentLoaded", async () => {
    const viewer = document.querySelector(".md-mermaid-fullscreen");
    const fullscreenPanel = viewer.querySelector(".md-mermaid-fullscreen-panel");
    const fullscreenImage = viewer.querySelector(".md-mermaid-fullscreen-image");
    let opener = null;
    let nativeFullscreen = false;

    const closeFullscreen = () => {
      if (document.fullscreenElement === fullscreenPanel) {
        void document.exitFullscreen().catch(() => viewer.close());
      } else {
        viewer.close();
      }
    };
    viewer.querySelector(".md-mermaid-fullscreen-close").addEventListener("click", closeFullscreen);
    viewer.addEventListener("cancel", (event) => {
      event.preventDefault();
      closeFullscreen();
    });
    viewer.addEventListener("close", () => {
      nativeFullscreen = false;
      fullscreenImage.replaceChildren();
      opener?.focus({ preventScroll: true });
      opener = null;
    });
    document.addEventListener("fullscreenchange", () => {
      if (document.fullscreenElement === fullscreenPanel) {
        nativeFullscreen = true;
        if (!viewer.open) void document.exitFullscreen().catch(() => {});
      } else if (nativeFullscreen) {
        nativeFullscreen = false;
        if (viewer.open) viewer.close();
      }
    });

    const scheme = getComputedStyle(document.documentElement).getPropertyValue("--md-preview-scheme").trim();
    const dark = scheme === "dark" || (scheme !== "light" && matchMedia("(prefers-color-scheme: dark)").matches);
    const mermaid = globalThis.mermaid;
    mermaid?.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      theme: dark ? "dark" : "neutral",
      htmlLabels: false,
      suppressErrorRendering: true,
      maxTextSize: 50_000,
      maxEdges: 500,
      secure: ["secure", "startOnLoad", "securityLevel", "htmlLabels", "suppressErrorRendering", "maxTextSize", "maxEdges", "themeCSS", "dompurifyConfig"],
    });

    const blocks = document.querySelectorAll(".md-mermaid");
    for (const [index, block] of blocks.entries()) {
      const source = block.querySelector("details");
      const diagram = block.querySelector(".md-mermaid-diagram");
      const code = source.querySelector("code").textContent;
      const container = document.createElement("div");
      container.style.cssText = "position:fixed;left:-100000px;top:0;visibility:hidden;pointer-events:none";
      try {
        if (!mermaid || !code.trim() || code.length > 50_000) throw new Error("Mermaid unavailable");
        document.body.append(container);
        const { svg } = await mermaid.render("md-mermaid-" + index, code, container);
        const svgDocument = new DOMParser().parseFromString(svg, "image/svg+xml");
        const size = svgDocument.documentElement.viewBox.baseVal;
        const image = new Image();
        image.alt = "Mermaid 图表";
        image.width = Math.ceil(size.width);
        image.height = Math.ceil(size.height);
        image.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
        await image.decode();
        diagram.append(image);
        const openFullscreen = block.querySelector(".md-mermaid-fullscreen-open");
        openFullscreen.addEventListener("click", () => {
          opener = openFullscreen;
          fullscreenImage.replaceChildren(image.cloneNode());
          viewer.showModal();
          if (document.fullscreenEnabled && fullscreenPanel.requestFullscreen) void fullscreenPanel.requestFullscreen().catch(() => {});
        });
        openFullscreen.hidden = false;
        diagram.hidden = false;
        source.open = false;
        block.classList.add("md-mermaid-rendered");
      } catch {
        block.querySelector(".md-mermaid-error").hidden = false;
      } finally {
        container.remove();
      }
    }
  });
`;

export function createMarkdownMermaidPreview() {
  let nonce: string | undefined;

  return {
    renderCode({ lang, text }: { lang?: string; text: string }, escapeHtml: (value: string) => string) {
      if (lang?.trim().split(/\s+/, 1)[0]?.toLowerCase() !== "mermaid") return false as const;
      nonce ??= randomBytes(18).toString("base64");
      return `<div class="md-mermaid">
  <details open><summary><span>源码</span><span>图表</span></summary><pre><code class="language-mermaid">${escapeHtml(text)}</code></pre></details>
  <button type="button" class="md-mermaid-fullscreen-open" aria-label="全屏查看 Mermaid 图表" aria-haspopup="dialog" hidden>全屏</button>
  <div class="md-mermaid-diagram" role="region" aria-label="Mermaid 图表，可横向滚动" tabindex="0" hidden></div>
  <p class="md-mermaid-error" role="status" hidden>图表无法渲染，已显示源码。</p>
</div>\n`;
    },
    scripts() {
      return nonce ? `
<dialog class="md-mermaid-fullscreen" aria-label="Mermaid 图表全屏">
  <div class="md-mermaid-fullscreen-panel">
    <div class="md-mermaid-fullscreen-toolbar"><span>Mermaid 图表</span><button type="button" class="md-mermaid-fullscreen-close" autofocus>退出全屏</button></div>
    <div class="md-mermaid-fullscreen-image"></div>
  </div>
</dialog>
<script nonce="${nonce}" src="?${MARKDOWN_MERMAID_RUNTIME_QUERY}=1" defer></script>
<script nonce="${nonce}">${renderScript}</script>` : "";
    },
    scriptPolicy() {
      return nonce ? `; script-src 'nonce-${nonce}'` : "";
    },
  };
}
