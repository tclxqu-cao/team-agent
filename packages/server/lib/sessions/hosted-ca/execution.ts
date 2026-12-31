import { enqueueHostedMemory } from "../../memory/hosted-extraction";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { COMPUTER_USE_SKILL_NAME } from "@agent/computer-use";
import {
  CUSTOMER_AGENT_ACTIVE_RUN_KEY, EngineSwitchDelivery, EngineThreadHistoryRecall, EngineThreadHistoryTool, GOAL_MESSAGE_NAME,
  readCustomerAgentRunMarker, type AgentEvent, type CustomerAgentRunMarker,
  type HarnessServiceClient, type IAgentLoop, type ITool, type RunResult, type RunTerminalEvent,
  type SQLiteRemoteToolStore, type SQLiteSessionRunStore, type SQLiteSessionStore,
} from "@agent/core";
import { stageCaFiles, SubAgentDispatcher } from "@agent/native-runtime";
import { isPersonalAgentSessionId } from "@agent/shared/contracts/personal-agent";
import { AskUserTool, CaRunPlan, type AskUserRequest, type ToolPermissionGate } from "ca-agent/host";
import { cloudModeEnabled } from "../../cloud-device-runtime";
import { registerCustomerComputerSkill, registerCustomerComputerTool } from "../../computer-use/computer-use";
import { getEngineSwitchRepository } from "../../engine-switch/state";
import { engineSessionDetail } from "../../engine-switch/session-access";
import { serverLogger } from "../../host/global-logger";
import { getNativeRuntimeService } from "../../native-runtime/native-runtime-service";
import { BOT_EXECUTION_INSTRUCTIONS, BOT_RUNTIME_MARKER, BotConversationEngine } from "../../personal-agent/bot-conversation-engine";
import { botDirectoryPolicy, botLocalToolNames, botPermissionGate } from "../../personal-agent/bot-local-tools";
import { personalAgentBotForSession, personalAgentComputerEnabled, readPersonalAgentProfile } from "../../personal-agent/personal-agent-store";
import { personalAgentInstructions, personalAgentTools } from "../../personal-agent/personal-agent-tools";
import { businessCatalog } from "../../settings/business-catalog";
import { configureSharedRun, effectiveCapabilityPolicy, type SharedRunOptions } from "../../settings/shared-run-config";
import { sharedSettings, type SharedSettings } from "../../settings/shared-settings";
import { customerAgentFileChanges } from "../session-history-source";
import type { HostedCaEvents } from "./events";
import type { HostedCaQuestions } from "./questions";
import { decorateTerminal, sentImagePresentation, type HostedCaRunHistory } from "./run-history";
import { registerCustomerTools } from "./tools";
import { customerBotSessionTools } from "../../personal-agent/bot-session-tools";
import type { HostedCaWorkspaces } from "./workspaces";

export interface ActiveCustomerAgentRun {
  runId: string;
  source: "user" | "goal";
  agent: IAgentLoop | null;
  aborted?: boolean;
  abortChildren?: () => void;
}

export interface RunStats {
  failed: boolean;
  usageLimited: boolean;
  responseText: string;
  toolResultText: string;
}

interface HostedCaExecution {
  baseDir: string;
  workingDirectory: string;
  defaultRemoteToolsProjectId: string;
  sessionStore: SQLiteSessionStore;
  remoteToolStore: SQLiteRemoteToolStore;
  runStore: SQLiteSessionRunStore;
  history: HostedCaRunHistory;
  workspaces: HostedCaWorkspaces;
  events: HostedCaEvents;
  questions: HostedCaQuestions;
  toolPermissionGate: ToolPermissionGate;
  harness: HarnessServiceClient;
  control: {
    currentRun(): ActiveCustomerAgentRun | undefined;
    clearStopIntent(): void;
    startDelegatedRun(input: string, sessionId: string): { runId: string; completion: Promise<void> };
    delegatedPhase(sessionId: string): "waiting_for_human" | "running" | "idle";
  };
  plans: {
    override(): CaRunPlan | null;
    resetCatalogDefaults(): void;
    goalTools(sessionId: string): ITool[] | undefined;
  };
}

export function errorCode(error: unknown): { code?: string } {
  return error && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? { code: error.code }
    : {};
}

