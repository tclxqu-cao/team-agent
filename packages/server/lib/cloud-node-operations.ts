import { createCloudNodeOperations, createSqliteCloudDispatchReceipts } from "@agent/cloud";
import { getDatabase } from "@agent/core";
import { collaborationSessionIds } from "./collaboration/visibility";
import { getNativeRuntimeService, isNativeSessionId } from "./native-runtime/native-runtime-service";
import { isPathInPersonalAgentProject, personalAgentProjects, resolvePersonalAgentProject, settledPersonalAgentJob, workspaceProjectPrefix } from "./personal-agent/personal-agent";
import { getServerBaseDir } from "./host/server-data-dir";
import { removedWorkspaceStore } from "./file-workspace/removed-workspace-store";

export const { loadCloudNodeCatalog, executeCloudNodeCommand } = createCloudNodeOperations({
  collaborationSessionIds,
  getNativeRuntimeService,
  isNativeSessionId,
  isPathInPersonalAgentProject,
  personalAgentProjects,
  resolvePersonalAgentProject,
  settledPersonalAgentJob,
  workspaceProjectPrefix,
  visibleWorkspaces: workspaces => removedWorkspaceStore().visible(workspaces),
  getDispatchReceipts: () => createSqliteCloudDispatchReceipts(getDatabase(getServerBaseDir()).db),
});
