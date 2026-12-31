import { randomBytes } from "node:crypto";

export function cloudConsolePage() {
  const nonce = randomBytes(16).toString("base64");
  return new Response(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>连接电脑</title><p id="status" role="status">正在连接电脑…</p>
<script nonce="${nonce}">
const grant = new URLSearchParams(location.hash.slice(1)).get("grant");
const view = new URLSearchParams(location.search).get("view") === "remote-desktop" ? "remote-desktop" : "agents";
history.replaceState(null, "", location.pathname);
const status = document.getElementById("status");
if (!grant) status.textContent = "请从服务器的「Agents 会话」重新打开这台电脑。";
else fetch("/api/cloud-node/action", {
  method: "POST", credentials: "same-origin",
  headers: { "content-type": "application/json" }, body: JSON.stringify({ grant })
}).then(async response => {
  const body = await response.json();
  if (!response.ok || body.result?.browser !== true) throw new Error();
  const target = new URL("/web", location.origin);
  target.searchParams.set("view", view);
  if (view === "agents" && typeof body.result.session === "string") target.searchParams.set("session", body.result.session);
  location.replace(target);
}).catch(() => { status.textContent = "连接已过期或电脑拒绝访问。请从「Agents 会话」重新选择电脑。"; });
</script></html>`, {
    headers: {
      "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
      "referrer-policy": "no-referrer", "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'`,
    },
  });
}
