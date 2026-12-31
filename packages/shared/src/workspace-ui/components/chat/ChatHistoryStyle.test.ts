import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LATEST_SESSION_HISTORY_PAGE_SIZE } from "../../lib/session-history/session-history";
import { renderAssistantText } from "./ChatView";
import MessageLink from "../messages/MessageLink";

const attachments = readFileSync(new URL("../messages/MessageAttachments.tsx", import.meta.url), "utf8");
const assistantText = readFileSync(new URL("../messages/AssistantText.tsx", import.meta.url), "utf8");
const historySync = readFileSync(new URL("../../lib/session-history/use-session-history-sync.ts", import.meta.url), "utf8");
const historyWindow = readFileSync(new URL("../../lib/session-history/use-history-window.ts", import.meta.url), "utf8");
const chatView = readFileSync(new URL("./ChatView.tsx", import.meta.url), "utf8");
const executionTrace = readFileSync(new URL("../session-execution/ExecutionTrace.tsx", import.meta.url), "utf8");
const app = readFileSync(new URL("../../App.tsx", import.meta.url), "utf8");
const toolCallCard = readFileSync(new URL("../messages/ToolCallCard.tsx", import.meta.url), "utf8");
const artifactLink = readFileSync(new URL("../messages/MessageArtifactLink.tsx", import.meta.url), "utf8");
const globalCss = readFileSync(new URL("../../styles/global.css", import.meta.url), "utf8");
const webCss = readFileSync(new URL("../../../../../webapp/src/presentation/web.css", import.meta.url), "utf8");
const pendingIndicator = chatView.slice(
  chatView.indexOf("<SessionRunActivity"),
  chatView.indexOf("{displayedError && ("),
);
const selectedSessionLoad = historySync.slice(
  historySync.indexOf("const loadGeneration = ++sessionLoadGenerationRef.current;"),
  historySync.indexOf("const scheduleCodexTraceRefresh = useCallback"),
);
const selectedSessionLoadDependencies = selectedSessionLoad.slice(selectedSessionLoad.lastIndexOf("}, ["));
const abortHandler = chatView.slice(
  chatView.indexOf("const handleAbort = ("),
  chatView.indexOf("const queue = useSessionQueue("),
);
const startRun = chatView.slice(
  chatView.indexOf("async function startRun("),
  chatView.indexOf("const handleSend = ()"),
);
const ordinarySend = chatView.slice(
  chatView.indexOf("// ── Normal send flow"),
  chatView.indexOf("// ── Voice command from wake word"),
);
const queueStateProjection = chatView.slice(
  chatView.indexOf("const applySessionQueueState = useCallback"),
  chatView.indexOf("// Close the reasoning-effort menu"),
);
const runtimeErrorHandler = chatView.slice(
  chatView.indexOf('case "error":'),
  chatView.indexOf('case "turn_aborted":'),
);

