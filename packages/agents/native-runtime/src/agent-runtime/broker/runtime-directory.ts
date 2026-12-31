import { homedir } from "node:os";
import { join } from "node:path";

export function resolveNativeRuntimeDirectory(explicit?: string): string {
  return explicit
    || process.env.AGENT_NATIVE_RUNTIME_DIR?.trim()
    || join(homedir(), ".agentroam", "native-runtime");
}
