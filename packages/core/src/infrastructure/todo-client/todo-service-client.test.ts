import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TodoServiceClient } from "./todo-service-client.js";

const serviceId = "todo-service";
const localUrl = "http://127.0.0.1:3000";

describe("Todo service discovery", () => {
  let registry: string;
  let descriptorPath: string;

  beforeEach(async () => {
    registry = await mkdtemp(join(tmpdir(), "agentroam-todo-discovery-"));
    descriptorPath = join(registry, "credential");
    await writeFile(descriptorPath, JSON.stringify({ serviceId, scope: "manage", token: "a".repeat(64) }), { mode: 0o600 });
  });

  afterEach(async () => {
    await rm(registry, { recursive: true, force: true });
  });

  async function register(instance: string, url: string): Promise<void> {
    await writeFile(join(registry, `${instance}.json`), JSON.stringify({ serviceId, url }));
  }

  it("authenticates a reused local address once when old registrations remain", async () => {
    await register("previous", localUrl);
    await register("current", `${localUrl}/`);
    const request = vi.fn<typeof fetch>(async (_url, init) => {
      const { operation } = JSON.parse(String(init?.body));
      return Response.json(operation === "identity" ? { serviceId } : { tasks: [] });
    });
    const client = new TodoServiceClient({ serviceId, descriptorPath, registry }, request);

    await expect(client.call("list")).resolves.toEqual({ tasks: [] });
    const endpoint = `${localUrl}/api/internal/todo-mcp`;
    expect(request.mock.calls.map(([url, init]) => [url, JSON.parse(String(init?.body)).operation]))
      .toEqual([[endpoint, "identity"], [endpoint, "list"]]);
  });

  it("rejects two distinct authenticated addresses with the same service identity", async () => {
    await register("first", localUrl);
    await register("second", "http://127.0.0.1:3001");
    const request = vi.fn<typeof fetch>(async () => Response.json({ serviceId }));
    const client = new TodoServiceClient({ serviceId, descriptorPath, registry }, request);

    await expect(client.call("list")).rejects.toThrow("Todo service identity is ambiguous");
    expect(request.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).operation))
      .toEqual(["identity", "identity"]);
  });
});
