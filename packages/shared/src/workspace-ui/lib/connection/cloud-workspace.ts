import type { AgentApi } from "../../../contracts/agent-api";
import { AgentHttpGateway } from "../../../infrastructure/http/agent-http-gateway";
import { HttpClient } from "../../../infrastructure/http/http-client";
import { LocalSettingsRepository } from "../../../infrastructure/local/local-settings-repository";
import { scopedSharedService } from "./desktop-workspace";
import { createSharedAgentApi } from "./shared-service";

const browserCloudWorkspacePath = "/api/web-console/server-workspace";

export function createCloudWorkspaceApi(accountId: string, browser: boolean): AgentApi {
  const scope = { accountId, target: "cloud" };
  if (!browser) return createSharedAgentApi(scopedSharedService(window.sharedServiceApi, scope), window.desktopDeviceApi, true);
  return new AgentHttpGateway(
    new HttpClient((path, init) => fetch(browserCloudWorkspacePath + path, init)),
    new LocalSettingsRepository(),
    undefined,
    path => new EventSource(browserCloudWorkspacePath + path),
  ) as unknown as AgentApi;
}
