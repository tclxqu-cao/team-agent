import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { POST } from "./route";

afterEach(() => vi.unstubAllEnvs());
it("bounds raw binary reads without trusting the body length or a client path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "upload-route-"));
  vi.stubEnv("AGENT_NATIVE_RUNTIME_DIR", dir);
  const send = (size: number, body: string, device = "mobile") => POST(new Request(
    `http://localhost/api/agent/attachments?size=${size}&offset=0`,
    { method: "POST", headers: { "x-agentroam-device-id": device, "content-type": "application/octet-stream" }, body },
  ));
  try {
    expect((await send(1, "a", "")).status).toBe(401);
    expect((await send(2 ** 30 + 1, "a")).status).toBe(413);
    expect((await send(1, "ab")).status).toBe(400);
    expect((await send(2, "a")).status).toBe(400);
    const response = await send(2, "ab");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ offset: 2, uploadId: expect.stringMatching(/^[a-f0-9]{32}$/) });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
