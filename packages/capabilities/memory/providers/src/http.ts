export class MemoryHttpError extends Error {
  constructor(readonly status: number, method: string, path: string) {
    super(`Memory service returned HTTP ${status} for ${method} ${path.split("?")[0]}`);
  }
}

export class MemoryHttp {
  private readonly endpoint: URL;

  constructor(endpoint: string, private readonly headers: Readonly<Record<string, string>> = {}) {
    this.endpoint = new URL(endpoint.endsWith("/") ? endpoint : endpoint + "/");
    if (!["http:", "https:"].includes(this.endpoint.protocol) || this.endpoint.username || this.endpoint.password) {
      throw new Error("Memory endpoint must be HTTP or HTTPS. Supply credentials separately.");
    }
  }

  async request<T>(method: string, path: string, body?: unknown, missing?: null): Promise<T> {
    const response = await fetch(new URL(path.replace(/^\//, ""), this.endpoint), {
      method, headers: { "Content-Type": "application/json", ...this.headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000), redirect: "error",
    });
    if (response.status === 404 && missing === null) return null as T;
    if (response.status === 503) {
      const status = await response.json().catch(() => undefined);
      if (status?.code === "MODEL_PREPARING") throw new Error("OpenViking 正在下载或加载本地向量模型，请稍后重试");
      if (status?.code === "MODEL_UNAVAILABLE") throw new Error("OpenViking 向量模型暂不可用，请检查网络后重试");
    }
    if (!response.ok) throw new MemoryHttpError(response.status, method, path);
    return await response.json() as T;
  }
}

export function params(values: Record<string, string>): string {
  return new URLSearchParams(values).toString();
}
