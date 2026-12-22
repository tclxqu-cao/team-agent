import { connectHostedCaSession, isHostedCaSession, sessionQueueBroker } from "../../../../lib/native-runtime/hosted-ca-runtime";
import { NextResponse } from "next/server";
import {
  isToolPermissionMode,
  readSessionGoalState,
  normalizeToolPermissionMode,
  StaleSessionAnchorError,
  type SessionHistoryQuery,
  type SessionHistoryView,
} from "@agent/core";
import { agentHost } from "../../agent-host";
import {
  getNativeRuntimeService,
  isNativeSessionId,
  runtimeErrorStatus,
} from "../../../../lib/native-runtime/native-runtime-service";
import { RuntimeSessionError } from "@agent/native-runtime";
import { customerAgentFileChanges, customerAgentHistoryMessages, paginateCustomerAgentHistory } from "../../../../lib/sessions/session-history-source";
import { loadEngineThreadHistory } from "../../../../lib/engine-switch/history";
import { deleteEngineThreadSession } from "../../../../lib/engine-switch/delete-session";
import { removeSessionFromCatalog } from "../../../../lib/sessions/session-catalog";
import { getSessionImageStore } from "../../../../lib/sessions/session-images";
import { observeSessionSearchHistory } from "../../../../lib/session-search/observe";
import { isPersonalAgentSessionId } from "@agent/shared/contracts/personal-agent";
import { hasPersonalAgentDevice, needsPersonalAgentDevice, personalAgentAccessDenied } from "../../../../lib/personal-agent/personal-agent-access";

export async function GET(
  request: Request,
  { params }: { params: { id: string } },
) {
  if (!hasPersonalAgentDevice(request) && needsPersonalAgentDevice(params.id)) return personalAgentAccessDenied();
  const url = new URL(request.url);
  const before = url.searchParams.get("before");
  const after = url.searchParams.get("after");
  const anchor = url.searchParams.get("anchor");
  const limit = url.searchParams.get("limit");
  const view = url.searchParams.get("view");
  const revision = url.searchParams.get("revision");
  const turnId = url.searchParams.get("turnId");
  const historyView: SessionHistoryView | undefined = view === "core" || view === "trace" ? view : undefined;
  const historyQuery: SessionHistoryQuery | undefined = before !== null || after !== null || anchor !== null || limit !== null || historyView || revision || turnId
    ? {
        before: before || undefined,
        after: after || undefined,
        anchor: anchor || undefined,
        limit: parseHistoryLimit(limit),
        view: historyView,
        revision: revision || undefined,
        turnId: turnId || undefined,
      }
    : undefined;
  try {
    const displayQuery = historyQuery?.view === "core" ? { ...historyQuery, imageView: "source" as const } : historyQuery;
    const thread = await loadEngineThreadHistory(params.id, displayQuery);
    if (thread) return NextResponse.json(await getSessionImageStore().project(thread));
    if (isNativeSessionId(params.id)) {
      const detail = await getNativeRuntimeService().get(params.id, displayQuery);
      observeSessionSearchHistory(detail, !before && !after && !anchor && historyView !== "trace");
      return NextResponse.json(await getSessionImageStore().project(detail));
    }
  } catch (err) {
    return NextResponse.json(
      {
        error: err instanceof Error ? err.message : "Internal error",
        ...(err instanceof RuntimeSessionError || err instanceof StaleSessionAnchorError ? { code: err.code } : {}),
      },
      { status: err instanceof StaleSessionAnchorError ? 409 : runtimeErrorStatus(err) },
    );
  }

  const session = await agentHost.getSessionStore().get(params.id);
  if (!session) {
    return NextResponse.json({ error: "Session not found" }, { status: 404 });
  }

  const recoverableRun = agentHost.getRecoverableRun(session);
  const rebuiltMessages = customerAgentHistoryMessages(session, recoverableRun,
    recoverableRun?.running ? agentHost.pendingQuestionIds(session.id) : undefined);
  const effectiveStatus = recoverableRun
    ? recoverableRun.running ? "active" : "failed"
    : session.status;
  const hostedRun = recoverableRun?.running && isHostedCaSession(params.id);
  const brokerSnapshot = hostedRun
    ? await connectHostedCaSession(params.id)
      .then(id => getNativeRuntimeService().snapshot(id, Number.MAX_SAFE_INTEGER))
      .catch(() => null)
    : null;
  const activeRun = recoverableRun
    ? {
        runId: recoverableRun.runId,
        eventId: recoverableRun.eventId,
        ...(hostedRun ? {
          brokerEventId: brokerSnapshot?.runId === recoverableRun.runId ? brokerSnapshot.snapshotRevision : 0,
        } : {}),
        running: recoverableRun.running,
      }
    : undefined;

  try {
    const hydrated = historyQuery
      ? {
          ...session,
          agentType: "customer-agent" as const,
          status: effectiveStatus,
          permissionMode: normalizeToolPermissionMode(session.metadata.permissionMode),
          ...(activeRun ? { activeRun } : {}),
          ...paginateCustomerAgentHistory(
            rebuiltMessages,
            session.events ?? [],
            historyQuery,
          ),
        }
      : {
          ...session,
          agentType: "customer-agent" as const,
          status: effectiveStatus,
          messages: rebuiltMessages,
          permissionMode: normalizeToolPermissionMode(session.metadata.permissionMode),
          ...(activeRun ? { activeRun } : {}),
        };
    const patchCwd = hydrated.messages.some(message => message.role === "tool" && message.content.startsWith("Applied patch to:"))
      ? await agentHost.resolveSessionWorkingDirectory(session).catch(() => undefined)
      : undefined;
    hydrated.messages = customerAgentFileChanges.project(session.id, hydrated.messages, patchCwd);
    const legacyGoalState = readSessionGoalState(session.metadata);
    const goalState = await sessionQueueBroker(params.id, session.metadata).then(async queueBroker => queueBroker
      ? queueBroker.project(await getNativeRuntimeService().getGoals(queueBroker.id, "web", false))
      : legacyGoalState).catch(() => legacyGoalState);
    return NextResponse.json(await getSessionImageStore().project({ ...hydrated, messageQueueVersion: 1, goalState,
      ...(isPersonalAgentSessionId(params.id) ? { canDelete: false } : {}),
    }));
  } catch (error) {
    if (error instanceof StaleSessionAnchorError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: 409 });
    }
    throw error;
  }
}

