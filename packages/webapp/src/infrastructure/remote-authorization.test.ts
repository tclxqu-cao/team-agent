import { HttpClient } from "@agent/shared/http/client";
import { describe, expect, it, vi } from "vitest";
import { localRemoteDesktopClient } from "./remote-authorization";

describe("local web remote desktop settings", () => {
  it("keeps mobile and remote browsers read-only even for a native shell hosted at localhost", () => {
    const transport = vi.fn();
    const http = new HttpClient(transport);
    expect(localRemoteDesktopClient(http, "localhost", true)).toBeNull();
    expect(localRemoteDesktopClient(http, "192.168.0.10", false)).toBeNull();
    expect(transport).not.toHaveBeenCalled();
  });

  it("requires confirmation from the service before showing host settings", async () => {
    const http = new HttpClient(async () => Response.json({ local: false }));
    await expect(localRemoteDesktopClient(http, "[::1]", false)!.read()).rejects.toThrow("运行 AgentRoam 的电脑");
  });

  it("reads without enabling sharing and forwards the chosen permission to the local service", async () => {
    const transport = vi.fn(async () => Response.json({ local: true, enabled: false }));
    const client = localRemoteDesktopClient(new HttpClient(transport), "127.0.0.1", false)!;
    await client.read();
    expect(transport).toHaveBeenCalledWith("/api/remote-authorization", expect.objectContaining({ method: "GET" }));
    await client.act("authorize", "accessibility");
    expect(transport).toHaveBeenLastCalledWith("/api/remote-authorization", expect.objectContaining({
      method: "POST", credentials: "same-origin", body: JSON.stringify({ action: "authorize", permission: "accessibility" }),
    }));
  });
});
