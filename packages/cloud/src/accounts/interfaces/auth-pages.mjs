import { renderPasswordDialog } from "./password-dialog.mjs";
import { escapeHtml } from "../../shared/html.mjs";
import { authBrand, authField, authFormStyles, passwordVisibility } from "./auth-form.mjs";

const pageStyles = `
:root {
  color-scheme: light;
  --bg: #eef4f6;
  --panel: rgba(255, 255, 255, .84);
  --text: #172226;
  --muted: #68777c;
  --line: rgba(47, 77, 84, .14);
  --accent: #22a878;
  --accent-strong: #178a61;
  --danger: #b43f3f;
}
* { box-sizing: border-box; }
html, body { min-height: 100%; }
body {
  margin: 0;
  min-height: 100dvh;
  display: grid;
  place-items: center;
  padding: 28px 18px;
  color: var(--text);
  background:
    radial-gradient(circle at 18% 12%, rgba(82, 205, 163, .28), transparent 30rem),
    radial-gradient(circle at 84% 88%, rgba(118, 158, 222, .18), transparent 28rem),
    var(--bg);
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
}
.shell { width: min(420px, 100%); }
.brand { display: flex; align-items: center; gap: 10px; margin: 0 0 18px 8px; font-weight: 650; letter-spacing: -.02em; }
.mark { width: 34px; height: 34px; border-radius: 12px; display: grid; place-items: center; color: #073b29; background: linear-gradient(145deg, #a8f0d5, #45c995); box-shadow: 0 8px 26px rgba(32, 158, 111, .24); }
.card { padding: 28px; border: 1px solid rgba(255,255,255,.78); border-radius: 28px; background: var(--panel); box-shadow: 0 24px 70px rgba(34, 59, 67, .13); backdrop-filter: blur(24px); }
h1 { margin: 0; font-size: clamp(26px, 7vw, 34px); line-height: 1.08; letter-spacing: -.04em; }
.intro { margin: 10px 0 24px; color: var(--muted); font-size: 14px; line-height: 1.65; }
form { display: grid; gap: 14px; }
label { display: grid; gap: 7px; color: #405158; font-size: 12px; font-weight: 650; }
input { width: 100%; min-height: 48px; padding: 0 15px; border: 1px solid var(--line); border-radius: 15px; background: rgba(255,255,255,.72); color: var(--text); font: inherit; outline: none; }
input:focus { border-color: rgba(34,168,120,.72); box-shadow: 0 0 0 4px rgba(34,168,120,.11); }
button { min-height: 50px; margin-top: 4px; border: 0; border-radius: 16px; color: #f5fffb; background: var(--accent); font: inherit; font-weight: 700; cursor: pointer; }
button:hover { background: var(--accent-strong); }
button:disabled { opacity: .58; cursor: wait; }
.message { min-height: 22px; margin: 2px 0 0; color: var(--danger); font-size: 13px; line-height: 1.55; }
button.switch { width:100%; min-height:0; background:none; padding:0; }
.switch { display: block; margin-top: 15px; color: var(--accent-strong); text-align: center; font-size: 13px; font-weight: 650; text-decoration: none; }
@media (max-width: 480px) {
  body { align-items: end; padding: 14px; }
  .shell { width: 100%; }
  .brand { margin-bottom: 12px; }
  .card { padding: 24px 20px 22px; border-radius: 26px; }
}
`;

function scriptJson(value) {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function safeCloudNext(value) {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || value.includes("\\")) {
    return "/web";
  }
  try {
    const base = new URL("https://agentroam.invalid");
    const resolved = new URL(value, base);
    if (resolved.origin !== base.origin) return "/web";
    return `${resolved.pathname}${resolved.search}${resolved.hash}`;
  } catch {
    return "/web";
  }
}