export async function PATCH(
  request: Request,
  { params }: { params: { id: string } },
) {
  if (!hasPersonalAgentDevice(request) && needsPersonalAgentDevice(params.id)) return personalAgentAccessDenied();
  const body = await request.json() as { permissionMode?: unknown; nativePermissionPreset?: unknown; nativeMode?: unknown };
  if (body.nativeMode !== undefined) {
    if (!isNativeSessionId(params.id) || body.permissionMode !== undefined || body.nativePermissionPreset !== undefined
      || typeof body.nativeMode !== "string" || !body.nativeMode.trim()
      || body.nativeMode.length > 128) {
      return NextResponse.json({ error: "Invalid native mode" }, { status: 400 });
    }
    try {
      return NextResponse.json(await getNativeRuntimeService().setNativeMode(params.id, body.nativeMode));
    } catch (error) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Unable to update native mode" },
        { status: runtimeErrorStatus(error) },
      );
    }
  }
  if (body.nativePermissionPreset !== undefined) {
    if (!isNativeSessionId(params.id) || body.permissionMode !== undefined
      || typeof body.nativePermissionPreset !== "string" || !body.nativePermissionPreset.trim()
      || body.nativePermissionPreset.length > 128) {
      return NextResponse.json({ error: "Invalid native permission preset" }, { status: 400 });
    }
    try {
      return NextResponse.json(await getNativeRuntimeService().setNativePermissionPreset(params.id, body.nativePermissionPreset));
    } catch (error) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Unable to update native permissions" },
        { status: runtimeErrorStatus(error) },
      );
    }
  }
  if (!isToolPermissionMode(body.permissionMode)) {
    return NextResponse.json({ error: "Invalid permission mode" }, { status: 400 });
  }
  if (isNativeSessionId(params.id)) {
    try {
      const session = await getNativeRuntimeService().setPermissionMode(params.id, body.permissionMode);
      return NextResponse.json(session);
    } catch (error) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Unable to update permission mode" },
        { status: runtimeErrorStatus(error) },
      );
    }
  }
  try {
    const session = await agentHost.setSessionPermissionMode(params.id, body.permissionMode);
    return NextResponse.json({
      ...session,
      permissionMode: normalizeToolPermissionMode(session.metadata.permissionMode),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to update permission mode";
    const status = message.startsWith("Session not found") ? 404 : 500;
    return NextResponse.json({ error: message }, { status });
  }
}

function parseHistoryLimit(value: string | null): number | undefined {
  if (value === null) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export async function DELETE(
  _request: Request,
  { params }: { params: { id: string } },
) {
  if (isPersonalAgentSessionId(params.id)) return NextResponse.json({ error: "此会话由 Bot 管理" }, { status: 409 });
  if (isNativeSessionId(params.id)) {
    try {
      await deleteEngineThreadSession(params.id, () => getNativeRuntimeService().delete(params.id));
      removeSessionFromCatalog(params.id);
      return NextResponse.json({ status: "deleted" });
    } catch (error) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Unable to delete session" },
        { status: runtimeErrorStatus(error) },
      );
    }
  }
  if (agentHost.isSessionRunning(params.id)) {
    return NextResponse.json(
      { error: "Session is currently running" },
      { status: 409 },
    );
  }
  try {
    await deleteEngineThreadSession(params.id, async () => {
      if (isHostedCaSession(params.id)) {
        await getNativeRuntimeService().delete(await connectHostedCaSession(params.id));
      }
      await agentHost.getSessionStore().delete(params.id);
    });
    removeSessionFromCatalog(params.id);
    return NextResponse.json({ status: "deleted" });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Unable to delete session" },
      { status: runtimeErrorStatus(error) },
    );
  }
}
