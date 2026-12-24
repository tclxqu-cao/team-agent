import { nativeTurnInput } from "../../../../../lib/settings/native-turn";
import { NextResponse } from "next/server";
import { authorizePromptUploads, RuntimeSessionError } from "@agent/native-runtime";
import type { SessionMessagePayload } from "@agent/core";
import { InvalidPromptAttachmentError, normalizeSessionMessageRunOptions } from "@agent/core";
import { sessionQueueBroker } from "../../../../../lib/native-runtime/hosted-ca-runtime";
import { getCustomerGoalCoordinator } from "../../../../../lib/sessions/customer-goal-service";
import { assertCustomerEngineThreadRunnable } from "../../../../../lib/engine-switch/state";
import {
  getNativeRuntimeService,
  runtimeErrorStatus,
} from "../../../../../lib/native-runtime/native-runtime-service";

export async function GET(
  _request: Request,
  { params }: { params: { id: string } },
) {
  try {
    const broker = await sessionQueueBroker(params.id);
    const state = broker
      ? broker.project(await getNativeRuntimeService().getGoals(broker.id, "web"))
      : await getCustomerGoalCoordinator().get(params.id);
    return NextResponse.json(state);
  } catch (error) {
    return goalError(error);
  }
}

export async function POST(
  request: Request,
  { params }: { params: { id: string } },
) {
  try {
    const body = await request.json() as {
      objective?: unknown;
      sourceMessageId?: unknown;
      kind?: unknown;
      messagePayload?: unknown;
    };
    if (typeof body.objective !== "string" || !body.objective.trim()) {
      return NextResponse.json({ error: "objective is required" }, { status: 400 });
    }
    const messagePayload = body.kind === "message" ? await normalizeMessagePayload(request, body.messagePayload) : undefined;
    const broker = await sessionQueueBroker(params.id);
    if (broker) {
      if (broker.id !== params.id) assertCustomerEngineThreadRunnable(params.id);
      const result = body.kind === "message"
        ? await getNativeRuntimeService().enqueueMessage(
            broker.id,
            {
              sourceMessageId: typeof body.sourceMessageId === "string"
                ? body.sourceMessageId
                : crypto.randomUUID(),
              content: broker.id === params.id ? await nativeTurnInput(body.objective, messagePayload?.agentIds) : body.objective,
              messagePayload,
            },
            "web",
          )
        : await getNativeRuntimeService().enqueueGoal(
            broker.id,
            body.objective,
            typeof body.sourceMessageId === "string" ? body.sourceMessageId : undefined,
            "web",
          );
      return NextResponse.json({ ...result, state: broker.project(result.state) });
    }
    assertCustomerEngineThreadRunnable(params.id);
    if (body.kind === "message") {
      if (messagePayload?.runOptions?.attachments?.length) {
        return NextResponse.json({ error: "当前 Agent 不支持普通文件附件" }, { status: 400 });
      }
      return NextResponse.json({ state: await getCustomerGoalCoordinator().enqueueMessage(params.id, body.objective, typeof body.sourceMessageId === "string" ? body.sourceMessageId : crypto.randomUUID(), messagePayload) });
    }
    const state = await getCustomerGoalCoordinator().enqueue(
      params.id,
      body.objective,
      typeof body.sourceMessageId === "string" ? body.sourceMessageId : undefined,
    );
    return NextResponse.json({ state });
  } catch (error) {
    return goalError(error);
  }
}

