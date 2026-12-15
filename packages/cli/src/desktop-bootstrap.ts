export { ensureManagedNode } from "./runtime/node-runtime-manager.js";
export { readServiceConfig, resolveServicePaths } from "./service/service-files.js";
export { buildServiceEnvironmentPath, createController } from "./service/service-platform.js";
export { replaceManagedService, ServiceUpgradeError } from "./service/upgrade-service.js";
export { compareAgentRoamVersions } from "./update/update-channel.js";
export { acquireUpdateLock, updatePaths } from "./update/update-state.js";
