import { escapeHtml } from "../../shared/html.mjs";
import { authField, passwordVisibility } from "./auth-form.mjs";

export const passwordMenuItem = '<button type="button" data-password-open aria-haspopup="dialog" aria-controls="password-dialog"><span aria-hidden="true">⚿</span>修改密码</button>';

const styles = `
#password-dialog { width:min(424px,calc(100% - 28px)); max-height:calc(100dvh - 32px); padding:24px; border:0; border-radius:16px; color:#19292b; background:white; box-shadow:0 16px 60px #09282330; font:14px/1.55 system-ui,sans-serif; }
#password-dialog::backdrop { background:rgba(14,35,36,.36); }
#password-dialog h2 { margin:0; font-size:20px; }
#password-dialog p { margin:6px 0 0; color:#51686d; overflow-wrap:anywhere; }
#password-dialog b { color:#176757; }
#password-dialog form { display:grid; gap:14px; margin-top:20px; }
#password-dialog .field { min-width:0; display:grid; gap:5px; position:relative; }
#password-dialog .field > svg { display:none; }
#password-dialog label { grid-row:1; color:#263f42; font:500 14px/1.5 system-ui,sans-serif; }
#password-dialog input { min-width:0; width:100%; height:44px; min-height:0; border-radius:8px; border:1px solid #cddada; padding:0 44px 0 12px; font-size:16px; color:inherit; }
#password-dialog :focus-visible { outline:2px solid #176757; outline-offset:1px; }
#password-dialog button { min-height:40px; margin:0; padding:0 16px; border-radius:8px; border:1px solid #cddada; color:#244341; background:white; font:inherit; cursor:pointer; }
#password-dialog button:hover { background:#edf6f2; }
#password-dialog .reveal { position:absolute; right:2px; bottom:2px; width:40px; padding:0; display:grid; place-items:center; background:transparent; border:0; color:#51686d; }
#password-dialog svg { width:19px; height:19px; }
#password-dialog [aria-pressed="false"] .hide, #password-dialog [aria-pressed="true"] .show { display:none; }
#password-dialog .actions { display:flex; justify-content:flex-end; gap:10px; margin-top:6px; }
#password-dialog [type="submit"] { color:white; background:#176757; border-color:#176757; font-weight:600; }
#password-dialog [type="submit"]:hover { background:#104e42; }
#password-dialog :disabled { opacity:.65; cursor:wait; }
#password-dialog [role="alert"] { margin:0; color:#b13635; }
#password-dialog [role="alert"]:empty { display:none; }
#password-dialog [role="alert"].success { color:#176757; }
@media(max-width:480px) { #password-dialog { padding:20px; } }
`;

export function renderPasswordDialog(username, admin, open = false) {
  return `<style>${styles}</style>
<dialog id="password-dialog" aria-labelledby="password-title" aria-describedby="password-owner password-hint">
  <h2 id="password-title">修改密码</h2>
  <p id="password-owner">${admin ? "管理员账号" : "当前账号"} <b>${escapeHtml(username)}</b>${admin ? " · 管理后台和个人账号共用此密码" : ""}</p>
  <p id="password-hint">新密码至少 10 位。修改后，其他浏览器需重新登录。</p>
  <form method="post" action="/api/cloud-auth/change-password">
    <input type="hidden" name="username" autocomplete="username" value="${escapeHtml(username)}">
    ${authField("currentPassword", "当前密码", "current-password")}
    ${authField("newPassword", "新密码", "new-password")}
    ${authField("confirmPassword", "确认新密码", "new-password")}
    <p role="alert"></p>
    <div class="actions">
      <button type="button" data-close>取消</button>
      <button type="submit">确认修改</button>
    </div>
  </form>
</dialog>
<script>
(() => {
  ${passwordVisibility}
  const dialog = document.getElementById("password-dialog");
  const form = dialog.querySelector("form");
  const message = form.querySelector('[role="alert"]');
  const submit = form.querySelector('[type="submit"]');
  const cancel = form.querySelector("[data-close]");
  const trigger = document.querySelector("[data-password-open]");
  function resetMessage() {
    message.textContent = "";
    message.classList.remove("success");
    cancel.textContent = "取消";
  }
  function resetForm() {
    form.reset();
    concealPasswords();
    resetMessage();
  }
  function show() {
    dialog.showModal();
    form.elements.currentPassword.focus();
  }
  trigger.addEventListener("click", show);
  cancel.addEventListener("click", () => dialog.close());
  dialog.addEventListener("cancel", event => { if (submit.disabled) event.preventDefault(); });
  dialog.addEventListener("close", resetForm);
  window.addEventListener("pagehide", resetForm);
  form.addEventListener("input", resetMessage);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    resetMessage();
    const { currentPassword, newPassword, confirmPassword } = Object.fromEntries(new FormData(form));
    if (newPassword !== confirmPassword) {
      message.textContent = "两次输入的新密码不一致";
      form.elements.confirmPassword.focus();
      return;
    }
    submit.disabled = cancel.disabled = true;
    submit.textContent = "修改中…";
    try {
      const csrf = document.cookie.split("; ").find(value => value.startsWith("customer_agent_csrf="))?.split("=")[1] || "";
      const response = await fetch(form.action, {
        method: "POST", headers: { "content-type": "application/json", "x-csrf-token": decodeURIComponent(csrf) },
        body: JSON.stringify({ currentPassword, newPassword })
      });
      const result = await response.json();
      if (!response.ok || !result.ok) {
        message.textContent = result.error?.code === "INVALID_CREDENTIALS"
          ? "当前密码不正确" : result.error?.message || "修改失败，请重试";
        return;
      }
      resetForm();
      message.classList.add("success");
      message.textContent = "密码已修改，当前登录保持有效。";
      cancel.textContent = "完成";
    } catch {
      message.textContent = "无法确认修改结果，请检查网络连接。";
    } finally {
      submit.disabled = cancel.disabled = false;
      submit.textContent = "确认修改";
    }
  });
  ${open ? "show();" : ""}
})();
</script>`;
}
