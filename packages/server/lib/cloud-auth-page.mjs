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
.foot { margin: 20px 8px 0; color: var(--muted); text-align: center; font-size: 12px; line-height: 1.7; }
.switch { display: block; margin-top: 15px; color: var(--accent-strong); text-align: center; font-size: 13px; font-weight: 650; text-decoration: none; }
@media (max-width: 480px) {
  body { align-items: end; padding: 14px; }
  .shell { width: 100%; }
  .brand { margin-bottom: 12px; }
  .card { padding: 24px 20px 22px; border-radius: 26px; }
}
`;

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]);
}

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

export function renderCloudAuthPage({ mode, invite = "", next = "/web", error = "" }) {
  const setup = mode === "setup";
  const register = mode === "register";
  const title = setup ? "初始化服务器" : register ? "创建账号" : "登录 AgentRoam";
  const intro = setup
    ? "创建第一个管理员账号。初始化完成后，新账号必须使用管理员发放的邀请码。"
    : register
      ? "输入管理员发放的邀请码，创建你自己的账号。"
      : "使用你的 AgentRoam 账号继续。桌面端登录后会自动登记这台设备。";
  const action = setup ? "/api/cloud-auth/setup" : register ? "/api/cloud-auth/register" : "/api/cloud-auth/login";
  const switchHref = register ? "/login" : "/register";
  const switchText = register ? "已有账号，直接登录" : "有邀请码，创建账号";
  const safeNext = safeCloudNext(next);
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
  <meta name="color-scheme" content="light">
  <title>${escapeHtml(title)}</title>
  <style>${pageStyles}</style>
</head>
<body>
  <main class="shell">
    <div class="brand"><span class="mark" aria-hidden="true">●</span><span>AgentRoam</span></div>
    <section class="card">
      <h1>${escapeHtml(title)}</h1>
      <p class="intro">${escapeHtml(intro)}</p>
      <form data-auth-form>
        ${register ? `<label>邀请码<input name="invite" autocomplete="one-time-code" value="${escapeHtml(invite)}" required></label>` : ""}
        <label>用户名<input name="username" autocomplete="username" minlength="3" maxlength="64" required></label>
        <label>密码<input name="password" type="password" autocomplete="${register || setup ? "new-password" : "current-password"}" minlength="10" required></label>
        <button type="submit">${setup ? "完成初始化" : register ? "创建并登录" : "登录"}</button>
        <p class="message" data-message role="alert">${escapeHtml(error)}</p>
      </form>
      ${setup ? "" : `<a class="switch" href="${switchHref}${safeNext !== "/web" ? `?next=${encodeURIComponent(safeNext)}` : ""}">${switchText}</a>`}
    </section>
    <p class="foot">账号、Dots 和设备授权由你的 AgentRoam 服务器统一管理。</p>
  </main>
  <script>
  (() => {
    const form = document.querySelector("[data-auth-form]");
    const message = document.querySelector("[data-message]");
    form.addEventListener("submit", async event => {
      event.preventDefault();
      const button = form.querySelector("button");
      const values = Object.fromEntries(new FormData(form));
      button.disabled = true;
      message.textContent = "";
      try {
        const response = await fetch(${scriptJson(action)}, {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(values)
        });
        const body = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(body?.error?.message || body?.error || "请求失败");
        window.location.assign(${scriptJson(safeNext)});
      } catch (error) {
        message.textContent = error instanceof Error ? error.message : "请求失败";
        button.disabled = false;
      }
    });
  })();
  </script>
</body>
</html>`;
}
