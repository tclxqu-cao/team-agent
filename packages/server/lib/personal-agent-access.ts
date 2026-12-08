import { isPersonalAgentSessionId } from "../../shared/src/contracts/personal-agent";
import { personalAgentRuntimeIds } from "./personal-agent-store";

export function hasPersonalAgentDevice(request: Request): boolean {
  const id = request.headers.get("x-agentroam-device-id");
  return Boolean(id && id !== "sdk" && id !== "run-service");
}

export function personalAgentAccessDenied(): Response {
  return Response.json({ error: "我的 Agent 需要设备授权" }, { status: 403 });
}


// Backing engine sessions contain the same personal data as the visible Bot.
export function needsPersonalAgentDevice(sessionId: string | undefined): boolean {
  return isPersonalAgentSessionId(sessionId)
    || Boolean(sessionId?.startsWith("runtime:") && personalAgentRuntimeIds().includes(sessionId));
}
