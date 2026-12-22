import { describe, expect, it, vi } from "vitest";
import { encodeUnifiedSessionId } from "@agent/native-runtime";
import { POST } from "./route";

const predict = vi.hoisted(() => vi.fn(async () => "继续验证一下"));
vi.mock("../../../../lib/native-runtime/native-runtime-service", () => ({
  getNativeRuntimeService: () => ({ requestComposerPrediction: predict }),
  runtimeErrorStatus: () => 400,
}));

function request(sessionId: string, turnId: string) {
  return new Request("http://test/api/agent/composer", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId, turnId }),
  });
}

describe("composer prediction routing", () => {
  it.each(["opencode", "claude-code", "codex", "customer-agent"] as const)("forwards the exact %s turn", async agent => {
    const sessionId = encodeUnifiedSessionId(agent, "session");
    const response = await POST(request(sessionId, "completed"));
    expect(await response.json()).toEqual({ text: "继续验证一下" });
    expect(predict).toHaveBeenLastCalledWith(sessionId, "completed");
  });

  it("keeps a plain CA session id and its exact model turn", async () => {
    const response = await POST(request("local-ca-session", "ca-turn"));
    expect(await response.json()).toEqual({ text: "继续验证一下" });
    expect(predict).toHaveBeenLastCalledWith("local-ca-session", "ca-turn");
  });

  it("rejects malformed request identities before contacting the broker", async () => {
    predict.mockClear();
    expect((await POST(request("runtime:bad", "done"))).status).toBe(400);
    expect((await POST(request("test", " "))).status).toBe(400);
    expect(predict).not.toHaveBeenCalled();
  });
});
