import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDesktopCloudAccountGateway } from "@agent/cloud";

const servers: Array<ReturnType<typeof createServer>> = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  })));
});

async function signIn({ accountServerUrl = "", developmentServerUrl, packaged }: {
  accountServerUrl?: string; developmentServerUrl?: string; packaged?: string;
}) {
  const loginCloudDevice = vi.fn(async () => undefined);
  const gateway = createDesktopCloudAccountGateway({
    dataDir: "/stub/agentroam-test-account", authenticate: () => true,
    accountServerUrl, developmentServerUrl,
    loadAccountApi: async () => ({
      readDefaultCloudAccountUrl: async () => packaged,
      readCloudAccount: async () => null,
      normalizeCloudServer: (value: string) => new URL(value).origin,
      loginCloudDevice,
    }),
  });
  const server = createServer((req, res) => { if (!gateway.handle(req, res)) res.writeHead(404).end(); });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  const response = await fetch(`http://127.0.0.1:${port}/api/desktop/cloud-account`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ serverUrl: "https://request.example.com", username: "test-account", password: "test-password" }),
  });
  return { response, loginCloudDevice };
}

describe("desktop account server selection", () => {
  it("uses the account origin from the installed package, ignoring an address from the form", async () => {
    const { response, loginCloudDevice } = await signIn({ packaged: "https://account.example.com", developmentServerUrl: "http://127.0.0.1:3001" });
    expect(response.status).toBe(200);
    expect(loginCloudDevice).toHaveBeenCalledWith(expect.objectContaining({ serverUrl: "https://account.example.com" }));
  });

  it("honors the local gateway override and uses loopback by default in development", async () => {
    const override = await signIn({ accountServerUrl: "https://dev.example.com", packaged: "https://account.example.com" });
    expect(override.loginCloudDevice).toHaveBeenCalledWith(expect.objectContaining({ serverUrl: "https://dev.example.com" }));
    const dev = await signIn({ developmentServerUrl: "http://127.0.0.1:3001" });
    expect(dev.loginCloudDevice).toHaveBeenCalledWith(expect.objectContaining({ serverUrl: "http://127.0.0.1:3001" }));
  });

  it("does not forward credentials when the gateway has no configured account server", async () => {
    const { response, loginCloudDevice } = await signIn({});
    expect(response.status).toBe(503);
    expect(loginCloudDevice).not.toHaveBeenCalled();
  });
});
