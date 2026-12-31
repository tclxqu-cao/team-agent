import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(
  new URL("../../../shared/src/workspace-ui/styles/composer.css", import.meta.url),
  "utf8",
);
const pendingAttachments = readFileSync(new URL("../../../shared/src/workspace-ui/components/chat/ComposerAttachments.tsx", import.meta.url), "utf8");
const attachmentActions = readFileSync(new URL("../../../shared/src/workspace-ui/lib/composer/use-composer-attachments.ts", import.meta.url), "utf8");
const chatView = readFileSync(
  new URL("../../../shared/src/workspace-ui/components/chat/ChatView.tsx", import.meta.url),
  "utf8",
);
const toolCallCard = readFileSync(
  new URL("../../../shared/src/workspace-ui/components/messages/ToolCallCard.tsx", import.meta.url),
  "utf8",
);
const globalCss = readFileSync(
  new URL("../../../shared/src/workspace-ui/styles/global.css", import.meta.url),
  "utf8",
);
const webCss = readFileSync(new URL("./web.css", import.meta.url), "utf8");

const addMenuStart = css.indexOf(".web-native-add-menu {");
const addMenuCss = css.slice(
  addMenuStart,
  css.indexOf(".web-native-send-button {", addMenuStart),
);

describe("browser composer add menu theme", () => {
  it("uses semantic skin tokens instead of fixed light colors", () => {
    expect(addMenuCss).toContain("border: 1px solid var(--border-default)");
    expect(addMenuCss).toContain("background: var(--bg-elevated)");
    expect(addMenuCss).toContain("box-shadow: var(--shadow-md)");
    expect(addMenuCss).toContain("color: var(--text-primary)");
    expect(addMenuCss).toContain("background: var(--control-hover)");
    expect(addMenuCss).toContain("background: var(--control-active)");

    expect(addMenuCss).not.toContain("background: #fff");
    expect(addMenuCss).not.toContain("color: #111827");
    expect(addMenuCss).not.toContain("rgba(17,24,39");
  });
});

describe("shared composer panel layout", () => {
  it("keeps the entire input row visible when a loaded model title contains a provider separator", () => {
    const picker = readFileSync(new URL("../../../shared/src/workspace-ui/components/chat/ComposerModelPicker.tsx", import.meta.url), "utf8");
    expect(picker).toContain('title={selected?.label ?? "切换模型"}');
    expect(chatView).toContain("label: option.label");
    expect(webCss).not.toContain('div:has(button[title*=');
    expect(webCss).not.toMatch(/\.composer-input-row\s*\{[^}]*display:\s*none/);
  });

  it("keeps Electron and Web on one multiline input and action toolbar", () => {
    expect(chatView).toContain('className="composer-text-input web-native-composer-textarea"');
    expect(chatView).toContain('className="web-native-composer-toolbar"');
    expect(chatView).toContain('className="web-native-context-control"');
    expect(chatView).toContain("web-native-model-control");
    expect(chatView).not.toContain("粘贴截图");
    expect(chatView).toContain('window.addEventListener("paste", handlePaste)');
    expect(chatView).toContain('type="file"');
    expect(chatView).toContain("fileInputRef.current?.click()");
    expect(chatView).not.toContain("isBrowserRuntime");
    expect(chatView).toContain('codexReleaseState === "released" ? "已停止在 AgentRoam 中使用；Codex Desktop 最长约 30 分钟后可用" : isCompatibilityReadOnly ? (compatibilityStatus === "incompatible" ? "Codex 版本不兼容" : "正在验证会话兼容性")');

    expect(css).toContain(".web-native-composer-textarea {");
    expect(css).toContain("min-height: 76px");
    expect(css).toContain(".web-native-composer-toolbar {");
    expect(css).toContain(".web-native-model-control {");
  });

  it("preserves queue-send and stop actions while the agent is running", () => {
    expect(chatView).toContain('shouldQueueMessage ? "排队发送" : "发送"');
    expect(chatView).toContain('className="web-native-stop-button" aria-label="停止生成"');
  });

  it("keeps Codex writable when external occupancy is only advisory", () => {
    expect(chatView).toContain('sessionSummary?.occupancy === "owned-externally"');
    expect(chatView).toContain('&& sessionSummary.agentType !== "codex"');
    expect(chatView).toContain("const canCompose = composerRoute.ready");
    expect(chatView).toContain('&& codexReleaseState !== "released"');
  });

  it("routes picker images into the sent payload before enabling send", () => {
    expect(attachmentActions).toContain("blobToDataUrl(await normalizeComposerImage(file))");
    expect(attachmentActions).toContain("setPendingImages((previous) => [...previous, ...prepared.images])");
    expect(chatView).toContain("pendingImageReads > 0 || (!input.trim() && !pendingImages.length)");
    expect(chatView).toContain("images: imagesToSend");
  });

  it("opens pending image thumbnails in the shared image preview", () => {
    expect(pendingAttachments).toContain('className="chat-message-image-button pending-image-preview-button"');
    expect(pendingAttachments).toContain('aria-label={`预览待发送图片 ${i + 1}`}');
    expect(pendingAttachments).toContain('setPreviewedMessageImage({ src, alt: `待发送图片 ${i + 1}` })');
    expect(pendingAttachments).toContain('aria-label={`删除待发送图片 ${i + 1}`}');
    expect(chatView).toContain("<MessageImageLightbox");
  });

  it("uses one geometry token for every control in the shared toolbar", () => {
    expect(css).toContain("--web-composer-control-size: 38px");
    expect(css).toContain("width: var(--web-composer-control-size)");
    expect(css).toContain("height: var(--web-composer-control-size)");
    expect(css).toContain("--web-composer-icon-size: 20px");
    expect(css).toContain(".web-native-send-button::before {");
    expect(css).toContain("inset: 2px");
  });

  it("shows only the native agent icon and model name in the Web model picker", () => {
    expect(chatView).toContain("<AgentBrandIcon agentType={composerAgentType} size={14} />");
    expect(chatView).toContain('className="web-native-model-agent-name"');
    expect(webCss).toMatch(
      /body\[data-web-shell="1"\] \.web-native-model-agent-name \{\s*display: none;\s*\}/,
    );
  });
});

