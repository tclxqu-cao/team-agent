import { connectHostedCaSession, isHostedCaSession, sessionQueueBroker } from "../../../../lib/native-runtime/hosted-ca-runtime";
import { getCustomerGoalCoordinator } from "../../../../lib/sessions/customer-goal-service";
import { updateSessionPreview } from "../../../../lib/session-search/observe";
import { NextResponse } from "next/server";
import { agentHost } from "../../agent-host";
import {
  getNativeRuntimeService,
  isNativeSessionId,
  runtimeErrorStatus,
} from "../../../../lib/native-runtime/native-runtime-service";

export async function POST(request: Request) {
  try {
    const body = await request.json() as { input?: string; sessionId?: string; messageId?: string; goalId?: unknown };
    if (body.goalId !== undefined) {
      if (typeof body.sessionId !== "string" || !body.sessionId || typeof body.goalId !== "string" || !body.goalId.trim()
        || body.messageId !== undefined || body.input !== undefined) {
        return NextResponse.json({ error: "sessionId and goalId are required for a queued goal" }, { status: 400 });
      }
      const broker = await sessionQueueBroker(body.sessionId);
      if (!broker) return NextResponse.json({ steered: true, state: await getCustomerGoalCoordinator().steer(body.sessionId, body.goalId, "goal") });
      const result = await getNativeRuntimeService().steerMessage(broker.id, body.goalId, "goal");
      return NextResponse.json({ ...result, state: broker.project(result.state) });
    }
    if (!body.sessionId || (!body.input && !body.messageId)) {
      return NextResponse.json({ error: "sessionId and input or messageId are required" }, { status: 400 });
    }
    if (body.messageId) {
      const broker = await sessionQueueBroker(body.sessionId);
      if (!broker) return NextResponse.json({ steered: true, state: await getCustomerGoalCoordinator().steer(body.sessionId, body.messageId) });
      const result = await getNativeRuntimeService().steerMessage(broker.id, body.messageId);
      return NextResponse.json({ ...result, state: broker.project(result.state) });
    }
    if (!body.input) return NextResponse.json({ error: "input is required" }, { status: 400 });
    const brokerId = isNativeSessionId(body.sessionId)
      ? body.sessionId
      : isHostedCaSession(body.sessionId) ? await connectHostedCaSession(body.sessionId) : undefined;
    const steered = brokerId
      ? await getNativeRuntimeService().steer(brokerId, body.input)
      : await agentHost.steer(body.input, body.sessionId);
    if (steered) updateSessionPreview(body.sessionId, body.input);
    return NextResponse.json({ steered });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Internal error" },
      { status: runtimeErrorStatus(err) },
    );
  }
}
