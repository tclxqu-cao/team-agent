import { describe, expect, it } from "vitest";
import {
  ancestorDirectories,
  isPathInsideRoot,
  parentDirectory,
} from "./fileTreeReveal";

describe("file tree reveal paths", () => {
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
