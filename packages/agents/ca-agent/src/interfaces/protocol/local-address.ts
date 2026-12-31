import { createHash } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

export function caDataDirectory(directory?: string): string {
  return resolve(directory || process.env.CA_AGENT_DATA_DIR || join(homedir(), ".ca-agent"));
}

export function caSocketPath(directory: string): string {
  const scope = createHash("sha256").update(process.platform === "win32" ? directory.toLowerCase() : directory).digest("hex").slice(0, 24);
  return process.platform === "win32"
    ? "\\\\.\\pipe\\ca-agent-" + scope
    : join(tmpdir(), "ca-agent-" + scope + ".sock");
}