describe("shared Codex-style message history", () => {
  it("opens attachments directly without a plus menu or dictation entry", () => {
    const toolbar = chatView.slice(chatView.indexOf('{/* Shared action toolbar */}'), chatView.indexOf('className={`web-native-runtime-status goal-mode-toggle'));
    expect(toolbar).toContain('aria-label="添加附件或图片"');
    expect(toolbar).toContain('<Paperclip size={20}');
    expect(toolbar).toContain('onClick={() => fileInputRef.current?.click()}');
    expect(toolbar).not.toContain("web-native-add-menu");
    expect(toolbar).not.toContain("<Mic");
    expect(chatView).not.toContain("startDictation");
  });
  it("applies one presentation path to every runtime", () => {
    expect(chatView).toMatch(/className=\{`chat-view chat-view--unified-history\$\{isolatedConversation/);
    expect(chatView).toContain("<SessionRunActivity");
    expect(chatView).not.toContain('className={webShell ? "chat-view');
    expect(chatView).not.toContain('className={isNativeRuntime ? "chat-view');
    const projection = chatView.slice(chatView.indexOf("const renderedMessages = useMemo"), chatView.indexOf("const codexTurnDurations"));
    expect(projection).toContain("groupSessionExecutionMessages(ungroupedMessages.map(separateMemoryReference), isRunning)");
    expect(projection).not.toMatch(/agentType|activeAgentType/);
    expect(executionTrace).not.toMatch(/AgentType|agentType|data-execution-agent/);
  });

  it("uses the shared fallback only before an active summary block is available", () => {
    expect(pendingIndicator).toContain('<SessionRunActivity running={executionActivity.kind === "pending"}');
    expect(pendingIndicator).not.toContain("chat-message-avatar");
    expect(chatView).not.toContain("hasStreamingReasoning");
    expect(chatView).not.toContain("hasVisibleRunningTool");
    expect(chatView).toContain("visibleMessages.length === 0 && !isRunning");
  });

  it("sets run activity before exposing the running state", () => {
    expect(chatView).toContain("const beginAgentRunActivity = useCallback((targetSessionId: string) => {");
    expect(startRun).toContain("beginAgentRunActivity(targetSessionId);");
    expect(startRun.indexOf("beginAgentRunActivity(targetSessionId);"))
      .toBeLessThan(startRun.indexOf("setRunningSession(targetSessionId);"));
  });

  it("restores thinking when the viewed session has an active queued message", () => {
    expect(queueStateProjection).toContain('state.active?.kind === "message"');
    expect(queueStateProjection).toContain("targetSessionId === viewedSessionId");
    expect(queueStateProjection).toContain("beginAgentRunActivity(targetSessionId);");
    expect(queueStateProjection.indexOf("beginAgentRunActivity(targetSessionId);"))
      .toBeLessThan(queueStateProjection.indexOf("reconcileDurableQueuedMessages(current, state)"));
  });

  it("paints an optimistic ordinary message before starting the run", () => {
    expect(chatView).toContain('import { waitForNextPaint } from "../../lib/live-view/browser-paint"');
    expect(ordinarySend).toContain("afterUserMessageShown: waitForNextPaint");
    expect(ordinarySend.indexOf("afterUserMessageShown: waitForNextPaint"))
      .toBeLessThan(ordinarySend.indexOf("await startRun("));
    expect(ordinarySend).not.toContain("setRunningSession(id);");
  });

  it("keeps tool execution status inside the tool row", () => {
    expect(toolCallCard).toContain("!isDone && <StatusIcon");
  });

  it("keeps native progress available without a standalone thinking timer", () => {
    expect(pendingIndicator).toContain("progress={globalRuntimeProgress}");
    expect(chatView).not.toContain("thinkingStartedAt");
    expect(globalCss).toContain(".chat-view--unified-history .runtime-progress-row:not(.runtime-progress-row--compact)");
    expect(globalCss).toMatch(/\.chat-view--unified-history \.runtime-progress-row:not\(\.runtime-progress-row--compact\)\s*\{[^}]*width: 100%;[^}]*max-width: none;/s);
    expect(globalCss).toContain("margin-left: auto");
    expect(globalCss).toContain("margin-right: auto");
  });

  it("clears only the completed context-compaction progress before model streaming", () => {
    expect(chatView).toContain("CONTEXT_COMPACTION_PROGRESS_ID");
    expect(chatView).toContain('if (eventSid && !eventSid.startsWith("runtime:"))');
    expect(chatView).toContain("progress.progressId !== CONTEXT_COMPACTION_PROGRESS_ID");
    expect(chatView).toContain("setRuntimeProgress(remaining, eventSid);");
  });

  it("keeps stable hooks for expandable tool details", () => {
    expect(toolCallCard).toContain('className="tool-call-shell"');
    expect(toolCallCard).toContain('className="tool-call-shell__header"');
    expect(toolCallCard).toContain('className="tool-call-shell__body-content"');
    expect(toolCallCard).toContain("{expanded && (");
    expect(toolCallCard).toContain("Collapsed bodies stay unmounted");
    expect(globalCss).toContain(".tool-call-shell__disclosure:focus-visible");
    expect(globalCss).not.toContain(".tool-call-shell__disclosure:hover");
  });

  it("folds tool details in shared traces and adjacent actions in fallback rendering", () => {
    expect(chatView).toMatch(/coalesceAdjacentToolCallMessages\(\s*presentQuestionAnswers\(\s*hideQueuedGoalMessages\(/);
    expect(chatView).toContain("latestExecutionSummary([chatMsg])");
    expect(chatView).not.toContain("renderToolCallsIndividually");
    expect(executionTrace).toContain("executionActivityRows(messages, orderedReasoning, notices)");
    expect(executionTrace).toContain("<ExecutionActivityBlock");
    expect(chatView).toContain("<ExecutionActivityBlock");
    expect(toolCallCard).toContain('className="tool-call-group__summary"');
    expect(toolCallCard).toContain("aria-expanded={expanded}");
    expect(toolCallCard).toContain('className="tool-call-group__items"');
    expect(toolCallCard).toContain("{expanded && (");
    expect(toolCallCard).toContain('<ChevronRight className="tool-call-group__chevron"');
    expect(toolCallCard).toContain("<ToolActionIcon name={first.name}");
    expect(globalCss).toContain('.tool-call-group__summary[aria-expanded="true"] .tool-call-group__chevron');
    expect(globalCss).toContain("transform: rotate(90deg)");
    expect(globalCss).toContain("padding-left: 0");
    expect(globalCss).toContain("border-left: 0");
  });

  it("renders long assistant messages in full without truncation disclosure", () => {
    expect(chatView).not.toContain("COLLAPSE_THRESHOLD");
    expect(chatView).not.toContain("expandedMessages");
    expect(chatView).not.toContain('className="chat-message-disclosure"');
    expect(chatView).not.toContain("chat-message-long-content");
  });

  it("marks blank prose lines while preserving paragraph text and explicit line breaks", () => {
    const text = "第一行\n第二行\n\n  \n- 项目一\n- 项目二";
    const html = renderToStaticMarkup(renderAssistantText(text));
    expect(html.match(/class="chat-text-blank-line"/g)).toHaveLength(2);
    expect(html).toContain("第一行\n第二行");
    expect(html).toContain("<ul><li>项目一</li><li>项目二</li></ul>");
  });

  it("leaves blank lines inside a code fence in the source", () => {
    const html = renderToStaticMarkup(renderAssistantText("```text\nfirst\n\n  last\n```"));
    expect(html).toContain("first\n\n  last</pre>");
    expect(html).not.toContain("chat-text-blank-line");
  });

  it("owns the shared document lane, bubbles, and compact tool rows", () => {
    expect(globalCss).toContain(".chat-view--unified-history .chat-message-group");
    expect(globalCss).toMatch(/\.chat-view--unified-history \.chat-message-group\s*\{[^}]*width: 100%;/s);
    expect(globalCss).toContain("--chat-lane-width: 92%");
    expect(globalCss).toMatch(/\.chat-messages\s*\{[^}]*width: var\(--chat-lane-width\);/s);
    expect(globalCss).toMatch(/\.chat-input-area\s*\{[^}]*width: var\(--chat-lane-width\);/s);
    expect(globalCss).toMatch(/@media \(max-width: 899px\)[\s\S]*?--chat-lane-width: 100%;/);
    expect(globalCss).toContain(".chat-view--unified-history .chat-message-avatar");
    expect(globalCss).toContain(".chat-view--unified-history .chat-message-content--assistant");
    expect(globalCss).toContain("max-width: min(78%, 680px) !important");
    expect(globalCss).toContain(".chat-view--unified-history .chat-message-bubble--assistant.message-card");
    expect(globalCss).toContain(".chat-view--unified-history .tool-call-shell__header");
    expect(globalCss).toContain("min-height: 32px");
    expect(globalCss).toContain("background: transparent !important");
  });

  it("keeps thinking status separate from hidden reasoning summaries", () => {
    const historyRowsCss = globalCss.slice(
      globalCss.indexOf(".chat-view--unified-history .agent-activity-indicator"),
      globalCss.indexOf(".query-navigation-rail"),
    );

    expect(chatView).not.toContain("isExecutionTraceMessage");
    expect(chatView).not.toContain("chat-message-group--trace");
    expect(chatView).not.toContain("<ReasoningSummary");
    expect(executionTrace).not.toContain("<ReasoningSummary");
    expect(chatView).toContain("visibleMessages.filter((message) => !message.isQueued && (");
    expect(chatView).toContain('closedQuestions.get(message.askUser.questionId) !== "resolved"');
    expect(globalCss).not.toContain(".chat-message-group--trace::before");
    expect(globalCss).not.toContain(".chat-message-group--trace::after");
    expect(globalCss).toContain(".chat-view--unified-history .agent-activity-indicator");
    expect(globalCss).toContain(".reasoning-summary__preview");
    expect(globalCss).toMatch(/\.reasoning-summary\s*\{[^}]*width: 100%;/s);
    expect(globalCss).not.toMatch(/\.reasoning-summary\s*\{[^}]*width: min\(720px, 100%\);/s);
    expect(globalCss).toContain(".tool-call-shell__preview");
    expect(globalCss.match(/place-items: center start/g)).toHaveLength(6);
    for (const row of ["agent-activity-indicator", "tool-call-group__summary", "execution-trace__status", "reasoning-summary__toggle"]) {
      expect(globalCss).toMatch(new RegExp(`\\.${row}\\s*\\{[^}]*padding: 5px 0;`));
    }
    expect(globalCss).toContain(".execution-trace__load");
    expect(globalCss).toContain(".execution-trace__summary");
    expect(globalCss).toContain("padding: 5px 0 !important");
    expect(globalCss).not.toContain(".execution-trace__body");
    expect(globalCss).toContain(".chat-view--unified-history .execution-trace__timeline");
    expect(globalCss).toMatch(/\.chat-view--unified-history \.execution-trace__commentary\s*\{[^}]*padding: 0;[^}]*color: var\(--chat-history-text\);[^}]*font-size: var\(--execution-trace-font-size\);[^}]*font-weight: 400;[^}]*line-height: var\(--execution-trace-line-height\);/s);
    expect(globalCss).toContain(".reasoning-summary__label");
    expect(globalCss).toContain(".chat-view--unified-history .tool-call-shell__label");
    expect(globalCss).not.toMatch(/\.reasoning-summary__label\s*\{[^}]*transform:/s);
    expect(globalCss).not.toMatch(/\.chat-view--unified-history \.tool-call-shell__label\s*\{[^}]*transform:/s);
    expect(historyRowsCss).not.toContain("transform: translateY(-1px)");
  });

  it("throttles visible Codex trace refreshes independently from core pagination", () => {
    expect(historySync).toContain("CODEX_TRACE_REFRESH_MIN_INTERVAL_MS = 5_000");
    expect(historySync).toContain("scheduleCodexTraceRefresh(targetSid)");
    expect(chatView).toContain("refreshSignal={chatMsg.executionTrace.turnId === latestCodexExecutionTurnId");
    expect(chatView).toContain('autoLoad={historyWindowMode === "latest" && !chatMsg.executionTrace.turnId.startsWith("engine-frozen:") && chatMsg.executionTrace.turnId === latestCodexExecutionTurnId}');
  });

  it("keeps the workspace close to the sidebar surface across skins", () => {
    expect(globalCss).toContain("--bg-workspace: color-mix(in srgb, var(--bg-surface) 64%, var(--bg-deepest))");
    expect(globalCss).toContain("--chat-assistant-fade-end: var(--chat-history-bg)");
    expect(app).toContain('background: "var(--bg-workspace)"');
    expect(chatView).toContain('background: "var(--bg-workspace)"');
  });

  it("slightly lifts pearl history while keeping other skins on their theme tokens", () => {
    expect(globalCss).toContain("--chat-history-bg: var(--bg-workspace)");
    expect(globalCss).toContain("--chat-history-text: var(--text-primary)");
    expect(globalCss).toMatch(/:root:not\(\[data-skin\]\),\s*\[data-skin="pearl"\]\s*\{[^}]*--chat-history-bg: #fdfdff;[^}]*--chat-history-text: #0b1220;/s);
    expect(globalCss).toContain("color: var(--chat-history-text)");
    expect(app).toContain('className="app-chat-surface"');
    expect(app).toContain('background: visibleCompanion ? undefined : "var(--chat-history-bg)"');
    expect(chatView).toContain('color: "var(--chat-history-text)"');
  });

  it("shows the history scrollbar only while messages are moving", () => {
    expect(chatView).toContain('ref={messagesScrollRef} className="chat-messages" onScroll={handleHistoryScroll}');
    expect(historyWindow).toContain('container.classList.add("is-scrolling")');
    expect(historyWindow).toContain('container.classList.remove("is-scrolling")');
    expect(historyWindow).toContain("}, 700)");
    expect(globalCss).toContain(".chat-messages::-webkit-scrollbar-thumb");
    expect(globalCss).toContain("scrollbar-color: transparent transparent");
    expect(globalCss).toContain(".chat-messages.is-scrolling::-webkit-scrollbar-thumb");
  });

  it("stops streaming auto-follow after manual upward scrolling and resumes from the arrow", () => {
    expect(historyWindow).toContain("autoFollowRef.current.onScroll(distanceFromBottom)");
    expect(historyWindow).toContain("autoFollowRef.current.requestReturn()");
    expect(historyWindow).toContain("autoFollowRef.current.shouldFollow(mode)");
    expect(historyWindow).toContain("autoFollowRef.current.reset()");
    expect(historyWindow).toContain('container?.scrollTo({ top: container.scrollHeight, behavior: "auto" })');
  });

  it("loads older history near the top without flashing a fast-request spinner", () => {
    const pageStatusCss = globalCss.match(/\.chat-history-page-status\s*\{([^}]*)\}/)?.[1] ?? "";

    expect(historyWindow).toContain("shouldLoadOlderHistoryFromScroll(previousTop, container.scrollTop)");
    expect(historyWindow).toContain('import { SinglePageHistoryPrefetch } from "./session-history-prefetch"');
    expect(historyWindow).toContain(".prefetch(targetSid, cursor");
    expect(historyWindow).toContain("historyPrefetchRef.current!.consume(");
    expect(historyWindow).toContain("prefetchOlderHistory(targetSid, nextCursor)");
    expect(historyWindow).toContain("const currentIds = new Set(currentMessages.map((message) => message.id))");
    expect(historyWindow).toContain("const addedCount = olderMessages.filter((message) => !currentIds.has(message.id)).length");
    expect(historyWindow).toContain("resolveOlderHistoryCursor(cursor, detail, addedCount)");
    expect(historyWindow).toContain("before: cursor");
    expect(historyWindow).toContain("scrollTop: container.scrollTop");
    expect(historyWindow).toContain("container.scrollHeight - anchor.scrollHeight");
    expect(historyWindow).toContain("const slowLoadingTimer = window.setTimeout");
    expect(historyWindow).toContain("}, 500)");
    expect(chatView).toContain('className="chat-history-page-status"');
    expect(pageStatusCss).toContain("display: flex;");
    expect(pageStatusCss).toContain("justify-content: center;");
    expect(pageStatusCss).toContain("flex-shrink: 0;");
    expect(pageStatusCss).not.toMatch(/position:\s*(absolute|fixed)/);
    expect(chatView).toContain("点击重试");
  });

  it("shows the initial history loader immediately while an uncached session opens", () => {
    expect(LATEST_SESSION_HISTORY_PAGE_SIZE).toBe(1);
    expect(selectedSessionLoad).toContain("limit: LATEST_SESSION_HISTORY_PAGE_SIZE");
    expect(selectedSessionLoad).toContain("setIsInitialHistoryLoading(true);\n      setShowInitialHistoryLoading(true);");
    expect(selectedSessionLoad).toContain("const cachedMessages = getMessagesForSession(targetSid);");
    expect(selectedSessionLoad).toContain("setMessages(cachedMessages, targetSid);");
    expect(selectedSessionLoad).not.toContain("slowLoadingTimer");
    expect(chatView).toContain("visibleMessages.length === 0 && isInitialHistoryLoading && showInitialHistoryLoading");
  });

  it("follows selected native history immediately and uses runtime-aware fallback polling", () => {
    expect(historySync).toContain("shouldFollowNativeHistory(sessionSummary, targetSid, runningSessionId)");
    expect(historySync).toContain("shouldRestoreLocalNativeRun(detail)");
    expect(historySync).not.toContain('sessionSummary?.occupancy === "owned-externally"\n      && sessionSummary.status === "running"');
    expect(historySync).toContain('conversationApi?.sessionHistoryObservationMode !== "polling"');
    expect(historySync).toContain('typeof conversationApi?.observeSession === "function"');
    expect(historySync).toContain("const shouldPollFallback = shouldPollNativeHistoryFallback(sessionSummary, observerAvailable)");
    expect(historySync).toContain("prefersNativeHistoryPolling(sessionSummary) || !observerAvailable");
    expect(historySync).toContain("if (shouldPollFallback) startPolling()");
  });

  it("targets the visible run and leaves native stop controls to the run lifecycle", () => {
    expect(selectedSessionLoadDependencies).toContain("selectedSessionId");
    expect(selectedSessionLoadDependencies).not.toContain("runningSessionId");
    expect(abortHandler).toContain("sessionLoadGenerationRef.current += 1;");
    expect(abortHandler).toContain("api.abort(targetSessionId, trigger, observedRunId)");
    expect(abortHandler).toMatch(/if \(isNativeRuntime\) \{[^}]*refreshLatestHistory\(targetSessionId\);\s*\} else if/);
    expect(chatView).toContain("const canStopRun = shouldQueueMessage;");
    expect(chatView).toContain("running: canStopRun");
  });

  it("does not restore or fail a sent message when Codex stop confirmation times out", () => {
    expect(runtimeErrorHandler).toContain('event.code !== "CANCEL_CONFIRMATION_TIMEOUT"');
    expect(runtimeErrorHandler).toContain('event.code !== "CANCEL_CONFIRMATION_TIMEOUT") {');
    expect(runtimeErrorHandler).toContain('event.code === "CANCEL_CONFIRMATION_TIMEOUT"');
    expect(runtimeErrorHandler).toContain("pendingNativeSendPayloadRef.current.delete(eventSid)");
    expect(runtimeErrorHandler).toContain('setError(event.message ?? "Unknown error")');
    expect(chatView).toContain('aria-label="再次停止"');
    expect(chatView).toContain('aria-label="释放会话"');
  });

  it("renders normalized Codex attachments and keeps raw source collapsed", () => {
    expect(chatView).toContain('className="chat-message-attachments"');
    expect(chatView).toContain("<MessageAttachments attachments={chatMsg.presentation.attachments}");
    expect(attachments).toContain("<MessageImageAttachment");
    expect(attachments).toContain('className="chat-message-attachment-unavailable"');
    expect(attachments).toContain("图片已失效");
    expect(chatView).toContain('className="chat-message-raw-content"');
    expect(chatView).toContain("<summary>查看原始内容</summary>");
    expect(globalCss).toContain(".chat-message-raw-content pre");
    expect(globalCss).toContain("max-height: 220px");
    expect(globalCss).toContain("overflow: auto");
  });

  it("opens every usable message image in the shared lightbox", () => {
    expect(chatView).toContain('import MessageImageLightbox, { type MessageImagePreview } from "../messages/MessageImageLightbox"');
    expect(attachments).toContain("attachment.imageId || attachment.dataUrl");
    expect(chatView).toContain("onPreview={setPreviewedMessageImage}");
    expect(chatView).toContain("<MessageImageLightbox");
    expect(chatView).not.toContain('window.open(src, "_blank")');
    expect(chatView).not.toContain('window.open(attachment.dataUrl, "_blank")');
    expect(globalCss).toContain(".chat-message-image-button:focus-visible");
  });

  it("renders safe Markdown links as clickable Chinese text", () => {
    const href = "https://example.com/docs";
    const html = renderToStaticMarkup(createElement(MessageLink, { href, children: "查看中文文档" }));

    expect(assistantText).toContain("<MessageLink");
    expect(assistantText).toContain("href={token.href}");
    expect(html).toContain('class="chat-message-link"');
    expect(html).toContain(`href="${href}"`);
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain(">查看中文文档</a>");
    expect(globalCss).toContain(".chat-message-link:hover");
    expect(globalCss).toContain(".chat-message-link:focus-visible");
  });

  it("renders completed assistant JSON through the shared structured message boundary", () => {
    expect(chatView).toContain('import StructuredAgentMessage from "../messages/StructuredAgentMessage"');
    expect(chatView).toContain("<StructuredAgentMessage");
    expect(chatView).toContain("complete={!(isRunning && isLastAssistant)}");
    expect(chatView).toContain("renderText={renderMessageContent}");
    expect(chatView).toContain("suggestionsEnabled={canCompose && pendingImageReads === 0}");
    expect(chatView).toContain("onSuggestionSend={handleSuggestionSend}");
    expect(chatView).toContain("renderContent={renderMessageContent}");
    expect(chatView).toContain("createSuggestionSubmission(command)");
    expect(chatView).toContain("createComposerSubmission({");
    expect(chatView).toContain("if (!submission.clearComposer) return;");
    expect(globalCss).toContain(".structured-agent-message");
    expect(globalCss).toContain(".structured-agent-suggestion:focus-visible");
    expect(globalCss).toContain(".structured-agent-suggestion:disabled");
    expect(globalCss).toContain("background: var(--accent-dim)");
    expect(globalCss).toContain("color: var(--text-primary)");
  });

  it("renders local artifact links with a file icon when an opener is injected", () => {
    expect(assistantText).toContain("parseRichInlineTokens(text).map");
    expect(assistantText).toContain('token.type === "artifact"');
    expect(assistantText).toContain("if (!onOpenArtifact)");
    expect(assistantText).toContain("<MessageArtifactLink");
    expect(artifactLink).toContain('className="chat-message-artifact-link"');
    expect(assistantText).toContain("<FileText");
    expect(assistantText).toContain("onOpen={onOpenArtifact}");
    expect(assistantText).toContain("renderInlineLabel(token.label");
    expect(artifactLink).toContain("打开交付物");
    expect(globalCss).toContain(".chat-message-artifact-link svg");
    expect(globalCss).toContain("overflow-wrap: anywhere");

    const html = renderToStaticMarkup(renderAssistantText("[查看报告](file:///tmp/analysis%20report.md)", () => {}));
    expect(html).toContain('class="chat-message-artifact-link"');
    expect(html).toContain('title="/tmp/analysis report.md"');
    expect(html).toContain('aria-label="打开交付物 查看报告"');
    expect(html).not.toContain("file://");
  });

  it("keeps both quote actions next to copy and reveals controls on hover or keyboard focus", () => {
    expect(chatView.match(/\{quoteButton\}/g)).toHaveLength(2);
    expect(chatView).toContain("<SelectionQuote key={composerScope} history={messagesScrollRef}");
    expect(globalCss).toMatch(/\.chat-message-content \.msg-completion-actions,[^{]*\{\s*opacity: 0;/);
    expect(globalCss).toContain(".chat-message-content:hover .msg-completion-actions");
    expect(globalCss).toContain(".msg-completion-actions:has(:focus-visible)");
    expect(globalCss).toMatch(/@media \(hover: none\) \{\s*\.chat-message-content \.msg-completion-actions,[^{]*\{ opacity: 1;/);
  });

  it("limits copy to user messages and completed assistant responses", () => {
    expect(chatView).toContain("messageActionPolicy(renderedMessages, i, isRunning)");
    expect(chatView).toContain("(runResult || actionPolicy.showCompletion) && (");
    expect(chatView).toContain('actionPolicy.showCompletion && <span className="msg-completion-actions">');
    expect(chatView).toContain('className="msg-completion-footer"');
    expect(chatView).toContain("<RunResultSummary result={runResult} />");
    expect(chatView).not.toContain("<span>已完成</span>");
    expect(chatView).not.toContain("总耗时 {completionDuration}");
    expect(chatView).toContain("actionPolicy.showCopy && <button");
    expect(chatView).toContain("copyTextToClipboard(msg.content)");
    expect(chatView).toContain('aria-label="复制内容"');
    expect(chatView).toContain('aria-label="目标消息"');
    expect(chatView).toContain('chat-message-group--intermediate');
    expect(globalCss).toContain(".chat-view--unified-history .chat-message-group--intermediate");
    expect(globalCss).toContain("margin-bottom: 0 !important");
    expect(globalCss).toContain(".msg-completion-footer");
    expect(globalCss).toContain("min-height: 32px");
    expect(webCss).toContain('body[data-web-shell="1"] .msg-completion-footer');
    expect(globalCss).toContain(".chat-message-content .msg-actions");
    expect(globalCss).toContain(".chat-message-content:hover .msg-actions");
    expect(globalCss).toContain(".chat-message-content:focus-within .msg-actions");
  });

  it("keeps user send feedback inside the bubble and copy actions outside", () => {
    const bubbleStart = chatView.indexOf('className={`chat-message-bubble chat-message-bubble--');
    const bubbleEnd = chatView.indexOf("{/* Completed assistant footer remains visible", bubbleStart);
    const sendStatusStart = chatView.indexOf("{isUser && (chatMsg.sendState || chatMsg.isSteered) && (", bubbleStart);
    const messageBubble = chatView.slice(bubbleStart, bubbleEnd);

    expect(bubbleStart).toBeGreaterThan(-1);
    expect(sendStatusStart).toBeGreaterThan(bubbleStart);
    expect(sendStatusStart).toBeLessThan(bubbleEnd);
    expect(chatView).toContain('className="msg-send-status__dots"');
    expect(messageBubble).toContain('chatMsg.sendState === "pending"');
    expect(messageBubble).toContain('? "正在发送"');
    expect(messageBubble).toContain('? "发送失败"');
    expect(messageBubble).toContain('<CircleAlert size={16}');
    expect(messageBubble).not.toContain('<span>发送失败</span>');
    expect(messageBubble).toContain(': "已引导"');
    expect(chatView).not.toContain("msg-send-status__spinner");
    expect(chatView).toContain("actionPolicy.showCopy && <button");
    expect(chatView).toContain("copyTextToClipboard(msg.content)");
    expect(chatView).toContain('aria-label="复制内容"');
    expect(messageBubble).toContain('className="msg-steered-status"');
    expect(messageBubble).toContain('<CornerUpRight size={13}');
    expect(messageBubble).toContain('aria-label={chatMsg.name === "__native_steering_pending" ? "等待 Copilot 读取" : "已引导"}');
    expect(chatView).not.toContain("{isUser && (chatMsg.isQueued || chatMsg.isSteered) && (");
    expect(chatView.match(/\{chatMsg\.isSteered && \(/g)).toHaveLength(1);
    expect(globalCss).toMatch(/\.msg-steered-status\s*\{[\s\S]*?color:\s*var\(--success\);/);
  });

  it("animates send dots without motion for reduced-motion users", () => {
    expect(globalCss).toContain(".msg-send-status__dots > span");
    expect(globalCss).toContain("@keyframes msgSendDotPulse");
    expect(globalCss).toContain("animation-delay: 0.14s");
    expect(globalCss).toContain("animation-delay: 0.28s");
    expect(globalCss).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*\.msg-send-status__dots > span\s*\{[\s\S]*animation: none;/);
  });

  it("clears pending send feedback when the run is acknowledged or starts work", () => {
    expect(chatView).toMatch(/\["run_admitted", "thinking", "text_chunk", "reasoning_summary_delta", "runtime_progress", "tool_call", "todo_update", "done"\]\.includes\(event\.type\)[\s\S]*updatePendingSendState\(eventSid\);/);
  });
});
