import { WEB_THEMES } from "@agent/shared/console/themes";
import { escapeHtml } from "../../shared/html.mjs";

export const themeOptions = WEB_THEMES.map(({ id, label }) =>
  `<option value="${escapeHtml(id)}">${escapeHtml(label)}</option>`
).join("");

export const themeStyles = WEB_THEMES.map(({ id, cssVars, keybar }) => {
  const dark = cssVars["--ui-color-scheme"] === "dark";
  return `:root[data-skin="${id}"]{
    color-scheme:${dark ? "dark" : "light"};
    --bg:${cssVars["--ui-root-bg"]};--ink:${cssVars["--ui-text"]};
    --paper:${dark ? keybar.keyBg : "#fff"};--edge:${cssVars["--ui-muted-border"]};
    --base:${cssVars["--ui-tab-accent"]};--on:${dark ? "#101824" : "#fff"};
    --danger:${dark ? "#ffaba3" : "#ad3126"};
  }`;
}).join("\n");
