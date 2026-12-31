import { createCloudPersonalAgent, createSqliteCloudDispatchJobs } from "@agent/cloud";
import { DEFAULT_PERSONAL_AGENT_DISPATCH_PERMISSION } from "@agent/shared/contracts/personal-agent";
import { workspaceCloudDevices, callCloudDevice } from "./cloud-device-runtime";
import { personalAgentBotForSession, personalAgentComputerEnabled, personalAgentDatabase, personalAgentTypes, readPersonalAgentProfile } from "./personal-agent/personal-agent-store";

export const { cloudPersonalAgentTools, cloudPersonalAgentJobs } = createCloudPersonalAgent({
  jobs: createSqliteCloudDispatchJobs(personalAgentDatabase),
  defaultDispatchPermission: DEFAULT_PERSONAL_AGENT_DISPATCH_PERMISSION,
  workspaceCloudDevices,
  callCloudDevice,
  personalAgentBotForSession,
  personalAgentComputerEnabled,
  personalAgentTypes,
  readPersonalAgentProfile,
});
