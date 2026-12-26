import { describe, expect, it } from "vitest";
import { renderCloudAuthPage, safeCloudNext } from "./cloud-auth-page.mjs";

describe("cloud auth page", () => {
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
