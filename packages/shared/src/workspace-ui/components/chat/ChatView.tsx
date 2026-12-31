import { PERMISSION_OPTIONS, normalizePermissionMode } from "../../lib/composer/session-permissions";
import { useHistoryWindow } from "../../lib/session-history/use-history-window";
import { useSessionHistorySync } from "../../lib/session-history/use-session-history-sync";
import { useComposerDraft } from "../../lib/composer/use-composer-draft";
import { useSessionEngineSwitch } from "../../lib/sessions/use-session-engine-switch";
import { useComposerAttachments } from "../../lib/composer/use-composer-attachments";
import ComposerAttachments from "./ComposerAttachments";
import MessageFind from "./MessageFind";
import { MessageQuoteButton, SelectionQuote } from "./MessageQuote";
import { appendMessageQuote, wholeMessageQuote } from "../../lib/composer/message-quote";
import QueuedMessages from "./QueuedMessages";
import { useSessionQueue } from "../../lib/chat/use-session-queue";
import { isLoopCommand, runLoopCommand } from "../../lib/chat/loop-command";
import { CronTaskPanel } from "./CronTaskPanel";
import { ShareConversation } from "../collaboration/ShareConversation";
import { MotionPortal } from "../../../motion/MotionPortal";
import { useMotionPresence } from "../../../motion/presence";
import { usePageActive } from "../../lib/connection/page-activity";
import { AGENT_LABELS } from "../../lib/agents/agent-catalog";
import { completedTurnForkPoint } from "../../lib/sessions/completed-turn-fork";
import { sessionDisplayTitle } from "../../lib/sessions/session-display-title";
import { shouldLoadOlderHistoryFromWheel } from "../../lib/session-history/history-pull-gesture";
import {
  Fragment,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { separateMemoryReference, WEB_SHELL_OPEN_BROWSER_LIVE_TYPE } from "@agent/core/browser";
import {
  ArrowDownToLine, AlarmClock, CircleAlert, Copy, CornerUpRight, FileText, Folder,
  Image as ImageIcon, GitFork, Link2, ListChecks, LoaderCircle, Monitor, PanelLeftClose,
  PanelLeftOpen, Paperclip, Pencil, RefreshCw, Send, Square, SquareTerminal, Target, Unplug,
} from "lucide-react";
import EngineSwitchDivider from "./EngineSwitchDivider";
import { SkillText, UserMessageText } from "./SkillText";
import AgentBrandIcon from "../agents/AgentBrandIcon";
import SessionLoading from "../sessions/SessionLoading";
import MemoryReferenceDrawer from "../messages/MemoryReferenceDrawer";
import SessionTaskPanel, { SessionTaskPanelToggle } from "../workspaces/SessionTaskPanel";
import DesktopHeaderActions, { type DesktopHeaderAction } from "../workspaces/DesktopHeaderActions";
import DesktopSessionGitHead from "../workspaces/DesktopSessionGitHead";
import SessionGoalQueue from "./SessionGoalQueue";
import SessionTurnResults from "../session-execution/SessionTurnResults";
import { collectTurnChanges, sessionTurnResults } from "../../lib/session-execution/session-turn-results";
import {
  hasSessionPlanAdditions, latestSessionPlan, normalizeSessionPlan, successfulSessionPlanUpdate,
} from "../../lib/session-execution/session-plan";
import { useTaskPanelPreferences } from "../../lib/workspaces/session-task-panel-state";
import ComposerAgentPicker from "./ComposerAgentPicker";
import ParallelAgentTabs from "../agents/ParallelAgentTabs";
import ParallelAgentSettings from "../agents/ParallelAgentSettings";
import { reconcileParallelDrafts, submitParallelMessage } from "../../lib/agents/submit-parallel-message";
import { useParallelSessions } from "../../lib/agents/use-parallel-sessions";
import { useNativeModelCatalog } from "../../lib/settings/use-native-model-catalog";
import NativeModelCatalogNotice from "./NativeModelCatalogNotice";
import ComposerModelPicker, { type ComposerModelPickerHandle } from "./ComposerModelPicker";
import ComposerWorkspacePicker from "./ComposerWorkspacePicker";
import RunFailureNotice from "../session-execution/RunFailureNotice";
import RunResultSummary from "../session-execution/RunResultSummary";
import {
  authoritativeRunResultEvent,
  eventRunId,
  firstRunTerminalEvent,
  isRunTerminalEvent,
  runResultTargetMessage,
  terminalRunError,
} from "../../lib/session-execution/run-result";
import { openRunErrorModelPicker } from "../../lib/session-execution/session-run-error";
import { MessageMediaWorkspace } from "../messages/MessageMedia";
import CodexAnnotationBadge from "../messages/CodexAnnotationBadge";
import { codexAnnotationScopes } from "../../lib/messages/codex-annotations";
import StructuredAgentMessage from "../messages/StructuredAgentMessage";
import { presentPersonalAgentDispatches } from "../../lib/agents/personal-agent-dispatch";
import { customerAgentDispatchNotice, presentCustomerAgentDispatches } from "../../lib/agents/customer-agent-dispatch";
import AgentDispatchNotice from "../agents/AgentDispatchNotice";
import { BotCompactions, BotThinking } from "../agents/BotRunFeedback";
import {
  groupOpenCodeModels,
  isNativeAgentType,
  loadNativeRunPref,
  nativeModelFromKey,
  nativeModelKey,
  nativeReasoningEffortOptions,
  resolveNativeRunPref,
  saveNativeRunPref,
  type NativeAgentRunPref,
} from "../../lib/composer/native-agent-run-prefs";
import {
  resolveVisibleSessionMessages, useAgentStore as useGlobalAgentStore, type AgentStore,
  type StreamEvent, type ChatMessage, type CronTask, type TodoItem,
} from "../../stores/agentStore";
import { AgentStoreProvider } from "../../stores/AgentStoreContext";
import { useConversationApi } from "../../lib/connection/ConversationApiContext";
import { reviseSentPreview, showSentPreview } from "../../stores/sessionPreviewStore";
import {
  restoreSessionHistoryPage, retainAnsweredSessionQuestions, shouldRefreshHistoryAfterDone,
  type SessionHistoryDetail, type SessionHistorySeed,
} from "../../lib/session-history/session-history";
import { presentQuestionAnswers } from "../../lib/chat/ask-user-answer-display";
import { anchorInlineQuestionMessages, questionEventToolCallId } from "../../lib/chat/question-anchor";
import { setQuestionClosure, useBotQuestionSync, useQuestionClosures } from "../../lib/chat/question-closures";
import { QueryNavigationRail } from "../sessions/QueryNavigationRail";
import { canGuideExternalSession, supportsMidTurnSteering, usesNativeSessionPermissions } from "../../lib/session-execution/runtime-capabilities";
import { copyTextToClipboard } from "../../../browser/clipboard";
import {
  createComposerSubmission,
  createSuggestionSubmission,
  restoreFailedComposerDraft,
  type ChatSubmission,
} from "../../lib/chat/chat-submission";
import { NEW_SESSION_DRAFT_ID, clearSessionDraft, readSessionDraft, writeSessionDraft } from "../../lib/sessions/session-draft";
import {
  findLatestPendingUserMessageId,
  findLatestUnqueuedUserMessageId,
  hideQueuedGoalMessages,
  projectSessionGoals,
  transcriptGoalMessageIds,
  reconcileDurableQueuedMessages,
} from "../../lib/chat/queued-message-order";
import { canSteerQueuedMessage } from "../../lib/chat/queued-message-steering";
import { canAcceptPagePrediction, composerKeyAction } from "../../lib/composer/composer-keyboard";
import { completeComposerSlashToken, readComposerSlashToken, type ComposerSlashToken } from "../../lib/composer/composer-slash-token";
import {
  composerDisplayOffset,
  composerSkillName,
  composerSourceOffset,
  projectComposerSkills,
  composerReferenceKind,
  composerReferenceLabel,
  sourceComposerLabel,
  updateComposerSkillText,
  type ComposerSkillLabel,
  type ComposerSkillOption,
  type ComposerSkillProjection,
} from "../../lib/composer/composer-skill-labels";
import { hasMessageSkillCommand, indexComposerSkills } from "../../lib/composer/message-skills";
import { useCodexComposerCatalog } from "../../lib/composer/use-codex-composer-catalog";
import { completedPrediction, latestPredictionTurn } from "../../lib/composer/composer-prediction";
import { useComposerPrediction } from "../../lib/composer/use-composer-prediction";
import { useComposerPopoverPosition } from "../../lib/composer/use-composer-popover-position";
import { applySessionOutput } from "../../lib/session-execution/apply-session-output";
import { applyNativeLiveMessage } from "../../lib/chat/native-live-message";
import { hasDesktopWorkspaceLayout, isWebShell, useNarrowViewport } from "../../web/webLayout";
import { webWorkspaceHostWindow } from "../../../browser/workspace-window";
import { OPEN_BROWSER_LIVE_EVENT } from "../../web/shellEvents";
import { CONTEXT_COMPACTION_PROGRESS_ID, latestGlobalRuntimeProgress, toolRuntimeProgress } from "../../lib/session-execution/native-runtime-progress";
import { createSessionForWorkspace, resolveSessionComposerRoute } from "../../lib/composer/session-composer-routing";
import { resolveSessionEventTarget } from "../../lib/session-history/session-event-routing";
import {
  getNativeRunObservation, resolveNativeSessionOccupancy, isNativeRuntimeSelection,
  isNativeRunVisible, type NativeRunObservation, type NativeSessionViewState,
  shouldDeferAnchoredSessionEvent, shouldQueueMessageForActiveRun,
} from "../../lib/sessions/native-session-view-state";
import { createSettingsStore, profileIsConfigured, useSettingsStore } from "../../stores/settingsStore";
import { ExecutionActivityBlock } from "../session-execution/ExecutionTrace";
import { latestExecutionSummary } from "../../lib/session-execution/execution-activity-blocks";
import AskUserCard from "./AskUserCard";
import ContextUsageBar from "./ContextUsageBar";
import HarnessModeControl from "./HarnessModeControl";
import SessionRunActivity from "../session-execution/SessionRunActivity";
import SessionDesktopProjection, { useSessionDesktopProjection } from "../live-view/SessionDesktopProjection";
import { updateSessionDesktopToolActivity } from "../../lib/session-execution/session-desktop-tool-activity";
import { resolveChatSessionId } from "../../lib/session-history/session-search";
import CodexExecutionTrace, { renderWithCodexNotices } from "../session-execution/CodexExecutionTrace";
import CompactionBanner from "./CompactionBanner";
import SessionExecutionTrace from "../session-execution/SessionExecutionTrace";
import {
  executionInputBoundaries,
  groupSessionExecutionMessages,
  sessionExecutionActivity,
  sessionExecutionTraceProps,
  startsExecutionTurn,
  type SessionExecutionMessage,
} from "../../lib/session-execution/session-execution-trace";
import { codexExecutionTraceTiming, codexExecutionTurnDurations } from "../../lib/session-execution/codex-execution-summary";
import RuntimeProgressRow from "../session-execution/RuntimeProgressRow";
import SessionBackgroundJobs from "../session-execution/SessionBackgroundJobs";
import ChatHeaderActions from "./ChatHeaderActions";
import EmptySessionWelcome from "./EmptySessionWelcome";
import MessageImageLightbox, { type MessageImagePreview } from "../messages/MessageImageLightbox";
import MessageImageAttachment from "../messages/MessageImageAttachment";
import MessageAttachments from "../messages/MessageAttachments";
import { widgetRegistry } from "../widgets/index.js";
import { prepareVoiceCommand } from "../../lib/voice/voice-command";
import { prepareChatCommand } from "../../lib/chat/chat-command";
import { waitForNextPaint } from "../../lib/live-view/browser-paint";
import { scheduledMessageContent } from "../../lib/chat/scheduled-message";
import { coalesceAdjacentToolCallMessages } from "../../lib/messages/tool-call-groups";
import { messageActionPolicy, validCompletionDurationMs } from "../../lib/messages/message-actions";
import type { NativeRunOptions } from "../../../contracts/agent-api";
import {
  clearOccupiedRecovery,
  createOccupiedSessionRecovery,
  findOccupiedRecovery,
  forkOccupiedCodexSession,
  isOccupiedRecoveryVisible,
  markOccupiedRecoveryForked,
  occupiedRecoveryMessageId,
  storeOccupiedRecovery,
  type OccupiedRecoveryRegistry,
  type OccupiedSendPayload,
  type OccupiedSessionRecovery,
} from "../../lib/sessions/occupied-session-fork";
import type {
  AgentType,
  AgentWorkspace,
  NativeReasoningEffort,
  RuntimeHealth,
  RuntimeModelSelection,
  SessionGoalState,
  ToolPermissionMode,
  UnifiedSessionSummary,
} from "../../../contracts/agent-api";
import { useNativeSessionGoal } from "../../lib/chat/use-native-session-goal";
import { nativeGoalSubmission } from "../../lib/chat/native-goal-submission";
import { withoutStandaloneDeliverableLinks, renderAssistantText } from "../messages/AssistantText";

export { renderAssistantText } from "../messages/AssistantText";

type ComposerChoice = ComposerSkillOption & { action?: () => void; isSkill?: boolean };

const BrowserLivePanel = lazy(() => import("@agent/remote-desktop/ui/BrowserLivePanel"));
const SessionTerminalDock = lazy(() => import("../terminal/SessionTerminalDock"));

export interface ChatViewProps {
  /** Desktop panes own their visible-session state. Other callers keep the shared store. */
  agentStore?: AgentStore;
  isolatedConversation?: boolean;
  serverConversation?: boolean;
  sessionDesktopEnabled?: boolean;
  headerControls?: React.ReactNode;
  conversationHeaderTargets?: { title: HTMLElement | null; tools: HTMLElement | null };
  showSessionTitleActions?: boolean;
  desktopHeaderTarget?: HTMLElement | null;
  desktopWorkspaceActive?: boolean;
  workspaceHeaderActions?: import("./ChatHeaderActions").ChatHeaderActionsProps;
  chatHeaderLeading?: React.ReactNode;
  mobileBot?: {
    header: React.ReactNode;
  };
  desktopBot?: {
    name?: string;
    execution: HTMLElement | null;
    files: HTMLElement | null;
    onOpenFiles: (path: string, line?: number) => void;
    onShowQuestion: () => void;
  };
  onBotForked?: (session: UnifiedSessionSummary) => Promise<void>;
  renderBotDispatch?: (tool: NonNullable<ChatMessage["toolCalls"]>[number]) => React.ReactNode;
  assistantAvatar?: React.ReactNode;
  activeAgentType?: AgentType;
  selectedProjectId?: string | null;
  selectedSessionId?: string | null;
  /** Keep drafting available while the new session's directory is resolving. */
  sessionCreationPending?: boolean;
  sessionNavigationPending?: boolean;
  onSessionCreated?: (
    sessionId: string,
    pendingSession?: UnifiedSessionSummary,
  ) => void | Promise<void>;
  onMessageSent?: (sessionId: string, text: string, messageId?: string) => void | Promise<void>;
  /** Called when a sub-session is created by agent_dispatch, with the parent session ID */
  onSubSessionCreated?: (parentSessionId: string) => void | Promise<void>;
  /** Navigate to a specific session (e.g., click a sub-session link) */
  onSelectSession?: (sessionId: string, summary?: UnifiedSessionSummary, engineSwitch?: { threadKey: string; sourceId: string }) => void;
  onParallelSessionSelected?: (session: UnifiedSessionSummary) => void | Promise<void>;
  /** Fired when a sub-agent session starts, completes, or errors — used for toast notifications */
  onSubAgentEvent?: (ev: { type: 'started' | 'completed' | 'failed'; agentName: string; task: string; subSessionId?: string }) => void;
  onRunComplete?: (projectId: string | null, sessionId: string) => void | Promise<void>;
  sessionTitle?: string;
  sessionSummary?: UnifiedSessionSummary;
  initialSessionHistory?: SessionHistorySeed;
  onSessionHistorySettled?: (sessionId: string, seed?: SessionHistorySeed) => void;
  onSessionNotFound?: (sessionId: string) => void;
  workspacePath?: string | null;
  workspaceSource?: AgentWorkspace["source"];
  onOpenSettings?: () => void;
  sidebarCollapsed?: boolean;
  onToggleSidebar?: () => void;
  onOpenCollaborationDashboard?: () => void;
  settingsOpen?: boolean;
  onOpenBots?: () => void;
  personalAgentModel?: { profileId?: string; conversationEngine?: AgentType; onOpenSettings: () => void };
  onOpenArtifact?: (path: string, line?: number) => void;
  onToggleAppearance?: (anchor: DOMRect) => void;
  appearanceOpen?: boolean;
  /** Voice command captured after the wake word — auto-creates a session
   *  (under the mentioned project when present) and runs the agent. When
   *  sessionId is set, the command continues that voice-conversation
   *  session instead of creating a new one. */
  voiceCommand?: { text: string; projectId: string | null; sessionId?: string | null; nonce: number } | null;
  /** Runtime availability used to gray out unavailable agents in the new-session composer. */
  runtimeHealth?: RuntimeHealth[];
  /** Switches the agent for the not-yet-created session (first message creates it). */
  onSelectAgent?: (agentType: AgentType) => void;
  /** Directories the current agent can open; only shown for the new-session composer. */
  workspaces?: Array<{ id: string; name: string; path: string; canCreateSession?: boolean }>;
  onSelectWorkspace?: (projectId: string) => void;
  onPickWorkspaceFolder?: () => void;
  /** Increment to focus the composer (e.g. entering the new-session state from Dashboard). */
  focusComposerNonce?: number;
}

const EFFORT_OPTIONS: Array<{ value: "off" | "low" | "medium" | "high"; label: string }> = [
  { value: "off", label: "关" },
  { value: "low", label: "低" },
  { value: "medium", label: "中" },
  { value: "high", label: "高" },
];
const EFFORT_LABELS = Object.fromEntries(EFFORT_OPTIONS.map((o) => [o.value, o.label])) as Record<"off" | "low" | "medium" | "high", string>;

/** One pickable model in the native-runtime composer dropdown. */
interface ComposerModelOption {
  key: string;
  label: string;
  model: RuntimeModelSelection;
  reasoningEfforts?: NativeReasoningEffort[];
}

const NATIVE_EFFORT_LABELS: Record<NativeReasoningEffort, string> = {
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "超高",
  max: "最大",
};

const NATIVE_AGENT_LABELS = AGENT_LABELS;

function nativePermissionLabel(value: string, label = value): string {
  if (label !== value) return label;
  return ({ "read-only": "只读", "workspace-write": "工作区写入", "danger-full-access": "完全访问权限", auto: "自动审核", custom: "自定义权限" } as Record<string, string>)[value] ?? label;
}

export default function ChatView({
  agentStore = useGlobalAgentStore,
  isolatedConversation = false,
  serverConversation = false,
  sessionDesktopEnabled = true,
  headerControls,
  conversationHeaderTargets,
  showSessionTitleActions = false,
  desktopHeaderTarget,
  desktopWorkspaceActive = true,
  workspaceHeaderActions,
  chatHeaderLeading,
  mobileBot,
  desktopBot,
  renderBotDispatch,
  onBotForked,
  assistantAvatar,
  activeAgentType = "customer-agent",
  selectedProjectId = null,
  selectedSessionId = null,
  sessionCreationPending = false,
  sessionNavigationPending = false,
  onSessionCreated,
  onMessageSent,
  onSubSessionCreated,
  onSelectSession,
  onParallelSessionSelected,
  onSubAgentEvent,
  onRunComplete,
  sessionTitle: rawSessionTitle,
  sessionSummary,
  initialSessionHistory,
  onSessionHistorySettled,
  onSessionNotFound,
  workspacePath = null,
  workspaceSource,
  onOpenSettings,
  sidebarCollapsed = false,
  onToggleSidebar,
  onOpenCollaborationDashboard,
  settingsOpen = false,
  onOpenBots,
  personalAgentModel,
  onOpenArtifact,
  onToggleAppearance,
  appearanceOpen = false,
  voiceCommand = null,
  runtimeHealth,
  onSelectAgent,
  workspaces,
  onSelectWorkspace,
  onPickWorkspaceFolder,
  focusComposerNonce,
}: ChatViewProps) {
  const sessionTitle = rawSessionTitle && sessionDisplayTitle(rawSessionTitle);
  const conversationApi = useConversationApi();
  const useAgentStore = agentStore;
  const pageActive = usePageActive();
  const onSessionHistorySettledRef = useRef(onSessionHistorySettled);
  const onSessionNotFoundRef = useRef(onSessionNotFound);
  onSessionNotFoundRef.current = onSessionNotFound;
  onSessionHistorySettledRef.current = onSessionHistorySettled;
  const [settledSessionHistory, setSettledSessionHistory] = useState<{ sessionId: string; seed?: SessionHistorySeed } | null>(null);
  useLayoutEffect(() => {
    if (settledSessionHistory?.sessionId === selectedSessionId && settledSessionHistory.seed === initialSessionHistory) {
      onSessionHistorySettledRef.current?.(settledSessionHistory.sessionId, settledSessionHistory.seed);
    }
  }, [initialSessionHistory, selectedSessionId, settledSessionHistory]);
  const turnWorkspace = sessionSummary?.cwd || workspacePath;
  const renderPlainMessage = useCallback(
    (text: string) => renderAssistantText(text, onOpenArtifact, undefined, turnWorkspace),
    [onOpenArtifact, turnWorkspace],
  );
  const {
    messages,
    messagesBySession,
    runningSessionId,
    addMessage,
    setRunningSession,
    setSessionId,
    updateToolResult,
    updateSubAgentStatus,
    updateSubAgentProgress,
    updateMessage,
    setMessages,
    getMessagesForSession,
    contextUsageBySession,
    runtimeProgressBySession,
    nativeSubagentsBySession,
    modelProfileBySession,
    setSessionModelProfile,
    setContextUsage,
    applyRunResult,
    applyRuntimeProgress,
    setRuntimeProgress,
    clearRuntimeProgress,
    applyCodexExecutionEvent,
    sessionId,
    setTodos,
    cronTasks,
    setCronTasks,
  } = useAgentStore();
  const [goalState, setGoalState] = useState<SessionGoalState>({ active: null, queued: [], history: [] });
  const [sessionPlans, setSessionPlans] = useState<Record<string, TodoItem[]>>({});
  const sessionPlansRef = useRef<Record<string, TodoItem[]>>({});
  const [planRevealSignals, setPlanRevealSignals] = useState<Record<string, string>>({});
  const rememberSessionPlan = useCallback((targetSid: string, plan: TodoItem[], live = false, previousPlan?: readonly TodoItem[]) => {
    const previous = previousPlan ?? sessionPlansRef.current[targetSid] ?? latestSessionPlan(getMessagesForSession(targetSid));
    sessionPlansRef.current[targetSid] = plan;
    setSessionPlans(current => ({ ...current, [targetSid]: plan }));
    if (live && hasSessionPlanAdditions(previous, plan)) {
      setPlanRevealSignals(current => ({ ...current, [targetSid]: crypto.randomUUID() }));
    }
  }, [getMessagesForSession]);
  const restoreSessionPlan = useCallback((targetSid: string, detail: SessionHistoryDetail | null) => {
    const event = [...(detail?.events ?? [])].reverse().find(event => event.type === "todo_update");
    const plan = event && normalizeSessionPlan(event.todos);
    if (plan) rememberSessionPlan(targetSid, plan);
  }, [rememberSessionPlan]);
  const visibleMessages = useMemo(
    () => resolveVisibleSessionMessages(messages, messagesBySession, sessionId, selectedSessionId),
    [messages, messagesBySession, sessionId, selectedSessionId],
  );
  const presentsBotDispatch = Boolean(renderBotDispatch);
  const presentsCustomerAgentDispatch = !presentsBotDispatch && (sessionSummary?.agentType ?? activeAgentType) === "customer-agent";
  // DeepSeek Harness questions belong to a specific step in the transcript; keep them inline
  // instead of pulling them into the fixed strip above the composer.
  const inlineQuestionCards = (sessionSummary?.agentType ?? activeAgentType) === "deepseek-harness";
  const closedQuestions = useQuestionClosures();
  const ungroupedMessages = useMemo(() => {
    const messages = visibleMessages.filter((message) => !message.isQueued && (
      !message.askUser || message.askUser.answered || message.askUser.cancelled
      || closedQuestions.get(message.askUser.questionId) !== "resolved"
    ));
    const presented = coalesceAdjacentToolCallMessages(presentQuestionAnswers(hideQueuedGoalMessages(
      presentsCustomerAgentDispatch ? presentCustomerAgentDispatches(messages) : messages,
      goalState.queued,
    ), (personalAgentModel?.conversationEngine ?? sessionSummary?.agentType ?? activeAgentType) === "codex"), { preserveReasoning: true });
    const grouped = presentsBotDispatch ? presentPersonalAgentDispatches(presented) : presented;
    return inlineQuestionCards ? anchorInlineQuestionMessages(grouped) : grouped;
  }, [activeAgentType, sessionSummary?.agentType, personalAgentModel?.conversationEngine, goalState.queued, visibleMessages, presentsBotDispatch, presentsCustomerAgentDispatch, closedQuestions, inlineQuestionCards]);
  const renderDispatch = renderBotDispatch ?? (presentsCustomerAgentDispatch
    ? (tool: NonNullable<ChatMessage["toolCalls"]>[number]) => {
      const dispatch = customerAgentDispatchNotice(tool);
      if (!dispatch) return null;
      const { subSessionId, agentName, status } = dispatch;
      return <AgentDispatchNotice key={tool.id} agentName={agentName} status={status}
        onOpen={subSessionId && onSelectSession ? () => onSelectSession(subSessionId) : undefined} />;
    } : undefined);
  const unansweredQuestions = ungroupedMessages.filter((message) => (
    message.askUser && !message.askUser.answered && !message.askUser.cancelled
  ));
  const pendingQuestionMessages = unansweredQuestions.filter(message => !closedQuestions.has(message.askUser!.questionId));
  const failedSkips = unansweredQuestions.filter(message => closedQuestions.get(message.askUser!.questionId) === "failed");
  const bottomPendingQuestionMessages = inlineQuestionCards ? [] : pendingQuestionMessages;
  const pendingQuestionsRef = useRef<HTMLDivElement>(null);
  const latestCodexExecutionTurnId = useMemo(
    () => ungroupedMessages.findLast((message) => message.executionTrace && !message.executionTrace.turnId.startsWith("engine-frozen:"))?.executionTrace?.turnId,
    [ungroupedMessages],
  );
  const latestCodexExecutionMessageId = useMemo(
    () => ungroupedMessages.findLast((message) => message.executionTrace && !message.executionTrace.turnId.startsWith("engine-frozen:"))?.id,
    [ungroupedMessages],
  );
  const useConversationSettings = useMemo(() => serverConversation
    ? createSettingsStore(() => conversationApi) : useSettingsStore, [serverConversation, conversationApi]);
  const { isConfigured: sharedConfigured, profiles, activeProfileId: sharedProfileId, switchActiveProfile: switchSharedProfile, loadFromSystem, contextWindow, reasoningEffort, taskNotifications, autoCreateWorktree, setField, saveToSystem } = useConversationSettings();
  const isWorkspaceWelcome = selectedProjectId !== null && selectedSessionId === null;
  const viewSessionId = resolveChatSessionId(selectedSessionId, sessionId, activeAgentType, isWorkspaceWelcome);
  useBotQuestionSync(personalAgentModel && pageActive && sessionDesktopEnabled && !sessionNavigationPending ? viewSessionId : null,
    pendingQuestionMessages.map(message => message.askUser!.questionId));
  const [terminalSessionId, setTerminalSessionId] = useState<string | null>(null);
  const terminalDockId = useId();
  const [desktopToolRuns, setDesktopToolRuns] = useState<ReadonlyMap<string, string>>(() => new Map());
  const taskPanelId = useId();
  const hasTaskPanel = !mobileBot && Boolean(viewSessionId || workspacePath);
  const taskPanel = useTaskPanelPreferences(JSON.stringify([viewSessionId ?? "new", sessionSummary?.cwd || workspacePath]),
    planRevealSignals[viewSessionId ?? ""]);
  const visiblePlan = useMemo(
    () => sessionPlans[viewSessionId ?? ""] ?? latestSessionPlan(visibleMessages),
    [sessionPlans, viewSessionId, visibleMessages],
  );
  const nativeBotEngine = personalAgentModel?.conversationEngine && personalAgentModel.conversationEngine !== "customer-agent"
    ? personalAgentModel.conversationEngine : undefined;
  const hasBotModelPicker = Boolean(mobileBot && personalAgentModel && !nativeBotEngine);
  const preferredProfileId = (isolatedConversation || hasBotModelPicker) && viewSessionId ? modelProfileBySession[viewSessionId] : undefined;
  const botProfileOverride = hasBotModelPicker
    ? profiles.find(profile => profile.id === preferredProfileId && profileIsConfigured(profile))?.id : undefined;
  const activeProfileId = personalAgentModel
    ? botProfileOverride ?? personalAgentModel.profileId ?? sharedProfileId
    : preferredProfileId && profiles.some(profile => profile.id === preferredProfileId) ? preferredProfileId : sharedProfileId;
  const selectedProfile = profiles.find(profile => profile.id === activeProfileId);
  const webShell = isWebShell();
  const isConfigured = Boolean(nativeBotEngine) || ((botProfileOverride || personalAgentModel?.profileId)
    ? Boolean(selectedProfile && profileIsConfigured(selectedProfile))
    : isolatedConversation && selectedProfile ? profileIsConfigured(selectedProfile) : sharedConfigured);
  const personalModelLabel = nativeBotEngine ? AGENT_LABELS[nativeBotEngine] : selectedProfile?.name || selectedProfile?.modelId
    || (personalAgentModel?.profileId ? "模型配置已移除" : sharedConfigured ? "跟随全局模型" : "未配置模型");
  const switchActiveProfile = async (profileId: string) => {
    if (isolatedConversation && viewSessionId) setSessionModelProfile(viewSessionId, profileId);
    else await switchSharedProfile(profileId);
  };
  const viewSessionIdRef = useRef(viewSessionId);
  viewSessionIdRef.current = viewSessionId;
  /** No session is open yet: the first message creates one with the composer's agent + workspace. */
  const isNewSessionComposer = !selectedSessionId && !viewSessionId;
  const composerDraftId = viewSessionId ?? (
    isNewSessionComposer && !webShell && !isolatedConversation ? NEW_SESSION_DRAFT_ID : null
  );
  const [newSessionAgents, setNewSessionAgents] = useState<AgentType[]>([activeAgentType]);
  const [newSessionViewingAgent, setNewSessionViewingAgent] = useState<AgentType>(activeAgentType);
  const [createWorktree, setCreateWorktree] = useState(!serverConversation && autoCreateWorktree);
  useEffect(() => {
    if (!isNewSessionComposer) return;
    setNewSessionAgents([activeAgentType]);
    setNewSessionViewingAgent(activeAgentType);
  }, [activeAgentType, focusComposerNonce, isNewSessionComposer]);
  useEffect(() => {
    if (isNewSessionComposer) setCreateWorktree(autoCreateWorktree);
  }, [autoCreateWorktree, focusComposerNonce, isNewSessionComposer]);
  const parallel = useParallelSessions({
    sessionId: viewSessionId,
    agentStore,
    onSelect: onParallelSessionSelected,
    profileId: activeProfileId || undefined,
    onQueueState: (state, id) => applySessionQueueState(state, id),
  });
  useEffect(() => {
    if (!viewSessionId || sessionSummary?.id === viewSessionId || !parallel.group || !onParallelSessionSelected) return;
    const member = parallel.group.members.find(item => item.id === viewSessionId);
    // A newly discovered native workspace may not be in this client's sidebar cache yet.
    // The persisted association still owns a creation receipt for the selected session.
    if (member) void onParallelSessionSelected(member);
  }, [viewSessionId, sessionSummary?.id, parallel.group, onParallelSessionSelected]);
  const isParallelComposer = Boolean(parallel.group) || (isNewSessionComposer && newSessionAgents.length > 1);
  const [occupiedRecoveries, setOccupiedRecoveries] = useState<OccupiedRecoveryRegistry>({});
  const occupiedRecoveriesRef = useRef<OccupiedRecoveryRegistry>({});
  const commitOccupiedRecovery = useCallback((
    next: OccupiedSessionRecovery | undefined,
    sessionIdToClear?: string,
  ) => {
    const updated = next
      ? storeOccupiedRecovery(occupiedRecoveriesRef.current, next)
      : sessionIdToClear
        ? clearOccupiedRecovery(occupiedRecoveriesRef.current, sessionIdToClear)
        : occupiedRecoveriesRef.current;
    occupiedRecoveriesRef.current = updated;
    setOccupiedRecoveries(updated);
  }, []);
  const occupiedRecovery = findOccupiedRecovery(occupiedRecoveries, viewSessionId);
  const [isForkingSession, setIsForkingSession] = useState(false);
  const [forkingMessageId, setForkingMessageId] = useState<string | null>(null);
  const completedForkInFlightRef = useRef(false);
  const [codexReleaseState, setCodexReleaseState] = useState<"idle" | "releasing" | "released">("idle");
  const [browserLiveOpen, setBrowserLiveOpen] = useState(false);
  const [browserLiveOpened, setBrowserLiveOpened] = useState(false);
  useEffect(() => { if (browserLiveOpen) setBrowserLiveOpened(true); }, [browserLiveOpen]);

  // Web Shell：外壳页签栏的「远程桌面」按钮经 postMessage → web-shell-live 桥
  // 转成 window CustomEvent，这里收到后打开浏览器直播面板。
  useEffect(() => {
    if (!isWebShell() || !window.browserLiveApi) return;
    const open = () => {
      const host = webWorkspaceHostWindow();
      if (host) {
        host.postMessage({ type: WEB_SHELL_OPEN_BROWSER_LIVE_TYPE }, location.origin);
      } else setBrowserLiveOpen(true);
    };
    window.addEventListener(OPEN_BROWSER_LIVE_EVENT, open);
    return () => window.removeEventListener(OPEN_BROWSER_LIVE_EVENT, open);
  }, []);

  const [directCompatibilitySessionId, setDirectCompatibilitySessionId] = useState<string | null>(null);
  const [compatibilityFailure, setCompatibilityFailure] = useState<string | null>(null);
  const composerRoute = resolveSessionComposerRoute(selectedSessionId, sessionSummary, isNewSessionComposer ? newSessionViewingAgent : activeAgentType);
  const composerAgentType = composerRoute.agentType;
  const [engineRecovery, setEngineRecovery] = useState<{
    viewedSessionId: string; recovery: NonNullable<SessionHistoryDetail["engineSwitchRecovery"]>;
  } | null>(null);
  const activeEngineRecovery = engineRecovery?.viewedSessionId === viewSessionId ? engineRecovery.recovery : undefined;
  const canSwitchSessionEngine = !isNewSessionComposer && !isParallelComposer
    && !activeEngineRecovery && !mobileBot && !desktopBot
    && Boolean(sessionSummary);

  const [error, setError] = useState<string | null>(null);
  const [mcpWarning, setMcpWarning] = useState<{ sessionId: string; label: string } | null>(null);
  const { switchingEngine, switchEngine, sessionReloadGeneration, setSessionReloadGeneration } = useSessionEngineSwitch({
    sessionSummary, viewSessionId, viewSessionIdRef, onSelectSession, setError,
  });
  const selectSessionRef = useRef(onSelectSession);
  selectSessionRef.current = onSelectSession;

  const isNativeRuntime = composerRoute.ready
    && isNativeRuntimeSelection(sessionSummary, composerRoute.agentType);

  // ── Native runtime model & reasoning-effort picker ──────────────────────
  // The choice is per agent type, lives in localStorage, and rides along with
  // every native run (see startRun); the model list comes from each runtime's
  // own connection via /api/agent/models.
  const nativeModelCatalog = useNativeModelCatalog(composerAgentType, isNativeRuntime, viewSessionId);
  const nativeModels = nativeModelCatalog.models;
  const [prefAgent, setPrefAgent] = useState(composerAgentType);
  const [nativePref, setNativePref] = useState<NativeAgentRunPref>(() => loadNativeRunPref(composerAgentType));
  // A cached catalog can be ready on the first render. Never validate or save
  // the outgoing Agent's preference against the incoming Agent's catalog.
  if (prefAgent !== composerAgentType) {
    setPrefAgent(composerAgentType);
    setNativePref(loadNativeRunPref(composerAgentType));
  }
  const [nativeEffortMenuOpen, setNativeEffortMenuOpen] = useState(false);
  const nativeEffortMenuRef = useRef<HTMLDivElement>(null);
  const modelPickerRef = useRef<ComposerModelPickerHandle>(null);
  useEffect(() => {
    setNativeEffortMenuOpen(false);
  }, [composerAgentType]);
  useEffect(() => {
    if (!nativeEffortMenuOpen) return;
    const onDown = (event: MouseEvent) => {
      if (nativeEffortMenuRef.current && !nativeEffortMenuRef.current.contains(event.target as Node)) {
        setNativeEffortMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [nativeEffortMenuOpen]);
  const updateNativePref = useCallback((patch: NativeAgentRunPref) => {
    setNativePref((prev) => {
      const next = { ...prev, ...patch };
      saveNativeRunPref(composerAgentType, next);
      return next;
    });
  }, [composerAgentType]);
  const runtimeModelOptions = useMemo<ComposerModelOption[]>(() => {
    if (!isNativeRuntime) return [];
    return nativeModels.map((model) => ({
      key: nativeModelKey(model),
      label: model.displayName || model.id,
      model: { id: model.id, ...(model.providerID ? { providerID: model.providerID } : {}) },
      reasoningEfforts: model.reasoningEfforts,
    }));
  }, [isNativeRuntime, nativeModels]);
  const openCodeRuntimeModelGroups = useMemo(
    () => composerAgentType === "opencode" ? groupOpenCodeModels(nativeModels) : [],
    [composerAgentType, nativeModels],
  );
  const nativeModelCatalogReady = nativeModelCatalog.catalogReady;
  const effectiveNativePref = useMemo(
    () => resolveNativeRunPref(nativePref, nativeModels, nativeModelCatalogReady),
    [nativeModels, nativeModelCatalogReady, nativePref],
  );
  useEffect(() => {
    if (effectiveNativePref === nativePref) return;
    setNativePref(effectiveNativePref);
    saveNativeRunPref(composerAgentType, effectiveNativePref);
  }, [composerAgentType, effectiveNativePref, nativePref]);
  const selectedNativeModelKey = effectiveNativePref.model?.id
    ? nativeModelKey(effectiveNativePref.model)
    : "";
  const nativeEffortOptions = useMemo<NativeReasoningEffort[]>(() => {
    if (!isNativeRuntime) return [];
    const selected = selectedNativeModelKey
      ? runtimeModelOptions.find((option) => option.key === selectedNativeModelKey)
      : nativeModels.find(model => model.current);
    return nativeReasoningEffortOptions(composerAgentType, selected?.reasoningEfforts);
  }, [isNativeRuntime, runtimeModelOptions, selectedNativeModelKey, composerAgentType, nativeModels]);
  const activeNativeEffort = effectiveNativePref.reasoningEffort
    && nativeEffortOptions.includes(effectiveNativePref.reasoningEffort)
    ? effectiveNativePref.reasoningEffort
    : undefined;
  const nativeModelPickerReady = runtimeModelOptions.length > 0;
  const [codexModes, setCodexModes] = useState<Record<string, NonNullable<NativeRunOptions["codexMode"]>>>({});
  const codexModeKey = viewSessionId ?? `new:${selectedProjectId ?? workspacePath ?? ""}`;
  const codexMode = composerAgentType === "codex" && !isParallelComposer ? codexModes[codexModeKey] : undefined;
  const toggleCodexPlan = () => setCodexModes(previous => ({
    ...previous, [codexModeKey]: previous[codexModeKey] === "plan" ? "default" : "plan",
  }));

  const composerRunOptions = (attachments?: NativeRunOptions["attachments"]): NativeRunOptions | undefined => {
    if (!isNativeRuntime) {
      if (hasBotModelPicker) return botProfileOverride ? { profileId: botProfileOverride } : {};
      const profileId = !personalAgentModel && activeProfileId;
      return profileId || attachments?.length ? {
        ...(profileId ? { profileId } : {}),
        ...(attachments?.length ? { attachments } : {}),
      } : undefined;
    }
    return {
      ...(supportsNativeModelSelection && nativeModelCatalogReady && effectiveNativePref.model?.id ? { model: effectiveNativePref.model } : {}),
      ...(supportsNativeModelSelection && activeNativeEffort ? { reasoningEffort: activeNativeEffort } : {}),
      ...(codexMode ? { codexMode } : {}),
      ...(attachments?.length ? { attachments } : {}),
    };
  };

  const hasDurableMessageQueue = sessionSummary?.messageQueueVersion === 1;
  const canSteerQueuedMessages = supportsMidTurnSteering(sessionSummary?.agentType);
  const [nativeRunObservation, setNativeRunObservation] = useState<NativeRunObservation | null>(null);
  const isDesktopDeepSeekSession = sessionSummary?.agentType === "deepseek-harness" && !isWebShell();
  const composerOccupancy = isDesktopDeepSeekSession
    ? resolveNativeSessionOccupancy(sessionSummary, viewSessionId, nativeRunObservation)
    : sessionSummary?.occupancy;
  const pollDeepSeekOccupancy = isDesktopDeepSeekSession && composerOccupancy === "owned-externally";
  const compatibilityStatus = directCompatibilitySessionId === viewSessionId
    ? "direct"
    : compatibilityFailure
      ? "incompatible"
      : sessionSummary?.compatibility?.status;
  const isCompatibilityReadOnly = compatibilityStatus !== undefined && compatibilityStatus !== "direct";
  const isReadOnly = Boolean(activeEngineRecovery) || sessionSummary?.readOnly === true || isCompatibilityReadOnly || (
    sessionSummary && composerOccupancy === "owned-externally"
    && sessionSummary.agentType !== "codex"
    && !canGuideExternalSession(sessionSummary)
  );
  const isOccupiedRecovery = isOccupiedRecoveryVisible(occupiedRecovery, viewSessionId);
  const showOccupiedRecoveryBanner = isOccupiedRecovery
    && occupiedRecovery?.forkSessionId !== viewSessionId;
  const runtimeReady = serverConversation || isConfigured || isNativeRuntime;
  const canCompose = composerRoute.ready
    && runtimeReady
    && !isReadOnly
    && !isOccupiedRecovery
    && codexReleaseState !== "released";
  const runningSubIdsRef = useRef<Set<string>>(new Set());
  /** Tracks what the agent is currently doing: thinking, waiting for tools, or idle */
  const [agentActivity, setAgentActivity] = useState<"idle" | "thinking" | "tools">("idle");
  const agentActivityRef = useRef<"idle" | "thinking" | "tools">("idle");
  const thinkingSessionIdRef = useRef<string | null>(null);
  const beginAgentRunActivity = useCallback((targetSessionId: string) => {
    thinkingSessionIdRef.current = targetSessionId;
    agentActivityRef.current = "thinking";
    setAgentActivity("thinking");
  }, []);
  const observeNativeRun = useCallback((targetSessionId: string, detail: NativeSessionViewState | null | undefined) => {
    if (!detail?.agentType || detail.agentType === "customer-agent" || !detail.status) return;
    const observation = getNativeRunObservation(targetSessionId, detail);
    const terminal = runTerminalBySessionRef.current.get(targetSessionId);
    if (observation.controllableRunId && terminal
      && (terminal._nativeRunId ?? eventRunId(terminal)) === observation.controllableRunId) return;
    setNativeRunObservation(previous => previous?.sessionId === targetSessionId
      && previous.running === observation.running
      && previous.occupancy === observation.occupancy
      && previous.occupancyRevision === observation.occupancyRevision
      && previous.controllableRunId === observation.controllableRunId
      && previous.turnId === observation.turnId
      && previous.startedAt === observation.startedAt
      ? previous : observation);
  }, []);

  const isLocallyRunning = !!(
    viewSessionId
    && (runningSessionId === viewSessionId || runningSubIdsRef.current.has(viewSessionId) || parallel.isRunning(viewSessionId))
  );
  const observedRunId = nativeRunObservation?.sessionId === viewSessionId ? nativeRunObservation.controllableRunId : undefined;
  const shouldQueueMessage = shouldQueueMessageForActiveRun(viewSessionId, isLocallyRunning, nativeRunObservation);
  const canStopRun = shouldQueueMessage;
  const isRunning = parallel.group ? parallel.isRunning(viewSessionId)
    : isNativeRunVisible(sessionSummary, viewSessionId, isLocallyRunning, nativeRunObservation);
  const canInsertQueuedGoal = !!viewSessionId && canCompose && composerOccupancy !== "owned-externally";
  const canSteerQueuedGoals = canInsertQueuedGoal && canSteerQueuedMessages && shouldQueueMessage
    && sessionSummary?.agentType !== "zcode";
  const desktopToolRunId = isRunning && viewSessionId ? desktopToolRuns.get(viewSessionId) : undefined;
  const canShowSessionDesktop = pageActive && sessionDesktopEnabled
    && (!isolatedConversation || (conversationHeaderTargets && desktopWorkspaceActive));
  const sessionDesktop = useSessionDesktopProjection(canShowSessionDesktop ? viewSessionId : null,
    observedRunId && observedRunId !== desktopToolRunId ? undefined : desktopToolRunId);
  const [openMemoryReference, setOpenMemoryReference] = useState<{ sessionId: typeof viewSessionId; id: string; text: string } | null>(null);
  const memoryReference = openMemoryReference?.sessionId === viewSessionId ? openMemoryReference : null;
  useEffect(() => setOpenMemoryReference(null), [viewSessionId]);
  const renderedMessages = useMemo<SessionExecutionMessage[]>(
    () => groupSessionExecutionMessages(ungroupedMessages.map(separateMemoryReference), isRunning),
    [isRunning, ungroupedMessages],
  );
  const transcriptGoalIds = useMemo(
    () => transcriptGoalMessageIds(renderedMessages, [goalState.active, ...goalState.history]
      .filter(goal => goal?.sessionId === viewSessionId)),
    [renderedMessages, goalState.active, goalState.history, viewSessionId],
  );
  const turnResults = useMemo(() => new Map(sessionTurnResults(renderedMessages, isRunning)
    .map(turn => [turn.footerId, turn])), [renderedMessages, isRunning]);
  const lastBotUserIndex = personalAgentModel
    ? renderedMessages.reduce((last, message, index) => startsExecutionTurn(message) ? index : last, -1)
    : -1;
  const currentBotResultMessage = desktopBot?.files && renderedMessages.slice(lastBotUserIndex + 1)
    .reverse().find(message => turnResults.has(message.id));
  const currentBotResult = currentBotResultMessage ? turnResults.get(currentBotResultMessage.id) : undefined;
  const visibleTurnChanges = useMemo(() => collectTurnChanges(visibleMessages.flatMap(message => (
    message.executionTrace?.liveMessages ?? [message]
  )), turnWorkspace), [visibleMessages, turnWorkspace]);
  const annotationScopes = useMemo(() => codexAnnotationScopes(renderedMessages), [renderedMessages]);
  const codexTurnDurations = useMemo(() => codexExecutionTurnDurations(renderedMessages), [renderedMessages]);
  const executionBoundaries = useMemo(() => executionInputBoundaries(renderedMessages), [renderedMessages]);
  const runtimeProgress = viewSessionId ? runtimeProgressBySession[viewSessionId] ?? [] : [];
  const nativeSubagents = viewSessionId ? nativeSubagentsBySession[viewSessionId] ?? {} : {};
  const jobRuntimeProgress = runtimeProgress.filter(progress => progress.kind === "background-job");
  const globalRuntimeProgress = latestGlobalRuntimeProgress(runtimeProgress.filter(progress => progress.kind !== "background-job"));

  // Ensure profiles are loaded even if SettingsPanel was never opened
  useEffect(() => { loadFromSystem(); }, []);

  // Load cron tasks on mount
  useEffect(() => {
    if (!conversationApi) return;
    void conversationApi.cronList().then((list) => setCronTasks(list));
  }, []);

  const {
    input, pendingImages, composerDraftRef, setInput, setPendingImages, imageDraftCoordinator,
    preserveNativeImageDraftSessionRef, draftOwnerRef, createdSessionDraftRef,
    preserveNativeDraftRef,
  } = useComposerDraft(composerDraftId, occupiedRecoveriesRef);
  const [creatingSession, setCreatingSession] = useState(false);
  const creatingSessionRef = useRef(false);
  const [effortMenuOpen, setEffortMenuOpen] = useState(false);
  const [permissionMenuOpen, setPermissionMenuOpen] = useState(false);
  const permissionPopup = useMotionPresence(permissionMenuOpen);
  const nativeEffortPopup = useMotionPresence(nativeEffortMenuOpen);
  const effortPopup = useMotionPresence(effortMenuOpen);
  const [permissionMode, setPermissionMode] = useState<ToolPermissionMode>("full-access");
  const [nativePermissions, setNativePermissions] = useState<UnifiedSessionSummary["nativePermissions"]>(sessionSummary?.nativePermissions);
  const usesNativePermissions = !!nativePermissions || usesNativeSessionPermissions(composerAgentType, runtimeHealth);
  const permissionLabel = usesNativePermissions
    ? nativePermissions ? nativePermissionLabel(nativePermissions.currentValue, nativePermissions.options.find(option => option.value === nativePermissions.currentValue)?.label) : "原生权限"
    : PERMISSION_OPTIONS.find(option => option.value === permissionMode)?.label;
  const [goalMode, setGoalMode] = useState(false);
  const supportsNativeGoal = composerAgentType === "deepseek-harness" && sessionSummary?.nativeGoalSupported !== false;
  const supportsNativeModelSelection = sessionSummary?.nativeModelSelectionSupported !== false;
  const nativeGoal = useNativeSessionGoal(viewSessionId, supportsNativeGoal);
  const canComposeNativeGoal = supportsNativeGoal && composerRoute.ready && runtimeReady && !isCompatibilityReadOnly && !activeEngineRecovery;
  const canSubmitComposer = isParallelComposer
    ? composerRoute.ready && !parallel.submitting
    : canCompose;
  const canEditComposer = canSubmitComposer || (isNewSessionComposer && isolatedConversation);
  const composerScopeRef = useRef("");
  composerScopeRef.current = JSON.stringify([composerAgentType, selectedProjectId, viewSessionId]);
  const nativePermissionPendingRef = useRef(false);
  const [isSavingPermission, setIsSavingPermission] = useState(false);
  const effortMenuRef = useRef<HTMLDivElement>(null);
  const permissionMenuRef = useRef<HTMLDivElement>(null);
  const applySessionQueueState = useCallback((state: SessionGoalState, targetSessionId: string) => {
    const viewedSessionId = selectedSessionIdRef.current || sessionIdRef.current;
    if (targetSessionId === viewedSessionId) {
      setGoalState(projectSessionGoals(state) as SessionGoalState);
      if (
        state.active?.kind === "message"
        && thinkingSessionIdRef.current !== targetSessionId
      ) {
        beginAgentRunActivity(targetSessionId);
      }
      // A terminal event may arrive while browsing an older turn. Keep that
      // transcript and scroll anchor intact until the user returns to latest.
      if (historyWindowModeRef.current === "anchored") return;
    }

    const current = getMessagesForSession(targetSessionId);
    setMessages(
      reconcileDurableQueuedMessages(current, state),
      targetSessionId,
    );
  }, [beginAgentRunActivity, getMessagesForSession, setMessages]);

  // Close the reasoning-effort menu on outside click
  useEffect(() => {
    if (!effortMenuOpen) return;
    const onDown = (event: MouseEvent) => {
      if (effortMenuRef.current && !effortMenuRef.current.contains(event.target as Node)) {
        setEffortMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [effortMenuOpen]);

  useEffect(() => {
    if (!permissionMenuOpen) return;
    const onDown = (event: MouseEvent) => {
      if (permissionMenuRef.current && !permissionMenuRef.current.contains(event.target as Node)) {
        setPermissionMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [permissionMenuOpen]);

  useEffect(() => {
    setPermissionMenuOpen(false);
  }, [composerAgentType, viewSessionId]);
  useEffect(() => {
    setPermissionMode(normalizePermissionMode(sessionSummary?.permissionMode));
    setNativePermissions(sessionSummary?.nativePermissions);
  }, [isNativeRuntime, selectedSessionId, sessionSummary?.permissionMode, sessionSummary?.nativePermissions]);
  const [restoredRunError, setRestoredRunError] = useState<{ sessionId: string; message: string } | null>(null);
  const [cancellationTimeoutSessionId, setCancellationTimeoutSessionId] = useState<string | null>(null);
  const [sessionLoadError, setSessionLoadError] = useState<string | null>(null);
  const historicalRunError = restoredRunError?.sessionId === viewSessionId ? restoredRunError.message : null;
  const displayedError = sessionLoadError || error || historicalRunError;
  const [previewedMessageImage, setPreviewedMessageImage] = useState<MessageImagePreview | null>(null);
  const seenNativeEventKeysRef = useRef<Set<string>>(new Set());
  const runTerminalBySessionRef = useRef(new Map<string, StreamEvent>());
  const selectedSessionIdRef = useRef<string | null>(selectedSessionId ?? null);
  const historySession = {
    conversationApi, agentStore, selectedSessionId, selectedSessionIdRef, sessionSummary,
    viewSessionId, isWorkspaceWelcome,
  };
  const {
    historyWindowModeRef, historyWindowMode, isInitialHistoryLoading, sessionLoadGenerationRef,
    setHasLatestHistoryUpdates, historyRequestsRef, historyAgentType, nextAutoScrollRef,
    messagesScrollRef, returnToLatestHistory, autoFollowRef, fetchToolResult, handleHistoryScroll,
    loadOlderHistoryRef, historyPullGestureRef, isLoadingOlderHistory, olderHistoryError,
    loadOlderHistory, loadNewerHistory, showInitialHistoryLoading, loadToolResult, loadCodexExecutionTrace,
    followRestoredTrace, queryIndex, activateQuery, activeQueryMessageId, loadingQueryMessageId,
    hasLatestHistoryUpdates, isLoadingNewerHistory, isReturningLatestHistory, showJumpToBottom,
    scrollToLatestMessages,
    sync: historySync,
  } = useHistoryWindow({
    ...historySession,
    input, sessionNavigationPending, visibleMessages, rememberSessionPlan, composerDraftRef,
    setError,
  });
  const executionActivity = useMemo(
    () => sessionExecutionActivity(renderedMessages, isRunning && historyWindowMode === "latest"),
    [historyWindowMode, isRunning, renderedMessages],
  );
  const botExecution = historyWindowMode === "latest" && !sessionNavigationPending ? desktopBot?.execution : null;
  const botCompactions = useMemo(() => botExecution
    ? renderedMessages.slice(lastBotUserIndex + 1).filter(message => message.isCompactionSummary)
    : [], [botExecution, renderedMessages, lastBotUserIndex]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const skillMirrorRef = useRef<HTMLDivElement>(null);
  const [composerSkills, setComposerSkills] = useState<{ scope: string; labels: ComposerSkillLabel[] }>();
  const composerScope = composerScopeRef.current;
  const skillProjection = projectComposerSkills(input, composerSkills?.scope === composerScope ? composerSkills.labels : []);
  const hasStyledSkills = skillProjection.tokens.length > 0;
  const hasStyledReferences = skillProjection.tokens.some(token => token.referenceKind);
  const syncSkillMirror = useCallback(() => {
    const input = inputRef.current;
    const mirror = skillMirrorRef.current;
    if (!input || !mirror) return;
    mirror.style.width = `${input.clientWidth}px`;
    mirror.style.transform = `translate(${-input.scrollLeft}px, ${-input.scrollTop}px)`;
  }, []);
  useLayoutEffect(syncSkillMirror, [syncSkillMirror, skillProjection.value]);
  useLayoutEffect(() => {
    if (!hasStyledSkills || !inputRef.current) return;
    const observer = new ResizeObserver(syncSkillMirror);
    observer.observe(inputRef.current);
    return () => observer.disconnect();
  }, [hasStyledSkills, syncSkillMirror]);
  const lastComposerFocusNonceRef = useRef(0);
  useEffect(() => {
    const input = inputRef.current;
    if (!focusComposerNonce || focusComposerNonce === lastComposerFocusNonceRef.current || !desktopWorkspaceActive || !input || input.disabled) return;
    lastComposerFocusNonceRef.current = focusComposerNonce;
    input.focus();
  }, [canEditComposer, desktopWorkspaceActive, focusComposerNonce]);
  const pickerAnchorRef = useRef<HTMLDivElement>(null);
  const slashMenuRef = useRef<HTMLDivElement>(null);
  const mentionMenuRef = useRef<HTMLDivElement>(null);
  const [agents, setAgents] = useState<Array<{id: string; name: string; description: string; isActive?: boolean}>>([]);
  const [skills, setSkills] = useState<ComposerSkillOption[]>();
  /** List of agents selected via @mention — sent in order */
  const [pendingAgents, setPendingAgents] = useState<Array<{id: string; name: string}>>([]);
  const attachments = useComposerAttachments({
    conversationApi, composerScopeRef, composerDraftRef, input, pendingImages, pendingAgents, setPendingImages,
    canSubmitComposer, canPaste: desktopWorkspaceActive && pageActive && !sessionNavigationPending,
    canSwitchVisionProfile: webShell && !isNativeRuntime && !personalAgentModel,
    selectedProfile, profiles, switchActiveProfile, setError, personalAgentModel: Boolean(personalAgentModel),
    goalMode, runtimeHealth,
    targets: parallel.group
      ? parallel.group.members.filter(member => parallel.recipients.includes(member.id)).map(member => member.agentType)
      : isParallelComposer ? newSessionAgents : [composerAgentType],
    uploadTarget: JSON.stringify([composerScope, goalMode, parallel.recipients, newSessionAgents]),
  });
  const {
    attachedFiles, pendingImageReads, sendingAttachmentsRef, restorePromptAttachments,
    setAttachedFiles, handleChatPaste, handleComposerDragOver, handleComposerDrop,
    handleFileAttach, uploadPercent,
  } = attachments;
  const [atQuery, setAtQuery] = useState<string | null>(null);
  const [slashToken, setSlashToken] = useState<ComposerSlashToken | null>(null);
  const [composerMenuIndex, setComposerMenuIndex] = useState(0);
  const predictionReady = canSubmitComposer && !isParallelComposer && !displayedError && !shouldQueueMessage
    && !sessionNavigationPending && !creatingSession && !isRunning && !goalMode && codexMode !== "plan" && !pendingQuestionMessages.length && historyWindowMode === "latest"
    && !input && !attachedFiles.length && !pendingImages.length && !pendingImageReads && !pendingAgents.length;
  const latestTurnId = useMemo(() => latestPredictionTurn(visibleMessages), [visibleMessages]);
  const prediction = useComposerPrediction(viewSessionId, predictionReady && pageActive,
    settledSessionHistory?.sessionId === viewSessionId && !isInitialHistoryLoading ? latestTurnId : undefined);
  const slashCommand = slashToken !== null && input[slashToken.start] === "/";
  const hasSkillMessages = useMemo(() => visibleMessages.some(message =>
    message.role === "user" && hasMessageSkillCommand(message.content),
  ), [visibleMessages]);
  const loadLocalSkills = slashCommand || (hasSkillMessages && !skills);
  useEffect(() => {
    if (!loadLocalSkills || !conversationApi?.listSkills) return;
    let cancelled = false;
    void conversationApi.listSkills().then(list => {
      if (!cancelled) setSkills((list as Array<ComposerSkillOption & { enabled?: boolean }>)
        .filter(skill => skill.name && skill.enabled !== false));
    }).catch((error: unknown) => console.error("[listSkills]", error));
    return () => { cancelled = true; };
  }, [loadLocalSkills]);
  const codexComposer = useCodexComposerCatalog(
    sessionSummary?.cwd || workspacePath || "",
    composerAgentType === "codex" && slashToken !== null,
    composerAgentType === "codex" ? atQuery : null,
    composerAgentType === "codex" && hasSkillMessages,
  );
  const messageSkills = useMemo(() => ({
    slash: indexComposerSkills([...codexComposer.skills, ...(skills ?? [])]),
    dollar: indexComposerSkills(codexComposer.skills),
  }), [codexComposer.skills, skills]);
  useEffect(() => {
    setAtQuery(null);
    setSlashToken(null);
    setComposerMenuIndex(0);
  }, [composerAgentType, selectedProjectId, viewSessionId]);

  // Track which session the current agent run belongs to
  const runningSessionRef = useRef<string | null>(null);
  // Track whether the user aborted the current run (skip queue processing)
  const abortRef = useRef(false);
  // Runs started by this renderer drain their queue in startRun's finally
  // block. Goal runs and refresh-recovered runs need terminal-event draining.
  const managedRunSessionsRef = useRef<Set<string>>(new Set());
  const queuedRunDrainTimersRef = useRef<Map<string, number>>(new Map());
  // A stale browser can try to send while a recovered native run is already
  // active. Keep that original run marked as live when its admission rejects.
  const preserveNativeConflictRef = useRef<Set<string>>(new Set());
  type PendingNativeSendPayload = OccupiedSendPayload & { admitted?: boolean };
  const pendingNativeSendPayloadRef = useRef<Map<string, PendingNativeSendPayload>>(new Map());
  const occupiedRecoveryActionRef = useRef<string | null>(null);
  // Always-current refs for selectedSessionId and sessionId — used inside event
  // handlers that are captured in closures and may outlive React renders.
  const runCompleteContextRef = useRef({ onRunComplete, selectedProjectId });
  const sessionIdRef = useRef<string | null>(null);
  // Child trace effects can start loading as soon as the new session commits.
  useLayoutEffect(() => { selectedSessionIdRef.current = selectedSessionId ?? null; }, [selectedSessionId]);
  useEffect(() => {
    runCompleteContextRef.current = { onRunComplete, selectedProjectId };
  }, [onRunComplete, selectedProjectId]);
  useEffect(() => { sessionIdRef.current = sessionId; }, [sessionId]);
  useEffect(() => () => {
    for (const timer of queuedRunDrainTimersRef.current.values()) window.clearTimeout(timer);
    queuedRunDrainTimersRef.current.clear();
  }, []);
  const loadGoalState = useCallback(async (targetSessionId?: string | null) => {
    const id = targetSessionId || selectedSessionIdRef.current || sessionIdRef.current;
    if (!id || !conversationApi?.getSessionGoals) {
      setGoalState({ active: null, queued: [], history: [] });
      return;
    }
    try {
      const state = await conversationApi.getSessionGoals(id);
      applySessionQueueState(state, id);
      if (state.active) {
        runningSessionRef.current = id;
        setRunningSession(id);
      }
    } catch (goalError) {
      if (selectedSessionIdRef.current !== id) return;
      const error = goalError as { status?: number; code?: string; message?: string } | null;
      if (error?.status === 404 || error?.code === "SESSION_NOT_FOUND" || /CA session not found$/i.test(error?.message ?? "")) {
        // Queue metadata can be missing independently of the session itself.
        const detail = await conversationApi.getSession(id, { view: "core", limit: 1 }).catch(() => undefined);
        if (selectedSessionIdRef.current !== id) return;
        if (detail === null) { onSessionNotFoundRef.current?.(id); return; }
        setError("会话队列暂不可用");
        return;
      }
      setError(goalError instanceof Error ? goalError.message : "目标状态加载失败");
    }
  }, [applySessionQueueState, setRunningSession]);
  useEffect(() => {
    void loadGoalState(viewSessionId);
  }, [viewSessionId, loadGoalState]);
  const updateAgentActivity = useCallback((next: "idle" | "thinking" | "tools") => {
    const activitySessionId = selectedSessionIdRef.current || sessionIdRef.current;
    if (
      next !== "idle"
      && thinkingSessionIdRef.current !== activitySessionId
    ) {
      thinkingSessionIdRef.current = activitySessionId;
    } else if (next === "idle") {
      thinkingSessionIdRef.current = null;
    }
    agentActivityRef.current = next;
    setAgentActivity(next);
  }, []);
  useEffect(() => {
    setIsForkingSession(false);
    setCodexReleaseState("idle");
    setCancellationTimeoutSessionId(null);
    setPreviewedMessageImage(null);
  }, [selectedSessionId]);

  useEffect(() => {
    if (!conversationApi) return;
    void conversationApi.listAgentDefs().then((list) => setAgents(list as Array<{id: string; name: string; description: string; isActive?: boolean}>));
  }, []);

  const filteredAgents = atQuery === null ? [] : agents.filter(a =>
    a.isActive && (atQuery === "" || a.name.toLowerCase().includes(atQuery.toLowerCase()))
  );

  const standaloneCommand = slashCommand && !input.slice(0, slashToken.start).trim() && !input.slice(slashToken.end).trim();
  const commands: ComposerChoice[] = [
    { name: "goal", description: "目标模式：持续推进当前目标，后续目标自动排队" },
    { name: "compact", description: "主动压缩当前会话上下文，并在下轮重新注入环境" },
    { name: "loop", description: "定时任务：/loop 5m 任务 | list | pause/resume/delete <id> | stop" },
  ];
  if (composerAgentType === "codex" && !isParallelComposer) {
    commands.push({ name: "review", description: "审查未提交变更，可用 /review --base <分支> 比较" });
    if (standaloneCommand && !canStopRun) {
      commands.push({
        name: "plan", description: codexMode === "plan" ? "关闭 Codex 计划模式" : "开启 Codex 计划模式",
        action: () => { toggleCodexPlan(); inputRef.current?.focus(); },
      });
    }
  }
  if (standaloneCommand) {
    if (!isParallelComposer && (isNativeRuntime ? supportsNativeModelSelection && nativeModelPickerReady : profiles.length > 0)) {
      commands.push({ name: "model", description: "选择当前模型", action: () => modelPickerRef.current?.showPicker() });
    }
    if (!isParallelComposer && (isNativeRuntime ? nativeEffortOptions.length > 0 : profiles.length > 0) && !canStopRun) {
      commands.push({ name: "reasoning", description: "选择推理强度", action: () => {
        if (isNativeRuntime) setNativeEffortMenuOpen(true);
        else setEffortMenuOpen(true);
      } });
    }
    if (viewSessionId && !isSavingPermission && (!usesNativePermissions || (nativePermissions?.options.length && conversationApi?.setSessionNativePermissionPreset))) {
      commands.push({ name: "permissions", description: "选择会话权限", action: () => setPermissionMenuOpen(true) });
    }
    commands.push({ name: "attach", description: "添加附件或图片", action: () => fileInputRef.current?.click() });
  }
  const slashQuery = slashToken?.query.toLowerCase();
  const slashChoices = new Map<string, ComposerChoice>();
  if (slashQuery !== undefined) {
    if (slashCommand) for (const command of commands) slashChoices.set(command.name, command);
    for (const skill of (slashCommand ? messageSkills.slash : messageSkills.dollar).values()) {
      if (!slashChoices.has(skill.name)) slashChoices.set(skill.name, { ...skill, isSkill: true });
    }
  }
  const filteredSkills = slashQuery === undefined ? [] : [...slashChoices.values()].filter(choice =>
    choice.name.toLowerCase().includes(slashQuery)
    || (choice.isSkill && composerSkillName(choice).toLowerCase().includes(slashQuery)),
  );
  const pickerOptionCount = atQuery !== null ? filteredAgents.length + codexComposer.files.length : filteredSkills.length;
  const activeComposerOption = Math.min(composerMenuIndex, pickerOptionCount - 1);
  const slashMenuPosition = useComposerPopoverPosition(filteredSkills.length > 0, pickerAnchorRef, slashMenuRef, {
    matchAnchorWidth: true,
    maxHeight: 320,
  });
  const mentionMenuPosition = useComposerPopoverPosition(atQuery !== null && pickerOptionCount > 0, pickerAnchorRef, mentionMenuRef, {
    matchAnchorWidth: true,
    maxHeight: 320,
  });
  useEffect(() => {
    const menu = atQuery !== null ? mentionMenuRef.current : slashMenuRef.current;
    menu?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
  }, [activeComposerOption, atQuery, slashToken]);

  const selectAgent = (agent: {id: string; name: string}) => {
    // Add agent to pending list (avoid duplicates)
    setPendingAgents(prev =>
      prev.find(a => a.id === agent.id) ? prev : [...prev, agent]
    );
    setInput(prev => atQuery === null ? prev : prev.slice(0, -atQuery.length - 1));
    setAtQuery(null);
    setTimeout(() => inputRef.current?.focus(), 0);
  };

  const removePendingAgent = (id: string) => {
    setPendingAgents(prev => prev.filter(a => a.id !== id));
  };

  const placeComposerCaret = (projection: ComposerSkillProjection, start: number, end = start, focus = false) => {
    requestAnimationFrame(() => {
      const element = inputRef.current;
      if (!element || composerScopeRef.current !== composerScope || element.value !== projection.value) return;
      if (focus) element.focus({ preventScroll: true });
      element.setSelectionRange(composerDisplayOffset(projection, start), composerDisplayOffset(projection, end));
      if (element.selectionStart === element.value.length) element.scrollTop = element.scrollHeight;
      syncSkillMirror();
    });
  };

  const canQuote = canEditComposer && !isReadOnly && desktopWorkspaceActive && !sessionNavigationPending && uploadPercent === null;
  const quoteText = (text: string) => {
    const textarea = inputRef.current;
    if (!canQuote || !textarea || textarea.disabled || sendingAttachmentsRef.current || !text.trim()) return false;
    const next = appendMessageQuote(input, text);
    setAtQuery(null);
    setSlashToken(null);
    setInput(next);
    textarea.focus({ preventScroll: true });
    placeComposerCaret(projectComposerSkills(next, skillProjection.tokens), next.length);
    return true;
  };

  const selectSkill = (skill: ComposerChoice) => {
    if (!slashToken) return;
    if (skill.action) {
      setInput("");
      setComposerSkills(undefined);
      setSlashToken(null);
      skill.action();
      return;
    }
    const completion = completeComposerSlashToken(input, slashToken, skill.name);
    const labels = skillProjection.tokens
      .filter(token => token.start + token.command.length <= slashToken.start || token.start >= slashToken.end)
      .map(token => ({
        ...sourceComposerLabel(token),
        start: token.start >= slashToken.end ? token.start + skill.name.length + 1 - (slashToken.end - slashToken.start) : token.start,
      }));
    if (skill.isSkill) {
      labels.push({
        start: slashToken.start,
        command: input[slashToken.start] + skill.name,
        label: composerSkillName(skill),
      });
      labels.sort((left, right) => left.start - right.start);
    }
    setComposerSkills({ scope: composerScope, labels });
    setInput(completion.value);
    setSlashToken(null);
    placeComposerCaret(projectComposerSkills(completion.value, labels), completion.caret, completion.caret, true);
  };

  const selectComposerFile = (path: string) => {
    if (atQuery === null) return;
    const start = input.length - atQuery.length - 1;
    const label = composerReferenceLabel(path, start);
    const labels = [...skillProjection.tokens.map(sourceComposerLabel), label];
    const value = input.slice(0, start) + label.command + " ";
    setComposerSkills({ scope: composerScope, labels });
    setInput(value);
    setAtQuery(null);
    placeComposerCaret(projectComposerSkills(value, labels), value.length, value.length, true);
  };

  const updateSlashToken = (value: string, caret: number, selectionEnd: number, labels: readonly ComposerSkillLabel[] = []) => {
    const token = caret === selectionEnd && !labels.some(label => label.start + label.command.length === caret)
      ? readComposerSlashToken(value, caret) ?? (composerAgentType === "codex" ? readComposerSlashToken(value, caret, "$") : null)
      : null;
    setSlashToken(token);
    if (token) setAtQuery(null);
    return token;
  };

  const updateAtQuery = (value: string, caret: number, selectionEnd: number) => {
    const atMatch = caret === value.length && caret === selectionEnd ? value.match(composerAgentType === "codex"
      ? /(?:^|\s)@([^\s@]*)$/
      : /@([\w\u4e00-\u9fff]*)$/) : null;
    setAtQuery(atMatch?.[1] ?? null);
    if (atMatch && atQuery === null && conversationApi) {
      void conversationApi.listAgentDefs().then((list) =>
        setAgents(list as Array<{ id: string; name: string; description: string; isActive?: boolean }>),
      ).catch(() => undefined);
    }
  };

  const handleComposerChange = (value: string, caret = value.length, selectionEnd = caret, labels: readonly ComposerSkillLabel[] = []) => {
    setComposerMenuIndex(0);
    setInput(value);
    const token = updateSlashToken(value, caret, selectionEnd, labels);
    if (token) return;
    updateAtQuery(value, caret, selectionEnd);
  };

  const editComposerText = (value: string, start: number, end: number, restoreSelection = false) => {
    if (!hasStyledSkills) {
      if (composerSkills) setComposerSkills(undefined);
      handleComposerChange(value, start, end);
      return;
    }
    const edited = updateComposerSkillText(skillProjection, value, start, end);
    setComposerSkills(edited.labels.length ? { scope: composerScope, labels: edited.labels } : undefined);
    handleComposerChange(edited.text, edited.caret, edited.selectionEnd, edited.labels);
    const display = projectComposerSkills(edited.text, edited.labels);
    if (restoreSelection || display.value !== value) placeComposerCaret(display, edited.caret, edited.selectionEnd);
  };

  const removeComposerReference = (token: ComposerSkillProjection["tokens"][number]) => {
    if (!canSubmitComposer) return;
    const end = token.displayEnd + (skillProjection.value[token.displayEnd] === " " ? 1 : 0);
    const value = skillProjection.value.slice(0, token.displayStart) + skillProjection.value.slice(end);
    editComposerText(value, token.displayStart, token.displayStart, true);
    requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
  };

  const copyComposerText = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const { selectionStart, selectionEnd, value } = event.currentTarget;
    if (!skillProjection.tokens.some(token => token.displayStart < selectionEnd && token.displayEnd > selectionStart)
        || selectionStart === selectionEnd) return;
    const start = composerSourceOffset(skillProjection, selectionStart);
    const end = composerSourceOffset(skillProjection, selectionEnd, true);
    event.preventDefault();
    event.clipboardData.setData("text/plain", input.slice(start, end));
    if (event.type === "cut") {
      editComposerText(value.slice(0, selectionStart) + value.slice(selectionEnd), selectionStart, selectionStart, true);
    }
  };

  const selectStarterPrompt = (prompt: string) => {
    setComposerSkills(undefined);
    handleComposerChange(prompt);
    setAtQuery(null);
    setSlashToken(null);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const takePrediction = useCallback(() => {
    const textarea = inputRef.current;
    if (!prediction.text || !textarea || textarea.value || composerDraftRef.current.text) return null;
    return prediction.text;
  }, [prediction.text]);

  const acceptPrediction = useCallback(() => {
    const text = takePrediction();
    if (!text) return false;
    setInput(text);
    inputRef.current?.focus({ preventScroll: true });
    return true;
  }, [takePrediction]);

  const sendPrediction = useCallback(() => {
    if (creatingSessionRef.current || sendingAttachmentsRef.current || nativeGoal.pending) return false;
    const text = takePrediction();
    if (!text) return false;
    void submitLatest.current(createComposerSubmission({ text }));
    return true;
  }, [takePrediction, nativeGoal.pending]);

  useLayoutEffect(() => {
    if (!prediction.text || !desktopWorkspaceActive || sessionNavigationPending || pickerOptionCount) return;
    const handlePagePrediction = (event: KeyboardEvent) => {
      const textarea = inputRef.current;
      if ((event.key !== "Tab" && event.key !== "Enter") || !textarea || event.target === textarea) return;
      const action = composerKeyAction(event, { pickerOpen: false, predictionVisible: true, running: false });
      if (action !== "accept-prediction" && action !== "send-prediction") return;
      if (!canAcceptPagePrediction(textarea, event.key)) return;
      const handled = action === "accept-prediction" ? acceptPrediction() : sendPrediction();
      if (handled) event.preventDefault();
    };
    window.addEventListener("keydown", handlePagePrediction);
    return () => window.removeEventListener("keydown", handlePagePrediction);
  }, [prediction.text, desktopWorkspaceActive, sessionNavigationPending, pickerOptionCount, acceptPrediction, sendPrediction]);

  const handleComposerKeyDown = (event: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    const action = composerKeyAction(event, {
      pickerOpen: atQuery !== null || filteredSkills.length > 0,
      pickerOptions: pickerOptionCount,
      predictionVisible: Boolean(prediction.text),
      queueDraft: shouldQueueMessage && !isParallelComposer && !goalMode && canSubmitComposer
        && Boolean(input.trim() || pendingImages.length || attachedFiles.length),
      running: canStopRun,
    });
    if (!action) return;
    event.preventDefault();
    if (action === "dismiss-picker") {
      setAtQuery(null);
      setSlashToken(null);
    } else if (action === "accept-option") {
      if (atQuery === null) selectSkill(filteredSkills[activeComposerOption]);
      else if (activeComposerOption < filteredAgents.length) selectAgent(filteredAgents[activeComposerOption]);
      else selectComposerFile(codexComposer.files[activeComposerOption - filteredAgents.length]);
    } else if (action === "next-option" || action === "previous-option") {
      const offset = action === "next-option" ? 1 : -1;
      setComposerMenuIndex((activeComposerOption + offset + pickerOptionCount) % pickerOptionCount);
    } else if (action === "accept-prediction") {
      acceptPrediction();
    } else if (action === "send-prediction") {
      sendPrediction();
    } else if (action === "dismiss-prediction") {
      prediction.dismiss();
    } else if (action === "abort") {
      handleAbort("keyboard");
    } else if (action === "send") {
      if (!shouldQueueMessage || !event.repeat) void handleSend();
    }
  };

  useEffect(() => {
    if (!desktopWorkspaceActive) setPreviewedMessageImage(null);
  }, [desktopWorkspaceActive]);

  // Global event listener — receives both user-initiated and cron-fired events.
  // handleEvent filters by _sid so only events for the current session are shown.
  useEffect(() => {
    if (!conversationApi) return;
    const unsub = conversationApi.onEvent((event) => handleEventRef.current(event as StreamEvent));
    return unsub;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  const { refreshLatestHistory, codexTraceRefreshSignal } = useSessionHistorySync({
    ...historySession, historySync,
    runningSessionRef, sessionIdRef, setSettledSessionHistory, initialSessionHistory, setError,
    setRestoredRunError, setSessionLoadError, setDirectCompatibilitySessionId,
    setCompatibilityFailure, setPermissionMode, onSessionNotFoundRef, selectSessionRef,
    setEngineRecovery, observeNativeRun, restoreSessionPlan, setNativePermissions,
    managedRunSessionsRef, updateAgentActivity, activeAgentType, sessionReloadGeneration,
    serverConversation, setGoalState, runningSessionId, pageActive, pollDeepSeekOccupancy,
  });
  const scheduleQueuedMessageAfterTerminal = (targetSessionId: string) => {
    if (
      managedRunSessionsRef.current.has(targetSessionId)
      || queuedRunDrainTimersRef.current.has(targetSessionId)
    ) return;

    const timer = window.setTimeout(() => {
      queuedRunDrainTimersRef.current.delete(targetSessionId);
      void (async () => {
        if (managedRunSessionsRef.current.has(targetSessionId)) return;
        try {
          const state = await conversationApi?.getSessionGoals(targetSessionId);
          if (managedRunSessionsRef.current.has(targetSessionId)) return;
          const viewedSid = selectedSessionIdRef.current || sessionIdRef.current;
          if (state && targetSessionId === viewedSid) applySessionQueueState(state, targetSessionId);
          // The native goal coordinator may already have promoted and started
          // another goal. Ordinary queued chat must wait for that queue to end.
          if (state?.active) {
            runningSessionRef.current = targetSessionId;
            if (targetSessionId === viewedSid) {
              abortRef.current = false;
              setError(null);
              setRunningSession(targetSessionId);
            }
            return;
          }

          if (abortRef.current) return;

          const nextQueued = useAgentStore.getState()
            .getMessagesForSession(targetSessionId)
            .find((message) => message.isQueued && !message.isGoal && !message.queueItemId);
          if (!nextQueued) {
            if (runningSessionRef.current === targetSessionId) runningSessionRef.current = null;
            if (useAgentStore.getState().runningSessionId === targetSessionId) setRunningSession(null);
            return;
          }
          updateMessage(nextQueued.id, (message) => ({ ...message, isQueued: false, runOptions: undefined }), targetSessionId);
          void startRun(nextQueued, targetSessionId);
        } catch (queueError) {
          setError(queueError instanceof Error ? queueError.message : "排队消息自动发送失败");
        }
      })();
    }, 150);
    queuedRunDrainTimersRef.current.set(targetSessionId, timer);
  };

  const updatePendingSendState = (targetSessionId: string, sendState?: ChatMessage["sendState"]) => {
    const sessionMessages = useAgentStore.getState().getMessagesForSession(targetSessionId);
    const pendingMessageId = findLatestPendingUserMessageId(sessionMessages);
    if (!pendingMessageId) return;
    updateMessage(pendingMessageId, (message) => ({ ...message, sendState }), targetSessionId);
    if (sendState === "failed") reviseSentPreview(targetSessionId, pendingMessageId);
  };

  const restoreForkRecoveryToComposer = (
    targetSessionId: string,
    recovery: OccupiedSessionRecovery,
  ) => {
    const messageId = occupiedRecoveryMessageId(recovery);
    const sessionMessages = useAgentStore.getState().getMessagesForSession(targetSessionId);
    setMessages(
      sessionMessages.filter((message) => message.id !== messageId),
      targetSessionId,
    );
    writeSessionDraft(targetSessionId, recovery.payload.content);
    void imageDraftCoordinator.save(targetSessionId, recovery.payload.images ?? []);
    if ((selectedSessionIdRef.current || sessionIdRef.current) === targetSessionId) {
      setInput(recovery.payload.content);
      setPendingImages(recovery.payload.images ?? []);
    }
    pendingNativeSendPayloadRef.current.delete(targetSessionId);
    if (preserveNativeImageDraftSessionRef.current === targetSessionId) {
      preserveNativeImageDraftSessionRef.current = null;
    }
    commitOccupiedRecovery(undefined, targetSessionId);
  };

  const clearCompactionProgress = (eventSid?: string) => {
    if (eventSid && !eventSid.startsWith("runtime:")) {
      const current = useAgentStore.getState().runtimeProgressBySession[eventSid] ?? [];
      const remaining = current.filter((progress) => progress.progressId !== CONTEXT_COMPACTION_PROGRESS_ID);
      if (remaining.length !== current.length) setRuntimeProgress(remaining, eventSid);
    }
  };

  const handleEvent = (event: StreamEvent) => {
    // Route by _sid using always-current refs, not stale closure values.
    const viewedSid = selectedSessionIdRef.current || sessionIdRef.current;
    const eventSid = resolveSessionEventTarget(event._sid) ?? undefined;
    // A backing session and its Bot may have different _sid values for the same request.
    if (event.type === "approval_resolved" && event.questionId) setQuestionClosure(event.questionId, "resolved");
    if (isolatedConversation && eventSid && eventSid !== viewedSid && !managedRunSessionsRef.current.has(eventSid)) return;
    if (!eventSid && event.type !== "cron_update") return;
    if (eventSid && event.type === "run_admitted") {
      const pending = pendingNativeSendPayloadRef.current.get(eventSid);
      if (pending) pendingNativeSendPayloadRef.current.set(eventSid, { ...pending, admitted: true });
    }
    if (event._nativeRunId && Number.isSafeInteger(event._nativeSequence)) {
      const key = `${event._nativeRunId}:${event._nativeSequence}`;
      if (seenNativeEventKeysRef.current.has(key)) return;
      seenNativeEventKeysRef.current.add(key);
      if (seenNativeEventKeysRef.current.size > 2_000) {
        seenNativeEventKeysRef.current = new Set([...seenNativeEventKeysRef.current].slice(-1_000));
      }
    }
    const isViewed = !eventSid || eventSid === viewedSid;
    if (!isolatedConversation && eventSid && event._nativeRunId && (event.type === "tool_call" || isRunTerminalEvent(event))) {
      setDesktopToolRuns(current => updateSessionDesktopToolActivity(current, eventSid, event));
    }
    const isAnchoredView = isViewed && historyWindowModeRef.current === "anchored";
    if (eventSid && event.type === "run_unconfirmed") {
      // No receipt is not a terminal event. Release local stream ownership so
      // the history refresh can reconcile the original input even on Codex.
      updatePendingSendState(eventSid, "unconfirmed");
      pendingNativeSendPayloadRef.current.delete(eventSid);
      managedRunSessionsRef.current.delete(eventSid);
      if (preserveNativeImageDraftSessionRef.current === eventSid) {
        preserveNativeImageDraftSessionRef.current = null;
      }
      if (event._preserveActiveRun) {
        preserveNativeConflictRef.current.add(eventSid);
      } else {
        clearRuntimeProgress(eventSid);
        if (isViewed) updateAgentActivity("idle");
      }
      if (isViewed && !isAnchoredView) void refreshLatestHistory(eventSid);
      return;
    }
    const shouldReconcileSend = eventSid?.startsWith("runtime:")
      && (event.type === "run_admitted" || event.type === "done")
      && getMessagesForSession(eventSid).some((message) => (
        message.role === "user" && !message.isQueued && (message.sendState === "failed" || message.sendState === "unconfirmed")
      ));
    if (eventSid && isViewed && (event._nativeRecoveredFromSnapshot || event._ordinaryRecoveredFromSnapshot || shouldReconcileSend)) {
      // A lost admission response can mark an accepted input as failed.
      // Confirm the specific input against persisted history before clearing it.
      void refreshLatestHistory(eventSid);
    }
    let runTerminal: StreamEvent | undefined;
    if (eventSid && isRunTerminalEvent(event)) {
      let first = runTerminalBySessionRef.current.get(eventSid);
      const runId = eventRunId(event);
      const persisted = runId
        ? getMessagesForSession(eventSid).find((message) => message.presentation?.runResult?.runId === runId)?.presentation?.runResult
        : undefined;
      if (!first && persisted) {
        first = { type: persisted.status === "failed" || persisted.status === "interrupted" ? "error" : "done", result: persisted };
      }
      runTerminal = firstRunTerminalEvent(first, event);
      runTerminalBySessionRef.current.set(eventSid, runTerminal);
      if (!isAnchoredView) {
        const resultEvent = authoritativeRunResultEvent(runTerminal, event);
        applyRunResult(resultEvent, eventSid);
      }
    }
    if (isAnchoredView) {
      setHasLatestHistoryUpdates(true);
      if (shouldDeferAnchoredSessionEvent(event.type)) return;
    }
    if (
      eventSid
      && ["run_admitted", "thinking", "text_chunk", "reasoning_summary_delta", "runtime_progress", "tool_call", "todo_update", "done"].includes(event.type)
    ) {
      updatePendingSendState(eventSid);
    }
    if (
      eventSid && isViewed && !event._preserveActiveRun
      && ["done", "error", "turn_aborted"].includes(event.type)
    ) {
      const finishedRunId = runTerminal ? event._nativeRunId ?? eventRunId(event) : undefined;
      if (finishedRunId) {
        setNativeRunObservation(previous => previous?.sessionId === eventSid && previous.controllableRunId === finishedRunId
          ? { sessionId: eventSid, running: false }
          : previous);
      }
      if (!managedRunSessionsRef.current.has(eventSid)) {
        const context = runCompleteContextRef.current;
        void context.onRunComplete?.(context.selectedProjectId ?? null, eventSid);
      }
    }
    if (event.type === "runtime_progress" && event.progressId === "mcp:startup-warning") {
      if (isViewed && eventSid && event.label) setMcpWarning({ sessionId: eventSid, label: event.label });
      return;
    }
    switch (event.type) {
      case "run_admitted":
        if (eventSid) runTerminalBySessionRef.current.delete(eventSid);
        if (isViewed) {
          prediction.dismiss();
          setMcpWarning(null);
          setRestoredRunError(null);
          updateAgentActivity("thinking");
          if (eventSid && !managedRunSessionsRef.current.has(eventSid)) void refreshLatestHistory(eventSid);
        }
        if (eventSid && historyAgentType(eventSid) === "codex") {
          applyRuntimeProgress({ progressId: "codex:status", phase: "thinking", label: "正在思考" }, eventSid);
        }
        if (eventSid && cancellationTimeoutSessionId === eventSid) {
          setCancellationTimeoutSessionId(null);
          if (isViewed) setError(null);
        }
        if (eventSid) {
          const currentRecovery = findOccupiedRecovery(occupiedRecoveriesRef.current, eventSid);
          if (currentRecovery) {
            if (occupiedRecoveryActionRef.current === currentRecovery.token) {
              occupiedRecoveryActionRef.current = null;
            }
            commitOccupiedRecovery(undefined, eventSid);
          }
          if (isViewed && draftOwnerRef.current === eventSid) {
            const draft = composerDraftRef.current;
            writeSessionDraft(eventSid, draft.text);
            void imageDraftCoordinator.save(eventSid, draft.images);
          } else {
            clearSessionDraft(eventSid);
            void imageDraftCoordinator.clear(eventSid);
          }
          if (preserveNativeImageDraftSessionRef.current === eventSid) {
            preserveNativeImageDraftSessionRef.current = null;
          }
        }
        break;
      case "context_usage":
        if (event.usage && "segments" in event.usage) {
          setContextUsage(event.usage, eventSid);
          clearCompactionProgress(eventSid);
        }
        break;
      case "text_chunk":
      case "reasoning_summary_delta":
      case "runtime_progress":
      case "native_subagent_update": {
        const activity = applySessionOutput(event, eventSid,
          eventSid ? historyAgentType(eventSid) : undefined, agentStore.getState());
        if (isViewed && activity) updateAgentActivity(activity);
        break;
      }
      case "tool_call":
        if (isViewed) {
          updateAgentActivity("tools");
        }
        // The CA receipt uses the child session as its identity. Keeping the
        // tool attempt also lets the Agents page show dispatch failures.
        // ask_user is handled by the subsequent "ask_user" event with its own card.
        // show_widget is handled by the subsequent "show_widget" event with its own card.
        if (event.toolCall && (event.toolCall.name !== "dispatch_agent" || presentsCustomerAgentDispatch)
          && event.toolCall.name !== "ask_user" && event.toolCall.name !== "show_widget") {
          // Capture the baseline before pending write arguments enter the message projection.
          if (eventSid && sessionPlansRef.current[eventSid] === undefined) {
            sessionPlansRef.current[eventSid] = latestSessionPlan(getMessagesForSession(eventSid));
          }
          const native = eventSid && (event.nativeMessageId || historyAgentType(eventSid) === "copilot")
            ? applyNativeLiveMessage(getMessagesForSession(eventSid), { type: "tool_call", toolCall: event.toolCall, turnId: event.turnId, nativeMessageId: event.nativeMessageId, nativeParentMessageId: event.nativeParentMessageId })
            : null;
          if (native) setMessages(native, eventSid);
          else if (eventSid && event.turnId && historyAgentType(eventSid) === "codex") {
            applyCodexExecutionEvent(event.turnId, {
              type: "tool_call",
              toolCall: event.toolCall,
              turnId: event.turnId,
            }, eventSid);
          } else addMessage({
            id: crypto.randomUUID(),
            role: "assistant",
            content: "",
            toolCalls: [{
              id: event.toolCall.id,
              name: event.toolCall.name,
              arguments: event.toolCall.arguments,
            }],
            timestamp: Date.now(),
          }, eventSid);
        }
        break;
      case "tool_result":
        if (event.result && "toolCallId" in event.result) {
          const planUpdate = eventSid ? successfulSessionPlanUpdate(getMessagesForSession(eventSid), event.result) : null;
          if (eventSid && planUpdate) rememberSessionPlan(eventSid, planUpdate.plan,
            !event._nativeRecoveredFromSnapshot, sessionPlansRef.current[eventSid] ?? planUpdate.previous);
          if (eventSid && event.turnId && historyAgentType(eventSid) === "codex") {
            applyCodexExecutionEvent(event.turnId, {
              type: "tool_result",
              result: event.result,
              turnId: event.turnId,
            }, eventSid);
          } else {
            updateToolResult(event.result.toolCallId, event.result.content, event.result.isError, eventSid);
          }
        }
        break;
      case "todo_update":
        if (event.todos) {
          setTodos(event.todos);
          if (eventSid) rememberSessionPlan(eventSid, event.todos, !event._nativeRecoveredFromSnapshot);
        }
        break;
      case "cron_update":
        if (event.tasks) setCronTasks(event.tasks as CronTask[]);
        break;
      case "agent_dispatch":
        // Show a system hint that a sub-agent is being dispatched
        addMessage({
          id: crypto.randomUUID(),
          role: "assistant",
          content: "",
          toolCalls: [{
            id: crypto.randomUUID(),
            name: "dispatch_agent",
            arguments: { agentName: event.agentName, task: event.task ?? "", subSessionId: event.subSessionId },
          }],
          timestamp: Date.now(),
        }, eventSid);
        // Notify sidebar to load child sessions for this parent
        if (event.subSessionId) {
          runningSubIdsRef.current.add(event.subSessionId);
          const parentSid = runningSessionRef.current || sessionId;
          if (parentSid && onSubSessionCreated) void onSubSessionCreated(parentSid);
        }
        // Toast notification — sub-session started
        onSubAgentEvent?.({ type: 'started', agentName: event.agentName ?? '', task: event.task ?? '', subSessionId: event.subSessionId });
        break;
      case "agent_done":
        if (event.subSessionId) {
          runningSubIdsRef.current.delete(event.subSessionId);
          updateSubAgentStatus(
            event.subSessionId,
            (event.status as "completed" | "failed") ?? "completed",
            event.status === "failed" ? event.error : event.summary,
            eventSid,
          );
        }
        // Toast notification — sub-session finished or errored
        onSubAgentEvent?.({
          type: (event.status === 'failed' ? 'failed' : 'completed'),
          agentName: event.agentName ?? '',
          task: event.task ?? '',
          subSessionId: event.subSessionId,
        });
        break;
      case "agent_progress":
        if (event.subSessionId && event.text) {
          updateSubAgentProgress(event.subSessionId, event.text, eventSid);
        }
        break;
      case "compacted":
        clearCompactionProgress(eventSid);
        addMessage({
          id: crypto.randomUUID(),
          role: "assistant",
          content: event.summary ?? "",
          sourceOrdinals: event.sourceOrdinals,
          isCompactionSummary: true,
          timestamp: Date.now(),
        }, eventSid);
        break;
      case "show_widget": {
        // AgentEvent uses "data" but StreamEvent interface uses "widgetData";
        // IPC forwards the raw AgentEvent, so read from both for safety.
        const widgetData = (event as any).data ?? event.widgetData;
        const widgetMsg = {
          widgetId: event.widgetId!,
          widgetType: event.widgetType!,
          data: widgetData ?? {},
        };
        // If update_id matches an existing message's widget, update it
        const sessionMessages = eventSid ? useAgentStore.getState().getMessagesForSession(eventSid) : useAgentStore.getState().messages;
        const existingMsg = sessionMessages.find((m) => m.widget?.widgetId === widgetMsg.widgetId);
        if (existingMsg) {
          updateMessage(existingMsg.id, (m) => ({
            ...m,
            widget: widgetMsg,
          }), eventSid);
        } else {
          addMessage({
            id: crypto.randomUUID(),
            role: "assistant",
            content: "",
            widget: widgetMsg,
            timestamp: Date.now(),
          }, eventSid);
        }
        break;
      }
      case "ask_user":
        if (event.questionId) {
          const sessionMessages = eventSid
            ? useAgentStore.getState().getMessagesForSession(eventSid)
            : useAgentStore.getState().messages;
          if (sessionMessages.some((message) => message.askUser?.questionId === event.questionId)) break;
        }
        addMessage({
          id: `question:${event.questionId}`,
          role: "assistant",
          content: "",
          askUser: {
            questionId: event.questionId ?? "",
            question: event.question ?? "",
            options: event.options,
            fields: event.fields,
            multiSelect: event.multiSelect,
            cancellable: event.cancellable,
            allowFreeText: event.allowFreeText,
            ...(questionEventToolCallId(event) ? { toolCallId: questionEventToolCallId(event) } : {}),
          },
          timestamp: Date.now(),
        }, eventSid);
        break;
      case "approval_resolved": {
        if (!event.questionId) break;
        const sessionMessages = eventSid
          ? useAgentStore.getState().getMessagesForSession(eventSid)
          : useAgentStore.getState().messages;
        const pending = sessionMessages.find((message) => message.askUser?.questionId === event.questionId);
        if (pending) {
          const resolved = event.resolvedQuestion;
          updateMessage(pending.id, (message) => ({
            ...message,
            askUser: message.askUser
              ? { ...message.askUser, answered: resolved?.status !== "cancelled", cancelled: resolved?.status === "cancelled",
                answer: resolved?.answer ?? message.askUser.answer ?? "已处理" }
              : message.askUser,
          }), eventSid);
        }
        break;
      }
      case "text_done": break;
      case "thinking":
        if (isViewed) {
          updateAgentActivity("thinking");
        }
        break;
      case "done":
        if (isViewed) {
          const failure = runTerminal ? terminalRunError(runTerminal) : null;
          setRestoredRunError(failure && eventSid ? { sessionId: eventSid, message: failure } : null);
          if (!failure) setError(null);
        }
        if (eventSid && cancellationTimeoutSessionId === eventSid) {
          setCancellationTimeoutSessionId(null);
          if (isViewed) setError(null);
        }
        if (eventSid && !isAnchoredView) {
          const durationMs = validCompletionDurationMs(event.durationMs);
          const messages = getMessagesForSession(eventSid);
          const completedMessage = runResultTargetMessage(messages, eventRunId(event));
          if (isViewed && !isParallelComposer && !composerDraftRef.current.text && !composerDraftRef.current.images.length
            && !attachedFiles.length && !pendingAgents.length && !goalMode && codexMode !== "plan"
            && !messages.some(message => message.isQueued)) {
            const offer = completedPrediction(event, completedMessage);
            if (offer) prediction.offer({ sessionId: eventSid, ...offer });
          }
          if (completedMessage && (durationMs !== undefined || event.forkPoint || event.composerTurnId)) {
            updateMessage(completedMessage.id, (message) => ({
              ...message,
              presentation: {
                ...message.presentation,
                ...(durationMs !== undefined ? { completionDurationMs: durationMs } : {}),
                ...(event.forkPoint ? { forkPoint: event.forkPoint } : {}),
                ...(event.composerTurnId ? { composerTurnId: event.composerTurnId } : {}),
              },
            }), eventSid);
          }
        }
        clearRuntimeProgress(eventSid);
        // Only clear running state here if no queued messages — otherwise
        // startRun's finally block will chain the next run seamlessly.
        if (eventSid && !getMessagesForSession(eventSid).some(m => m.isQueued && !m.isGoal)) {
          if (runningSessionRef.current === eventSid) runningSessionRef.current = null;
          if (useAgentStore.getState().runningSessionId === eventSid) setRunningSession(null);
        }
        if (isViewed) {
          updateAgentActivity("idle");
        }
        if (eventSid) {
          pendingNativeSendPayloadRef.current.delete(eventSid);
          if (managedRunSessionsRef.current.has(eventSid)) {
            window.setTimeout(() => { void loadGoalState(eventSid); }, 150);
          } else {
            scheduleQueuedMessageAfterTerminal(eventSid);
          }
          // The CA history watcher pauses during a local run. It starts with
          // the current revision on reconnect and may miss the saved answer.
          if (shouldRefreshHistoryAfterDone(historyAgentType(eventSid), serverConversation)) {
            void refreshLatestHistory(eventSid);
          }
        }
        break;
      case "error":
        if (runTerminal && runTerminal !== event) break;
        if (!event._preserveActiveRun) clearRuntimeProgress(eventSid);
        if (eventSid && event.code === "SESSION_OCCUPIED" && !isAnchoredView) {
          const failedMessages = useAgentStore.getState().getMessagesForSession(eventSid);
          const capturedPayload = pendingNativeSendPayloadRef.current.get(eventSid);
          const existingRecovery = findOccupiedRecovery(occupiedRecoveriesRef.current, eventSid);
          const forkRecovery = existingRecovery?.forkSessionId === eventSid
            ? existingRecovery
            : undefined;
          const expectedPayload = capturedPayload ?? existingRecovery?.payload;
          const failedUserMessage = expectedPayload
            ? [...failedMessages].reverse().find(
                (message) => message.role === "user"
                  && !message.isQueued
                  && message.content === expectedPayload.content,
              )
            : isViewed
              ? [...failedMessages].reverse().find(
                  (message) => message.role === "user" && !message.isQueued,
                )
              : undefined;
          const recoveryPayload = expectedPayload ?? (failedUserMessage ? {
            content: failedUserMessage.content,
            images: failedUserMessage.images,
            agentName: failedUserMessage.agentName,
          } : undefined);
          if (forkRecovery) {
            restoreForkRecoveryToComposer(eventSid, forkRecovery);
          } else {
            if (failedUserMessage) {
              setMessages(
                failedMessages.filter((message) => message.id !== failedUserMessage.id),
                eventSid,
              );
            }
            pendingNativeSendPayloadRef.current.delete(eventSid);
            if (recoveryPayload?.content) {
              commitOccupiedRecovery(
                existingRecovery ?? createOccupiedSessionRecovery(eventSid, recoveryPayload),
              );
              writeSessionDraft(eventSid, recoveryPayload.content);
              void imageDraftCoordinator.save(eventSid, recoveryPayload.images ?? []);
              if (isViewed) {
                setInput(recoveryPayload.content);
                setPendingImages(recoveryPayload.images ?? []);
              }
            }
            if (preserveNativeImageDraftSessionRef.current === eventSid) {
              preserveNativeImageDraftSessionRef.current = null;
            }
          }
          if (isViewed) setError(null);
        }
        if (
          eventSid
          && (eventSid.startsWith("runtime:") || pendingNativeSendPayloadRef.current.has(eventSid))
          && event.code !== "SESSION_OCCUPIED"
          && event.code !== "SESSION_ALREADY_RUNNING"
          && event.code !== "CANCEL_CONFIRMATION_TIMEOUT"
          && !isAnchoredView
        ) {
          const failedMessages = useAgentStore.getState().getMessagesForSession(eventSid);
          const capturedPayload = pendingNativeSendPayloadRef.current.get(eventSid);
          const existingRecovery = findOccupiedRecovery(occupiedRecoveriesRef.current, eventSid);
          const forkRecovery = existingRecovery?.forkSessionId === eventSid
            ? existingRecovery
            : undefined;
          const failedUserMessage = capturedPayload
            ? [...failedMessages].reverse().find(
                (message) => message.role === "user"
                  && !message.isQueued
                  && message.content === capturedPayload.content,
              )
            : [...failedMessages].reverse().find(
                (message) => message.role === "user" && !message.isQueued,
              );
          const recoveryPayload = capturedPayload ?? (failedUserMessage ? {
            content: failedUserMessage.content,
            images: failedUserMessage.images,
            agentName: failedUserMessage.agentName,
          } : undefined);
          if (forkRecovery) {
            restoreForkRecoveryToComposer(eventSid, forkRecovery);
          } else if (capturedPayload?.content && capturedPayload.admitted !== true
            && capturedPayload.restoreDraftOnFailure !== false) {
            const restored = restoreFailedComposerDraft(isViewed ? composerDraftRef.current : {
              text: readSessionDraft(eventSid), images: [],
            }, capturedPayload);
            writeSessionDraft(eventSid, restored.text);
            void imageDraftCoordinator.save(eventSid, restored.images);
            if (isViewed) {
              composerDraftRef.current = restored;
              setInput(restored.text);
              setPendingImages(restored.images);
              restorePromptAttachments(capturedPayload?.runOptions?.attachments);
            }
          }
          pendingNativeSendPayloadRef.current.delete(eventSid);
          if (preserveNativeImageDraftSessionRef.current === eventSid) {
            preserveNativeImageDraftSessionRef.current = null;
          }
        }
        if (isViewed) {
          if (event._preserveActiveRun && eventSid) {
            preserveNativeConflictRef.current.add(eventSid);
            runningSessionRef.current = eventSid;
            setRunningSession(eventSid);
            updateAgentActivity("thinking");
          }
          if (event.code === "SESSION_ALREADY_RUNNING" && !isAnchoredView) {
            const capturedPayload = eventSid
              ? pendingNativeSendPayloadRef.current.get(eventSid)
              : undefined;
            const conflictMessages = eventSid
              ? useAgentStore.getState().getMessagesForSession(eventSid)
              : useAgentStore.getState().messages;
            const rejectedMessageId = findLatestUnqueuedUserMessageId(conflictMessages);
            if (rejectedMessageId) {
              const rejectedMessage = conflictMessages.find((message) => message.id === rejectedMessageId);
              updateMessage(rejectedMessageId, (message) => ({ ...message, isQueued: true, sendState: undefined }), eventSid);
              if (
                hasDurableMessageQueue
                && eventSid
                && rejectedMessage
                && conversationApi?.enqueueSessionMessage
              ) {
                void conversationApi.enqueueSessionMessage(eventSid, {
                  sourceMessageId: rejectedMessage.id,
                  content: rejectedMessage.content,
                  images: rejectedMessage.images,
                  agentName: rejectedMessage.agentName,
                  runOptions: capturedPayload?.runOptions,
                }).then((state) => {
                  applySessionQueueState(state, eventSid);
                  clearSessionDraft(eventSid);
                  void imageDraftCoordinator.clear(eventSid);
                }).catch((queueError) => {
                  const failedContent = capturedPayload?.content ?? rejectedMessage.content;
                  const failedImages = capturedPayload?.images ?? rejectedMessage.images ?? [];
                  writeSessionDraft(eventSid, failedContent);
                  void imageDraftCoordinator.save(eventSid, failedImages);
                  if ((selectedSessionIdRef.current || sessionIdRef.current) === eventSid) {
                    setInput(failedContent);
                    setPendingImages(failedImages);
                    restorePromptAttachments(capturedPayload?.runOptions?.attachments);
                  }
                  setError(queueError instanceof Error ? queueError.message : "排队消息保存失败");
                });
              } else if (eventSid) {
                clearSessionDraft(eventSid);
                void imageDraftCoordinator.clear(eventSid);
              }
            }
            if (eventSid) pendingNativeSendPayloadRef.current.delete(eventSid);
            if (eventSid && preserveNativeImageDraftSessionRef.current === eventSid) {
              preserveNativeImageDraftSessionRef.current = null;
            }
            if (eventSid) commitOccupiedRecovery(undefined, eventSid);
            setError(null);
          } else if (event.code !== "SESSION_OCCUPIED") {
            setError(event.message ?? "Unknown error");
            setCancellationTimeoutSessionId(
              event.code === "CANCEL_CONFIRMATION_TIMEOUT" ? eventSid ?? null : null,
            );
            if (eventSid && event.code === "CANCEL_CONFIRMATION_TIMEOUT") {
              pendingNativeSendPayloadRef.current.delete(eventSid);
              if (preserveNativeImageDraftSessionRef.current === eventSid) {
                preserveNativeImageDraftSessionRef.current = null;
              }
            }
            if (eventSid && event.code !== "CANCEL_CONFIRMATION_TIMEOUT") {
              updatePendingSendState(eventSid, "failed");
            }
          }
        }
        if (!event._preserveActiveRun) {
          const trackedSessionId = eventSid ?? viewedSid;
          if (!trackedSessionId || runningSessionRef.current === trackedSessionId) {
            runningSessionRef.current = null;
          }
          if (!trackedSessionId || useAgentStore.getState().runningSessionId === trackedSessionId) {
            setRunningSession(null);
          }
          if (isViewed) updateAgentActivity("idle");
        }
        if (eventSid && !event._preserveActiveRun) {
          if (managedRunSessionsRef.current.has(eventSid)) {
            window.setTimeout(() => { void loadGoalState(eventSid); }, 150);
          } else {
            scheduleQueuedMessageAfterTerminal(eventSid);
          }
        }
        break;
      case "turn_aborted":
        if (eventSid) pendingNativeSendPayloadRef.current.delete(eventSid);
        if (eventSid && cancellationTimeoutSessionId === eventSid) {
          setCancellationTimeoutSessionId(null);
          if (isViewed) setError(null);
        }
        clearRuntimeProgress(eventSid);
        if (runningSessionRef.current === eventSid) runningSessionRef.current = null;
        if (useAgentStore.getState().runningSessionId === eventSid) setRunningSession(null);
        if (isViewed) {
          updateAgentActivity("idle");
        }
        break;
    }
  };

  // Session metadata and pane ownership can change without changing the store's
  // session ID. Keep the subscription on the current render's routing context.
  const handleEventRef = useRef(handleEvent);
  handleEventRef.current = handleEvent;

  const handlePermissionModeChange = async (mode: ToolPermissionMode) => {
    if (isSavingPermission) return;
    const previous = permissionMode;
    setPermissionMode(mode);
    setPermissionMenuOpen(false);
    // The first message creates a new session. Persist this local choice in
    // createComposerSession once the session ID exists.
    if (!viewSessionId || !conversationApi?.setSessionPermissionMode) return;
    setIsSavingPermission(true);
    try {
      await conversationApi.setSessionPermissionMode(viewSessionId, mode);
    } catch (error) {
      setPermissionMode(previous);
      setError(error instanceof Error ? error.message : "权限模式更新失败");
    } finally {
      setIsSavingPermission(false);
    }
  };

  const handleNativePermissionChange = async (preset: string) => {
    if (!viewSessionId || !conversationApi?.setSessionNativePermissionPreset || nativePermissionPendingRef.current) return;
    nativePermissionPendingRef.current = true;
    const targetSessionId = viewSessionId;
    setPermissionMenuOpen(false);
    setIsSavingPermission(true);
    try {
      const updated = await conversationApi.setSessionNativePermissionPreset(targetSessionId, preset);
      if (viewSessionIdRef.current === targetSessionId) setNativePermissions(updated.nativePermissions);
    } catch (error) {
      if (viewSessionIdRef.current === targetSessionId) setError(error instanceof Error ? error.message : "原生权限更新失败");
    } finally {
      nativePermissionPendingRef.current = false;
      setIsSavingPermission(false);
    }
  };

  const handleCodexRelease = async () => {
    if (
      !viewSessionId
      || sessionSummary?.agentType !== "codex"
      || !conversationApi?.releaseCodexSession
      || codexReleaseState !== "idle"
    ) return;
    if (isRunning && !window.confirm("停止当前执行并退出此会话？Codex Desktop 最长约 30 分钟后可用。")) return;

    setCodexReleaseState("releasing");
    try {
      await conversationApi.releaseCodexSession(viewSessionId);
      abortRef.current = true;
      sessionLoadGenerationRef.current += 1;
      runningSessionRef.current = null;
      setRunningSession(null);
      runningSubIdsRef.current.clear();
      setGoalState((current) => ({ ...current, active: null, queued: [] }));
      setAgentActivity("idle");
      setError(null);
      setCancellationTimeoutSessionId(null);
      setCodexReleaseState("released");
    } catch (error) {
      setCodexReleaseState("idle");
      setError(error instanceof Error ? error.message : "释放 Codex 会话失败");
    }
  };

  const handleForkCompletedTurn = useCallback(async (message: import("../../stores/agentStore").ChatMessage) => {
    const sourceSessionId = sessionIdRef.current;
    if (!sourceSessionId || !conversationApi?.forkSession || completedForkInFlightRef.current || isForkingSession) return;
    let point = completedTurnForkPoint(message, sourceSessionId);
    completedForkInFlightRef.current = true;
    setForkingMessageId(message.id);
    setError(null);
    let activated = false;
    const loadGeneration = sessionLoadGenerationRef.current;
    try {
      if (!point) {
        const detail = await conversationApi.getSession(sourceSessionId, { limit: 100, view: "core" }) as SessionHistoryDetail | null;
        const candidates = restoreSessionHistoryPage(detail).filter((candidate) => (
          candidate.role === "assistant" && !candidate.toolCalls?.length
          && candidate.content === message.content
        ));
        if (candidates.length === 1) point = completedTurnForkPoint(candidates[0], sourceSessionId);
        if (!point) {
          void refreshLatestHistory(sourceSessionId);
          throw new Error("轮次正在同步，请刷新会话后重试 Fork");
        }
      }
      if (onBotForked) {
        const forked = await conversationApi.forkSession(sourceSessionId, point);
        if (sessionIdRef.current === sourceSessionId && sessionLoadGenerationRef.current === loadGeneration) await onBotForked(forked);
        return;
      }
      const forkPoint = point;
      await forkOccupiedCodexSession({
        sourceSessionId,
        forkSession: (id) => conversationApi!.forkSession(id, forkPoint),
        activateSession: (id) => {
          if (sessionIdRef.current !== sourceSessionId || sessionLoadGenerationRef.current !== loadGeneration) return;
          activated = true;
          sessionIdRef.current = id;
          setSessionId(id);
        },
        refreshAndSelect: async (forked) => {
          if (!activated || sessionIdRef.current !== forked.id) return;
          if (onSessionCreated) await onSessionCreated(forked.id, forked);
          else onSelectSession?.(forked.id);
        },
      });
    } catch (error) {
      if (sessionIdRef.current === sourceSessionId || activated) {
        setError(error instanceof Error ? error.message : "Fork 失败，请重试");
      }
    } finally {
      completedForkInFlightRef.current = false;
      setForkingMessageId(null);
    }
  }, [isForkingSession, onBotForked, onSessionCreated, onSelectSession, refreshLatestHistory, setSessionId]);

  const handleForkOccupiedSession = async () => {
    const recovery = occupiedRecovery;
    if (!recovery || !viewSessionId || isForkingSession || completedForkInFlightRef.current) return;
    if (occupiedRecoveryActionRef.current === recovery.token) return;
    occupiedRecoveryActionRef.current = recovery.token;

    const addRecoveryMessage = (
      targetRecovery: OccupiedSessionRecovery,
      targetSessionId: string,
    ) => {
      const messageId = occupiedRecoveryMessageId(targetRecovery);
      const messages = getMessagesForSession(targetSessionId);
      if (messages.some((message) => message.id === messageId)) {
        updateMessage(
          messageId,
          (message) => ({ ...message, sendState: "pending" }),
          targetSessionId,
        );
        return;
      }
      addMessage({
        id: messageId,
        role: "user",
        content: targetRecovery.payload.content,
        timestamp: Date.now(),
        agentName: targetRecovery.payload.agentName,
        images: targetRecovery.payload.images,
        sendState: "pending",
        awaitingHistory: true,
      }, targetSessionId);
    };

    if (recovery.forkSessionId) {
      setIsForkingSession(true);
      const retry = markOccupiedRecoveryForked(recovery, recovery.forkSessionId);
      commitOccupiedRecovery(retry);
      addRecoveryMessage(retry, recovery.forkSessionId);
      void startRun(retry.payload, recovery.forkSessionId, retry.payload.agentIds).finally(() => {
        occupiedRecoveryActionRef.current = null;
        setIsForkingSession(false);
      });
      return;
    }

    if (!conversationApi?.forkSession) {
      occupiedRecoveryActionRef.current = null;
      return;
    }
    setIsForkingSession(true);
    try {
      const forked = await forkOccupiedCodexSession({
        sourceSessionId: recovery.sourceSessionId,
        forkSession: (id) => conversationApi!.forkSession(id),
        activateSession: (id) => {
          sessionIdRef.current = id;
          setSessionId(id);
        },
        refreshAndSelect: async (forked) => {
          if (onSessionCreated) await onSessionCreated(forked.id, forked);
          else onSelectSession?.(forked.id);
        },
      });
      const nextRecovery = markOccupiedRecoveryForked(recovery, forked.id);
      commitOccupiedRecovery(nextRecovery);
      addRecoveryMessage(nextRecovery, forked.id);
      void startRun(nextRecovery.payload, forked.id, nextRecovery.payload.agentIds).finally(() => {
        occupiedRecoveryActionRef.current = null;
        setIsForkingSession(false);
      });
      setError(null);
    } catch (error) {
      occupiedRecoveryActionRef.current = null;
      setError(error instanceof Error ? error.message : "创建会话副本失败");
      setIsForkingSession(false);
    }
  };

  const handleAbort = (trigger: "button" | "keyboard" = "button") => {
    const targetSessionId = viewSessionId;
    const api = conversationApi;
    if (!targetSessionId || !api) return;
    abortRef.current = true;
    sessionLoadGenerationRef.current += 1;
    void api.abort(targetSessionId, trigger, observedRunId).then(() => {
      if (isNativeRuntime) {
        if (viewSessionIdRef.current === targetSessionId) void refreshLatestHistory(targetSessionId);
      } else if (runningSessionRef.current === targetSessionId) {
        runningSessionRef.current = null;
        setRunningSession(null);
        runningSubIdsRef.current.clear();
      }
    }).catch((abortError) => {
      if (viewSessionIdRef.current === targetSessionId) {
        setError(abortError instanceof Error ? abortError.message : "停止执行失败");
        if (isNativeRuntime) void refreshLatestHistory(targetSessionId);
      }
    });
  };

  /**
   * Steer a queued user message into the currently running agent loop.
   * The message is injected via the steer IPC so AgentLoop picks it up
   * on its next iteration.
   */
  const queue = useSessionQueue({
    agentStore, conversationApi, viewSessionId, viewSessionIdRef, targetSessionId: selectedSessionId || sessionId,
    messages, hasDurableMessageQueue, canSteerQueuedGoals, goalState, setGoalState, applySessionQueueState, setError,
  });
  const { handleSteer, steeringQueuedMessageIds, editGoal, insertGoal, removeGoal, reorderQueuedGoal } = queue;

  /**
   * Unified run launcher — starts an agent run and processes the message
   * queue in the finally block.  When the current run finishes, the next
   * queued message (if any and the user didn't abort) is automatically
   * started as a new run.
   */
  async function startRun(
    message: {
      content: string;
      agentName?: string;
      images?: string[];
      restoreDraftOnFailure?: boolean;
      restoreDraftScope?: string;
      runOptions?: NativeRunOptions;
    },
    targetSessionId: string,
    agentIds?: string[],
  ) {
    const runOptions = message.runOptions ?? composerRunOptions();
    const notificationRunId = crypto.randomUUID();
    runTerminalBySessionRef.current.delete(targetSessionId);
    let runCompleted = false;
    if (viewSessionIdRef.current === targetSessionId) setRestoredRunError(null);
    // The HTTP gateway reports admission failures through onEvent, including
    // Customer Agent failures; it does not reject the run promise.
    pendingNativeSendPayloadRef.current.set(targetSessionId, {
      content: message.content,
      images: message.images ? [...message.images] : undefined,
      agentIds: agentIds ? [...agentIds] : undefined,
      agentName: message.agentName,
      restoreDraftOnFailure: message.restoreDraftOnFailure,
      runOptions,
      admitted: false,
    });
    abortRef.current = false;
    managedRunSessionsRef.current.add(targetSessionId);
    beginAgentRunActivity(targetSessionId);
    runningSessionRef.current = targetSessionId;
    setRunningSession(targetSessionId);
    try {
      if (conversationApi) {
        await conversationApi.run(
          message.content,
          targetSessionId,
          agentIds,
          message.agentName,
          message.images,
          runOptions,
        );
        runCompleted = true;
      }
    } catch (err) {
      const recovery = findOccupiedRecovery(occupiedRecoveriesRef.current, targetSessionId);
      if (recovery?.forkSessionId === targetSessionId) {
        restoreForkRecoveryToComposer(targetSessionId, recovery);
      } else {
        updatePendingSendState(targetSessionId, "failed");
        const failedPayload: PendingNativeSendPayload | undefined = targetSessionId.startsWith("runtime:")
          ? pendingNativeSendPayloadRef.current.get(targetSessionId) : message;
        if (failedPayload?.content) {
          if (failedPayload.restoreDraftOnFailure !== false && failedPayload.admitted !== true) {
            const isViewed = viewSessionIdRef.current === targetSessionId
              || (message.restoreDraftScope !== undefined && composerScopeRef.current === message.restoreDraftScope);
            const restored = restoreFailedComposerDraft(isViewed ? composerDraftRef.current : {
              text: readSessionDraft(targetSessionId), images: [],
            }, failedPayload);
            writeSessionDraft(targetSessionId, restored.text);
            void imageDraftCoordinator.save(targetSessionId, restored.images);
            if (isViewed) {
              composerDraftRef.current = restored;
              setInput(restored.text);
              setPendingImages(restored.images);
              restorePromptAttachments(failedPayload.runOptions?.attachments);
            }
          }
          pendingNativeSendPayloadRef.current.delete(targetSessionId);
          if (preserveNativeImageDraftSessionRef.current === targetSessionId) {
            preserveNativeImageDraftSessionRef.current = null;
          }
        }
      }
      setError(err instanceof Error ? err.message : "Agent run failed");
    } finally {
      managedRunSessionsRef.current.delete(targetSessionId);
      const preserveRecoveredRun = preserveNativeConflictRef.current.delete(targetSessionId);
      if (preserveRecoveredRun) {
        runningSessionRef.current = targetSessionId;
        setRunningSession(targetSessionId);
        return;
      }
      const pendingGoals = conversationApi?.getSessionGoals
        ? await conversationApi.getSessionGoals(targetSessionId).catch(() => undefined)
        : undefined;
      if (managedRunSessionsRef.current.has(targetSessionId)) return;
      if (pendingGoals && targetSessionId === (selectedSessionIdRef.current || sessionIdRef.current)) {
        applySessionQueueState(pendingGoals, targetSessionId);
      }
      // A goal queued during an ordinary run owns the next native slot. Its
      // terminal event drains ordinary queued chat after all goals finish.
      if (pendingGoals?.active) {
        runningSessionRef.current = targetSessionId;
        setRunningSession(targetSessionId);
        if (onRunComplete) void onRunComplete(selectedProjectId, targetSessionId);
        return;
      }
      // Check for next queued message (skip if user aborted)
      const nextQueued = !abortRef.current
        ? useAgentStore.getState().getMessagesForSession(targetSessionId).find(
            (message) => message.isQueued && !message.isGoal && !message.queueItemId,
          )
        : undefined;
      if (nextQueued) {
        updateMessage(nextQueued.id, (m) => ({ ...m, isQueued: false, runOptions: undefined }), targetSessionId);
        if (onRunComplete) void onRunComplete(selectedProjectId, targetSessionId);
        void startRun(nextQueued, targetSessionId);
      } else {
        if (runningSessionRef.current === targetSessionId) runningSessionRef.current = null;
        if (useAgentStore.getState().runningSessionId === targetSessionId) setRunningSession(null);
        if (onRunComplete) void onRunComplete(selectedProjectId, targetSessionId);
      }
    }
  }

  const createComposerSession = async (title: string, projectId?: string): Promise<UnifiedSessionSummary> => {
    if (!conversationApi) throw new Error("agentApi 未就绪");
    const scope = composerScopeRef.current;
    creatingSessionRef.current = true;
    setCreatingSession(true);
    try {
      const created = await createSessionForWorkspace(conversationApi, title, {
        projectId,
        agentType: composerAgentType,
        workspaceSource,
        workspacePath,
        createWorktree,
      });
      // A fresh composer has no session ID yet, so keep its permission choice
      // locally until the first message creates the backing session.
      if (!usesNativePermissions && permissionMode !== "full-access" && conversationApi.setSessionPermissionMode) {
        const updated = await conversationApi.setSessionPermissionMode(created.id, permissionMode) as UnifiedSessionSummary;
        if (updated?.id === created.id) Object.assign(created, updated);
      }
      if (composerScopeRef.current === scope) {
        createdSessionDraftRef.current = created.id;
        if (codexMode) setCodexModes(previous => ({ ...previous, [created.id]: codexMode }));
      }
      return created;
    } finally {
      creatingSessionRef.current = false;
      setCreatingSession(false);
    }
  };

  const prepareHarnessModeSession = async (): Promise<UnifiedSessionSummary> => {
    if (creatingSessionRef.current) throw new Error("正在创建会话，请稍候");
    if (!selectedProjectId && !workspacePath?.trim()) throw new Error("请先选择会话目录，再选择模式");
    const scope = composerScopeRef.current;
    const created = await createComposerSession(input.trim().slice(0, 60) || "新会话", selectedProjectId || undefined);
    if (composerScopeRef.current !== scope) throw new Error("会话目录已切换，请重新选择模式");
    return created;
  };

  const submitChatMessage = async (submission: ChatSubmission) => {
    if (!viewSessionId && sessionCreationPending) return;
    const nativeGoalCommand = composerAgentType === "deepseek-harness" && /^\/goal(?:\s|$)/i.test(submission.text);
    if (creatingSessionRef.current || !submission.text || !(canSubmitComposer || (canComposeNativeGoal && nativeGoalCommand)) || pendingImageReads > 0) return;
    // Do not silently send with the default model during plugin activation.
    if (!isParallelComposer && composerAgentType === "opencode" && supportsNativeModelSelection
      && effectiveNativePref.model?.providerID && !nativeModelCatalogReady) {
      setError(nativeModelCatalog.status === "loading"
        ? "OpenCode 正在加载已选模型，请稍后再发送。"
        : "无法确认 OpenCode 已选模型，请重试加载模型列表。");
      return;
    }

    if (historyWindowModeRef.current === "anchored") {
      const restoredLatest = await returnToLatestHistory();
      if (!restoredLatest) return;
    }

    const specialCommand = (submission.applyGoalMode && goalMode) || /^\/(?:loop|goal)(?:\s|$)/i.test(submission.text);
    const targetsViewedSession = parallel.group && parallel.recipients.length === 1 && parallel.recipients[0] === viewSessionId;
    const runOptions = composerRunOptions(submission.attachments);
    if (isParallelComposer && !(specialCommand && targetsViewedSession)) {
      if (specialCommand) {
        setError("目标和定时任务请先选择只发送给当前查看的 Agent");
        return;
      }
      creatingSessionRef.current = true;
      setCreatingSession(!parallel.group);
      setError(null);
      const submittedScope = composerScopeRef.current;
      try {
        const result = await submitParallelMessage(parallel, {
          submission,
          workspace: { cwd: workspacePath?.trim() || "", agentTypes: [...newSessionAgents], createWorktree },
          viewingAgent: newSessionViewingAgent,
          onCreated: async (group, first) => {
            if (composerScopeRef.current !== submittedScope) return;
            parallel.activate(group);
            createdSessionDraftRef.current = first.id;
            sessionIdRef.current = first.id;
            runningSessionRef.current = first.id;
            setSessionId(first.id);
            if (onParallelSessionSelected) await onParallelSessionSelected(first);
            else await onSessionCreated?.(first.id, first);
          },
          onReady: () => setCreatingSession(false),
        });
        const consumeComposer = reconcileParallelDrafts(result, submission, {
          viewedId: viewSessionIdRef.current, draft: composerDraftRef.current,
          originalInput: input, sameScope: composerScopeRef.current === submittedScope,
        }, {
          save(id, draft) {
            writeSessionDraft(id, draft.text);
            void imageDraftCoordinator.save(id, draft.images);
          },
          clear(id) {
            clearSessionDraft(id);
            void imageDraftCoordinator.clear(id);
          },
          sent: id => { void onMessageSent?.(id, submission.text); },
        });
        if (consumeComposer) {
          composerDraftRef.current = { text: "", images: [] };
          setInput(""); setAttachedFiles([]); setPendingImages([]); setPendingAgents([]);
        }
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "发送多 Agent 消息失败");
      } finally { creatingSessionRef.current = false; setCreatingSession(false); }
      return;
    }

    const userMsg = submission.text;
    const explicitGoal = userMsg.match(/^\/goal(?:\s+([\s\S]+))?$/i);
    const goalObjective = explicitGoal
      ? explicitGoal[1]?.trim() ?? ""
      : submission.applyGoalMode && goalMode ? userMsg : null;
    if (goalObjective === "") {
      setError("请输入目标内容");
      return;
    }

    prediction.dismiss();
    if (!cancellationTimeoutSessionId || cancellationTimeoutSessionId !== viewSessionId) setError(null);

    const clearSubmittedComposer = () => {
      if (!submission.clearComposer) return;
      composerDraftRef.current = { text: "", images: [] };
      setInput("");
      setAttachedFiles([]);
      setPendingImages([]);
    };

    if (isLoopCommand(userMsg) && await runLoopCommand(userMsg, {
      conversationApi, cronTasks, sessionId: selectedSessionId || sessionId,
      selectedProjectId, composerAgentType, workspacePath, setCronTasks, setSessionId,
      onSessionCreated, addMessage, clearSubmittedComposer,
    })) return;

    // Preserve slash skill syntax. Each runtime adapter maps it to its native
    // invocation format (Customer Agent `/name`, Claude `/name`, Codex `$name`).
    const finalMsg = userMsg;
    if (explicitGoal && goalObjective !== null && supportsNativeGoal) {
      const initialScope = composerScopeRef.current;
      let targetSessionId = viewSessionId;
      const isCurrentGoalSubmission = () => composerScopeRef.current === initialScope
        || (targetSessionId !== null && viewSessionIdRef.current === targetSessionId);
      try {
        if (submission.images?.length) throw new Error("Harness 原生目标暂不接收附件，请先发送附件，再设置目标");
        const mutation = nativeGoalSubmission(finalMsg, nativeGoal.goal);
        if (!targetSessionId) {
          if (mutation.action !== "create") throw new Error("请先选择已有目标的会话");
          const created = await createComposerSession(mutation.objective.slice(0, 60), selectedProjectId || undefined);
          targetSessionId = created.id;
          if (composerScopeRef.current === initialScope) {
            sessionIdRef.current = created.id;
            setSessionId(created.id);
            if (onSessionCreated) await onSessionCreated(created.id, created);
          }
        }
        await nativeGoal.mutate(targetSessionId, mutation);
        if (isCurrentGoalSubmission() && composerDraftRef.current.text.trim() === finalMsg.trim()) {
          clearSubmittedComposer();
          if (submission.clearComposer) {
            clearSessionDraft(targetSessionId);
            void imageDraftCoordinator.clear(targetSessionId);
          }
        }
        if (onMessageSent) void onMessageSent(targetSessionId, goalObjective);
        if (viewSessionIdRef.current === targetSessionId) void refreshLatestHistory(targetSessionId);
      } catch (goalError) {
        if (isCurrentGoalSubmission()) setError(goalError instanceof Error ? goalError.message : "Harness 目标操作失败");
      }
      return;
    }
    const agentNamesLabel = submission.agentName;
    const imagesToSend = submission.images;
    const fileAttachmentNames = submission.attachments?.map(file => file.name);
    const agentIdsToSend = submission.agentIds ?? [];
    if (submission.clearComposer) setPendingAgents([]);

    if (goalObjective !== null) {
      const sourceMessageId = crypto.randomUUID();
      let optimisticSessionId: string | null = null;
      let admittedSessionId: string | null = null;
      abortRef.current = false;
      if (submission.clearComposer && viewSessionId) {
        clearSessionDraft(viewSessionId);
        void imageDraftCoordinator.clear(viewSessionId);
      }
      clearSubmittedComposer();
      try {
        const targetSessionId = await prepareChatCommand({
          text: goalObjective,
          projectId: selectedProjectId ?? null,
          sessionId: viewSessionId,
          createSession: createComposerSession,
          activateSession: (id) => {
            sessionIdRef.current = id;
            setSessionId(id);
            runningSessionRef.current = id;
            setRunningSession(id);
          },
          showUserMessage: (text, id) => {
            optimisticSessionId = id;
            historyRequestsRef.current.invalidate(id);
            addMessage({
              id: sourceMessageId,
              role: "user",
              content: text,
              timestamp: Date.now(),
              agentName: agentNamesLabel,
              images: imagesToSend,
              isQueued: true,
              isGoal: true,
              goalId: sourceMessageId,
              goalHistoryAnchor: findLatestUnqueuedUserMessageId(getMessagesForSession(id)),
            }, id);
          },
          onSessionCreated,
        });
        admittedSessionId = targetSessionId;
        const state = await conversationApi.enqueueSessionGoal(
          targetSessionId,
          goalObjective,
          sourceMessageId,
        );
        applySessionQueueState(state, targetSessionId);
        if (onMessageSent) void onMessageSent(targetSessionId, goalObjective);
      } catch (goalError) {
        if (optimisticSessionId) {
          const currentMessages = useAgentStore.getState().getMessagesForSession(optimisticSessionId);
          setMessages(
            currentMessages.filter((message) => message.id !== sourceMessageId),
            optimisticSessionId,
          );
        }
        const failedSessionId = admittedSessionId ?? optimisticSessionId ?? viewSessionId;
        if (submission.restoreDraftOnFailure && failedSessionId) {
          writeSessionDraft(failedSessionId, finalMsg);
          void imageDraftCoordinator.save(failedSessionId, imagesToSend ?? []);
        }
        const currentlyViewedSessionId = selectedSessionIdRef.current || sessionIdRef.current;
        if (submission.restoreDraftOnFailure && (
          (failedSessionId && currentlyViewedSessionId === failedSessionId)
          || (!failedSessionId && !currentlyViewedSessionId)
        )) {
          setInput(current => current ? `${finalMsg}\n\n${current}` : finalMsg);
          setPendingImages(current => [...new Set([...(imagesToSend ?? []), ...current])]);
        }
        setRunningSession(null);
        setError(goalError instanceof Error ? goalError.message : "目标创建失败");
      }
      return;
    }

    // ── Queue message if agent is running ──────────────────────────────────
    if (shouldQueueMessage) {
      const queuedSessionId = viewSessionId;
      const sourceMessageId = crypto.randomUUID();
      const queuedMessage = {
        id: sourceMessageId,
        role: "user",
        content: finalMsg,
        timestamp: Date.now(),
        agentName: agentNamesLabel,
        images: imagesToSend,
        fileAttachmentNames,
        isQueued: true,
      } as const;
      if (submission.clearComposer && queuedSessionId) {
        clearSessionDraft(queuedSessionId);
        void imageDraftCoordinator.clear(queuedSessionId);
      }
      clearSubmittedComposer();
      if (queuedSessionId) showSentPreview(queuedSessionId, finalMsg, sourceMessageId);
      if (hasDurableMessageQueue && queuedSessionId && conversationApi?.enqueueSessionMessage) {
        addMessage(queuedMessage, queuedSessionId);
        try {
          const state = await conversationApi.enqueueSessionMessage(queuedSessionId, {
            sourceMessageId,
            content: finalMsg,
            images: imagesToSend,
            agentIds: agentIdsToSend,
            agentName: agentNamesLabel,
            runOptions,
          });
          applySessionQueueState(state, queuedSessionId);
        } catch (queueError) {
          reviseSentPreview(queuedSessionId, sourceMessageId);
          const currentMessages = useAgentStore.getState().getMessagesForSession(queuedSessionId);
          setMessages(
            currentMessages.filter((message) => message.id !== sourceMessageId),
            queuedSessionId,
          );
          if (submission.restoreDraftOnFailure) {
            writeSessionDraft(queuedSessionId, finalMsg);
            void imageDraftCoordinator.save(queuedSessionId, imagesToSend ?? []);
            if ((selectedSessionIdRef.current || sessionIdRef.current) === queuedSessionId) {
              setInput(finalMsg);
              setPendingImages(imagesToSend ?? []);
              restorePromptAttachments(submission.attachments);
            }
          }
          setError(queueError instanceof Error ? queueError.message : "排队消息保存失败");
        }
      } else {
        addMessage({ ...queuedMessage, runOptions }, queuedSessionId ?? undefined);
      }
      return;
    }

    // ── Normal send flow ───────────────────────────────────────────────────
    const submittedSessionId = viewSessionId;
    const submittedComposerScope = composerScopeRef.current;
    if (submission.clearComposer && isNativeRuntime && submittedSessionId) {
      preserveNativeDraftRef.current = true;
      preserveNativeImageDraftSessionRef.current = submittedSessionId;
    }
    clearSubmittedComposer();
    setTodos([]);  // clear previous run's todos on new message
    const sourceMessageId = crypto.randomUUID();

    try {
      const targetSessionId = await prepareChatCommand({
        text: finalMsg,
        projectId: selectedProjectId ?? null,
        sessionId: viewSessionId,
        createSession: createComposerSession,
        activateSession: (id) => {
          sessionIdRef.current = id;
          setSessionId(id);
          // Keep the non-reactive guard armed before selection changes so
          // history loading preserves this session's optimistic message.
          runningSessionRef.current = id;
        },
        showUserMessage: (text, id) => {
          historyRequestsRef.current.invalidate(id);
          nextAutoScrollRef.current = "instant";
          autoFollowRef.current.requestReturn();
          addMessage({
            id: sourceMessageId,
            role: "user",
            content: text,
            timestamp: Date.now(),
            agentName: agentNamesLabel,
            images: imagesToSend,
            fileAttachmentNames,
            sendState: "pending",
            awaitingHistory: true,
          }, id);
          void onMessageSent?.(id, text, sourceMessageId);
        },
        afterUserMessageShown: waitForNextPaint,
        onSessionCreated,
      });

      await startRun(
        {
          content: finalMsg,
          agentName: agentNamesLabel,
          images: imagesToSend,
          restoreDraftOnFailure: submission.restoreDraftOnFailure,
          restoreDraftScope: submittedComposerScope,
          runOptions,
        },
        targetSessionId,
        agentIdsToSend.length > 0 ? agentIdsToSend : undefined,
      );
    } catch (err) {
      const targetSessionId = viewSessionId ?? sessionIdRef.current;
      if (targetSessionId) updatePendingSendState(targetSessionId, "failed");
      if (submission.restoreDraftOnFailure && (
        composerScopeRef.current === submittedComposerScope
        || (targetSessionId && viewSessionIdRef.current === targetSessionId)
      )) {
        const restored = restoreFailedComposerDraft(composerDraftRef.current, { content: finalMsg, images: imagesToSend });
        composerDraftRef.current = restored;
        setInput(restored.text);
        setPendingImages(restored.images);
        restorePromptAttachments(submission.attachments);
      }
      if (runningSessionRef.current === targetSessionId) runningSessionRef.current = null;
      setError(err instanceof Error ? err.message : "Agent run failed");
    }
  };

  // Both keyboard shortcuts and completed uploads need the current session and queue state.
  const submitLatest = useRef(submitChatMessage);
  useLayoutEffect(() => { submitLatest.current = submitChatMessage; });

  const handleSend = () => attachments.handleSend(submitLatest);
  const handleSuggestionSend = (command: string) => {
    void submitChatMessage(createSuggestionSubmission(command));
  };

  // ── Voice command from wake word ───────────────────────────────────────
  // Create a fresh session — under the project mentioned in the command when
  // one was matched, otherwise a plain session — and run the agent, all
  // without any user interaction.
  useEffect(() => {
    if (!voiceCommand || !conversationApi) return;
    const { text, projectId, sessionId } = voiceCommand;
    let cancelled = false;
    (async () => {
      try {
        setTodos([]);
        const targetSessionId = await prepareVoiceCommand({
          text,
          projectId,
          sessionId,
          createSession: async (title, targetProjectId) => (
            await conversationApi.createSession(
              title,
              targetProjectId,
              composerAgentType,
              composerAgentType !== "customer-agent" ? (workspacePath ?? undefined) : undefined,
            )
          ) as { id: string },
          activateSession: (targetId) => {
            sessionIdRef.current = targetId;
            setSessionId(targetId);
            runningSessionRef.current = targetId;
            setRunningSession(targetId);
          },
          showUserMessage: (message, targetId) => addMessage({
            id: crypto.randomUUID(),
            role: "user",
            content: message,
            timestamp: Date.now(),
          }, targetId),
          onSessionCreated,
          isCancelled: () => cancelled,
        });
        if (!targetSessionId) return;
        if (onMessageSent) void onMessageSent(targetSessionId, text);
        await startRun({ content: text }, targetSessionId);
      } catch (err) {
        setError(err instanceof Error ? err.message : "语音指令执行失败");
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [voiceCommand?.nonce]);

  const desktopHeader = hasDesktopWorkspaceLayout();
  const narrowWebTerminal = useNarrowViewport(900, webShell);
  const terminalCwd = turnWorkspace?.trim();
  const terminalAvailable = desktopHeader && !narrowWebTerminal && desktopWorkspaceActive && sessionDesktopEnabled
    && !sessionNavigationPending && !mobileBot && Boolean(viewSessionId && terminalCwd);
  const terminalOpen = terminalAvailable && terminalSessionId === viewSessionId;
  const closeTerminalDock = () => {
    setTerminalSessionId(null);
    requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
  };
  const browserHeader = !desktopHeader && document.body.dataset.nativeApp !== "1";
  const narrowBrowserHeader = useNarrowViewport(undefined, browserHeader);
  const showWorkspaceTitle = desktopHeader || browserHeader && !narrowBrowserHeader;
  const renderQuestionCard = (message: ChatMessage) => (
    <AskUserCard
      key={`${viewSessionId}:${message.askUser!.questionId}`}
      engine={nativeBotEngine ?? sessionSummary?.agentType ?? activeAgentType}
      {...message.askUser!}
      onAnswer={async (answer, selectedIndices) => {
        const targetSid = viewSessionId ?? undefined;
        const cancelled = message.askUser?.cancellable === true && selectedIndices?.[0] === -1;
        const submittedHistory = (targetSid
          ? getMessagesForSession(targetSid)
          : useAgentStore.getState().messages).map(current => current.id === message.id ? {
            ...current, askUser: { ...current.askUser!, answered: !cancelled, cancelled, answer },
          } : current);
        const resolved = await conversationApi?.answerQuestion(
          message.askUser!.questionId,
          answer,
          selectedIndices,
        );
        if (!resolved) throw new Error("回答未发送成功，请重试；若问题已结束，请刷新会话。");
        // The resolved event can refresh history before the POST returns.
        // Restore the confirmed receipt even if that snapshot removed its row.
        const current = targetSid ? getMessagesForSession(targetSid) : useAgentStore.getState().messages;
        if (cancelled) {
          setMessages(current.map(row => row.id === message.id ? { ...row, askUser: { ...row.askUser!, answered: false, cancelled: true } } : row), targetSid);
          return;
        }
        setMessages(retainAnsweredSessionQuestions(submittedHistory, current), targetSid);
      }}
    />
  );

  const actionsInSessionHeader = Boolean(conversationHeaderTargets) || (desktopHeader && showSessionTitleActions);
  const desktopInUse = Boolean(sessionDesktop.runId || sessionDesktop.showPreview);
  const changesInUse = Boolean(visibleTurnChanges.length || visiblePlan.length || taskPanel.preferences.visible);
  const sessionDesktopAction = sessionDesktop.available && (!actionsInSessionHeader || desktopInUse) && <button type="button"
    className={`ui-icon-button session-desktop-header-button${sessionDesktop.runId ? " is-active" : ""}`}
    aria-label="查看会话桌面" aria-expanded={sessionDesktop.showPreview} title={sessionDesktop.status} onClick={sessionDesktop.open}>
    <Monitor size={16} aria-hidden="true" />
  </button>;
  const changesAction = hasTaskPanel && changesInUse && <SessionTaskPanelToggle labelled={desktopHeader && !actionsInSessionHeader}
    visible={taskPanel.preferences.visible} panelId={taskPanelId}
    onToggle={() => taskPanel.update({ visible: !taskPanel.preferences.visible })} />;
  const titleActions = actionsInSessionHeader && desktopWorkspaceActive && viewSessionId && !sessionNavigationPending
    && (sessionDesktopAction || changesAction) && (
      <div className="conversation-title-actions" role="group" aria-label="当前会话操作">{sessionDesktopAction}{changesAction}</div>
    );
  const sessionHeaderActions: DesktopHeaderAction[] = [
    { id: "session-desktop", label: "会话桌面", group: "workspace", control: !actionsInSessionHeader && sessionDesktopAction, pinned: true },
    { id: "changes", label: "变更与计划", group: "workspace", control: !actionsInSessionHeader && changesAction, pinned: true },
    { id: "terminal", label: "终端", group: "workspace", control: terminalAvailable && <button type="button"
      className="ui-icon-button chat-header-action" aria-label="终端" title="终端"
      aria-expanded={terminalOpen} aria-controls={terminalOpen ? terminalDockId : undefined}
      onClick={() => terminalOpen ? closeTerminalDock() : setTerminalSessionId(viewSessionId)}>
      <SquareTerminal size={17} aria-hidden="true" /><span className="desktop-header-action-label">终端</span>
    </button> },
  ];
  const headerActions = <>
    {viewSessionId && !sessionNavigationPending && <ShareConversation key={viewSessionId} kind="session" id={viewSessionId} api={conversationApi}/>}
    {!desktopHeader && !actionsInSessionHeader && <>{sessionDesktopAction}{changesAction}</>}
    {desktopHeader && isolatedConversation && desktopHeaderTarget === undefined && !workspaceHeaderActions && <DesktopHeaderActions actions={sessionHeaderActions} pinsOnly />}
    {headerControls}
    {(!isolatedConversation || desktopHeaderTarget !== undefined || workspaceHeaderActions) && (desktopHeader || workspaceHeaderActions || (onOpenSettings && onToggleAppearance)) && (
      <ChatHeaderActions
        desktopTarget={desktopHeaderTarget}
        sessionActions={desktopHeader && desktopWorkspaceActive ? sessionHeaderActions : undefined}
        onOpenBots={onOpenBots}
        appearanceOpen={appearanceOpen}
        settingsOpen={settingsOpen}
        mobileEngineSwitcher={desktopWorkspaceActive && canSwitchSessionEngine ? <ComposerAgentPicker
          value={composerAgentType}
          health={runtimeHealth}
          placement="header"
          onChange={() => undefined}
          onSwitchEngine={(agentType) => void switchEngine(agentType)}
          switching={switchingEngine}
        /> : undefined}
        onOpenCollaborationDashboard={onOpenCollaborationDashboard}
        onToggleAppearance={onToggleAppearance}
        onOpenSettings={onOpenSettings}
        {...workspaceHeaderActions}
      />
    )}
  </>;
  const timedExecutionTurns = new Set<string>();

  return (
    <AgentStoreProvider store={agentStore}>
    <MessageMediaWorkspace.Provider value={sessionSummary?.cwd ?? workspacePath ?? null}>
    {memoryReference && <MemoryReferenceDrawer reference={memoryReference.text} close={() => setOpenMemoryReference(null)} />}
    {desktopBot?.files && currentBotResult && createPortal(
      <SessionTurnResults key={currentBotResult.footerId} turn={currentBotResult} workspacePath={turnWorkspace}
        onLoadResult={fetchToolResult} onOpenArtifact={desktopBot.onOpenFiles} deliverablesOnly />,
      desktopBot.files,
    )}
    {desktopBot?.execution && pendingQuestionMessages.length > 0 && createPortal(
      <button className="ui-quiet-button personal-agent-review-question" type="button" onClick={() => {
        desktopBot.onShowQuestion();
        window.requestAnimationFrame(() => pendingQuestionsRef.current?.focus());
      }}>查看待确认事项</button>,
      desktopBot.execution,
    )}
    <div onPaste={handleChatPaste} className={`chat-view chat-view--unified-history${isolatedConversation ? " chat-view--isolated" : ""}`} style={{
      display: "flex",
      flexDirection: "column",
      height: "100%",
      maxWidth: isolatedConversation ? "100%" : "var(--chat-max-width)",
      margin: "0 auto",
    }}>
      {/* ── Top bar: title + settings ── */}
      {conversationHeaderTargets ? <>
        {desktopWorkspaceActive && conversationHeaderTargets.title && createPortal(titleActions, conversationHeaderTargets.title)}
        {desktopWorkspaceActive && conversationHeaderTargets.tools && createPortal(headerActions, conversationHeaderTargets.tools)}
      </> : <div className={`chat-top-bar${desktopHeader ? " chat-top-bar--desktop" : ""}`} style={{
        display: "flex",
        alignItems: "center",
        padding: desktopHeader ? undefined : "var(--chat-header-padding)",
        height: desktopHeader ? undefined : "var(--chat-header-height)",
        flexShrink: 0,
        borderBottom: "1px solid var(--border-subtle)",
        WebkitAppRegion: "drag",
      } as React.CSSProperties}>
        {chatHeaderLeading}
        {onToggleSidebar && <button
          type="button"
          className="ui-icon-button sidebar-visibility-toggle"
          onClick={onToggleSidebar}
          aria-label={sidebarCollapsed ? "展开目录与会话列表" : "收起目录与会话列表"}
          title={sidebarCollapsed ? "展开目录与会话列表" : "收起目录与会话列表"}
          aria-expanded={!sidebarCollapsed}
          aria-controls="workspace-sidebar"
        >
          {sidebarCollapsed ? <PanelLeftOpen size={17} aria-hidden="true" /> : <PanelLeftClose size={17} aria-hidden="true" />}
        </button>}
        {!mobileBot && assistantAvatar && <span className="chat-header-assistant-avatar">{assistantAvatar}</span>}
        <div className="chat-title-container">
        {mobileBot?.header ?? (desktopBot?.name ? <span className="personal-agent-chat-title">
          <strong title={sessionTitle}>{sessionTitle || "会话"}</strong>
          {desktopBot.name && desktopBot.name !== sessionTitle && <small>{desktopBot.name}</small>}
        </span> : <span className={showWorkspaceTitle ? "desktop-chat-title" : undefined} style={{
          flex: 1,
          minWidth: desktopHeader && !isolatedConversation ? "var(--desktop-chat-title-min-width, min(120px, 20%))" : 0,
          fontSize: 14,
          fontWeight: 500,
          color: sessionTitle ? "var(--text-primary)" : "var(--text-muted)",
          whiteSpace: "nowrap",
          overflow: "hidden",
          textOverflow: "ellipsis",
          letterSpacing: "-0.01em",
        }}>
          {showWorkspaceTitle ? <>
            <span className="desktop-chat-title__session" title={sessionTitle}>{sessionTitle || "会话"}</span>
            {turnWorkspace && !sessionNavigationPending && <DesktopSessionGitHead key={turnWorkspace} path={turnWorkspace} running={isRunning} />}
          </> : sessionTitle || "会话"}
        </span>)}
        </div>
        <div className="chat-title-actions">
          {titleActions}
          {headerActions}
        </div>
      </div>}

      {supportsNativeGoal && nativeGoal.error && (
        <div className="native-goal-error" role="alert">{nativeGoal.error}</div>
      )}

      {isParallelComposer && <ParallelAgentTabs
        members={parallel.group
          ? parallel.group.members.map(member => ({ id: member.id, agentType: member.agentType,
            completedAt: member.completedAt, status: parallel.statuses[member.id] ?? member.status }))
          : newSessionAgents.map(type => ({ id: type, agentType: type, status: "idle" as const }))}
        selectedId={parallel.group ? viewSessionId : newSessionViewingAgent}
        onSelect={id => {
          if (!parallel.group) { setNewSessionViewingAgent(id as AgentType); return; }
          const member = parallel.group.members.find(item => item.id === id);
          if (!member) return;
          void parallel.select(member, async () => {
            const draft = composerDraftRef.current;
            writeSessionDraft(member.id, draft.text);
            await imageDraftCoordinator.save(member.id, draft.images);
          });
        }}
      />}

      {(browserLiveOpen || browserLiveOpened) && (
        <Suspense fallback={<SessionLoading label="正在打开直播" />}>
          <BrowserLivePanel
            open={browserLiveOpen}
            agentSessionId={viewSessionId}
            onClose={() => setBrowserLiveOpen(false)}
          />
        </Suspense>
      )}

      {/* Messages area */}
      <div className="chat-messages-frame">
        {hasTaskPanel && taskPanel.preferences.visible && <SessionTaskPanel
          id={taskPanelId}
          key={`${viewSessionId ?? "new"}:${sessionSummary?.cwd || workspacePath || ""}`}
          sessionId={viewSessionId}
          workspacePath={turnWorkspace}
          visibleChanges={visibleTurnChanges}
          todos={visiblePlan}
          running={isRunning}
          onLoadResult={fetchToolResult}
          onOpenArtifact={onOpenArtifact}
          onHide={() => taskPanel.update({ visible: false })}
          position={taskPanel.preferences.position}
          onPositionChange={position => taskPanel.update({ position })}
        />}
        <div key={viewSessionId ?? "new-session"} ref={messagesScrollRef} className="chat-messages" onScroll={handleHistoryScroll}
          onWheel={event => {
            if (shouldLoadOlderHistoryFromWheel(event, event.currentTarget.scrollTop)) loadOlderHistoryRef.current();
          }}
          onTouchStart={event => historyPullGestureRef.current.start(event.touches)}
          onTouchMove={event => {
            if (historyPullGestureRef.current.move(event.touches, event.currentTarget.scrollTop)) loadOlderHistoryRef.current();
          }}
          onTouchEnd={() => historyPullGestureRef.current.reset()}
          onTouchCancel={() => historyPullGestureRef.current.reset()}
          style={{
          overflow: "auto",
          position: "relative",
          padding: "var(--chat-messages-padding)",
        }}>

        {visibleMessages.length > 0 && (isLoadingOlderHistory || olderHistoryError) && (
          <div
            className="chat-history-page-status"
            role={olderHistoryError ? "alert" : "status"}
            aria-live="polite"
          >
            {isLoadingOlderHistory ? (
              <>
                <span className="chat-history-loading-pill">
                  <span className="chat-history-loading-dots" aria-hidden="true"><i /><i /><i /></span>
                  <span>正在加载更早消息</span>
                </span>
              </>
            ) : (
              <button
                type="button"
                onClick={() => void loadOlderHistory()}
                className="chat-history-retry"
                style={{
                  border: "1px solid color-mix(in srgb, var(--danger) 30%, transparent)",
                  background: "color-mix(in srgb, var(--danger) 7%, transparent)",
                  color: "var(--danger)",
                  borderRadius: 6,
                  padding: "5px 10px",
                  cursor: "pointer",
                  fontSize: 12,
                }}
              >
                {olderHistoryError}，点击重试
              </button>
            )}
          </div>
        )}

        {creatingSession && (
          <div className="chat-session-creating" role="status" aria-live="polite">
            <LoaderCircle size={18} aria-hidden="true" />
            <span>创建会话中</span>
          </div>
        )}

        {!creatingSession && !isWorkspaceWelcome && visibleMessages.length === 0 && isInitialHistoryLoading && showInitialHistoryLoading && (
          <SessionLoading className="chat-history-initial-loading" label="正在加载历史消息" />
        )}

        {!creatingSession && (isWorkspaceWelcome || (visibleMessages.length === 0 && !isRunning && !isInitialHistoryLoading && !error)) && (
          <EmptySessionWelcome
            key={viewSessionId ?? "initial-empty-session"}
            agentType={sessionSummary?.agentType ?? composerAgentType}
            ready={canCompose}
            onSelectPrompt={selectStarterPrompt}
          />
        )}

        {renderWithCodexNotices(renderedMessages, !personalAgentModel, (msg, i, notices) => {
          const chatMsg = msg as import("../../stores/agentStore").ChatMessage;
          // Skip queued messages — they are rendered in the queue bar above the input
          if (chatMsg.isQueued) return null;
          if (chatMsg.name === "__thread_switch__") {
            return <EngineSwitchDivider key={msg.id} id={msg.id} content={chatMsg.content} />;
          }
          const annotations = annotationScopes.get(msg.id);
          const renderMessageContent = annotations
            ? (text: string) => renderAssistantText(text, onOpenArtifact, annotations, turnWorkspace)
            : renderPlainMessage;
          const turnResult = turnResults.get(msg.id);
          const displayContent = mobileBot && turnResult && onOpenArtifact
            ? withoutStandaloneDeliverableLinks(msg.content) : msg.content;
          const turnFooter = turnResult && <SessionTurnResults
            key={turnResult.sourceId ?? turnResult.footerId}
            turn={turnResult}
            workspacePath={turnWorkspace}
            onLoadResult={fetchToolResult}
            onOpenArtifact={onOpenArtifact}
            deliverablesOnly={Boolean(mobileBot)}
          />;
          const traceTarget = personalAgentModel && i > lastBotUserIndex ? botExecution : null;
          const showTrace = !personalAgentModel || Boolean(traceTarget);
          const renderTrace = (trace: React.ReactNode) => trace && traceTarget
            ? createPortal(trace, traceTarget, msg.id) : trace;
          if (chatMsg.askUser) {
            return chatMsg.askUser.answered || chatMsg.askUser.cancelled || inlineQuestionCards
              ? <div key={msg.id} data-message-id={msg.id}>{renderQuestionCard(chatMsg)}</div>
              : null;
          }
          if (msg.executionGroup) {
            const dispatchNotices: React.ReactNode[] = [];
            const group = msg.executionGroup;
            const executionMessages = renderDispatch ? group.messages.flatMap(message => {
              const toolCalls = message.toolCalls?.filter(tool => {
                const notice = renderDispatch(tool);
                if (notice) dispatchNotices.push(notice);
                return !notice;
              });
              return toolCalls?.length || message.content || message.presentation?.reasoning?.length ? [{ ...message, toolCalls }] : [];
            }) : group.messages;
            const boundary = executionBoundaries.get(msg.id);
            const trace = showTrace && executionMessages.length > 0 && sessionExecutionTraceProps({
              ...group, messages: executionMessages, isRunning: historyWindowMode === "latest" && group.isRunning && !boundary,
            }, timedExecutionTurns);
            const traceView = trace && <SessionExecutionTrace
                {...trace}
                sessionId={viewSessionId}
                boundary={boundary}
                active={executionActivity.kind === "message" && executionActivity.messageId === msg.id}
                showLiveReasoning={Boolean(viewSessionId && historyAgentType(viewSessionId) === "deepseek-harness")}
                showWorkDuration={trace.showWorkDuration && !personalAgentModel}
                renderContent={renderMessageContent}
                runtimeProgress={runtimeProgress}
                nativeSubagents={nativeSubagents}
                onLoadResult={loadToolResult}
                onSelectSession={onSelectSession}
                workspacePath={workspacePath}
                onOpenArtifact={onOpenArtifact}
              />;
            return (
              <Fragment key={msg.id}>
              {renderTrace(traceView)}
              {dispatchNotices}
              {turnFooter}
              </Fragment>
            );
          }
          if (chatMsg.executionTrace) {
            if (!showTrace) return <Fragment key={msg.id}>{turnFooter}</Fragment>;
            const boundary = executionBoundaries.get(msg.id);
            const active = executionActivity.kind === "message" && executionActivity.messageId === msg.id;
            const timing = codexExecutionTraceTiming(
              chatMsg.executionTrace.turnId,
              isRunning && !boundary && historyWindowMode === "latest" && chatMsg.id === latestCodexExecutionMessageId,
              codexTurnDurations.get(chatMsg.executionTrace.turnId),
              nativeRunObservation?.sessionId === viewSessionId ? nativeRunObservation : undefined,
            );
            const traceView = <CodexExecutionTrace
                notices={notices}
                trace={chatMsg.executionTrace}
                botView={traceTarget ? "execution" : undefined}
                boundary={boundary}
                loadTrace={loadCodexExecutionTrace}
                onActiveTraceLoaded={followRestoredTrace}
                loadToolResult={fetchToolResult}
                renderContent={renderMessageContent}
                runtimeProgress={runtimeProgress}
                nativeSubagents={nativeSubagents}
                onSelectSession={onSelectSession}
                workspacePath={workspacePath}
                onOpenArtifact={onOpenArtifact}
                refreshSignal={chatMsg.executionTrace.turnId === latestCodexExecutionTurnId
                  ? codexTraceRefreshSignal
                  : 0}
                autoLoad={historyWindowMode === "latest" && !chatMsg.executionTrace.turnId.startsWith("engine-frozen:") && chatMsg.executionTrace.turnId === latestCodexExecutionTurnId}
                {...timing}
                active={active}
              />;
            return (
              <Fragment key={msg.id}>
              {renderTrace(traceView)}
              {turnFooter}
              </Fragment>
            );
          }
          const isUser = msg.role === "user";
          const isGoalMessage = transcriptGoalIds.has(msg.id);
          const actionPolicy = messageActionPolicy(renderedMessages, i, isRunning);
          const runResult = chatMsg.presentation?.runResult;
          const userMemoryReference = isUser ? chatMsg.presentation?.memoryReference : undefined;

          if (chatMsg.isCompactionSummary) {
            if (personalAgentModel) {
              if (!botExecution || botCompactions[0] !== chatMsg) return null;
              return createPortal(<BotCompactions count={botCompactions.length}
                summaries={nativeBotEngine ? undefined : botCompactions}
                entries={queryIndex?.sessionId === viewSessionId ? queryIndex.entries : undefined}
                onSelect={activateQuery}
              />, botExecution, msg.id);
            }
            return <CompactionBanner key={msg.id}
              summary={(nativeBotEngine ?? sessionSummary?.agentType ?? activeAgentType) === "customer-agent" ? chatMsg.content : undefined}
              sourceOrdinals={chatMsg.sourceOrdinals}
              entries={queryIndex?.sessionId === viewSessionId ? queryIndex.entries : undefined}
              onSelect={activateQuery}
            />;
          }

          // ── Widget card ────────────────────────────────────────
          if (chatMsg.widget) {
            if (chatMsg.widget.widgetType === "markdown" && typeof chatMsg.widget.data.content === "string") {
              return <div key={msg.id} style={{ marginBottom: 16, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{renderMessageContent(chatMsg.widget.data.content)}</div>;
            }
            const WidgetComponent = widgetRegistry[chatMsg.widget.widgetType];
            if (WidgetComponent) {
              return (
                <div key={msg.id} style={{ marginBottom: 16, display: "flex", justifyContent: "flex-start" }}>
                  <WidgetComponent
                    {...chatMsg.widget.data}
                    widgetId={chatMsg.widget.widgetId}
                    isAgentRunning={isRunning && !renderedMessages.slice(i + 1).some((message) => (
                      message.role === "user" && !message.isQueued && !message.isSteered
                    ))}
                  />
                </div>
              );
            }
            // Fallback: show raw JSON
            return (
              <div key={msg.id} style={{
                marginBottom: 16,
                padding: 12,
                borderRadius: 8,
                background: "var(--bg-surface)",
                border: "1px solid var(--border-subtle)",
                fontFamily: "var(--font-mono, monospace)",
                fontSize: 12,
                whiteSpace: "pre-wrap",
                maxHeight: 300,
                overflow: "auto",
              }}>
                {JSON.stringify(chatMsg.widget.data, null, 2)}
              </div>
            );
          }

          const scheduledContent = isUser && sessionSummary?.agentType === "codex"
            ? scheduledMessageContent(msg.content)
            : null;
          const quoteBody = isUser ? scheduledContent ?? annotations?.request ?? displayContent : displayContent;
          const hasAttachments = chatMsg.images?.length || chatMsg.fileAttachmentNames?.length || chatMsg.presentation?.attachments?.length;
          const imageReply = !isRunning && msg.role === "assistant" && !quoteBody.trim() && chatMsg.presentation?.attachments?.length;
          const quoteButton = canQuote && (isUser || actionPolicy.showCompletion || imageReply) && (quoteBody.trim() || hasAttachments)
            ? <MessageQuoteButton onQuote={() => {
              const quote = wholeMessageQuote(chatMsg, quoteBody);
              if (quoteText(quote.text)) void attachments.addQuotedImages(quote.images);
            }} /> : null;

          // User avatar label: first char of @mentioned agent, else "你"
          const userAvatarLabel = chatMsg.agentName
            ? chatMsg.agentName.charAt(0).toUpperCase()
            : "你";

          const isLastAssistant = !isUser && i === renderedMessages.length - 1;
          const alignBotAvatar = !isUser && personalAgentModel && assistantAvatar && displayContent && !mobileBot;

          // Use larger bottom margin when the NEXT message switches role (turn boundary).
          const nextMsg = renderedMessages[i + 1] as import("../../stores/agentStore").ChatMessage | undefined;
          const isTurnBoundary = nextMsg && nextMsg.role !== msg.role && !nextMsg.isCompactionSummary;
          const dispatchNotices: React.ReactNode[] = [];
          const toolCallEntries = (msg.toolCalls ?? []).flatMap((toolCall, toolCallIndex) => {
            const notice = renderDispatch?.(toolCall);
            if (notice) {
              dispatchNotices.push(notice);
              return [];
            }
            let beforeContent: string | undefined;
            if (toolCall.name === "write_file" && toolCall.arguments.file_path) {
              const writePath = toolCall.arguments.file_path as string;
              outer: for (let messageIndex = i; messageIndex >= 0; messageIndex--) {
                const calls = renderedMessages[messageIndex].toolCalls;
                if (!calls) continue;
                const start = messageIndex === i ? toolCallIndex - 1 : calls.length - 1;
                for (let callIndex = start; callIndex >= 0; callIndex--) {
                  const previous = calls[callIndex];
                  if (previous.name === "read_file" && previous.arguments.file_path === writePath && previous.result && !previous.isError) {
                    beforeContent = previous.result;
                    break outer;
                  }
                }
              }
            }
            return [{
              toolCall,
              beforeContent,
              progress: toolRuntimeProgress(runtimeProgress, toolCall.id),
              nativeSubagent: nativeSubagents[toolCall.id],
            }];
          });
          if (dispatchNotices.length && !msg.content && !toolCallEntries.length) {
            return <div key={msg.id} data-message-id={msg.id}>{dispatchNotices}{turnFooter}</div>;
          }

          return (
          <div
            key={msg.id}
            data-message-id={msg.id}
            className={`chat-message-group${actionPolicy.compact ? " chat-message-group--intermediate" : ""}`}
            style={{ marginBottom: actionPolicy.compact ? 0 : (isTurnBoundary ? "var(--chat-turn-gap)" : "var(--chat-message-gap)") }}
          >
            {dispatchNotices}
            {/* Main message row */}
          <div
            className={`chat-message-row chat-message-row--${isUser ? "user" : "assistant"}${alignBotAvatar ? " chat-message-row--bot-reply" : ""}`}
            style={{
              display: "flex",
              flexDirection: isUser ? "row-reverse" : "row",
              alignItems: "flex-start",
              gap: "var(--chat-row-gap)",
              animation: `fadeInUp 0.3s var(--ease-out) both`,
            }}
          >
            {/* Avatar */}
            {isUser ? (
              <div className="chat-message-avatar" style={{
                width: "var(--chat-avatar-size)",
                height: "var(--chat-avatar-size)",
                borderRadius: "50%",
                flexShrink: 0,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                background: "var(--accent)",
                color: "#fff",
                fontSize: 12,
                fontWeight: 700,
                letterSpacing: 0,
                userSelect: "none",
              }}>
                {userAvatarLabel}
              </div>
            ) : (
              <div className={`chat-message-avatar${assistantAvatar ? " chat-message-avatar--custom" : ""}`} style={{
                width: "var(--chat-avatar-size)",
                height: "var(--chat-avatar-size)",
                borderRadius: "50%",
                flexShrink: 0,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                background: "var(--bg-deep)",
                color: "var(--text-muted)",
                border: "1px solid var(--border-subtle)",
              }}>
                {assistantAvatar ?? <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="3" y="11" width="18" height="10" rx="2"/>
                  <path d="M12 11V7"/>
                  <circle cx="12" cy="5" r="2"/>
                  <circle cx="8" cy="16" r="1" fill="currentColor" stroke="none"/>
                  <circle cx="16" cy="16" r="1" fill="currentColor" stroke="none"/>
                  <path d="M8 20h8"/>
                </svg>}
              </div>
            )}

            {/* Bubble */}
            <div className={`chat-message-content chat-message-content--${isUser ? "user" : "assistant"}`} style={{ maxWidth: "var(--chat-content-max-width)", display: "flex", flexDirection: "column", gap: 4, alignItems: isUser ? "flex-end" : "flex-start", minWidth: 0 }}>
              {scheduledContent !== null && (
                <span className="scheduled-message-icon" role="img" aria-label="定时任务" title="定时任务">
                  <AlarmClock size={15} aria-hidden="true" />
                </span>
              )}
              <div className={`chat-message-bubble chat-message-bubble--${isUser ? "user" : "assistant"} ${msg.role === "assistant" && msg.content ? "message-card" : ""}`} style={{
                // Tool-call-only messages: no bubble wrapper — cards render inline
                padding: (msg.content || (isUser && chatMsg.images?.length))
                  ? (isUser ? "var(--chat-user-bubble-padding)" : "var(--chat-assistant-bubble-padding)")
                  : 0,
                borderRadius: isUser
                  ? "14px 4px 14px 14px"
                  : "4px 14px 14px 14px",
                background: (msg.content || (isUser && chatMsg.images?.length)) ? (isUser ? "var(--chat-user-bg, rgba(79, 110, 247, 0.08))" : undefined) : "transparent",
                border: (msg.content || (isUser && chatMsg.images?.length)) ? (isUser ? "1px solid var(--chat-user-border, rgba(79, 110, 247, 0.18))" : undefined) : "none",
                fontSize: "var(--chat-bubble-font-size)",
                lineHeight: "var(--chat-bubble-line-height)",
                color: "var(--chat-history-text)",
                letterSpacing: "0.01em",
              }}>
                {/* @agent chip + message */}
                {isUser && chatMsg.agentName ? (
                  <div>
                    <span style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 3,
                      fontSize: 10,
                      fontWeight: 700,
                      color: "var(--accent)",
                      background: "var(--accent-dim)",
                      border: "1px solid rgba(79,110,247,0.22)",
                      borderRadius: 10,
                      padding: "1px 7px 1px 5px",
                      letterSpacing: "0.04em",
                      marginRight: 7,
                      verticalAlign: "middle",
                    }}>
                      <svg width="8" height="8" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
                        <circle cx="12" cy="8" r="4"/><path d="M20 21a8 8 0 1 0-16 0"/>
                      </svg>
                      {chatMsg.agentName}
                    </span>
                    <span data-quote-text style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", verticalAlign: "middle" }}>
                      <UserMessageText text={msg.content} skills={messageSkills} />
                    </span>
                  </div>
                ) : msg.role === "assistant" && displayContent ? (
                  <div data-quote-text style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                    <StructuredAgentMessage
                      text={displayContent}
                      complete={!(isRunning && isLastAssistant)}
                      renderText={renderMessageContent}
                      suggestionsEnabled={canCompose && pendingImageReads === 0}
                      onSuggestionSend={handleSuggestionSend}
                      onCopyFailed={() => setError("复制失败，请选择文字后复制")}
                    />
                  </div>
                ) : (
                  displayContent && (
                    <div data-quote-text={isUser || undefined} style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                      {isUser ? <>
                        {annotations?.items.map((item, index) =>
                          <CodexAnnotationBadge key={item.id ?? index} index={index + 1} item={item} />)}
                        <UserMessageText text={quoteBody} skills={messageSkills} />
                      </>
                        : renderMessageContent(displayContent)}
                    </div>
                  )
                )}
                {isUser && Boolean(chatMsg.fileAttachmentNames?.length) && (
                  <div className="chat-message-attachments" role="group" aria-label="文件附件">
                    {chatMsg.fileAttachmentNames?.map((name, index) => (
                      <span key={index} className="chat-message-file-attachment" title={name}>
                        <FileText size={15} aria-hidden="true" />
                        <span className="chat-message-attachment-name">{name}</span>
                      </span>
                    ))}
                  </div>
                )}
                {/* Images attached to user messages */}
                {isUser && chatMsg.images && chatMsg.images.length > 0 && (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: msg.content ? 8 : 0 }}>
                    {chatMsg.images.map((src, idx) => (
                      <MessageImageAttachment key={idx} attachment={{ type: "image", name: `用户发送的图片 ${idx + 1}`, dataUrl: src }} onPreview={setPreviewedMessageImage} />
                    ))}
                  </div>
                )}
                {!chatMsg.images?.length && chatMsg.presentation?.attachments && chatMsg.presentation.attachments.length > 0 && (
                  <MessageAttachments attachments={chatMsg.presentation.attachments}
                    gallery={msg.role === "assistant"} onPreview={setPreviewedMessageImage} />
                )}
                {isUser && chatMsg.presentation?.rawContent && (
                  <details className="chat-message-raw-content">
                    <summary>查看原始内容</summary>
                    <pre>{chatMsg.presentation.rawContent}</pre>
                  </details>
                )}
                {toolCallEntries.length > 0 && (
                  <ExecutionActivityBlock
                    id={toolCallEntries[0].toolCall.id}
                    summary={latestExecutionSummary([chatMsg])}
                    items={toolCallEntries}
                    active={executionActivity.kind === "message" && executionActivity.messageId === msg.id}
                    onSelectSession={onSelectSession}
                    workspacePath={workspacePath}
                    onOpenArtifact={onOpenArtifact}
                    onLoadResult={loadToolResult}
                  />
                )}
                {isUser && (chatMsg.sendState || chatMsg.isSteered) && (
                  <div
                    className={`msg-send-status${chatMsg.sendState ? ` is-${chatMsg.sendState}` : ""}`}
                    role="status"
                    aria-label={chatMsg.sendState === "pending"
                      ? "正在发送"
                      : chatMsg.sendState === "unconfirmed"
                        ? "发送状态待确认"
                        : chatMsg.sendState === "failed"
                          ? "发送失败"
                          : chatMsg.name === "__native_steering_pending" ? "等待 Copilot 读取" : "已引导"}
                  >
                    {chatMsg.sendState === "pending" && (
                      <span className="msg-send-status__dots" aria-hidden="true">
                        <span />
                        <span />
                        <span />
                      </span>
                    )}
                    {chatMsg.sendState === "unconfirmed" && (
                      <span>发送状态待确认，请先查看会话记录，避免重复发送</span>
                    )}
                    {chatMsg.sendState === "failed" && (
                      <span title="发送失败" style={{ color: "var(--danger)" }}>
                        <CircleAlert size={16} strokeWidth={2} aria-hidden="true" />
                      </span>
                    )}
                    {chatMsg.isSteered && (
                      <span
                        className="msg-steered-status"
                        title={chatMsg.name === "__native_steering_pending" ? "等待 Copilot 读取" : "已引导"}
                        aria-label={chatMsg.name === "__native_steering_pending" ? "等待 Copilot 读取" : "已引导"}
                        role="img"
                      >
                        <CornerUpRight size={13} strokeWidth={2} aria-hidden="true" />
                        {chatMsg.name === "__native_steering_pending" && <span>等待 Copilot 读取</span>}
                      </span>
                    )}
                  </div>
                )}
              </div>
              {turnFooter}
              {/* Completed assistant footer remains visible after the live run disappears. */}
              {(runResult || actionPolicy.showCompletion) && (
                <div className="msg-completion-footer">
                  {runResult && <RunResultSummary result={runResult} />}
                  {actionPolicy.showCompletion && <span className="msg-completion-actions">
                    {viewSessionId && (completedTurnForkPoint(msg, viewSessionId) || !viewSessionId.startsWith("runtime:")) && (
                      <button
                        type="button"
                        onClick={() => { void handleForkCompletedTurn(msg); }}
                        disabled={Boolean(forkingMessageId) || isForkingSession}
                        title={onBotForked ? "从此轮分叉为新 Bot" : "从此轮 Fork 为新会话"}
                        aria-label={onBotForked ? "从此轮分叉为新 Bot" : "从此轮 Fork 为新会话"}
                        className="ui-icon-button ui-icon-button--small msg-action-button"
                      >
                        {forkingMessageId === msg.id
                          ? <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />
                          : <GitFork size={13} strokeWidth={1.8} aria-hidden="true" />}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => { void copyTextToClipboard(msg.content); }}
                      title="复制内容"
                      aria-label="复制内容"
                      className="ui-icon-button ui-icon-button--small msg-action-button"
                    >
                      <Copy size={13} strokeWidth={1.8} aria-hidden="true" />
                    </button>
                    {quoteButton}
                  </span>}
                </div>
              )}
              {/* User controls and goal markers retain their existing behavior. */}
              {!actionPolicy.showCompletion && (actionPolicy.showCopy || isGoalMessage || userMemoryReference || quoteButton) && (
                <div className="msg-actions" style={{ display: "flex", alignItems: "center", gap: 4 }}>
                  {isGoalMessage && (
                    <span
                      className="ui-icon-button ui-icon-button--small msg-action-button msg-goal-marker"
                      title="目标消息"
                      aria-label="目标消息"
                      role="img"
                    >
                      <Target size={13} strokeWidth={1.9} aria-hidden="true" />
                    </span>
                  )}
                  {actionPolicy.showCopy && <button
                    type="button"
                    onClick={() => { void copyTextToClipboard(msg.content); }}
                    title="复制内容"
                    aria-label="复制内容"
                    className="ui-icon-button ui-icon-button--small msg-action-button"
                  >
                    <Copy size={13} strokeWidth={1.8} aria-hidden="true" />
                  </button>}
                  {quoteButton}
                  {userMemoryReference && (
                    <button type="button" className="msg-action-button memory-reference-button" aria-haspopup="dialog"
                      aria-expanded={memoryReference?.id === msg.id}
                      onClick={() => setOpenMemoryReference({ sessionId: viewSessionId, id: msg.id, text: userMemoryReference })}>
                      <Link2 size={13} aria-hidden="true" />引用
                    </button>
                  )}
                </div>
              )}
              {/* Queue / Steer controls for queued user messages */}
              {isUser && chatMsg.isQueued && (
                <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 4 }}>
                  <span style={{
                    display: "inline-flex", alignItems: "center", gap: 4,
                    fontSize: 11, color: "var(--text-muted)",
                    padding: "2px 8px", borderRadius: 20,
                    background: "var(--bg-deep)", border: "1px solid var(--border-subtle)",
                  }}>
                    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>
                    </svg>
                    排队中
                  </span>
                  {canSteerQueuedMessages && <button
                    onClick={() => void handleSteer(msg.id)}
                    disabled={steeringQueuedMessageIds.has(msg.id) || !canSteerQueuedMessage(chatMsg, hasDurableMessageQueue)}
                    title={!canSteerQueuedMessage(chatMsg, hasDurableMessageQueue) ? "正在保存排队消息" : steeringQueuedMessageIds.has(msg.id) ? "正在引导" : "将此消息引导到当前对话"}
                    style={{
                      display: "inline-flex", alignItems: "center", gap: 4,
                      fontSize: 11, fontWeight: 600,
                      color: "var(--accent)",
                      padding: "2px 10px", borderRadius: 20,
                      border: "1px solid rgba(79,110,247,0.3)",
                      background: "var(--accent-dim)",
                      cursor: steeringQueuedMessageIds.has(msg.id) ? "wait" : "pointer",
                      opacity: steeringQueuedMessageIds.has(msg.id) ? 0.6 : 1,
                      transition: "all 0.15s",
                      fontFamily: "var(--font-body)",
                    }}
                    onMouseEnter={e => {
                      (e.currentTarget as HTMLButtonElement).style.background = "rgba(79,110,247,0.18)";
                      (e.currentTarget as HTMLButtonElement).style.borderColor = "var(--accent)";
                    }}
                    onMouseLeave={e => {
                      (e.currentTarget as HTMLButtonElement).style.background = "var(--accent-dim)";
                      (e.currentTarget as HTMLButtonElement).style.borderColor = "rgba(79,110,247,0.3)";
                    }}
                  >
                    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M3 12h18M3 6h18M3 18h18"/>
                      <path d="M12 3v18" opacity="0.3"/>
                    </svg>
                    {steeringQueuedMessageIds.has(msg.id) ? "引导中" : "引导"}
                  </button>}
                </div>
              )}
            </div>
            </div>
          </div>
          );
        })}

        {jobRuntimeProgress.map(progress => {
          const row = <RuntimeProgressRow key={progress.progressId} progress={progress} />;
          return !personalAgentModel ? row : botExecution && createPortal(row, botExecution, progress.progressId);
        })}

        {botExecution && isRunning && globalRuntimeProgress && globalRuntimeProgress.phase !== "thinking"
          && globalRuntimeProgress.status !== "completed"
          && createPortal(<RuntimeProgressRow progress={globalRuntimeProgress} />, botExecution)}
        {personalAgentModel
          ? !sessionNavigationPending && !displayedError && <BotThinking avatar={assistantAvatar}
              activity={executionActivity} waitingForUser={pendingQuestionMessages.length > 0}
              sendState={renderedMessages[lastBotUserIndex]?.sendState} />
          : <SessionRunActivity running={executionActivity.kind === "pending"} progress={globalRuntimeProgress} />}

        {displayedError && (
          <RunFailureNotice
            message={displayedError}
            historical={!sessionLoadError && !error && Boolean(historicalRunError)}
            onSwitchModel={!sessionLoadError && canCompose && !isRunning
              && supportsNativeModelSelection && nativeModelCatalogReady && nativeModelPickerReady ? () => {
                openRunErrorModelPicker(modelPickerRef.current);
              } : undefined}
          >
            {!sessionLoadError && cancellationTimeoutSessionId && cancellationTimeoutSessionId === viewSessionId && (
              <div style={{ display: "inline-flex", gap: 6, flexShrink: 0 }}>
                <button
                  type="button"
                  onClick={() => handleAbort("button")}
                  aria-label="再次停止"
                  title="再次停止"
                  className="ui-icon-button"
                >
                  <Square size={14} fill="currentColor" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => { void handleCodexRelease(); }}
                  aria-label="释放会话"
                  title="释放会话"
                  className="ui-icon-button"
                  disabled={codexReleaseState !== "idle"}
                >
                  {codexReleaseState === "releasing"
                    ? <LoaderCircle size={14} className="spin" aria-hidden="true" />
                    : <Unplug size={14} aria-hidden="true" />}
                </button>
              </div>
            )}
            {sessionLoadError && (
              <button
                type="button"
                onClick={() => setSessionReloadGeneration((generation) => generation + 1)}
                aria-label="重新加载会话"
                title="重新加载会话"
                style={{
                  flexShrink: 0,
                  minHeight: 30,
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 5,
                  padding: "5px 9px",
                  border: "1px solid rgba(248,113,113,0.35)",
                  borderRadius: 5,
                  background: "var(--bg-workspace)",
                  color: "var(--danger)",
                  cursor: "pointer",
                  fontSize: 12,
                }}
              >
                <RefreshCw size={14} aria-hidden="true" />
                重新加载
              </button>
            )}
          </RunFailureNotice>
        )}

        </div>

        <MessageFind key={"find:" + composerScope} history={messagesScrollRef}
          older={historySync.historyCursorRef.current ? loadOlderHistory : undefined}
          newer={historySync.anchoredNewerCursorRef.current ? loadNewerHistory : undefined}
          loading={isLoadingOlderHistory || isLoadingNewerHistory} error={olderHistoryError} />
        {canQuote && <SelectionQuote key={composerScope} history={messagesScrollRef} onQuote={quoteText} />}
        {sessionDesktop.available && (
          <SessionDesktopProjection desktop={sessionDesktop} scrollRef={messagesScrollRef} composerRef={inputRef} />
        )}

        <QueryNavigationRail
          key={`query-navigation:${viewSessionId ?? "new-session"}`}
          entries={queryIndex?.entries ?? []}
          scrollContainerRef={messagesScrollRef}
          activeMessageId={activeQueryMessageId}
          loadingMessageId={loadingQueryMessageId}
          onActivate={(entry) => { void activateQuery(entry); }}
        />

        {historyWindowMode === "anchored" && (
          <button
            type="button"
            className="chat-history-return-latest"
            data-has-updates={hasLatestHistoryUpdates}
            data-loading-newer={isLoadingNewerHistory}
            aria-busy={isReturningLatestHistory || undefined}
            aria-label="回到最新消息"
            title="回到最新消息"
            disabled={isReturningLatestHistory}
            onClick={() => { void returnToLatestHistory(); }}
          >
            {isReturningLatestHistory
              ? <LoaderCircle className="chat-history-return-latest__spinner" size={16} aria-hidden="true" />
              : <ArrowDownToLine size={16} aria-hidden="true" />}
          </button>
        )}

        {historyWindowMode !== "anchored" && showJumpToBottom && (
          <button
            type="button"
            className="chat-jump-to-bottom"
            aria-label="回到底部"
            title="回到底部"
            onClick={scrollToLatestMessages}
          >
            <ArrowDownToLine size={16} aria-hidden="true" />
          </button>
        )}
      </div>

      {/* Input area */}
      <div className="chat-input-area" style={{
        padding: "var(--chat-input-padding)",
        background: "var(--bg-workspace)",
      }}>
        {activeEngineRecovery && (
          <div role="status" style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 9 }}>
            <span style={{ color: "var(--text-muted)", fontSize: 12 }}>ZCode 会话已不可用。已保存的聊天记录仍可查看。</span>
            <button
              type="button"
              style={{
                border: "1px solid var(--border-default)", borderRadius: 6, padding: "5px 10px",
                background: "var(--bg-surface)", color: "var(--text-primary)", fontSize: 12,
                cursor: switchingEngine ? "wait" : "pointer",
              }}
              disabled={switchingEngine}
              onClick={() => void switchEngine(activeEngineRecovery.targetAgentType, activeEngineRecovery.sourceSessionId)}
            >
              {switchingEngine ? "正在接续…" : "用 Qoder 继续"}
            </button>
          </div>
        )}
        {isCompatibilityReadOnly && (
          <div style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            marginBottom: 9,
            padding: "8px 10px",
            border: "1px solid var(--border-default)",
            borderRadius: 6,
            background: "var(--bg-surface)",
            color: compatibilityStatus === "incompatible" ? "var(--danger)" : "var(--text-muted)",
            fontSize: 12,
          }}>
            <span style={{ flex: 1 }}>
              {compatibilityStatus === "incompatible"
                ? compatibilityFailure || sessionSummary?.compatibility?.reason || `Codex ${sessionSummary?.compatibility?.producerVersion ?? "未知版本"} 与当前 ${sessionSummary?.compatibility?.readerVersion ?? "运行时"} 不兼容`
                : `正在使用 Codex ${sessionSummary?.compatibility?.readerVersion ?? "当前版本"} 验证此会话`}
            </span>
          </div>
        )}
        {showOccupiedRecoveryBanner && (
          <div style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            marginBottom: 9,
            padding: "8px 10px",
            border: "1px solid var(--border-default)",
            borderRadius: 6,
            background: "var(--bg-surface)",
            color: "var(--text-muted)",
            fontSize: 12,
          }}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>
            </svg>
            <span style={{ flex: 1 }}>
              {occupiedRecovery?.forkSessionId
                ? "副本已创建，但消息尚未发送成功。"
                : "此会话仍由原客户端持有，可创建副本继续。"}
            </span>
            {showOccupiedRecoveryBanner && (
              <button
                type="button"
                onClick={() => void handleForkOccupiedSession()}
                disabled={isForkingSession}
                style={{
                  flexShrink: 0,
                  border: "1px solid var(--border-default)",
                  borderRadius: 5,
                  padding: "5px 9px",
                  background: "var(--bg-workspace)",
                  color: "var(--text-primary)",
                  fontSize: 12,
                  fontWeight: 600,
                  cursor: isForkingSession ? "wait" : "pointer",
                  opacity: isForkingSession ? 0.65 : 1,
                }}
              >
                {isForkingSession
                  ? occupiedRecovery?.forkSessionId ? "正在发送…" : "正在创建…"
                  : occupiedRecovery?.forkSessionId ? "重新发送" : "以副本继续"}
              </button>
            )}
          </div>
        )}
        <CronTaskPanel cronTasks={cronTasks} setCronTasks={setCronTasks} addMessage={addMessage} />
        <ComposerAttachments attachments={attachments} pendingImages={pendingImages}
          isNativeRuntime={isNativeRuntime} webShell={webShell} selectedProfile={selectedProfile}
          setPreviewedMessageImage={setPreviewedMessageImage} />

        {(composerAgentType === "deepseek-harness" || composerAgentType === "opencode") && viewSessionId && conversationApi?.listSessionBackgroundJobs && (
          <SessionBackgroundJobs key={`background-jobs:${viewSessionId}`} sessionId={viewSessionId} agentType={composerAgentType} />
        )}
        <SessionGoalQueue key={`goal-queue:${viewSessionId}`} queued={goalState.queued}
          onEdit={editGoal}
          insertion={canInsertQueuedGoal ? { mode: canSteerQueuedGoals ? "current" : "next", submit: insertGoal } : undefined}
          onRemove={removeGoal} onReorder={reorderQueuedGoal} />

        <QueuedMessages queue={queue} visibleMessages={visibleMessages} viewSessionId={viewSessionId}
          hasDurableMessageQueue={hasDurableMessageQueue} canSteerQueuedMessages={canSteerQueuedMessages}
          messageSkills={messageSkills} setPreviewedMessageImage={setPreviewedMessageImage} />
        {/* Input box */}
        {failedSkips.map(({ askUser }) => (
          <div key={askUser!.questionId} className="ask-user-skip-notice" role="status">
            <span>已关闭，跳过未送达</span>
            <button type="button" title={askUser!.question} onClick={() => setQuestionClosure(askUser!.questionId, null)}>重新打开</button>
          </div>
        ))}
        {bottomPendingQuestionMessages.length > 0 && (
          <div ref={pendingQuestionsRef} className="chat-pending-questions" role="region" aria-label="待回答的问题"
            tabIndex={desktopBot ? -1 : undefined} style={{ maxHeight: "min(50vh, 480px)", overflowY: "auto", flexShrink: 0 }}>
            {bottomPendingQuestionMessages.map(renderQuestionCard)}
          </div>
        )}
        <div ref={pickerAnchorRef} className="composer-anchor" style={{ position: "relative" }}>

        {mcpWarning && mcpWarning.sessionId === viewSessionId && (
          <div className="parallel-send-notice" role="status" style={{ color: "var(--warning)" }}>
            <span>{mcpWarning.label}</span>
            <button type="button" onClick={() => setMcpWarning(null)} aria-label="关闭 MCP 提示">关闭</button>
          </div>
        )}
        {parallel.error && <div className="parallel-send-notice" role="alert">{parallel.error}</div>}
        {parallel.failed.map(failure => <div className="parallel-send-notice" role="alert" key={`${failure.member.id}:${failure.message.sourceMessageId}`}>
          <span>{AGENT_LABELS[failure.member.agentType]}：{failure.error}</span>
          <button type="button" disabled={parallel.submitting || failure.blocked} onClick={() => {
            void parallel.retry(failure).then(result => {
              if (!result.accepted.length) return;
              if (readSessionDraft(failure.member.id) === failure.message.content) {
                clearSessionDraft(failure.member.id);
                void imageDraftCoordinator.clear(failure.member.id);
              }
              if (viewSessionId === failure.member.id && composerDraftRef.current.text === failure.message.content) {
                setInput(""); setPendingImages([]);
              }
            }).catch(cause => setError(cause instanceof Error ? cause.message : "重试发送失败"));
          }}>重试发送</button>
        </div>)}

        <div className={`composer-shell${isNewSessionComposer ? " composer-shell--new-session" : ""}${isParallelComposer ? " composer-shell--parallel" : ""}`}
          onDragOverCapture={handleComposerDragOver}
          onDropCapture={handleComposerDrop}
          style={{
          display: "flex",
          flexDirection: "column",
          gap: 0,
          background: "var(--bg-surface)",
          borderRadius: 14,
          overflow: "visible",
        }}>
          {isNewSessionComposer && (onSelectAgent || workspaces !== undefined || onSelectWorkspace !== undefined) && (
            <div className="composer-context-row" role="group" aria-label="新会话的 Agent 和目录">
              {onSelectAgent && (
                <ComposerAgentPicker value={composerAgentType} health={runtimeHealth} onChange={onSelectAgent}
                  values={newSessionAgents} onValuesChange={types => {
                    setNewSessionAgents(types); setNewSessionViewingAgent(types.includes(newSessionViewingAgent) ? newSessionViewingAgent : types[0]);
                    if (types.length === 1) onSelectAgent(types[0]);
                  }} />
              )}
              {(workspaces !== undefined || onSelectWorkspace !== undefined) && (
                <>
                  <ComposerWorkspacePicker
                    value={selectedProjectId ?? null}
                    workspaces={workspaces ?? []}
                    onChange={(projectId) => onSelectWorkspace?.(projectId)}
                    onPickFolder={onPickWorkspaceFolder}
                  />
                  <label className="composer-worktree-toggle" title="创建独立的 Git Worktree 后再开始会话">
                    <input
                      type="checkbox"
                      aria-label="创建 Worktree"
                      data-create-worktree={createWorktree ? "true" : "false"}
                      checked={createWorktree}
                      disabled={!workspacePath?.trim()}
                      onChange={event => setCreateWorktree(event.target.checked)}
                    />
                    <span>Worktree</span>
                  </label>
                </>
              )}
            </div>
          )}
          {!isNewSessionComposer && parallel.group && <div className="composer-context-row" role="group" aria-label="消息发送对象">
            <ComposerAgentPicker value={composerAgentType} health={runtimeHealth} onChange={() => undefined}
              purpose="recipients" allowedAgentTypes={parallel.group.members.map(member => member.agentType)}
              values={parallel.group.members.filter(member => parallel.recipients.includes(member.id)).map(member => member.agentType)}
              onValuesChange={types => parallel.setRecipients(parallel.group!.members.filter(member => types.includes(member.agentType)).map(member => member.id))} />
            <span className="parallel-composer-directory" title={parallel.group.cwd}>{parallel.group.cwd.split(/[\\/]/).filter(Boolean).at(-1)}</span>
          </div>}
          {canSwitchSessionEngine && sessionSummary && (
            <div className="composer-context-row composer-context-row--engine-switch" role="group" aria-label="会话 Agent">
              <ComposerAgentPicker
                value={composerAgentType}
                health={runtimeHealth}
                onChange={() => undefined}
                onSwitchEngine={(agentType) => void switchEngine(agentType)}
                switching={switchingEngine}
              />
              {sessionSummary.cwd && (
                <span className="parallel-composer-directory" title={sessionSummary.cwd}>
                  {sessionSummary.cwd.split(/[\\/]/).filter(Boolean).at(-1)}
                </span>
              )}
            </div>
          )}
          {/* Inner input row */}
          <div className="composer-input-row" style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "var(--composer-row-padding)",
          }}>
          {/* Hidden file input */}
          <input
            ref={fileInputRef}
            type="file"
            multiple
            style={{ display: "none" }}
            onChange={handleFileAttach}
          />

          {/* Pending agent chips (multiple) */}
          {pendingAgents.length > 0 && (
            <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0, flexWrap: "nowrap", overflow: "hidden", maxWidth: 300 }}>
              {pendingAgents.map(agent => (
                <div key={agent.id} style={{
                  display: "flex", alignItems: "center", gap: 3,
                  padding: "2px 7px 2px 6px",
                  borderRadius: 20,
                  background: "var(--accent-dim)",
                  border: "1px solid rgba(79,110,247,0.25)",
                  fontSize: 12, color: "var(--accent)",
                  flexShrink: 0, whiteSpace: "nowrap",
                }}>
                  <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
                    <circle cx="12" cy="8" r="4"/><path d="M20 21a8 8 0 1 0-16 0"/>
                  </svg>
                  @{agent.name}
                  <button
                    onClick={() => removePendingAgent(agent.id)}
                    style={{ background: "none", border: "none", color: "rgba(79,110,247,0.55)", cursor: "pointer", padding: 0, lineHeight: 1, fontSize: 12, display: "flex" }}
                  >✕</button>
                </div>
              ))}
            </div>
          )}

          <div className="composer-edit-area">
          {hasStyledSkills && <div className="composer-skill-overlay" data-reference-labels={hasStyledReferences || undefined} aria-hidden={hasStyledReferences ? undefined : true}>
            <div ref={skillMirrorRef} className="composer-text-input web-native-composer-textarea composer-skill-mirror">
              <SkillText projection={skillProjection} mirror onRemoveReference={canSubmitComposer ? removeComposerReference : undefined} />
            </div>
          </div>}
          <textarea
            className="composer-text-input web-native-composer-textarea"
            data-styled-skills={hasStyledSkills || undefined}
            ref={inputRef}
            rows={3}
            value={skillProjection.value}
            onChange={(event) => {
              const { value, selectionStart, selectionEnd } = event.currentTarget;
              editComposerText(value, selectionStart, selectionEnd);
            }}
            onSelect={(event) => {
              const { selectionStart, selectionEnd } = event.currentTarget;
              const start = composerSourceOffset(skillProjection, selectionStart);
              const end = composerSourceOffset(skillProjection, selectionEnd, selectionEnd !== selectionStart);
              if (!updateSlashToken(input, start, end, skillProjection.tokens)) updateAtQuery(input, start, end);
            }}
            onScroll={syncSkillMirror}
            onCopy={copyComposerText}
            onCut={copyComposerText}
            onBlur={() => setTimeout(() => {
              if (document.activeElement === inputRef.current) return;
              setAtQuery(null);
              setSlashToken(null);
            }, 120)}
            onKeyDown={handleComposerKeyDown}
            aria-label="消息"
            aria-keyshortcuts={prediction.text ? "Tab Enter" : undefined}
            placeholder={prediction.text || (isParallelComposer ? "输入消息，选择接收的 Agent" : codexReleaseState === "released" ? "已停止在 AgentRoam 中使用；Codex Desktop 最长约 30 分钟后可用" : isCompatibilityReadOnly ? (compatibilityStatus === "incompatible" ? "Codex 版本不兼容" : "正在验证会话兼容性") : isReadOnly ? "原客户端使用中，当前只读" : canGuideExternalSession(sessionSummary) ? "补充要求会交给桌面端原会话" : runtimeReady ? (goalMode ? "输入要持续推进的目标" : shouldQueueMessage ? "输入下一条排队消息" : isNewSessionComposer ? "描述你想做的事，第一条消息会创建会话" : "提出后续修改要求") : personalAgentModel?.profileId ? "请在 Bot 设置中重新选择模型" : "请先在设置中配置 API Key")}
            disabled={!canEditComposer}
          />
          {prediction.text && (
            <div className="composer-prediction-actions" onMouseDown={event => event.preventDefault()}>
              <button type="button" title="编辑建议（Tab）" aria-label={`编辑建议：${prediction.text}`}
                onClick={acceptPrediction}>
                <Pencil size={16} aria-hidden="true" />
              </button>
              <button type="button" title="发送建议（Enter）" aria-label={`发送建议：${prediction.text}`}
                onClick={sendPrediction}>
                <Send size={16} aria-hidden="true" />
              </button>
            </div>
          )}
          </div>

          {/* Shared action toolbar */}
          <div className="web-native-composer-toolbar">
              <button
                type="button"
                className="web-native-add-button"
                aria-label="添加附件或图片"
                title="添加附件或图片"
                disabled={!canSubmitComposer}
                onClick={() => fileInputRef.current?.click()}
              >
                <Paperclip size={20} aria-hidden="true" />
              </button>

              <button
                type="button"
                className={`web-native-runtime-status goal-mode-toggle${goalMode ? " is-active" : ""}`}
                aria-pressed={goalMode}
                aria-label={goalMode ? "关闭目标模式" : "开启目标模式"}
                title={goalMode ? "目标模式已开启" : "目标模式"}
                onClick={() => setGoalMode((enabled) => !enabled)}
              >
                <Target size={18} strokeWidth={1.9} aria-hidden="true" />
              </button>

              {codexMode === "plan" && (
                <button type="button" className="web-native-runtime-status goal-mode-toggle is-active"
                  aria-label="关闭 Codex 计划模式" aria-pressed={true} title="Codex 计划模式"
                  onClick={toggleCodexPlan}>
                  <ListChecks size={18} aria-hidden="true" />
                </button>
              )}

              <div className="web-native-permission-wrap" ref={permissionMenuRef}>
                  <button
                    type="button"
                    className={`web-native-runtime-status web-native-permission-button${usesNativePermissions ? "" : ` mode-${permissionMode}`}`}
                    aria-label={`会话权限：${permissionLabel}`}
                    aria-haspopup="menu"
                    aria-expanded={permissionMenuOpen}
                    title={`会话权限：${permissionLabel}`}
                    disabled={isSavingPermission || (usesNativePermissions && (!viewSessionId || !nativePermissions?.options.length || !conversationApi?.setSessionNativePermissionPreset))}
                    onClick={() => setPermissionMenuOpen((open) => !open)}
                  >
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                      <path d="M12 8v4" /><path d="M12 16h.01" />
                    </svg>
                  </button>
                  {permissionPopup.mounted && usesNativePermissions && (
                    <div {...permissionPopup.props} data-side="up" className="web-native-permission-menu" role="menu" aria-label={`${AGENT_LABELS[composerAgentType]} 原生权限`}>
                      {nativePermissions?.options.map(option => (
                        <button key={option.value} type="button" role="menuitemradio"
                          aria-checked={nativePermissions.currentValue === option.value}
                          className={nativePermissions.currentValue === option.value ? "is-active" : ""}
                          onClick={() => { void handleNativePermissionChange(option.value); }}>
                          <span className="web-native-permission-check" aria-hidden="true">{nativePermissions.currentValue === option.value ? "✓" : ""}</span>
                          <span className="web-native-permission-copy">
                            <strong>{nativePermissionLabel(option.value, option.label)}</strong>
                            {option.description && <small>{option.description}</small>}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                  {permissionPopup.mounted && !usesNativePermissions && (
                    <div {...permissionPopup.props} data-side="up" className="web-native-permission-menu" role="menu" aria-label="会话权限模式">
                      {PERMISSION_OPTIONS.map((option) => (
                        <button
                          key={option.value}
                          type="button"
                          role="menuitemradio"
                          aria-checked={permissionMode === option.value}
                          className={permissionMode === option.value ? "is-active" : ""}
                          onClick={() => { void handlePermissionModeChange(option.value); }}
                        >
                          <span className="web-native-permission-check" aria-hidden="true">
                            {permissionMode === option.value ? "✓" : ""}
                          </span>
                          <span className="web-native-permission-copy">
                            <strong>{option.label}</strong>
                            <small>{option.description}</small>
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
              </div>

              <div className="web-native-context-control">
                {composerAgentType === "deepseek-harness" ? (
                  <HarnessModeControl sessionId={viewSessionId} mode={sessionSummary?.nativeMode}
                    prepareSession={isNewSessionComposer ? prepareHarnessModeSession : undefined}
                    onSessionPrepared={async created => {
                      sessionIdRef.current = created.id;
                      setSessionId(created.id);
                      if (onSessionCreated) await onSessionCreated(created.id, created);
                    }} />
                ) : (
                  <ContextUsageBar
                    usage={viewSessionId ? contextUsageBySession[viewSessionId] : undefined}
                    contextWindowK={contextWindow}
                    compact
                  />
                )}
              </div>

              {isParallelComposer ? <ParallelAgentSettings
                contextWindowK={contextWindow}
                agentTypes={parallel.group ? parallel.group.members.map(member => member.agentType) : newSessionAgents}
                sessions={parallel.group?.members}
                customerProfiles={profiles} customerProfileId={activeProfileId}
                onCustomerProfileChange={id => { void switchActiveProfile(id); }}
                customerEffort={{ value: reasoningEffort, options: EFFORT_OPTIONS, onChange: value => { setField("reasoningEffort", value); void saveToSystem(); } }}
                onChange={() => setNativePref(loadNativeRunPref(composerAgentType))}
                onOpenSession={member => { void parallel.select(member, async () => {
                  writeSessionDraft(member.id, composerDraftRef.current.text);
                  await imageDraftCoordinator.save(member.id, composerDraftRef.current.images);
                }); }}
              /> : <div className={`web-native-model-control${isNativeRuntime ? " web-native-model-control--native" : ""}`} title="切换模型">
                {isNativeRuntime && isNativeAgentType(composerAgentType) ? (
                  <>
                    {(!supportsNativeModelSelection || !nativeModelPickerReady) && <span
                      className="web-native-model-agent"
                      title={`${NATIVE_AGENT_LABELS[composerAgentType]} 会话`}
                    >
                      <AgentBrandIcon agentType={composerAgentType} size={14} />
                      <span className="web-native-model-agent-name">{NATIVE_AGENT_LABELS[composerAgentType]}</span>
                    </span>}
                    {!supportsNativeModelSelection && <span title="子会话沿用原生模型设置">原生模型</span>}
                    {supportsNativeModelSelection && (composerAgentType === "qoder" || composerAgentType === "zcode" || composerAgentType === "opencode" || composerAgentType === "agy") && (
                      <NativeModelCatalogNotice status={nativeModelCatalog.status} error={nativeModelCatalog.error} onRetry={nativeModelCatalog.retry} />
                    )}
                    {supportsNativeModelSelection && nativeModelPickerReady && (
                      <ComposerModelPicker
                        ref={modelPickerRef}
                        icon={<AgentBrandIcon agentType={composerAgentType} size={14} />}
                        value={selectedNativeModelKey}
                        options={[
                          { value: "", label: "默认模型" },
                          ...(composerAgentType === "opencode" ? openCodeRuntimeModelGroups.flatMap(group =>
                            group.models.map(model => ({ value: nativeModelKey(model), label: model.optionLabel, group: group.label })),
                          ) : runtimeModelOptions.map(option => ({ value: option.key, label: option.label }))),
                        ]}
                        onChange={value => updateNativePref({ model: value ? nativeModelFromKey(value, nativeModels) : undefined })}
                      />
                    )}
                  </>
                ) : hasBotModelPicker ? (
                  <ComposerModelPicker
                    key={viewSessionId}
                    ref={modelPickerRef}
                    value={botProfileOverride ?? ""}
                    triggerLabel={personalModelLabel}
                    options={[
                      { value: "", label: "跟随全局模型" },
                      ...profiles.filter(profileIsConfigured).map(profile => ({ value: profile.id, label: profile.name || profile.modelId,
                        quotaProfileId: profile.provider === "aihub" ? undefined : profile.id })),
                    ]}
                    onChange={value => { if (viewSessionId) setSessionModelProfile(viewSessionId, value); }}
                  />
                ) : personalAgentModel ? (
                  <button type="button" className="web-native-model-picker-trigger" aria-haspopup="dialog"
                    aria-label={nativeBotEngine ? `设置 Bot 对话引擎：${personalModelLabel}` : `设置 Bot 对话模型：${personalModelLabel}`} title={personalModelLabel} onClick={personalAgentModel.onOpenSettings}>
                    <span className="composer-model-trigger-label">{personalModelLabel}</span>
                  </button>
                ) : (
                  <ComposerModelPicker
                    ref={modelPickerRef}
                    value={activeProfileId}
                    disabled={profiles.length === 0}
                    options={profiles.length === 0 ? [{ value: "", label: "未配置模型" }]
                      : profiles.map(profile => ({ value: profile.id, label: profile.name || profile.modelId,
                        quotaProfileId: profile.provider === "aihub" ? undefined : profile.id }))}
                    onChange={value => { void switchActiveProfile(value); }}
                  />
                )}
              </div>}

              {isParallelComposer && !canStopRun ? null : canStopRun ? (
                <button type="button" onClick={() => handleAbort("button")} className="web-native-stop-button" aria-label="停止生成" title="停止生成">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <rect x="6" y="6" width="12" height="12" rx="2" />
                  </svg>
                </button>
              ) : isNativeRuntime && nativeEffortOptions.length > 0 ? (
                <div className="web-native-effort-wrap" ref={nativeEffortMenuRef}>
                  <button
                    type="button"
                    className="web-native-effort-button"
                    aria-expanded={nativeEffortMenuOpen}
                    aria-label={`推理强度：${activeNativeEffort ? NATIVE_EFFORT_LABELS[activeNativeEffort] : "默认"}`}
                    title={`推理强度：${activeNativeEffort ? NATIVE_EFFORT_LABELS[activeNativeEffort] : "默认"}（点击切换）`}
                    onClick={() => setNativeEffortMenuOpen((open) => !open)}
                  >
                    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M9.5 4.5A3.5 3.5 0 0 0 6 8v1a3 3 0 0 0-2 2.83V14a3 3 0 0 0 3 3h.25A3.75 3.75 0 0 0 11 20.75V3.25A3.75 3.75 0 0 0 9.5 4.5Z" />
                      <path d="M14.5 4.5A3.5 3.5 0 0 1 18 8v1a3 3 0 0 1 2 2.83V14a3 3 0 0 1-3 3h-.25A3.75 3.75 0 0 1 13 20.75V3.25a3.75 3.75 0 0 1 1.5 1.25Z" />
                    </svg>
                  </button>
                  {nativeEffortPopup.mounted && (
                    <div {...nativeEffortPopup.props} data-side="up" className="web-native-effort-menu" role="menu" aria-label="推理强度">
                      <button
                        type="button"
                        role="menuitemradio"
                        aria-checked={!activeNativeEffort}
                        className={!activeNativeEffort ? "is-active" : undefined}
                        onClick={() => {
                          updateNativePref({ reasoningEffort: undefined });
                          setNativeEffortMenuOpen(false);
                        }}
                      >
                        <span className="web-native-effort-check" aria-hidden="true">
                          {!activeNativeEffort ? "✓" : ""}
                        </span>
                        默认
                      </button>
                      {nativeEffortOptions.map((option) => (
                        <button
                          key={option}
                          type="button"
                          role="menuitemradio"
                          aria-checked={activeNativeEffort === option}
                          className={activeNativeEffort === option ? "is-active" : undefined}
                          onClick={() => {
                            updateNativePref({ reasoningEffort: option });
                            setNativeEffortMenuOpen(false);
                          }}
                        >
                          <span className="web-native-effort-check" aria-hidden="true">
                            {activeNativeEffort === option ? "✓" : ""}
                          </span>
                          {NATIVE_EFFORT_LABELS[option]}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              ) : isNativeRuntime ? (
                <span className="web-native-agent-status" role="status" aria-label="Agent 空闲" title="Agent 空闲">
                  <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M9.5 4.5A3.5 3.5 0 0 0 6 8v1a3 3 0 0 0-2 2.83V14a3 3 0 0 0 3 3h.25A3.75 3.75 0 0 0 11 20.75V3.25A3.75 3.75 0 0 0 9.5 4.5Z" />
                    <path d="M14.5 4.5A3.5 3.5 0 0 1 18 8v1a3 3 0 0 1 2 2.83V14a3 3 0 0 1-3 3h-.25A3.75 3.75 0 0 1 13 20.75V3.25a3.75 3.75 0 0 1 1.5 1.25Z" />
                  </svg>
                  <span aria-hidden="true" />
                </span>
              ) : (
                <div className="web-native-effort-wrap" ref={effortMenuRef}>
                  <button
                    type="button"
                    className="web-native-effort-button"
                    aria-expanded={effortMenuOpen}
                    aria-label={`推理强度：${EFFORT_LABELS[reasoningEffort]}`}
                    title={`推理强度：${EFFORT_LABELS[reasoningEffort]}（点击切换）`}
                    onClick={() => setEffortMenuOpen((open) => !open)}
                  >
                    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M9.5 4.5A3.5 3.5 0 0 0 6 8v1a3 3 0 0 0-2 2.83V14a3 3 0 0 0 3 3h.25A3.75 3.75 0 0 0 11 20.75V3.25A3.75 3.75 0 0 0 9.5 4.5Z" />
                      <path d="M14.5 4.5A3.5 3.5 0 0 1 18 8v1a3 3 0 0 1 2 2.83V14a3 3 0 0 1-3 3h-.25A3.75 3.75 0 0 1 13 20.75V3.25a3.75 3.75 0 0 1 1.5 1.25Z" />
                    </svg>
                  </button>
                  {effortPopup.mounted && (
                    <div {...effortPopup.props} data-side="up" className="web-native-effort-menu" role="menu" aria-label="推理强度">
                      {EFFORT_OPTIONS.map((option) => (
                        <button
                          key={option.value}
                          type="button"
                          role="menuitemradio"
                          aria-checked={reasoningEffort === option.value}
                          className={reasoningEffort === option.value ? "is-active" : undefined}
                          onClick={() => {
                            setField("reasoningEffort", option.value);
                            void saveToSystem();
                            setEffortMenuOpen(false);
                          }}
                        >
                          <span className="web-native-effort-check" aria-hidden="true">
                            {reasoningEffort === option.value ? "✓" : ""}
                          </span>
                          {option.label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <button
                type="button"
                onClick={handleSend}
                disabled={uploadPercent !== null || creatingSession || (!viewSessionId && sessionCreationPending) || !canSubmitComposer || nativeGoal.pending || pendingImageReads > 0 || (!input.trim() && !pendingImages.length && !attachedFiles.length)}
                className="web-native-send-button"
                aria-busy={creatingSession || uploadPercent !== null}
                aria-label={creatingSession ? "正在创建会话" : !isParallelComposer && shouldQueueMessage ? "排队发送" : "发送"}
                title={!isParallelComposer && shouldQueueMessage ? "排队发送" : "发送"}
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M12 19V5M5 12l7-7 7 7" />
                </svg>
              </button>
          </div>
          </div>{/* end inner input row */}
        </div>{/* end input box */}
        </div>{/* end relative wrapper */}
      </div>

      {terminalOpen && viewSessionId && terminalCwd && <Suspense fallback={<SessionLoading label="正在打开终端" />}>
        <SessionTerminalDock key={viewSessionId} id={terminalDockId} sessionId={viewSessionId} cwd={terminalCwd}
          focused={pageActive} onClose={closeTerminalDock} />
      </Suspense>}

      {desktopWorkspaceActive && <MessageImageLightbox
        image={previewedMessageImage}
        onClose={() => setPreviewedMessageImage(null)}
      />}

      {/* ── Picker overlays rendered via portal to escape overflow:hidden ancestors ── */}
      <MotionPortal surface="menu">{desktopWorkspaceActive && atQuery !== null && pickerOptionCount > 0 && (
        <div ref={mentionMenuRef} className="composer-picker" aria-label="引用" style={{
          position: "fixed",
          ...mentionMenuPosition,
          background: "var(--bg-surface)",
          border: "1px solid var(--border-default)",
          borderRadius: 10,
          boxShadow: "var(--shadow-md)",
          overflowY: "auto",
          overscrollBehavior: "contain",
          zIndex: 99999,
        }}>
          {filteredAgents.length > 0 && <div className="composer-picker-label">智能体</div>}
          {filteredAgents.map((agent, index) => (
            <button key={agent.id}
              type="button" className="composer-picker-option" aria-current={index === activeComposerOption}
              onMouseDown={event => event.preventDefault()} onClick={() => selectAgent(agent)}>
              <strong>@{agent.name}</strong>
              {agent.description && <small>{agent.description}</small>}
            </button>
          ))}
          {codexComposer.files.length > 0 && <div className="composer-picker-label">工作区文件和文件夹</div>}
          {codexComposer.files.map((path, index) => (
            <button key={path} type="button" className="composer-picker-option composer-picker-path"
              aria-current={index + filteredAgents.length === activeComposerOption}
              onMouseDown={event => event.preventDefault()} onClick={() => selectComposerFile(path)}>
              {composerReferenceKind(path) === "folder" ? <Folder size={16} aria-hidden="true" />
                : composerReferenceKind(path) === "image" ? <ImageIcon size={16} aria-hidden="true" /> : <FileText size={16} aria-hidden="true" />}
              <strong title={path}>{path}</strong>
            </button>
          ))}
        </div>
      )}</MotionPortal>

      <MotionPortal surface="menu">{desktopWorkspaceActive && filteredSkills.length > 0 && (
        <div ref={slashMenuRef} className="composer-picker" role="region" aria-label={slashCommand ? "指令和技能" : "Codex 技能"} style={{
          position: "fixed",
          ...slashMenuPosition,
          background: "var(--bg-surface)",
          border: "1px solid var(--border-default)",
          borderRadius: 10,
          boxShadow: "var(--shadow-md)",
          zIndex: 99999,
          overflowY: "auto",
          overscrollBehavior: "contain",
        }}>
          <div className="composer-picker-label">{slashCommand ? "指令和技能" : "Codex 技能"}</div>
          {filteredSkills.map((skill, index) => (
            <button key={skill.name}
              type="button" className="composer-picker-option" aria-current={index === activeComposerOption}
              data-skill-option={skill.isSkill || undefined}
              onMouseDown={event => event.preventDefault()}
              onClick={() => selectSkill(skill)}>
              <strong title={`${slashCommand ? "/" : "$"}${skill.name}`}>
                {skill.isSkill ? composerSkillName(skill) : `/${skill.name}`}
              </strong>
              {skill.description && <small>{skill.description}</small>}
            </button>
          ))}
        </div>
      )}</MotionPortal>
    </div>
    </MessageMediaWorkspace.Provider>
    </AgentStoreProvider>
  );
}
