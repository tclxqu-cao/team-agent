import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const execute = promisify(execFile);
const runWithoutInstallation = [
  'import { pathToFileURL } from "node:url";',
  'const worker = process.argv[1];',
  'Object.defineProperty(process, "platform", { value: "win32" });',
  'Object.defineProperty(process, "arch", { value: "x64" });',
  // On Windows the Mac permission request exits before touching any service.
  'process.argv = [process.execPath, worker, "--remote-component"];',
  'await import(pathToFileURL(worker).href);',
].join("\n");

it("loads the packaged worker without the CLI directories or package files", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agentroam-desktop-bootstrap-test-"));
  const bundle = join(directory, "runtime-bootstrap.mjs");
  const entry = fileURLToPath(new URL("./runtime-bootstrap-worker.ts", import.meta.url));
  try {
    await execute("bun", ["build", entry, "--target=node", "--outfile", bundle]);
    await expect(execute(process.execPath, ["--input-type=module", "-e", runWithoutInstallation, bundle], { cwd: directory }))
      .resolves.toMatchObject({ stdout: "", stderr: "" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
