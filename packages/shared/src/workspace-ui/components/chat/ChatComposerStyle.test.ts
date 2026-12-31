import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const sessionOutput = readFileSync(new URL("../../lib/session-execution/apply-session-output.ts", import.meta.url), "utf8");
const queueActions = readFileSync(new URL("../../lib/chat/use-session-queue.ts", import.meta.url), "utf8");
const historySync = readFileSync(new URL("../../lib/session-history/use-session-history-sync.ts", import.meta.url), "utf8");
const attachments = readFileSync(new URL("../../lib/composer/use-composer-attachments.ts", import.meta.url), "utf8");
const permissions = readFileSync(new URL("../../lib/composer/session-permissions.ts", import.meta.url), "utf8");
const queue = readFileSync(new URL("./QueuedMessages.tsx", import.meta.url), "utf8");
const chatView = readFileSync(new URL("./ChatView.tsx", import.meta.url), "utf8");
const desktopMain = readFileSync(new URL("../../../../../desktop/renderer/main.tsx", import.meta.url), "utf8");
const webMain = readFileSync(
  new URL("../../../../../webapp/src/main.tsx", import.meta.url),
  "utf8",
);
const css = readFileSync(new URL("../../styles/composer.css", import.meta.url), "utf8");
const globalCss = readFileSync(new URL("../../styles/global.css", import.meta.url), "utf8");

