import type { z } from "zod";
import { V1Provider, validateEndpoint } from "../v1";

export class HttpProvider extends V1Provider {
  private readonly base: URL;
  constructor(endpoint: string, private readonly token: string) {
    super();
    this.base = validateEndpoint(endpoint, "https:", "http:");
    if (!this.base.pathname.endsWith("/")) this.base.pathname += "/";
  }

  protected async request<T extends z.ZodTypeAny>(path: string, schema: T, body?: unknown): Promise<z.output<T>> {
    const res = await fetch(new URL("v1/" + path, this.base), {
      redirect: "error", signal: AbortSignal.timeout(8000),
      headers: { "content-type": "application/json", ...(this.token ? { authorization: "Bearer " + this.token } : {}) },
      method: body === undefined ? "GET" : "POST", body: JSON.stringify(body),
    });
    if (!res.ok || !res.body) throw new Error("渠道接口返回 " + res.status);
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > 4_000_000) { await reader.cancel(); throw new Error("渠道响应过大"); }
      chunks.push(chunk.value);
    }
    let data: unknown;
    try { data = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { throw new Error("渠道接口未返回 JSON"); }
    const parsed = schema.safeParse(data);
    if (!parsed.success) throw new Error("渠道未按协议 v1 返回数据");
    return parsed.data;
  }
}
