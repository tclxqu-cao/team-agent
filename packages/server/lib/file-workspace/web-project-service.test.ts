import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { HostPathPolicy, SQLiteProjectStore } from "@agent/core";
import { WebProjectService } from "./web-project-service";

describe("WebProjectService", () => {
  it("returns the injected installation directory without listing the allowed root", () => {
    const root = mkdtempSync(join(tmpdir(), "agent-web-picker-"));
    const installation = join(root, ".agentroam");
    mkdirSync(installation);
    const paths = new HostPathPolicy([root]);
    const service = new WebProjectService({} as never, paths, installation);
    expect(service.pickerLocation()).toEqual({ roots: [realpathSync(root)], initialPath: realpathSync(installation) });
  });

  it("keeps project lifecycle behind injected ports", async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-web-project-root-"));
    const data = mkdtempSync(join(tmpdir(), "agent-web-project-data-"));
    const projectPath = join(root, "customer-agent");
    mkdirSync(projectPath);
    const service = new WebProjectService(
      new SQLiteProjectStore(data),
      new HostPathPolicy([root]),
    );

    const created = await service.create(projectPath, "Customer Agent");
    const duplicate = await service.create(join(projectPath, "."), "Ignored");

    expect(duplicate.id).toBe(created.id);
    await expect(service.list()).resolves.toHaveLength(1);
    await expect(service.rename(created.id, "AgentRoam"))
      .resolves.toMatchObject({ name: "AgentRoam", description: realpathSync(projectPath) });
    expect(service.check(projectPath)).toBe(true);
    await service.delete(created.id);
    await expect(service.list()).resolves.toEqual([]);
  });

  it("rejects directories outside the path port boundary", async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-web-project-allowed-"));
    const outside = mkdtempSync(join(tmpdir(), "agent-web-project-outside-"));
    const data = mkdtempSync(join(tmpdir(), "agent-web-project-data-"));
    const service = new WebProjectService(
      new SQLiteProjectStore(data),
      new HostPathPolicy([root]),
    );

    await expect(service.create(outside)).rejects.toMatchObject({ code: "PATH_OUTSIDE_ROOT" });
    expect(service.check(outside)).toBe(false);
  });

  it("browses and imports within configured roots while opening at the installation directory", async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "agent-project-scope-"));
    const root = join(sandbox, "workspace");
    const installation = join(root, "custom-installation");
    const inside = join(installation, "project");
    const sibling = join(root, "sibling-project");
    const outside = join(sandbox, "external");
    const escape = join(installation, "external-link");
    mkdirSync(inside, { recursive: true });
    mkdirSync(sibling);
    mkdirSync(outside);
    symlinkSync(outside, escape, "junction");
    vi.stubEnv("AGENT_DATA_DIR", sandbox);
    vi.stubEnv("AGENTROAM_DATA_DIR", installation);
    vi.stubEnv("AGENT_WEB_ROOTS", root);
    vi.stubEnv("AGENT_FILE_ROOTS", root);

    try {
      const { GET: roots } = await import("../../app/api/projects/roots/route");
      const { GET: directories } = await import("../../app/api/projects/directories/route");
      const { GET: checkPath } = await import("../../app/api/projects/check/route");
      const { POST: create } = await import("../../app/api/projects/route");
      const { GET: workspaceChanges } = await import("../../app/api/workspace-changes/route");
      const result = await roots(new Request("http://test/api/projects/roots?picker=1"));
      await expect(result.json()).resolves.toEqual({ roots: [realpathSync(root)], initialPath: realpathSync(installation) });

      const browse = (path: string) => directories(
        new Request(`http://test/api/projects/directories?path=${encodeURIComponent(path)}`),
      );
      await expect((await browse(installation)).json()).resolves.toMatchObject([{ name: "project" }]);
      await expect((await browse(root)).json()).resolves.toMatchObject([{ name: "custom-installation" }, { name: "sibling-project" }]);
      const register = (path: string) => create(new Request("http://test/api/projects", {
        method: "POST",
        body: JSON.stringify({ path }),
      }));
      for (const path of [outside, escape]) {
        await expect((await browse(path)).json()).resolves.toMatchObject({ code: "PATH_OUTSIDE_ROOT" });
        const response = await register(path);
        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toMatchObject({ code: "PATH_OUTSIDE_ROOT" });
      }
      expect((await register(inside)).status).toBe(201);
      expect((await register(sibling)).status).toBe(201);
      const validate = async (path: string) =>
        (await checkPath(new Request(`http://test/api/projects/check?path=${encodeURIComponent(path)}`))).json();
      await expect(validate(sibling)).resolves.toEqual({ valid: true });
      await expect(validate(outside)).resolves.toEqual({ valid: false });
      await expect(validate(join(outside, "missing"))).resolves.toEqual({ valid: false });
      const changes = await workspaceChanges(new Request(`http://test/api/workspace-changes?path=${encodeURIComponent(sibling)}`));
      expect(changes.status).toBe(400);
    } finally {
      vi.unstubAllEnvs();
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("imports a user project separately from a collaboration member's internal project", async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-web-project-group-"));
    const data = mkdtempSync(join(tmpdir(), "agent-web-project-data-"));
    const store = new SQLiteProjectStore(data);
    await store.create({id: "collaboration-internal", name: "群工作区", description: root, created: "2026-10-14", updated: "2026-10-14"});
    const project = await new WebProjectService(store, new HostPathPolicy([root])).create(root);
    expect(project.id).not.toBe("collaboration-internal");
    expect(project.description).toBe(realpathSync(root));
  });
});
