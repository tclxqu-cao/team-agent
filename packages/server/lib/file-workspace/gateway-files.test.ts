import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostPathPolicy } from "@agent/core";
import { expect, it } from "vitest";
// @ts-expect-error Gateway ESM module.
import { createGatewayFiles } from "./gateway-files.mjs";

it("extends the file roots only for the owner of an active terminal", async () => {
  const root = await mkdtemp(join(tmpdir(), "gateway-files-"));
  try {
    const common = join(root, "common");
    const workspace = join(root, "workspace");
    await mkdir(common);
    await mkdir(workspace);
    const file = join(workspace, "notes.txt");
    await writeFile(file, "hello");
    const active = new Map([["owner", [workspace]]]);
    const files = createGatewayFiles({
      filePathPolicy: new HostPathPolicy([common]),
      activeDirectories: (user: string) => active.get(user) ?? [],
      clampInt: (value: number) => value,
    });
    await expect(files.fsList(common, "guest")).resolves.toEqual([]);
    await expect(files.fsRead(file, 1, 2, "owner")).resolves.toMatchObject({ bytes: 2, data: "ZWw=" });
    await expect(files.fsRead(file, 0, 5, "guest")).rejects.toMatchObject({ code: "PATH_OUTSIDE_ROOT" });
    active.clear();
    await expect(files.fsList(workspace, "owner")).rejects.toMatchObject({ code: "PATH_OUTSIDE_ROOT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