export async function PATCH(
  request: Request,
  { params }: { params: { id: string } },
) {
  try {
    const body = await request.json() as {
      orderedIds?: unknown;
      kind?: unknown;
      messageId?: unknown;
      goalId?: unknown;
      objective?: unknown;
      messagePayload?: unknown;
    };
    if (body.goalId !== undefined) {
      if (body.kind === "message" || typeof body.goalId !== "string" || !body.goalId.trim()
        || typeof body.objective !== "string" || !body.objective.trim() || body.objective.trim().length > 4_000) {
        return NextResponse.json({ error: "goalId and a valid objective are required" }, { status: 400 });
      }
      const broker = await sessionQueueBroker(params.id);
      const state = broker
        ? broker.project(await getNativeRuntimeService().updateGoal(broker.id, body.goalId, body.objective))
        : await getCustomerGoalCoordinator().updateGoal(params.id, body.goalId, body.objective);
      return NextResponse.json(state);
    }
    if (body.kind === "message" && typeof body.messageId === "string") {
      if (typeof body.objective !== "string" || !body.objective.trim()) {
        return NextResponse.json({ error: "objective is required" }, { status: 400 });
      }
      const broker = await sessionQueueBroker(params.id);
      if (!broker) return NextResponse.json(await getCustomerGoalCoordinator().updateMessage(params.id, body.messageId, body.objective, await normalizeMessagePayload(request, body.messagePayload)));
      const payload = await normalizeMessagePayload(request, body.messagePayload);
      return NextResponse.json(broker.project(await getNativeRuntimeService().updateMessage(
        broker.id,
        body.messageId,
        broker.id === params.id ? await nativeTurnInput(body.objective, payload?.agentIds) : body.objective,
        payload,
      )));
    }
    if (!Array.isArray(body.orderedIds) || !body.orderedIds.every((id) => typeof id === "string")) {
      return NextResponse.json({ error: "orderedIds must be a string array" }, { status: 400 });
    }
    const broker = await sessionQueueBroker(params.id);
    const state = broker
      ? broker.project(body.kind === "message"
        ? await getNativeRuntimeService().reorderMessages(broker.id, body.orderedIds)
        : await getNativeRuntimeService().reorderGoals(broker.id, body.orderedIds))
      : await getCustomerGoalCoordinator().reorder(params.id, body.orderedIds, body.kind === "message");
    return NextResponse.json(state);
  } catch (error) {
    return goalError(error);
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: { id: string } },
) {
  try {
    const url = new URL(request.url);
    const goalId = url.searchParams.get("goalId");
    if (!goalId) return NextResponse.json({ error: "goalId is required" }, { status: 400 });
    const broker = await sessionQueueBroker(params.id);
    const state = broker
      ? broker.project(url.searchParams.get("kind") === "message"
        ? await getNativeRuntimeService().cancelMessage(broker.id, goalId)
        : await getNativeRuntimeService().cancelGoal(broker.id, goalId))
      : await getCustomerGoalCoordinator().cancel(params.id, goalId);
    return NextResponse.json(state);
  } catch (error) {
    return goalError(error);
  }
}

async function normalizeMessagePayload(request: Request, value: unknown): Promise<SessionMessagePayload | undefined> {
  if (!value || typeof value !== "object") return undefined;
  const payload = value as Record<string, unknown>;
  const runOptions = normalizeSessionMessageRunOptions(payload.runOptions);
  if (runOptions?.attachments?.length) await authorizePromptUploads(request.headers.get("x-agentroam-device-id"), runOptions.attachments);
  const images = Array.isArray(payload.images) && payload.images.every((entry) => typeof entry === "string")
    ? payload.images as string[]
    : undefined;
  const agentIds = Array.isArray(payload.agentIds) && payload.agentIds.every((entry) => typeof entry === "string")
    ? payload.agentIds as string[]
    : undefined;
  return {
    ...(images?.length ? { images } : {}),
    ...(agentIds?.length ? { agentIds } : {}),
    ...(typeof payload.agentName === "string" && payload.agentName ? { agentName: payload.agentName } : {}),
    ...(runOptions ? { runOptions } : {}),
  };
}

function goalError(error: unknown) {
  return NextResponse.json(
    { error: error instanceof Error ? error.message : "Goal operation failed",
      ...(error instanceof RuntimeSessionError ? { code: error.code } : {}) },
    { status: error instanceof InvalidPromptAttachmentError ? 400 : runtimeErrorStatus(error) },
  );
}
