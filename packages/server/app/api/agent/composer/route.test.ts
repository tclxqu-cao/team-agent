import { describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeUnifiedSessionId } from "@agent/native-runtime";
import { GET, POST } from "./route";

const predict = vi.hoisted(() => vi.fn(async () => "继续验证一下"));
const catalog = vi.hoisted(() => vi.fn(async () => ({ skills: [], files: [] })));
vi.mock("../../../../lib/native-runtime/native-runtime-service", () => ({
  getNativeRuntimeService: () => ({ requestComposerPrediction: predict, getCodexComposerCatalog: catalog }),
  runtimeErrorStatus: () => 400,
}));

function request(sessionId: string, turnId: string) {
  return new Request("http://test/api/agent/composer", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId, turnId }),
  });
}

describe("composer reference routing", () => {
  it("reads workspace files without the Broker, preserving skills routing", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "composer-route-"));
    try {
      await mkdir(join(cwd, "src"));
      await writeFile(join(cwd, "README.md"), "");
      const url = "http://test/api/agent/composer?cwd=" + encodeURIComponent(cwd);
      catalog.mockClear();
      expect(await (await GET(new Request(url + "&fileQuery="))).json()).toEqual({ skills: [], files: ["README.md", "src/"] });
      expect(await (await GET(new Request(url + "&fileQuery=README"))).json()).toEqual({ skills: [], files: ["README.md"] });
      expect(catalog).not.toHaveBeenCalled();
      await GET(new Request(url));
      expect(catalog).toHaveBeenLastCalledWith(cwd);
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });
});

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
