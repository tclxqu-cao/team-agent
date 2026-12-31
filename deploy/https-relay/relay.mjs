import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { createRelay as createCloudRelay, startConfiguredRelay } from "../../packages/cloud/src/relay/infrastructure/http-relay.mjs";

const require = createRequire(import.meta.url);

export function createRelay({ websocket = require("ws"), ...options }) {
  return createCloudRelay({ websocket, ...options });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startConfiguredRelay({ websocket: require("ws") });
}
