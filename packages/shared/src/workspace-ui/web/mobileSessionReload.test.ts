import { describe, expect, it } from "vitest";
import { mobileSessionListUrl } from "./mobileSessionReload";

function browser(path: string, { phone = true, embedded = false, type = "reload", legacy = false } = {}) {
  const host = {
    location: new URL(path, "https://example.test"),
    matchMedia: () => ({ matches: phone }),
    performance: {
      getEntriesByType: () => legacy ? [] : [{ type }],
      navigation: { type: 1 },
    },
  };
  return Object.assign(host, { parent: embedded ? {} : host }) as unknown as Window;
}

describe("mobile session list on reload", () => {
  it.each(["/web", "/web?view=bots", "/web?session=old", "/app/?session=from-push", "/app/?agent=ca&newSession=1"])(
    "resets the chat route for %s", path => {
      expect(mobileSessionListUrl(browser(path), false)?.href).toBe("https://example.test/web?view=agents");
    },
  );

  it("supports legacy navigation timing and retains unrelated parameters", () => {
    const host = browser("/web?lang=zh&session=old#section", { legacy: true });
    expect(mobileSessionListUrl(host, false)?.href).toBe("https://example.test/web?lang=zh&view=agents#section");
  });

  it.each(["navigate", "back_forward"])("respects direct links and browser history on %s", type => {
    expect(mobileSessionListUrl(browser("/app/?session=from-push", { type }), false)).toBeNull();
    expect(mobileSessionListUrl(browser("/web?session=target", { type }), false)).toBeNull();
    expect(mobileSessionListUrl(browser("/web", { type }), false)).toBeNull();
  });

  it("leaves desktop, native and embedded workspaces alone", () => {
    expect(mobileSessionListUrl(browser("/web", { phone: false }), false)).toBeNull();
    expect(mobileSessionListUrl(browser("/web"), true)).toBeNull();
    expect(mobileSessionListUrl(browser("/app/", { embedded: true }), false)).toBeNull();
  });

  it.each(["/web#new-terminal", "/app/?view=calendar", "/app/?view=remote-desktop", "/app/?newSessionWindow=1"])(
    "keeps a dedicated window on %s", path => {
      expect(mobileSessionListUrl(browser(path), false)).toBeNull();
    },
  );
});
