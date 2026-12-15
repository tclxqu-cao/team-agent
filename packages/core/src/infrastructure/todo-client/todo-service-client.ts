import { readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
export interface TodoClientOptions { serviceId: string; descriptorPath: string; registry?: string }
interface CredentialFile { serviceId: string; token: string; scope: "manage" | "execution" | "relay"; discoveryDirectory?: string }
const defaultRegistry = () => process.env.AGENTROAM_DISCOVERY_DIR ?? join(homedir(), ".agentroam", "services");

export async function todoServiceRegistrationReplaced(
  previous: Pick<TodoClientOptions, "serviceId" | "registry">,
  next: Pick<TodoClientOptions, "serviceId" | "registry">,
): Promise<boolean> {
  const root = resolve(next.registry ?? defaultRegistry());
  if (resolve(previous.registry ?? defaultRegistry()) !== root) return false;
  try {
    const files = await readdir(root);
    const registrations = await Promise.all(files.filter(file => file.endsWith(".json")).map(async file => {
      return JSON.parse(await readFile(join(root, file), "utf8")) as { serviceId?: string };
    }));
    return registrations.filter(entry => entry.serviceId === next.serviceId).length === 1
      && !registrations.some(entry => entry.serviceId === previous.serviceId);
  } catch {
    return false;
  }
}

export class TodoServiceClient {
  constructor(private readonly options: TodoClientOptions, private readonly request: typeof fetch = fetch) {}
  async credential(): Promise<CredentialFile> {
    const info = await stat(this.options.descriptorPath);
    if (process.platform !== "win32" && (info.mode & 0o077)) throw new Error("Todo credential file must have mode 0600");
    const c = JSON.parse(await readFile(this.options.descriptorPath, "utf8"));
    if (c.serviceId !== this.options.serviceId || !/^[a-f0-9]{64}$/.test(c.token)) throw new Error("Todo credential service mismatch");
    return c;
  }
  async call(operation: string, args: unknown = {}): Promise<any> {
    const c = await this.credential();
    const root = this.options.registry ?? c.discoveryDirectory ?? defaultRegistry();
    const files = await readdir(root).catch(() => [] as string[]);
    const checkedEndpoints = new Set<string>();
    const found: string[] = [];
    for (const file of files.filter(f => f.endsWith(".json"))) {
      try {
        const d = JSON.parse(await readFile(join(root, file), "utf8"));
        const url = new URL(d.url);
        if (d.serviceId !== c.serviceId || url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.username || url.password || url.pathname !== "/" || url.search || url.hash) continue;
        const endpoint = `${url.origin}/api/internal/todo-mcp`;
        // A restarted service can listen at an address still present in old descriptors.
        if (checkedEndpoints.has(endpoint)) continue;
        checkedEndpoints.add(endpoint);
        const response = await this.request(endpoint, { method: "POST", headers: { "content-type": "application/json", "x-agentroam-todo-credential": c.token, "x-agentroam-service-id": c.serviceId }, body: JSON.stringify({ operation: "identity" }), signal: AbortSignal.timeout(30000), redirect: "error" });
        if (response.ok && (await response.json() as { serviceId?: string }).serviceId === c.serviceId) found.push(endpoint);
      } catch { /* stale descriptors are expected after a process crash */ }
    }
    if (found.length !== 1) throw new Error(found.length ? "Todo service identity is ambiguous; refusing to choose another data root" : "Selected Todo service is unavailable");
    const response = await this.request(found[0], { method: "POST", headers: { "content-type": "application/json", "x-agentroam-todo-credential": c.token, "x-agentroam-service-id": c.serviceId }, body: JSON.stringify({ operation, args }), signal: AbortSignal.timeout(30000), redirect: "error" });
    const result = await response.json() as { error?: string; code?: string };
    if (!response.ok) throw Object.assign(new Error(result.error ?? "Todo service request failed"), { code: result.code });
    return result;
  }
}