export function renderCloudAccountHome({ username, devices, admin, openPassword = false }) {
  const links = devices.map(device => `<a class="switch" href="/cloud-device/${encodeURIComponent(device.id)}">${escapeHtml(device.name)} · ${device.online ? "在线" : "离线"}</a>`);
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AgentRoam 账号</title><style>${pageStyles}</style><main class="shell"><section class="card"><h1>${escapeHtml(username)}</h1>
<a class="switch" href="/rooms">我的群聊 · 输入邀请码</a>
<h2>已登记设备</h2>${links.length ? links.join("") : '<p class="intro">请在 AgentRoam 桌面端登录此账号，以登记电脑。</p>'}
<a class="switch" href="/account/activity?section=login">我的登录记录</a>
<a class="switch" href="/account/activity?section=configuration">我的配置记录</a>
<button class="switch" type="button" data-password-open aria-haspopup="dialog" aria-controls="password-dialog">修改密码</button>
${admin ? '<a class="switch" href="/cloud-admin">管理后台</a>' : ""}</section></main>
${renderPasswordDialog(username, admin, openPassword)}</html>`;
}

const relayHelp = "电脑在线，公网未连接。请在电脑端打开「手机扫码连接」，点击「开启公网连接」或「重试连接」，然后刷新此页。";
const offlineHelp = "电脑已离线。请在电脑上启动 AgentRoam 并检查网络，然后刷新此页。";

export function renderCloudDeviceAccessPage({ owner, path }) {
  const title = owner ? "请使用设备所属账号" : "无法连接这台电脑";
  const message = owner
    ? `这台电脑仅限账号 <strong><bdi>${escapeHtml(owner.username)}</bdi></strong> 登录后连接。请将链接发给设备主人。`
    : "请确认你登录的是设备所属账号，链接正确且设备授权仍然有效。";
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · AgentRoam</title><style>${pageStyles}
.card { overflow-wrap: anywhere; }
.action { display: block; padding: 14px; border-radius: 14px; background: #08745b; color: white; text-align: center; text-decoration: none; font-weight: 650; }
</style><main class="shell"><div class="brand">AgentRoam</div><section class="card"><h1>${title}</h1>
<p class="intro">${message}</p>
${owner && owner.connection !== "ready" ? `<p class="intro">${owner.connection === "awaiting-relay" ? relayHelp : offlineHelp}</p>` : ""}
<a class="action" href="/login?next=${encodeURIComponent(path)}">切换账号登录</a>
<a class="switch" href="${owner ? "/cloud-admin" : "/web"}">${owner ? "返回管理后台" : "返回我的设备"}</a></section></main></html>`;
}

