import { z } from "zod";
import { validateEndpoint } from "../v1";

export const credentials = z.object({ app_key: z.string().min(1).max(256), app_secret: z.string().min(1).max(512) });
const bearer = z.object({
  access_token: z.string().min(1), expires_in: z.number().positive(), permissions: z.array(z.string()),
});
type Session = z.infer<typeof bearer> & { until: number };

export class HubError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export function parseCredentials(value: string) {
  try { return credentials.parse(JSON.parse(value)); }
  catch { throw new Error("请填写 Message Hub 的 App Key 和 App Secret"); }
}

export class HubClient {
  private readonly base: string;
  private session?: Session;
  private refreshing?: Promise<Session>;

  constructor(endpoint: string, private readonly token: string) {
    const url = validateEndpoint(endpoint, "https:", "http:");
    if (url.pathname !== "/") throw new Error("请填写 Message Hub 服务根地址，无需附加 /console 或 API 路径");
    this.base = url.origin + "/api/v1/open";
  }

  private async request<T extends z.ZodTypeAny>(
    path: string, schema: T, body?: object, auth?: string, key?: string,
  ): Promise<z.output<T>> {
    let res: Response;
    try {
      res = await fetch(this.base + path, {
        method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(10000),
        headers: { "content-type": "application/json", ...(auth ? {authorization: "Bearer " + auth} : {}),
          ...(key ? {"Idempotency-Key": key} : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch { throw new HubError(0, "无法连接 Message Hub，请检查服务地址和网络"); }
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      if (res.status === 401) throw new HubError(401, "Message Hub 凭据无效或已撤销");
      if (res.status === 403) throw new HubError(403, "请检查 Message Hub 的设备、会话和应用授权");
      if (res.status === 404 && path.startsWith("/auth/pair")) throw new HubError(404, "此服务尚未支持扫码，请升级 Message Hub V2 或使用应用密钥");
      throw new HubError(res.status, "Message Hub 请求失败（" + res.status + "）");
    }
    const envelope = z.object({ ok: z.literal(true), data: schema }).safeParse(await res.json().catch(() => null));
    if (!envelope.success) throw new HubError(502, "Message Hub 响应格式不符，请确认服务为 V2");
    return envelope.data.data;
  }

  pair<T extends z.ZodTypeAny>(path: "/auth/pair" | "/auth/pair/status", schema: T, body: object) {
    return this.request(path, schema, body);
  }

  async login(): Promise<Session> {
    if (this.session && Date.now() < this.session.until) return this.session;
    if (!this.refreshing) {
      this.refreshing = this.request("/auth/token", bearer, parseCredentials(this.token))
        .then(auth => this.session = { ...auth, until: Date.now() + Math.max(1, auth.expires_in - 30) * 1000 })
        .finally(() => { this.refreshing = undefined; });
    }
    return this.refreshing;
  }

  async call<T extends z.ZodTypeAny>(path: string, schema: T, body?: object, key?: string): Promise<z.output<T>> {
    const auth = await this.login();
    try { return await this.request(path, schema, body, auth.access_token, key); }
    catch (error) {
      if (!(error instanceof HubError) || error.status !== 401) throw error;
      if (this.session === auth) this.session = undefined;
      // Only replay reads. A write without a confirmed outcome goes to receipt tracking.
      if (body) throw error;
      return this.request(path, schema, undefined, (await this.login()).access_token);
    }
  }
}
