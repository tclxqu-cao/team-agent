import { NextResponse } from "next/server";
import { EngineSwitchError, isAgentType } from "@agent/core";
import { getEngineSwitchContainer } from "../../../../../lib/engine-switch/container";
import { handoffForWire, switchRecordForWire } from "../../../../../lib/engine-switch/wire";
import { engineSessionSummary } from "../../../../../lib/engine-switch/session-access";
import { needsPersonalAgentDevice } from "../../../../../lib/personal-agent/personal-agent-access";

function errorStatus(error: unknown): number {
  if (error instanceof EngineSwitchError) {
    switch (error.code) {
      case "SOURCE_NOT_FOUND":
        return 404;
      case "SESSION_OCCUPIED":
      case "STALE_THREAD":
        return 409;
      case "RUNTIME_UNAVAILABLE":
        return 503;
      default:
        return 400;
    }
  }
  return 500;
}

/**
 * POST /api/sessions/[id]/switch-engine
 * Body: { targetAgentType: AgentType, clean?: boolean, recoverMissing?: boolean, budgetTokens?: number, threadKey?: string }
 *
 * Moves this session's logical thread onto `targetAgentType`. The use case
 * materializes an auditable context handoff (delta + resume when the target
 * engine has a prior session in this thread, full + create otherwise); the
 * handoff preamble is injected into the target session's next run.
 */
export async function POST(
  request: Request,
  { params }: { params: { id: string } },
) {
  try {
    if (needsPersonalAgentDevice(params.id)) {
      return NextResponse.json({ error: "Bot 会话使用自己的 Agent 设置" }, { status: 400 });
    }
    const body = await request.json().catch(() => null) as
      | { targetAgentType?: unknown; clean?: boolean; recoverMissing?: boolean; budgetTokens?: number; threadKey?: string }
      | null;
    const targetAgentType = body?.targetAgentType;
    if (!targetAgentType || typeof targetAgentType !== "string") {
      return NextResponse.json({ error: "targetAgentType is required" }, { status: 400 });
    }
    if (!isAgentType(targetAgentType)) {
      return NextResponse.json({ error: `Unknown agent type: ${targetAgentType}` }, { status: 400 });
    }
    if (body?.budgetTokens !== undefined && (!Number.isInteger(body.budgetTokens) || body.budgetTokens < 1_024 || body.budgetTokens > 64_000)) {
      return NextResponse.json({ error: "budgetTokens must be an integer between 1024 and 64000" }, { status: 400 });
    }
    if (body?.threadKey !== undefined && typeof body.threadKey !== "string") {
      return NextResponse.json({ error: "Invalid threadKey" }, { status: 400 });
    }

    const { useCase } = getEngineSwitchContainer();
    const result = await useCase.execute({
      sourceSessionId: params.id,
      targetAgentType,
      ...(body?.threadKey ? { threadKey: body.threadKey } : {}),
      ...(body?.clean ? { clean: true } : {}),
      ...(body?.recoverMissing === true ? { recoverMissing: true } : {}),
      ...(body?.budgetTokens !== undefined ? { budgetTokens: body.budgetTokens } : {}),
    });
    const targetSession = await engineSessionSummary(result.targetSession.id)
      .catch(() => result.targetSession);

    return NextResponse.json({
      threadKey: result.thread.threadKey,
      strategy: result.strategy,
      record: switchRecordForWire(result.record),
      handoff: result.handoff ? handoffForWire(result.handoff) : null,
      targetSession,
    }, { status: 202 });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Engine switch failed" },
      { status: errorStatus(error) },
    );
  }
}