describe("Codex-style Web message history", () => {
  it("uses the shared history modifier and semantic tool-call hooks", () => {
    expect(chatView).toContain('className="chat-view chat-view--unified-history"');
    expect(toolCallCard).toContain('className="tool-call-shell"');
    expect(toolCallCard).toContain('className="tool-call-shell__header"');
    expect(toolCallCard).toContain('className="tool-call-shell__body-content"');
  });

  it("loads the shared document history while keeping Web shell rules scoped", () => {
    expect(globalCss).toContain(".chat-view--unified-history .chat-message-avatar");
    expect(globalCss).toContain(".chat-view--unified-history .tool-call-shell__header");
    expect(globalCss).toContain("max-width: var(--chat-content-max-width)");
    expect(webCss).toContain('body[data-web-shell="1"] .chat-messages');
    expect(webCss).not.toContain('body[data-web-shell="1"] .chat-message-avatar');
  });

  it("uses the shared workspace tone instead of a contrasting page background", () => {
    expect(globalCss).toContain("--bg-workspace: color-mix(in srgb, var(--bg-surface) 64%, var(--bg-deepest))");
    expect(webCss).toContain("background: var(--bg-workspace)");
  });

  it("spans the header across the chat column while content stays proportional", () => {
    expect(webCss).toMatch(
      /body\[data-web-shell="1"\] \.chat-view \{[\s\S]*max-width: none !important;/,
    );
    expect(webCss).toContain("--chat-content-max-width: 92%");
    expect(webCss).toContain('body[data-web-shell="1"] .chat-messages,');
    expect(webCss).toContain('body[data-web-shell="1"] .chat-input-area {');
    expect(webCss).toContain("margin-right: auto");
    expect(webCss).toContain("--chat-content-max-width: 100%");
  });

  it("keeps the query rail on the right and clear of the bottom controls", () => {
    const rail = webCss.match(/body\[data-web-shell="1"\] \.query-navigation-rail \{([^}]*)\}/)?.[1];
    expect(rail).toContain("right: max(1px, env(safe-area-inset-right))");
    expect(rail).toContain("bottom: min(60px, 36%)");
    expect(rail).toContain("height: min(64%, var(--query-navigation-rail-web-height, 288px))");
    expect(rail).toContain("transform: none");
    expect(globalCss).toMatch(
      /\.query-navigation-rail \{[^}]*top: calc\(50% - 16px\);\s*right: 2px;[^}]*transform: translateY\(-50%\);/,
    );
    expect(globalCss).toMatch(/\.query-navigation-rail__preview \{[^}]*right: 24px;/);
    expect(globalCss).toMatch(/@media \(pointer: coarse\) \{\s*\.query-navigation-rail \{\s*right: 0;/);
    expect(globalCss).toMatch(/\.query-navigation-rail__preview \{\s*right: 32px;/);
  });
});