export function renderCloudPhonePage({ id, name, online, awaitingRelay = false, session, autoConnect = false }) {
  const openPath = `/api/cloud-devices/${id}/open${session ? `?session=${encodeURIComponent(session)}` : ""}`;
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>连接电脑</title><style>${pageStyles}</style>
<main class="shell"><div class="brand">AgentRoam</div><section class="card"><h1>${escapeHtml(name)}</h1>
<p class="intro">${online ? "已登录，连接后可查看这台电脑的会话。" : awaitingRelay ? relayHelp : offlineHelp}</p>
${online ? '<button type="button" id="connect">连接电脑</button><p class="message" role="status"></p>' : '<a class="switch" href="">刷新连接状态</a>'}
</section><a class="switch" href="/web">返回云端会话</a></main>
<script>
const button = document.getElementById('connect');
async function connect() {
  button.disabled = true;
  const message = document.querySelector('.message');
  message.textContent = '正在连接…';
  try {
    const token = /(?:^|;\\s*)(?:__Host-)?customer_agent_csrf=([^;]+)/.exec(document.cookie)?.[1] || '';
    const response = await fetch(${scriptJson(openPath)}, {method:'POST',headers:{'content-type':'application/json','x-csrf-token':decodeURIComponent(token)},body:'{}'});
    const result = await response.json();
    if (!response.ok) throw new Error(result.error?.message || '连接失败');
    const destination = new URL(result.url);
    if (destination.protocol !== 'https:' || destination.pathname !== '/cloud-console') throw new Error('电脑连接地址无效');
    location.assign(destination.href);
  } catch (error) { message.textContent = error.message || '连接失败'; button.disabled = false; }
}
if (button) {
  button.addEventListener('click', connect);
  if (${scriptJson(Boolean(session || autoConnect))}) void connect();
}
</script></html>`;
}

export function renderCloudAuthPage({ mode, invite = "", next = "/web", error = "" }) {
  const login = mode === "login";
  const setup = mode === "setup";
  const register = mode === "register";
  const safeNext = safeCloudNext(next);
  const activity = safeNext.split("?", 1)[0] === "/account/activity";
  const title = setup ? "初始化服务器" : register ? "创建账号" : safeNext === "/account/password" ? "登录后修改密码" : "账号登录";
  const intro = setup
    ? "创建第一个管理员账号，密码至少 10 位。初始化后，新账号需凭邀请码注册。"
    : register
      ? "请使用管理员发放的邀请码。密码至少 10 位。"
      : activity ? "登录后查看自己的登录记录和配置记录。"
      : "";
  const action = setup ? "/api/cloud-auth/setup" : register ? "/api/cloud-auth/register" : "/api/cloud-auth/login";
  const switchHref = register ? "/login" : "/register";
  const switchText = register ? "已有账号，直接登录" : "邀请码注册";
  const submitText = setup ? "完成初始化" : register ? "创建并登录" : "登录";
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover,interactive-widget=resizes-content">
  <meta name="color-scheme" content="light">
  <title>${escapeHtml(title)} · AgentRoam</title>
  <style>${authFormStyles}</style>
</head>
<body>
  <main>
    ${authBrand}
    <h1>${escapeHtml(title)}</h1>
    ${intro ? `<p class="intro">${escapeHtml(intro)}</p>` : ""}
    <form data-auth-form="${escapeHtml(mode)}" method="post" action="${action}">
      ${register ? authField("invite", "邀请码", "one-time-code", { value: invite }) : ""}
      ${authField("username", "用户名", "username", { login })}
      ${authField("password", "密码", register || setup ? "new-password" : "current-password", { login })}
      <p class="message" data-message role="alert">${escapeHtml(error)}</p>
      <button type="submit">${submitText}</button>
    </form>
    ${setup ? "" : `<nav aria-label="账号操作">
      <a href="${switchHref}?next=${encodeURIComponent(safeNext)}">${switchText}</a>
      ${mode === "login" && safeNext !== "/account/password" ? '<span aria-hidden="true"></span><a href="/account/password">修改密码</a>' : ""}
    </nav>`}
  </main>
  <script>
  (() => {
    ${passwordVisibility}
    const form = document.querySelector("[data-auth-form]");
    // New registration links keep the invitation out of HTTP request URLs.
    if (form.elements.invite && location.hash.startsWith("#invite=")) {
      const code = new URLSearchParams(location.hash.slice(1)).get("invite");
      history.replaceState(null, "", location.pathname + location.search);
      if (code && /^[A-Za-z0-9_-]{43}$/.test(code)) form.elements.invite.value = code;
    }
    const message = document.querySelector("[data-message]");
    const button = form.querySelector('button[type="submit"]');
    const submitLabel = button.textContent;
    function enableSubmit() {
      button.disabled = false;
      button.textContent = submitLabel;
    }
    window.addEventListener("pageshow", event => {
      if (event.persisted) enableSubmit();
    });
    form.addEventListener("input", () => { message.textContent = ""; });
    form.addEventListener("submit", async event => {
      event.preventDefault();
      if (button.disabled) return;
      const values = Object.fromEntries(new FormData(form));
      button.disabled = true;
      button.textContent = ${scriptJson(mode === "login" ? "登录中…" : "提交中…")};
      message.textContent = "";
      try {
        const response = await fetch(form.action, {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json", "x-csrf-token": decodeURIComponent(/(?:^|;\\s*)(?:__Host-)?customer_agent_csrf=([^;]+)/.exec(document.cookie)?.[1] || "") },
          body: JSON.stringify(values)
        });
        const body = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(body?.error?.message || body?.error || "请求失败");
        window.location.assign(${scriptJson(safeNext)});
      } catch (error) {
        message.textContent = error instanceof TypeError ? "网络连接失败，请重试" : error.message || "请求失败";
        enableSubmit();
      }
    });
  })();
  </script>
</body>
</html>`;
}