export async function executeHostedCaRun(
  execution: HostedCaExecution,
  input: string,
  sessionId: string,
  runId: string,
  images: string[] | undefined,
  settings: SharedSettings,
  options: SharedRunOptions,
  runStats: RunStats,
): Promise<void> {
  const {
    baseDir, workingDirectory, defaultRemoteToolsProjectId, sessionStore, remoteToolStore, runStore,
    history, workspaces, events: eventStream, questions, toolPermissionGate, harness, control, plans,
  } = execution;
  const goalSource = options.source === "goal";
  let session = await sessionStore.get(sessionId);
  if (!session) throw new Error(`Session not found: ${sessionId}`);
  const personalBotId = isPersonalAgentSessionId(sessionId) ? personalAgentBotForSession(sessionId) : null;
  const staleMarker = readCustomerAgentRunMarker(session.metadata);
  if (staleMarker && staleMarker.runId !== runId) {
    const terminal = session.events.slice(staleMarker.eventStart).find((event) =>
      (event.type === "done" || event.type === "error" || event.type === "turn_aborted") && event.result,
    );
    if (!terminal) {
      await sessionStore.addEvent(sessionId, decorateTerminal({
        type: "error",
        code: "RUNTIME_INTERRUPTED",
        message: "Customer Agent runtime restarted; this turn was interrupted.",
      }, staleMarker));
    }
    await history.commitRun(sessionId, staleMarker, "failed");
    session = await sessionStore.get(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
  }
  if (!goalSource) await sessionStore.consumePendingAutoTitle(sessionId, input);
  session = await sessionStore.get(sessionId);
  if (!session) throw new Error(`Session not found: ${sessionId}`);
  let marker: CustomerAgentRunMarker = {
    source: goalSource ? "goal" : "user",
    runId,
    eventStart: session.events.length,
    messageStart: session.messages.length,
    startedAt: new Date().toISOString(),
  };
  const presentation = sentImagePresentation(images);
  await runStore.appendMessagesAndUpdate(sessionId, [{
    role: "user",
    content: input,
    ...(goalSource ? { name: GOAL_MESSAGE_NAME } : {}),
    ...(presentation ? { presentation } : {}),
  }], {
    status: "active",
    metadata: { ...session.metadata, supervisionStoppedAt: undefined, [CUSTOMER_AGENT_ACTIVE_RUN_KEY]: marker },
  });
  const engineDelivery = personalBotId ? undefined
    : new EngineSwitchDelivery(getEngineSwitchRepository()).prepare(sessionId, input, images);
  const historyRecall = personalBotId ? undefined
    : new EngineThreadHistoryRecall(getEngineSwitchRepository(), id => engineSessionDetail(id));
  control.clearStopIntent();
  const personal = personalBotId ? readPersonalAgentProfile(personalBotId) : null;
  const nativeBotEngine = personal?.conversationEngine && personal.conversationEngine !== "customer-agent"
    ? personal.conversationEngine : undefined;
  if (personal && !nativeBotEngine && session.metadata[BOT_RUNTIME_MARKER]) {
    const stored = await sessionStore.get(sessionId);
    if (stored) await sessionStore.update(sessionId, { metadata: { ...stored.metadata, [BOT_RUNTIME_MARKER]: undefined } });
  }
  const canDelegate = personal?.delegationEnabled !== false;
  const isDelegatedSession = Boolean(session.metadata.delegatedByPersonalAgentSession);
  const personalTools = personal && !nativeBotEngine ? personalAgentTools(runId, sessionId, request => questions.createQuestion(request, sessionId), !canDelegate || isDelegatedSession ? undefined : {
    start: (task, targetSessionId) => control.startDelegatedRun(task, targetSessionId),
    phase: targetSessionId => control.delegatedPhase(targetSessionId),
  }).filter(tool => canDelegate || !["personal_agent_dispatch", "personal_agent_schedule"].includes(tool.name)) : [];
  if (personal && !nativeBotEngine && options.allowBotTools !== false) {
    personalTools.push(...customerBotSessionTools(sessionId).filter(tool =>
      tool.name === "bot_schedule" ? !isDelegatedSession : canDelegate));
  }
  const computerEnabled = !personal || personalAgentComputerEnabled(personal);
  const allowedPersonalTools = personal ? [
    "ask_user", "skill_load", "skill_discover", "session_history",
    ...botLocalToolNames(personal), ...personalTools.map(tool => tool.name),
    ...(personal.memoryEnabled !== false ? ["memory_search", "memory_save", "memory_forget"] : []),
    ...(computerEnabled ? ["computer", "desktop_lock", "desktop_unlock"] : []),
  ] : [];
  if (personal) options = {
    scheduledBot: options.scheduledBot,
    profileId: options.profileId,
    toolExecutionPolicy: options.toolExecutionPolicy,
    agentIds: [],
    enabledTools: allowedPersonalTools,
    enabledSkills: settings.enabledSkills === undefined ? undefined : [
      ...settings.enabledSkills.filter(name => name !== COMPUTER_USE_SKILL_NAME),
      ...(computerEnabled ? [COMPUTER_USE_SKILL_NAME] : []),
    ],
    skillsProjectDir: settings.workingDirectory,
    memoryEnabled: personal.memoryEnabled !== false,
    memoryAgentId: personalBotId ?? undefined,
    instructions: personalAgentInstructions(personal, personalTools)
      + (options.scheduledBot ? "\n" + BOT_EXECUTION_INSTRUCTIONS : ""),
  };
  const runWorkingDirectory = personalBotId ? join(baseDir, ".agent-data", "personal-agent", personalBotId)
    : await workspaces.resolveSessionWorkingDirectory(session, settings.workingDirectory || workingDirectory);
  if (personal) await mkdir(runWorkingDirectory, { recursive: true });
  // Replace the replay window for this run, but keep SSE ids monotonic so a
  // subscriber opened before admission does not reject the new run as stale.
  eventStream.beginRun(sessionId);
  const runProjectId = session?.projectId || defaultRemoteToolsProjectId;
  const catalog = businessCatalog();
  const emitChild = (event: AgentEvent, id = sessionId) => {
    void sessionStore.addEvent(id, event).catch((error) => console.error("Child event persistence failed", error));
    eventStream.emit(id, event);
  };
  const parentDefinitionId = options.agentIds?.[0];
  const parentDefinition = parentDefinitionId
    ? await catalog.agents.get(parentDefinitionId)
    : null;
  const dynamicTeam = options.dynamicTeam ? {
    maxWorkers: options.dynamicTeam.maxWorkers,
    maxParallel: options.dynamicTeam.maxParallel,
    workerTimeoutMs: options.dynamicTeam.workerTimeoutSeconds * 1_000,
    runId,
    profileId: options.profileId || parentDefinition?.capabilities.profileId || undefined,
    enabledTools: parentDefinition?.capabilities.disableTools ? [] : effectiveCapabilityPolicy(
      parentDefinition?.capabilities.enabledTools,
      options.enabledTools,
    )?.filter((name) => !["spawn_agent", "dispatch_agent", "wait_agent"].includes(name)),
    enabledSkills: parentDefinition?.capabilities.disableSkills ? [] : effectiveCapabilityPolicy(
      parentDefinition?.capabilities.enabledSkills,
      options.enabledSkills,
    ),
    enabledMCPServers: parentDefinition?.capabilities.disableMCPServers ? [] : effectiveCapabilityPolicy(
      parentDefinition?.capabilities.enabledMCPServers,
      options.enabledMCPServers,
    ),
    memoryEnabled: options.memoryEnabled,
    prepareBuilder: async (builder: CaRunPlan, capabilities: {
      profileId?: string;
      enabledTools: string[];
      enabledSkills: string[];
      enabledMCPServers: string[];
      memoryEnabled?: boolean;
    }) => {
      builder
        .withWorkingDirectory(runWorkingDirectory)
        .withRemoteToolStore(remoteToolStore, runProjectId);
      return configureSharedRun(builder, settings, {
        ...(options.model ? { model: options.model } : {}),
        ...(capabilities.profileId ? { profileId: capabilities.profileId } : {}),
        agentIds: [],
        enabledTools: capabilities.enabledTools,
        enabledSkills: capabilities.enabledSkills,
        enabledMCPServers: capabilities.enabledMCPServers,
        memoryEnabled: capabilities.memoryEnabled,
        toolExecutionPolicy: options.toolExecutionPolicy,
      });
    },
  } : undefined;
  const dispatcher = new SubAgentDispatcher(
    catalog.agents,
    sessionStore,
    sharedSettings().store,
    catalog.memory,
    (builder, id) => registerCustomerTools(builder, id, emitChild, (request, id) => questions.createQuestion(request, id), undefined, options.allowBotTools !== false),
    emitChild,
    toolPermissionGate,
    dynamicTeam,
  );
  const owner = control.currentRun();
  if (owner) owner.abortChildren = () => dispatcher.abortAll();
  const selectedIds = personal ? [] : options.agentIds ?? [];
  const agentIds: Array<string | undefined> = selectedIds.length ? selectedIds : [undefined];
  let firstResult: RunResult | undefined;
  let turnFiles = options.attachments;
  let delegatedUsage = !!options.dynamicTeam || agentIds.length > 1;
  const terminalEvent = (event: RunTerminalEvent): RunTerminalEvent => {
    const decorated = decorateTerminal(event, marker, {
      cancelled: control.currentRun()?.aborted,
      partialUsage: delegatedUsage,
      result: firstResult,
    });
    firstResult ??= decorated.result;
    return decorated;
  };
  for (let index = 0; index < agentIds.length; index++) {
    const lastAgent = index === agentIds.length - 1;
    let agent: IAgentLoop;
    let resources: Awaited<ReturnType<typeof configureSharedRun>> | undefined;
    try {
      if (turnFiles?.some(file => file.uploadId !== undefined)) turnFiles = await stageCaFiles(turnFiles);
      if (personal && nativeBotEngine) {
        agent = new BotConversationEngine(nativeBotEngine, personal, runWorkingDirectory, sessionStore, getNativeRuntimeService(),
          options.scheduledBot, personal.memoryEnabled !== false ? personalBotId ?? undefined : undefined);
      } else {
        const plan = ((personal ? null : plans.override()) ?? new CaRunPlan())
          .withDiagnosticObserver((sid, observation) => harness.observe(sid, observation))
          .withSessionStore(sessionStore)
          .withToolPermissionGate(toolPermissionGate);
        resources = await configureSharedRun(plan, settings, { ...options, agentIds: agentIds[index] ? [agentIds[index]!] : [] });
        if (resources.skippedMcpServers?.length) {
          const names = resources.skippedMcpServers.join("、");
          serverLogger().warn("MCP startup skipped", { sessionId, runId, servers: resources.skippedMcpServers });
          emitChild({
            type: "runtime_progress", phase: "status", progressId: "mcp:startup-warning",
            label: "MCP " + names + " 启动失败，本次已跳过。可在设置中检查连接。",
          });
        }
        plan.withWorkingDirectory(runWorkingDirectory)
          .withTool(new AskUserTool(async (request: AskUserRequest) => questions.createQuestion(request, sessionId)));
        if (personal) {
          allowedPersonalTools.push(...resources.mcpToolNames);
          plan.withExactEnabledTools(allowedPersonalTools)
            .withToolExecutionPolicy(botDirectoryPolicy(personal, allowedPersonalTools, options.toolExecutionPolicy))
            .withToolPermissionGate(botPermissionGate(personal, toolPermissionGate,
              request => harness.withUserWait(sessionId, () => questions.createQuestion(request, sessionId))));
          for (const tool of personalTools) plan.withTool(tool);
        } else {
          plan.withRemoteToolStore(remoteToolStore, runProjectId);
          if (historyRecall?.available(sessionId)) plan.withTool(new EngineThreadHistoryTool(historyRecall, sessionId));
        }
        agent = await plan.build();
        await resources.applySkills();
        if (computerEnabled && (!personal || !cloudModeEnabled())) registerCustomerComputerSkill(plan);
        else plan.getSkillRegistry().unregister(COMPUTER_USE_SKILL_NAME);
        if (!personal) registerCustomerTools(plan, sessionId, emitChild, (request, id) => questions.createQuestion(request, id), dispatcher, options.allowBotTools !== false);
        if (computerEnabled && (!personal || !cloudModeEnabled())) await registerCustomerComputerTool(plan, { run: { sessionId, runId, title: session.title } });
        if (personal) {
          const registry = plan.getToolRegistry();
          for (const tool of registry.getAll()) {
            if (!allowedPersonalTools.includes(tool.name)) registry.unregister(tool.name);
          }
        } else {
          // 目标模式工具只挂 owner run：子代理会话没有空闲钩子，挂了也无法续跑。
          for (const tool of plans.goalTools(sessionId) ?? []) plan.getToolRegistry().register(tool);
        }
      }
    } catch (err) {
      await resources?.close();
      serverLogger().error("agent build failed", err, { sessionId, runId });
      // Emit error to SSE subscribers so the SDK can display it
      const errorEvent = terminalEvent({
        type: "error",
        message: err instanceof Error ? err.message : "Failed to build agent",
        ...errorCode(err),
      });
      runStats.failed = errorEvent.result?.status !== "cancelled";
      try {
        await sessionStore.addEvent(sessionId, errorEvent);
        await history.commitRun(sessionId, marker, "failed");
      } catch {}
      eventStream.emit(sessionId, errorEvent);
      throw err;
    } finally {
      plans.resetCatalogDefaults();
    }

    const active = control.currentRun();
    if (!active || active.runId !== runId) { await resources?.close(); return; }
    active.agent = agent;
    if (active.aborted) {
      await resources?.close();
      const event = terminalEvent({ type: "turn_aborted" });
      await sessionStore.addEvent(sessionId, event);
      await history.commitRun(sessionId, marker, "aborted");
      eventStream.emit(sessionId, event);
      return;
    }
    const turn = nativeBotEngine ? undefined : { turnId: agentIds.length === 1 ? runId : `${runId}:${index + 1}`, ...(turnFiles?.length ? { attachments: turnFiles } : {}) };
    const events = agent.run(engineDelivery?.input ?? input, sessionId, engineDelivery?.images ?? images, turn);
    const activeRun = nativeBotEngine ? events : harness.monitor(events, {
      input, sessionId, workingDirectory: runWorkingDirectory,
    });
    let runFailed = false;
    let terminalCommitted = false;

    try {
      const observeFileChanges = customerAgentFileChanges.startRun(sessionId, runWorkingDirectory);
      for await (const event of activeRun) {
        observeFileChanges(event);
        if (event.type === "agent_dispatch" || event.type === "agent_started") delegatedUsage = true;
        if (event.type === "done" && options.dynamicTeam) {
          await dispatcher.waitForIdle(options.dynamicTeam.workerTimeoutSeconds * 1_000);
        }
        const intermediateDone = event.type === "done" && !lastAgent && !firstResult
          && !active.aborted && (!event.result || event.result.status === "completed");
        const emittedEvent: AgentEvent = intermediateDone
          // A sequential agent's local completion is not the run's terminal result.
          ? { ...event, result: undefined, durationMs: undefined }
          : event.type === "done" || event.type === "error" || event.type === "turn_aborted"
            ? terminalEvent(event)
            : event;
        // 目标模式用量采集：估算本轮新增 token 的原始文本（有上限，防长循环撑爆内存）。
        if (runStats.responseText.length < 400_000 && event.type === "text_chunk") runStats.responseText += event.text;
        if (runStats.toolResultText.length < 400_000 && event.type === "tool_result") runStats.toolResultText += event.result.content;
        if (event.type === "error") {
          serverLogger().error("agent run error event", undefined, { sessionId, runId, message: event.message, code: event.code });
        } else if (event.type === "tool_result" && (event.result as { isError?: boolean } | undefined)?.isError) {
          serverLogger().warn("tool execution failed", undefined, {
            sessionId,
            runId,
            toolCallId: event.result.toolCallId,
            content: String(event.result.content ?? "").slice(0, 2000),
          });
        } else if (event.type === "agent_done" && event.status === "failed") {
          serverLogger().error("sub-agent run failed", undefined, { sessionId, runId, agentName: event.agentName, error: event.error });
        }
        await sessionStore.addEvent(sessionId, emittedEvent);
        try { engineDelivery?.confirm(emittedEvent); }
        catch (error) { serverLogger().warn("Context handoff remains pending", error, { sessionId, runId }); }

        if (emittedEvent.type === "error") {
          dispatcher.abortAll();
          runFailed = true;
          runStats.failed = emittedEvent.result?.status !== "cancelled";
          if (/rate\s*limit|quota|usage\s*limit|429|insufficient/i.test(emittedEvent.message)) runStats.usageLimited = true;
          if (!terminalCommitted) {
            await history.commitRun(sessionId, marker, "failed");
            terminalCommitted = true;
          }
        } else if (emittedEvent.type === "turn_aborted") {
          dispatcher.abortAll();
          if (!terminalCommitted) {
            await history.commitRun(sessionId, marker, "aborted");
            terminalCommitted = true;
          }
        } else if (emittedEvent.type === "done") {
          if (!terminalCommitted) {
            const result = emittedEvent.result;
            runFailed = !!result && result.status !== "completed";
            runStats.failed ||= runFailed && result?.status !== "cancelled";
            await history.commitRun(sessionId, marker, intermediateDone ? "active"
              : result?.status === "cancelled" ? "aborted" : runFailed ? "failed" : "completed");
            terminalCommitted = true;
            if (!intermediateDone && !runFailed && options.memoryEnabled !== false && marker.messageStart !== undefined) {
              const scope = personalBotId
                ? { scope: "agent" as const, scopeId: personalBotId }
                : { scope: "project" as const, scopeId: runWorkingDirectory };
              try { await enqueueHostedMemory(sessionStore, baseDir, sessionId, runId, marker.messageStart, scope); }
              catch { serverLogger().warn("Could not enqueue hosted memory extraction", undefined, { sessionId, runId }); }
            }
          } else if (firstResult?.status !== "completed") {
            // Some loops yield error/abort followed by done with a partial final.
            // Reproject only the uncommitted suffix, keeping the first result.
            await runStore.commitPartialFinal(sessionId, marker, emittedEvent);
          }
        }

        if (!intermediateDone) eventStream.emit(sessionId, emittedEvent);
      }
    } catch (err) {
      // The loop itself threw (not an in-band error event) — without this the
      // subscriber would wait forever with no feedback.
      runFailed = true;
      runStats.failed = true;
      dispatcher.abortAll();
      serverLogger().error("agent loop threw", err, { sessionId, runId });
      const msg = err instanceof Error ? err.message : String(err);
      if (/rate\s*limit|quota|usage\s*limit|429|insufficient/i.test(msg)) runStats.usageLimited = true;
      const errorEvent = terminalEvent({
        type: "error",
        ...turn,
        message: err instanceof Error ? err.message : "Agent run failed",
        ...errorCode(err),
      });
      runStats.failed = errorEvent.result?.status !== "cancelled";
      try {
        await sessionStore.addEvent(sessionId, errorEvent);
        if (!terminalCommitted) {
          await history.commitRun(sessionId, marker, "failed");
          terminalCommitted = true;
        }
      } catch {}
      eventStream.emit(sessionId, errorEvent);
    } finally {
      await resources?.close();
    }

    if (!terminalCommitted) {
      serverLogger().error("agent run ended without a terminal event", undefined, { sessionId, runId });
      runStats.failed = true;
      const errorEvent = terminalEvent({ type: "error", ...turn, code: "PROTOCOL_ERROR", message: "Agent run ended without a terminal event" });
      try {
        await sessionStore.addEvent(sessionId, errorEvent);
        await history.commitRun(sessionId, marker, "failed");
      } catch {}
      eventStream.emit(sessionId, errorEvent);
      return;
    }
    const completed = await sessionStore.get(sessionId);
    if (lastAgent || runFailed || firstResult || completed?.status === "aborted" || !completed) return;
    marker = { ...marker, eventStart: completed.events.length, fragmentMessageStart: completed.messages.length };
    await sessionStore.update(sessionId, { metadata: { ...completed.metadata, [CUSTOMER_AGENT_ACTIVE_RUN_KEY]: marker } });
    if (active.aborted) {
      const event = terminalEvent({ type: "turn_aborted" });
      await sessionStore.addEvent(sessionId, event);
      await history.commitRun(sessionId, marker, "aborted");
      eventStream.emit(sessionId, event);
      return;
    }
  }
}
