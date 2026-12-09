import { describe, expect, it } from "vitest";
import { ripgrepFiles, ripgrepGrep, type RipgrepRunner } from "./ripgrep.js";

const options = {
  cwd: "/project",
  pattern: "TARGET",
  signal: new AbortController().signal,
  maxResults: 5,
};

describe("ripgrep adapter", () => {
  it("uses ripgrep JSON matches and does not hardcode ignore names", async () => {
    let args: string[] = [];
    const runner: RipgrepRunner = async (received) => {
      args = received;
      return {
        stdout: [
          JSON.stringify({
            type: "match",
            data: {
              path: { text: "custom-ignored/file.ts" },
              lines: { text: "prefix TARGET suffix" },
              line_number: 42,
              submatches: [{ start: 7, end: 12, match: { text: "TARGET" } }],
            },
          }),
          "",
        ].join("\n"),
        stderr: "",
      };
    };

    const matches = await ripgrepGrep({ ...options, runner, include: "*.ts" });
    expect(matches).toEqual([{
      path: "custom-ignored/file.ts",
      line: 42,
      text: "prefix TARGET suffix",
      matchIndex: 7,
      submatchCount: 1,
    }]);
    expect(args).toContain("--no-config");
    expect(args).toContain("--json");
    expect(args).toContain("--glob=*.ts");
    expect(args.join(" ")).not.toContain("node_modules");
    expect(args.join(" ")).not.toContain("dist");
  });

  it("reports missing ripgrep so callers can fall back", async () => {
    const runner: RipgrepRunner = async () => {
      const error = new Error("missing") as NodeJS.ErrnoException;
      error.code = "ENOENT";
      throw error;
    };
    expect(await ripgrepFiles({ ...options, runner })).toBeUndefined();
  });

  it("bounds glob results using the requested maximum", async () => {
    const runner: RipgrepRunner = async () => ({
      stdout: "a.ts\nb.ts\nc.ts\n",
      stderr: "",
    });
    expect(await ripgrepFiles({ ...options, maxResults: 2, runner })).toEqual({
      files: ["a.ts", "b.ts"],
      truncated: true,
    });
  });
});
