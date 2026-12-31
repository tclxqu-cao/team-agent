import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** Resolve the component shipped with the selected platform runtime. */
export function loadRemoteComponent(runtimeRoot: string) {
  const runtime = createRequire(join(runtimeRoot, "package.json"));
  return import(pathToFileURL(runtime.resolve("@agent/remote-desktop/remote-component")).href);
}
