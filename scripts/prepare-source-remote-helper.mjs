import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { access, constants, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bundledRemoteAppPath } from "../packages/capabilities/remote-desktop/infrastructure/helpers/macos-helper-app.mjs";

// Standalone CLI packages stage and sign their own native payload.
if (process.platform === "darwin" && process.arch === "arm64" && process.env.NEXT_STANDALONE !== "1") {
  const app = bundledRemoteAppPath();
  if (!existsSync(app)) {
    const buildRoot = join(dirname(app), ".build-remote");
    await mkdir(buildRoot, { recursive: true });
    const staging = await mkdtemp(join(buildRoot, "source-"));
    try {
      const stagedApp = join(staging, basename(app));
      const builder = fileURLToPath(new URL("./build-cli-remote-helper.mjs", import.meta.url));
      execFileSync(process.execPath, [builder], {
        env: { ...process.env, AGENT_REMOTE_HELPER_OUTPUT: stagedApp, AGENT_REMOTE_HELPER_BUILD_DIR: staging },
        stdio: "inherit",
      });
      await rename(stagedApp, app).catch(error => {
        if (error.code !== "ENOTEMPTY" && error.code !== "EEXIST") throw error;
      });
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
  await access(join(app, "Contents/MacOS/agentroam-remote-desktop"), constants.X_OK);
  execFileSync("/usr/bin/codesign", [
    "--verify", "--deep", "--strict", '-R=identifier "com.agentroam.remote-desktop"', app,
  ], { stdio: "inherit" });
  console.log(`Verified source gateway remote desktop helper: ${app}`);
}
