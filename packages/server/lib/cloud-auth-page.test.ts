import { describe, expect, it } from "vitest";
import { renderCloudAuthPage, safeCloudNext } from "@agent/cloud";

describe("cloud auth page", () => {
  it("keeps a compact login form with accessible field names, a password toggle and a single submit action", () => {
    const page = renderCloudAuthPage({ mode: "login" });
    expect(page).toContain("<h1>账号登录</h1>");
    expect(page).toContain('method="post" action="/api/cloud-auth/login"');
    expect(page).toContain('for="username">用户名</label>');
    expect(page).toContain('for="password">密码</label>');
    expect(page).toContain('autocomplete="current-password"');
    expect(page).toContain('type="button" aria-controls="password" aria-label="显示密码" aria-pressed="false"');
    expect(page.match(/<button type="submit"/g)).toHaveLength(1);
    expect(page).toContain("邀请码注册");
    expect(page).toContain('href="/account/password">修改密码');
    expect(page).not.toMatch(/桌面端登录后|Dots|管理员后台|class="card"|我的记录/);
  });

  it("uses native placeholders and keeps login labels visually hidden even before autofill commits", () => {
    const page = renderCloudAuthPage({ mode: "login" });
    expect(page).toMatch(/<input id="username"[^>]*placeholder="用户名"/);
    expect(page).toMatch(/<input id="password"[^>]*placeholder="密码"/);
    expect(page).toContain('[data-auth-form="login"] label {');
    expect(page).toContain("clip-path: inset(50%)");
    expect(page).toContain("input:is(:focus, :autofill, :-webkit-autofill)::placeholder { opacity: 0; }");
    for (const mode of ["register", "setup"] as const) {
      expect(renderCloudAuthPage({ mode })).not.toMatch(/placeholder="(?:用户名|密码)"/);
    }
  });

  it("preserves an explicit destination across registration and escapes invite values", () => {
    const next = "/web?tab=bots";
    const login = renderCloudAuthPage({ mode: "login", next });
    expect(login).toContain('href="/register?next=%2Fweb%3Ftab%3Dbots"');
    const register = renderCloudAuthPage({ mode: "register", invite: '"><test>', next });
    expect(register).toContain('value="&quot;&gt;&lt;test&gt;"');
    expect(register).toContain('href="/login?next=%2Fweb%3Ftab%3Dbots"');
    expect(register).toContain('autocomplete="new-password"');
    expect(register).toContain('window.location.assign("/web?tab=bots")');
    const setup = renderCloudAuthPage({ mode: "setup" });
    expect(setup).toContain('action="/api/cloud-auth/setup"');
    expect(setup).not.toContain("<nav");
  });

  it("escapes user-controlled navigation paths inside the inline script", () => {
    const page = renderCloudAuthPage({
      mode: "login",
      next: "/web?x=</script><script>alert(1)</script>",
    });
    expect(page).not.toContain("</script><script>alert(1)</script>");
    expect(page).not.toContain("<script>alert(1)</script>");
    expect(page).toContain("%3C/script%3E%3Cscript%3Ealert(1)%3C/script%3E");
  });

  it("keeps login redirects on the same origin", () => {
    expect(safeCloudNext("/web?tab=bots")).toBe("/web?tab=bots");
    expect(safeCloudNext("//evil.example")).toBe("/web");
    expect(safeCloudNext("/\\evil.example")).toBe("/web");
    expect(safeCloudNext("https://evil.example")).toBe("/web");
  });
});
