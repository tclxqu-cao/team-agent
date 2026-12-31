import { describe, expect, it } from "vitest";
import {
  ancestorDirectories,
  fileTreeRevealRoot,
  isPathInsideRoot,
  parentDirectory,
} from "./fileTreeReveal";

describe("file tree reveal paths", () => {
  it("returns to the session root from the file's parent or another browsing location", () => {
    const sessionRoot = "/work/session";
    const path = "/work/session/src/features/app.ts";
    const root = fileTreeRevealRoot({ path, requestId: 1, sessionRoot }, "/work/session/src/features");
    expect(root).toBe(sessionRoot);
    expect(ancestorDirectories(root, path)).toEqual([sessionRoot, "/work/session/src", "/work/session/src/features"]);
  });

  it("keeps the session root for an external preview and falls back to the parent without a session root", () => {
    const path = "/work/external/docs/report.md";
    const root = fileTreeRevealRoot({ path, requestId: 1, sessionRoot: "/work/session/" }, "/work/external/docs");
    expect(root).toBe("/work/session");
    expect(ancestorDirectories(root, path)).toEqual([]);
    expect(fileTreeRevealRoot({ path, requestId: 2 }, "/work/session")).toBe("/work/external/docs");
    expect(fileTreeRevealRoot({ path, requestId: 3, rootAtParent: true }, "/work/external")).toBe("/work/external/docs");
  });

  it("finds the parent directory and removes trailing slashes", () => {
    expect(parentDirectory("/Users/caoqu/project/outputs/report.pdf/")).toBe("/Users/caoqu/project/outputs");
    expect(parentDirectory("/report.pdf")).toBe("/");
  });

  it("checks containment without prefix collisions", () => {
    expect(isPathInsideRoot("/work/project/src/app.ts", "/work/project")).toBe(true);
    expect(isPathInsideRoot("/work/project-old/src/app.ts", "/work/project")).toBe(false);
    expect(isPathInsideRoot("/work/project/src/app.ts", "/")).toBe(true);
  });

  it("returns ancestors from the root through the file parent", () => {
    expect(ancestorDirectories("/work/project", "/work/project/src/features/app.ts")).toEqual([
      "/work/project",
      "/work/project/src",
      "/work/project/src/features",
    ]);
    expect(ancestorDirectories("/work/project", "/work/project/README.md")).toEqual(["/work/project"]);
    expect(ancestorDirectories("/work/project", "/work/other/file.ts")).toEqual([]);
  });

  it("preserves drive roots and Windows file shares when revealing files", () => {
    expect(parentDirectory("C:\\report.pdf")).toBe("C:/");
    expect(ancestorDirectories("C:\\", "C:\\reports\\report.pdf")).toEqual(["C:/", "C:/reports"]);
    expect(parentDirectory("\\\\host\\share\\report.pdf")).toBe("//host/share");
    expect(isPathInsideRoot("\\\\host\\share-old\\report.pdf", "//host/share")).toBe(false);
  });

  it("stops upward navigation at the host filesystem root", () => {
    expect(parentDirectory("/")).toBe("/");
    expect(parentDirectory("C:/")).toBe("C:/");
    expect(parentDirectory("//host/share")).toBe("//host/share");
  });
});