describe("shared Electron and Web composer", () => {
  it("ignores late uploads after cancellation, a conversation switch or a draft edit", () => {
    const send = attachments.slice(attachments.indexOf("  const handleSend = async"));
    const upload = send.indexOf("await encodePromptAttachments");
    const guard = send.indexOf("controller.signal.aborted || composerScopeRef.current !== scope");
    const draft = send.indexOf("composerDraftRef.current.text !== input");
    expect(upload).toBeGreaterThanOrEqual(0);
    expect(guard).toBeGreaterThan(upload);
    expect(draft).toBeGreaterThan(guard);
    expect(send.indexOf("submitLatest.current(createComposerSubmission")).toBeGreaterThan(draft);
    const button = chatView.slice(chatView.indexOf("onClick={handleSend}"), chatView.indexOf('className="web-native-send-button"'));
    expect(button).toContain("disabled={uploadPercent !== null");
    expect(button).toContain("!input.trim() && !pendingImages.length && !attachedFiles.length");
  });
  it("renders one multiline structure without a runtime branch", () => {
    expect(chatView).toContain('className="composer-text-input web-native-composer-textarea"');
    expect(chatView).toContain('className="web-native-composer-toolbar"');
    expect(chatView).not.toContain("isBrowserRuntime");
    expect(chatView).not.toContain("React.RefObject<HTMLInputElement>");
  });

  it("maps Tab and the pencil to editing, Enter and the send icon to direct submission", () => {
    const editor = chatView.slice(chatView.indexOf('className="composer-edit-area"'), chatView.indexOf("{/* Shared action toolbar */}"));
    expect(editor).toContain("value={skillProjection.value}");
    expect(editor).toContain("placeholder={prediction.text ||");
    expect(editor).toContain('aria-keyshortcuts={prediction.text ? "Tab Enter" : undefined}');
    expect(editor).toContain('title="发送建议（Enter）"');
    expect(chatView).toMatch(/action === "accept-prediction"\) \{\s*acceptPrediction\(\)/);
    expect(chatView).toMatch(/action === "send-prediction"\) \{\s*sendPrediction\(\)/);
    expect(chatView).toContain("canAcceptPagePrediction(textarea, event.key)");
    expect(chatView).toContain('action === "accept-prediction" ? acceptPrediction() : sendPrediction()');
    const edit = chatView.slice(chatView.indexOf("  const acceptPrediction ="), chatView.indexOf("  const sendPrediction ="));
    expect(edit).toContain("setInput(text)");
    expect(edit).toContain("focus({ preventScroll: true })");
    expect(edit).not.toContain("submit");
    const send = chatView.slice(chatView.indexOf("  const sendPrediction ="), chatView.indexOf("  const handlePagePrediction"));
    expect(send).toContain("const text = takePrediction()");
    expect(send).toContain("submitLatest.current(createComposerSubmission({ text }))");
    expect(editor).toMatch(/onClick=\{acceptPrediction\}>\s*<Pencil [^>]+\/>\s*<\/button>[\s\S]*onClick=\{sendPrediction\}>\s*<Send [^>]+\/>\s*<\/button>/);
    expect(css.match(/\.composer-prediction-actions\s*\{[^}]*\}/)?.[0]).not.toContain("position: absolute");
  });

  it("retains predictions during draft edits and consumes them on submission", () => {
    const draftChange = chatView.slice(chatView.indexOf("  const handleComposerChange ="), chatView.indexOf("  const editComposerText ="));
    const predictionEdit = chatView.slice(chatView.indexOf("  const takePrediction ="), chatView.indexOf("  const sendPrediction ="));
    const submit = chatView.slice(chatView.indexOf("  const submitChatMessage ="), chatView.indexOf("  const submitLatest ="));
    expect(draftChange).toContain("setInput(value)");
    expect(draftChange).not.toContain("prediction.dismiss()");
    expect(predictionEdit).not.toContain("prediction.dismiss()");
    expect(submit).toContain("prediction.dismiss()");
  });

  it("keeps the composer area open to the message canvas", () => {
    const start = chatView.indexOf('className="chat-input-area"');
    const end = chatView.indexOf("{isReadOnly && (", start);
    const inputArea = chatView.slice(start, end);

    expect(start).toBeGreaterThan(-1);
    expect(inputArea).not.toContain("borderTop");
  });

  it("keeps model switching without a redundant dropdown chevron", () => {
    const start = chatView.indexOf("web-native-model-control");
    const end = chatView.indexOf("{isLocallyRunning ? (", start);
    const modelControl = chatView.slice(start, end);

    expect(start).toBeGreaterThan(-1);
    expect(modelControl).toContain("<ComposerModelPicker");
    expect(modelControl).toContain("switchActiveProfile(value)");
    // Native runtimes get a brand icon + agent name beside the picker, never a chevron icon.
    expect(modelControl).toContain("<AgentBrandIcon");
    expect(modelControl).toContain("web-native-model-agent-name");
    expect(modelControl).not.toContain("ChevronDown");
  });

  it("keeps the model chooser compact and the reasoning trigger icon-only", () => {
    expect(css).toContain("max-width: 180px");
    expect(css).toContain("flex: 1 1 120px");
    expect(css).toContain("font: 500 15px/normal var(--font-body)");
    expect(css).toContain(".web-native-model-agent");
    expect(css).not.toContain("web-native-effort-bars");
    expect(css).not.toContain(".web-native-effort-bars");
  });

  it("keeps a native model target visible when the composer sits in a narrow split pane", () => {
    expect(chatView).toContain("icon={<AgentBrandIcon agentType={composerAgentType} size={14} />}");
    expect(css).toContain("container: composer-controls / inline-size");
    const compact = css.slice(css.indexOf("@container composer-controls"));
    expect(compact).toContain("--web-composer-control-size: 30px");
    expect(compact).toContain(".web-native-model-control { min-width: 42px; }");
  });

  it("preserves every composer capability in the shared toolbar", () => {
    expect(chatView).toContain('aria-label="添加附件或图片"');
    expect(chatView).not.toContain("startDictation");
    expect(chatView).not.toContain("粘贴截图");
    expect(chatView).toContain('onPaste={handleChatPaste}');
    expect(chatView).toContain('type="file"');
    expect(chatView).toContain("fileInputRef.current?.click()");
    expect(chatView).toContain('className="web-native-context-control"');
    expect(chatView).toContain("web-native-model-control");
    expect(chatView).toContain('className="web-native-stop-button"');
    expect(chatView).toContain('aria-label={creatingSession ? "正在创建会话" : !isParallelComposer && shouldQueueMessage ? "排队发送" : "发送"}');
  });

  it("turns files dropped on the composer into attachments instead of navigation", () => {
    expect(attachments).toContain("const handleFiles = async (files: readonly File[])");
    expect(attachments).toContain('types.includes("text/uri-list")');
    expect(chatView).toContain("onDragOverCapture={handleComposerDragOver}");
    expect(chatView).toContain("onDropCapture={handleComposerDrop}");
    expect(attachments).toContain("event.dataTransfer.dropEffect = canSubmitComposer ? \"copy\" : \"none\"");
    expect(attachments).toContain("void handleFiles(Array.from(event.dataTransfer.files))");
  });

  it("groups queued messages and keeps drag, copy, edit, delete, and steer icon actions", () => {
    const start = chatView.indexOf("<QueuedMessages ");
    const end = chatView.indexOf("{/* Input box */}");
    expect(end).toBeGreaterThan(start);
    const sortable = readFileSync(new URL("./QueuedMessageList.tsx", import.meta.url), "utf8");

    expect(start).toBeGreaterThan(-1);
    expect(queue).not.toContain("排队消息（{queuedMsgs.length}）");
    expect(sortable).toContain("<GripVertical");
    expect(queue).toContain("<CornerUpRight");
    expect(queue).toContain("<Copy");
    expect(queue).toContain("<Pencil");
    expect(queue).toContain("<Trash2");
    expect(queue).toContain('aria-label="复制排队消息"');
    expect(queue).toContain('"编辑排队消息"');
    expect(queue).toContain('aria-label="删除排队消息"');
    expect(sortable).toContain('aria-label="拖动调整排队顺序"');
    expect(queue).toContain("onReorder={reorderQueuedMessage}");
    expect(sortable).toContain("setPointerCapture(event.pointerId)");
    expect(sortable).not.toContain("draggable=");
    expect(sortable).not.toContain("onDragStart");
    expect(queue).not.toContain("<svg");
    expect(globalCss).toMatch(/\.queued-message-list\s*\{[\s\S]*?gap:\s*0;/);
    expect(globalCss).toMatch(/\.queued-message-list\s*\{[\s\S]*?border:\s*1px solid var\(--border-subtle\);/);
    expect(globalCss).toMatch(/\.queued-message-list\s*\{[\s\S]*?margin-bottom:\s*0;/);
    expect(globalCss).toMatch(/\.queued-message-list\s*\{[\s\S]*?border-bottom:\s*0;/);
    const join = globalCss.match(/\.queued-message-list \+ \.composer-anchor > \.composer-shell:first-child\s*\{([^}]+)\}/)?.[1];
    expect(join).toContain("border-top-left-radius: 0 !important;");
    expect(join).toContain("border-top-right-radius: 0 !important;");
    expect(globalCss).toMatch(/\.queued-message-row\s*\{[\s\S]*?border:\s*0;/);
  });

  it("moves accepted submissions into the queue and restores only failed persistence", () => {
    const start = chatView.indexOf("// ── Queue message if agent is running");
    const end = chatView.indexOf("// ── Normal send flow", start);
    const queueBranch = chatView.slice(start, end);

    expect(start).toBeGreaterThan(-1);
    expect(queueBranch).toContain("clearSessionDraft(queuedSessionId)");
    expect(queueBranch).toContain("imageDraftCoordinator.clear(queuedSessionId)");
    expect(queueBranch).toContain("writeSessionDraft(queuedSessionId, finalMsg)");
    expect(queueBranch).toContain("imageDraftCoordinator.save(queuedSessionId, imagesToSend ?? [])");
    expect(queueBranch).toContain("(selectedSessionIdRef.current || sessionIdRef.current) === queuedSessionId");
    expect(queueBranch.indexOf("clearSubmittedComposer()"))
      .toBeLessThan(queueBranch.indexOf("enqueueSessionMessage(queuedSessionId"));
  });

  it("drains queued chat after goal-managed or refresh-recovered runs finish", () => {
    const drainStart = chatView.indexOf("const scheduleQueuedMessageAfterTerminal");
    const drainEnd = chatView.indexOf("const handleEvent", drainStart);
    const drain = chatView.slice(drainStart, drainEnd);

    expect(chatView).toContain("scheduleQueuedMessageAfterTerminal(eventSid)");
    expect(chatView).toContain("managedRunSessionsRef.current.has(eventSid)");
    expect(chatView).toContain("await conversationApi?.getSessionGoals(targetSessionId)");
    expect(chatView).toContain("if (state?.active)");
    expect(chatView).toContain("void startRun(nextQueued, targetSessionId)");
    expect(chatView).toContain("message.isQueued && !message.isGoal && !message.queueItemId");
    expect(chatView).toContain("enqueueSessionMessage");
    expect(chatView).toContain("sessionSummary?.messageQueueVersion === 1");
    expect(chatView).toContain("reconcileDurableQueuedMessages(current, state)");
    // Both the initial load and a later refresh reconcile the restored history window.
    expect(historySync.match(/reconcileDurableQueuedMessages\(restoredWindow.messages, detail.goalState\)/g)).toHaveLength(2);
    expect(chatView).not.toContain("reconcileDurableQueuedMessages(current, queuedSessionMessages(state))");
    expect(chatView).not.toContain("state.active?.sourceMessageId === sourceMessageId");
    expect(sessionOutput).toContain('event.messagePhase === "commentary"');
    expect(sessionOutput).toContain("applyCodexExecutionEvent(event.turnId");
    expect(queueActions).toContain("steerQueuedMessage(msg, targetSessionId, hasDurableMessageQueue, conversationApi)");
    expect(drain).toMatch(
      /if \(state\?\.active\) \{[\s\S]*?abortRef\.current = false;[\s\S]*?setError\(null\);[\s\S]*?if \(abortRef\.current\) return;/,
    );
  });

  it("promotes an accepted durable steer before reconciling the emptied queue", () => {
    const steerStart = queueActions.indexOf("const handleSteer = async");
    const steerEnd = queueActions.indexOf("const beginQueuedMessageEdit", steerStart);
    const steer = queueActions.slice(steerStart, steerEnd);
    const requestIndex = steer.indexOf("await steerQueuedMessage(msg, targetSessionId, hasDurableMessageQueue, conversationApi)");
    const promotionIndex = steer.indexOf("markDurableMessageSteered");
    const reconciliationIndex = steer.indexOf("applySessionQueueState");

    expect(requestIndex).toBeGreaterThanOrEqual(0);
    expect(requestIndex).toBeLessThan(promotionIndex);
    expect(promotionIndex).toBeLessThan(reconciliationIndex);
    expect(steer).toContain("steeringQueuedMessageIdsRef.current.has(msgId)");
    expect(steer).toContain("getMessagesForSession(targetSessionId)");
    expect(chatView).toContain("disabled={steeringQueuedMessageIds.has(msg.id) || !canSteerQueuedMessage(chatMsg, hasDurableMessageQueue)}");
  });

  it("keeps waiting goals out of chat history until they become active", () => {
    expect(chatView).toContain("hideQueuedGoalMessages(");
    expect(chatView).toContain("goalState.queued,");
    expect(queueActions).toContain("const queuedGoal = goalState.queued.find");
    expect(queueActions).toContain("message.id !== queuedGoal.sourceMessageId");
    expect(chatView).toContain("let optimisticSessionId: string | null = null");
    expect(chatView).toContain("getMessagesForSession(optimisticSessionId)");
    expect(chatView).toContain("message.id !== sourceMessageId");
    expect(chatView).toContain("setMessages(");
  });

  it("edits only queued content in place and supports keyboard save or cancel", () => {
    expect(queueActions).toContain("item.isQueued ? { ...item, content } : item");
    expect(queue).toContain('event.key === "Enter" && !event.nativeEvent.isComposing');
    expect(queue).toContain('event.key === "Escape"');
    expect(queueActions).toContain("currentMessages.filter((item) => item.id !== msgId)");
    expect(queueActions).toContain("copyTextToClipboard(message.content)");
    expect(globalCss).toContain(".queued-message-actions");
    expect(globalCss).toContain("flex-shrink: 0");
    expect(globalCss).toContain(".queued-message-edit-input");
  });

  it("uses the existing shield as the three-mode Customer Agent permission control", () => {
    expect(chatView).toContain("web-native-permission-button");
    expect(chatView).toContain('aria-label="会话权限模式"');
    expect(permissions).toContain("请求批准");
    expect(permissions).toContain("帮我批准");
    expect(chatView).toContain("完全访问权限");
    expect(chatView).toContain("isNativeRuntime ? (");
    expect(css).toContain(".web-native-permission-menu");
    expect(css).not.toMatch(/\.web-native-runtime-status\s*\{\s*display:\s*none/);
  });

  it("allows a fresh session to choose permission before its first message", () => {
    expect(chatView).toContain("if (!viewSessionId || !conversationApi?.setSessionPermissionMode) return;");
    expect(chatView).toContain("conversationApi.setSessionPermissionMode(created.id, permissionMode)");
    expect(chatView).toContain("disabled={isSavingPermission || (usesNativePermissions && (!viewSessionId");
  });

  it("loads one stylesheet in Electron and Web", () => {
    expect(desktopMain).toContain('import "@agent/shared/workspace-ui/styles/composer.css"');
    expect(webMain).toContain('import "@agent/shared/workspace-ui/styles/composer.css"');
    expect(css).toContain(".chat-view--unified-history .composer-input-row");
    expect(css).toContain(".web-native-composer-textarea");
    expect(css).toContain(".web-native-composer-toolbar");
    expect(css).toContain(".web-native-context-control");
    expect(css).toContain(".web-native-model-control");
    expect(css).toContain(".web-native-effort-button");
    expect(css).toContain(".web-native-send-button::before");
  });
});
