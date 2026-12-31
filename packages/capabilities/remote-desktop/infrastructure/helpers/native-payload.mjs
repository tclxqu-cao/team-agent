import { fileURLToPath } from "node:url";

// The CLI keeps signed payloads outside node_modules. Source builds use the workspace native directory.
export function nativePayloadDirectory() {
  const root = new URL("../../", import.meta.url);
  const staged = root.pathname.endsWith("/node_modules/@agent/remote-desktop/");
  return fileURLToPath(new URL(staged ? "../../../native/" : "native/", root));
}
