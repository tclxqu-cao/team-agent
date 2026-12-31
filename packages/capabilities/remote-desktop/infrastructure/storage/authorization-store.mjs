import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export class FileAuthorizationStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.path = join(dataDir, "remote-authorization.json");
  }

  async readEnabled() {
    try {
      return JSON.parse(await readFile(this.path, "utf8")).enabled === true;
    } catch {
      // A missing or unreadable grant must never start screen sharing.
      return false;
    }
  }

  async writeEnabled(enabled) {
    await mkdir(this.dataDir, { recursive: true });
    await writeFile(this.path, JSON.stringify({ enabled }), { mode: 0o600 });
  }
}
