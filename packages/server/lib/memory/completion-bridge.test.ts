import { expect, it, vi } from "vitest";
import { startMemoryCompletionBridge } from "./completion-bridge.mjs";

it("routes an authenticated completion to the selected model with no session tools", async () => {
  const complete = vi.fn(async () => '[{"title":"Preference","content":"Use Bun"}]');
  const bridge = await startMemoryCompletionBridge("fixture", complete);
  try {
    const url = `${bridge.url}/chat/completions`;
    const messages = [{ role: "user", content: "Use Bun" }];
    const send = (token: string, stream = false) => fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ messages, stream }),
    });
    expect((await send("unrelated-token")).status).toBe(401);
    expect(complete).not.toHaveBeenCalled();
    const response = await send(bridge.token);
    expect(await response.json()).toMatchObject({ model: "fixture", choices: [{ message: { content: await complete.mock.results[0].value } }] });
    expect(complete).toHaveBeenCalledWith({ messages, signal: expect.any(AbortSignal) });
    expect(await (await send(bridge.token, true)).text()).toContain("data: [DONE]");
  } finally { bridge.close(); }
});
