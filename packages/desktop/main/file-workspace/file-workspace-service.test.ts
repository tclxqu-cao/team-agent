import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDesktopPreviewResponse,
  DesktopFileWorkspaceService,
} from "./file-workspace-service";

const temporaryPaths: string[] = [];

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryPaths.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("DesktopFileWorkspaceService", () => {
  it("reads the selected worktree HEAD and refreshes it without scanning changes", async () => {
    const root = await temporaryDirectory("agentroam-git-head-");
    const repo = join(root, "source");
    const worktree = join(root, "preview");
    const nested = join(worktree, "packages");
    const git = (cwd: string, ...args: string[]) => execFileSync("git", [
      "-c", `core.hooksPath=${join(root, "no-hooks")}`,
      "-c", "maintenance.auto=false",
      ...args,
    ], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    await mkdir(repo);
    git(repo, "init", "-q", "-b", "main");
    let now = 0;
    const service = new DesktopFileWorkspaceService({ roots: [root], now: () => now, emit: vi.fn() });
    await expect(service.getGitHead(repo)).resolves.toEqual({ branch: "main" });
    git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-qm", "base");
    git(repo, "worktree", "add", "-qb", "feature/preview", worktree);
    await mkdir(nested);

    const pending = service.getGitHead(nested);
    expect(service.getGitHead(nested)).toBe(pending);
    await expect(pending).resolves.toEqual({ branch: "feature/preview" });
    git(worktree, "switch", "-qc", "feature/next");
    await expect(service.getGitHead(nested)).resolves.toEqual({ branch: "feature/preview" });
    await expect(service.getGitHead(nested, true)).resolves.toEqual({ branch: "feature/next" });
    git(worktree, "switch", "-q", "--detach");
    now += 2_000;
    await expect(service.getGitHead(nested)).resolves.toEqual({ detachedCommit: git(worktree, "rev-parse", "--short", "HEAD") });
    await expect(service.getGitHead(root)).resolves.toBeNull();
    const restricted = new DesktopFileWorkspaceService({ roots: [nested], emit: vi.fn() });
    await expect(restricted.getGitHead(nested)).resolves.toBeNull();
    service.close();
    restricted.close();
  });

  it("lists, reads, inspects, and saves files inside an allowed root", async () => {
    const root = await temporaryDirectory("agentroam-files-");
    const nested = join(root, "nested");
    const file = join(root, "note.txt");
    await mkdir(nested);
    await writeFile(file, "before", "utf8");
    const service = new DesktopFileWorkspaceService({ roots: [root], emit: vi.fn() });

    const listing = await service.request("fs:list", { path: root }) as { entries: Array<{ name: string; dir: boolean }> };
    expect(listing.entries.map((entry) => [entry.name, entry.dir])).toEqual([
      ["nested", true],
      ["note.txt", false],
    ]);

    const chunk = await service.request("fs:read", { path: file, offset: 0, length: 3 }) as { data: string; eof: boolean };
    expect(Buffer.from(chunk.data, "base64").toString()).toBe("bef");
    expect(chunk.eof).toBe(false);

    const inspected = await service.request("fs:inspect-text", { path: file }) as { data: string; validUtf8: boolean };
    expect(Buffer.from(inspected.data, "base64").toString()).toBe("before");
    expect(inspected.validUtf8).toBe(true);

    const version = await stat(file);
    await service.request("fs:write-text", {
      path: file,
      content: "after",
      expectedSize: version.size,
      expectedMtime: version.mtimeMs,
    });
    const updated = await service.request("fs:read", { path: file }) as { data: string };
    expect(Buffer.from(updated.data, "base64").toString()).toBe("after");
    service.close();
  });

  it("rejects outside-root paths, traversal, and symlink escapes", async () => {
    const root = await temporaryDirectory("agentroam-root-");
    const outside = await temporaryDirectory("agentroam-outside-");
    const secret = join(outside, "secret.txt");
    await writeFile(secret, "secret", "utf8");
    const link = join(root, "escape.txt");
    await symlink(secret, link);
    const service = new DesktopFileWorkspaceService({ roots: [root], emit: vi.fn() });

    await expect(service.request("fs:read", { path: secret })).rejects.toMatchObject({ code: "PATH_OUTSIDE_ROOT" });
    await expect(service.request("fs:read", { path: join(root, "..", outside.split("/").pop()!, "secret.txt") }))
      .rejects.toMatchObject({ code: "PATH_OUTSIDE_ROOT" });
    await expect(service.request("fs:read", { path: link })).rejects.toMatchObject({ code: "PATH_OUTSIDE_ROOT" });
    const listing = await service.request("fs:list", { path: root }) as { entries: Array<{ name: string }> };
    expect(listing.entries).toEqual([]);
    service.close();
  });

  it("checks optimistic file versions before saving", async () => {
    const root = await temporaryDirectory("agentroam-version-");
    const file = join(root, "note.txt");
    await writeFile(file, "current", "utf8");
    const service = new DesktopFileWorkspaceService({ roots: [root], emit: vi.fn() });

    await expect(service.request("fs:write-text", {
      path: file,
      content: "overwrite",
      expectedSize: 1,
      expectedMtime: 1,
    })).rejects.toMatchObject({ code: "EFILECHANGED" });
    service.close();
  });

  it("issues, serves, revokes, and expires preview tickets", async () => {
    const root = await temporaryDirectory("agentroam-preview-");
    const markdown = join(root, "README.md");
    const binary = join(root, "data.bin");
    await writeFile(markdown, '# Preview\n\n::inbox-item{title="完成" summary="已生成"}\n\nBody', "utf8");
    await writeFile(binary, Buffer.from("0123456789"));
    let now = 100;
    let token = 0;
    const service = new DesktopFileWorkspaceService({
      roots: [root],
      emit: vi.fn(),
      now: () => now,
      token: () => `ticket-${++token}`,
      ticketTtlMs: 50,
    });

    const markdownTicket = await service.request("fs:preview-open", { path: markdown }) as { ticketId: string; url: string };
    const preview = new URL(`${markdownTicket.url}/README.md`);
    preview.search = new URLSearchParams({
      "md-bg": "rgb(245, 246, 250)",
      "md-text": "rgb(17, 24, 39)",
      "md-accent": "rgb(79, 110, 247)",
      "md-scheme": "light",
    }).toString();
    const markdownResponse = await createDesktopPreviewResponse(service, new Request(preview));
    expect(markdownResponse.status).toBe(200);
    const document = await markdownResponse.text();
    expect(document).toContain("<h1>Preview</h1>");
    expect(document).toContain('<aside class="markdown-inbox-item" role="note">');
    expect(document).toContain('<strong class="markdown-inbox-item-title">完成</strong>');
    expect(document).not.toContain("::inbox-item{");
    expect(document).toContain("--md-preview-bg: rgb(245, 246, 250);");
    expect(document).toContain("--md-preview-text: rgb(17, 24, 39);");
    expect(document).toContain("--md-preview-accent: rgb(79, 110, 247);");
    expect(document).toContain("--md-preview-scheme: light;");
    expect(markdownResponse.headers.get("content-security-policy")).toContain("sandbox");

    const binaryTicket = await service.request("fs:preview-open", { path: binary }) as { ticketId: string; url: string };
    const rangeResponse = await createDesktopPreviewResponse(service, new Request(binaryTicket.url, { headers: { range: "bytes=2-5" } }));
    expect(rangeResponse.status).toBe(206);
    expect(Buffer.from(await rangeResponse.arrayBuffer()).toString()).toBe("2345");

    await service.request("fs:preview-close", { ticketId: binaryTicket.ticketId });
    expect(service.resolvePreviewTicket(binaryTicket.ticketId)).toBeNull();
    now = 151;
    expect(service.resolvePreviewTicket(markdownTicket.ticketId)).toBeNull();
    service.close();
  });

  it("serves a nonce-bound Mermaid runtime under the desktop Markdown ticket", async () => {
    const root = await temporaryDirectory("agentroam-mermaid-");
    const file = join(root, "chart.md");
    await writeFile(file, "```mermaid\nflowchart LR\nA --> B\n```", "utf8");
    const service = new DesktopFileWorkspaceService({ roots: [root], emit: vi.fn() });
    const ticket = await service.request("fs:preview-open", { path: file }) as { ticketId: string; url: string };
    const documentUrl = `${ticket.url}/chart.md`;

    const preview = await createDesktopPreviewResponse(service, new Request(documentUrl));
    const csp = preview.headers.get("content-security-policy");
    const nonce = csp?.match(/script-src 'nonce-([^']+)'/)?.[1];
    expect(nonce).toBeTruthy();
    expect(csp).not.toContain("allow-same-origin");
    expect(await preview.text()).toContain(`<script nonce="${nonce}" src="?markdown-mermaid=1" defer></script>`);
    const runtimeUrl = `${documentUrl}?markdown-mermaid=1`;
    const runtime = await createDesktopPreviewResponse(service, new Request(runtimeUrl, { method: "HEAD" }));
    expect(runtime.headers.get("content-type")).toContain("text/javascript");
    await service.request("fs:preview-close", { ticketId: ticket.ticketId });
    expect((await createDesktopPreviewResponse(service, new Request(runtimeUrl))).status).toBe(404);
    service.close();
  });

  it("previews a file outside the installation directory by default", async () => {
    const installation = await temporaryDirectory("agentroam-install-");
    const outputDirectory = await temporaryDirectory("agentroam-generated-");
    const artifact = join(outputDirectory, "generated.txt");
    await writeFile(artifact, "generated outside of the installation");
    vi.stubEnv("AGENT_WEB_ROOTS", installation);
    vi.stubEnv("AGENT_FILE_ROOTS", undefined);
    const service = new DesktopFileWorkspaceService({ emit: vi.fn() });

    try {
      const ticket = await service.request("fs:preview-open", { path: artifact }) as { url: string };
      const response = await createDesktopPreviewResponse(service, new Request(ticket.url));
      expect(response.status).toBe(200);
      await expect(response.text()).resolves.toBe("generated outside of the installation");
    } finally {
      service.close();
      vi.unstubAllEnvs();
    }
  });

  it("deduplicates and removes filesystem watchers", async () => {
    const root = await temporaryDirectory("agentroam-watch-");
    const emit = vi.fn();
    const service = new DesktopFileWorkspaceService({ roots: [root], emit });

    await service.request("fs:watch", { path: root });
    await service.request("fs:watch", { path: root });
    await service.request("fs:unwatch", { path: root });
    service.close();

    expect(emit).not.toHaveBeenCalled();
  });

  it("serves a video range after Chromium canonicalizes the preview hostname", async () => {
    const root = await temporaryDirectory("agentroam-video-preview-");
    const path = join(root, "recording.mov");
    await writeFile(path, "0123456789");
    const service = new DesktopFileWorkspaceService({ roots: [root], emit: vi.fn() });

    const ticket = await service.request("fs:preview-open", { path }) as { ticketId: string; url: string };
    expect(ticket.ticketId).toMatch(/^[0-9a-f]{48}$/);
    const url = new URL(ticket.url);
    url.hostname = url.hostname.toLowerCase();
    const response = await createDesktopPreviewResponse(service, new Request(url, { headers: { range: "bytes=2-5" } }));
    expect(response.status).toBe(206);
    expect(response.headers.get("content-type")).toBe("video/quicktime");
    expect(await response.text()).toBe("2345");
    service.close();
  });
});
