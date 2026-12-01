export function hasPersonalAgentDevice(request: Request): boolean {
  const id = request.headers.get("x-agentroam-device-id");
  return Boolean(id && id !== "sdk" && id !== "run-service");
}

export function personalAgentAccessDenied(): Response {
  return Response.json({ error: "我的 Agent 需要设备授权" }, { status: 403 });
}
