import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useWorkspaceCatalog, type WorkspaceCatalog } from "./use-workspace-catalog";

afterEach(() => { vi.unstubAllGlobals(); });

function captureCatalog() {
  vi.stubGlobal("localStorage", { getItem: () => null });
  vi.stubGlobal("window", { location: { search: "?agent=codex" }, requestAnimationFrame: vi.fn() });
  const api = {
    listAgentWorkspaces: vi.fn(), listAgentWorkspaceSessions: vi.fn(),
    listChildSessions: vi.fn(), checkProjectPath: vi.fn(),
  };
  let catalog!: WorkspaceCatalog;
  function Harness() {
    catalog = useWorkspaceCatalog({
      allSessionsLayout: true, getApi: () => api, activateConversation: vi.fn(), clearTodos: vi.fn(),
    });
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  return { catalog, api };
}

describe("workspace catalog selection", () => {
  it("ignores late pages after switching away and back to the same agent", async () => {
    const { catalog, api } = captureCatalog();
    let release!: (page: unknown) => void;
    api.listAgentWorkspaceSessions.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    const pending = catalog.loadSessions("project");
    catalog.handleAgentChange("zcode");
    catalog.handleAgentChange("codex");
    const current = { id: "new", agentType: "codex", created: "2026-12-01" };
    api.listAgentWorkspaceSessions.mockResolvedValueOnce({ data: [current], nextCursor: null });
    await catalog.loadSessions("project");
    expect(catalog.sessionsByProjectRef.current.project).toMatchObject([current]);
    release({ data: [{ ...current, id: "stale" }], nextCursor: null });
    await pending;
    expect(catalog.sessionsByProjectRef.current.project).toMatchObject([current]);
  });

  it("does not resurrect a session from an older page after local removal", async () => {
    const { catalog, api } = captureCatalog();
    api.listAgentWorkspaceSessions.mockResolvedValueOnce({ data: [{ id: "removed", agentType: "codex" }] });
    const pending = catalog.loadSessions("project");
    catalog.invalidateProjectSessions("codex", "project");
    await pending;
    expect(catalog.sessionsByProjectRef.current.project).toBeUndefined();
  });
});
