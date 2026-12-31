import { SharedRooms, SQLiteSharedRoomRepository } from "@agent/collaboration";
import { randomBytes } from "node:crypto";
import { SQLiteAuthStore, getDatabase } from "@agent/core";
import { createCloudAuthService } from "../accounts/infrastructure/sqlite-accounts";
import { createCloudAuthGateway } from "../accounts/interfaces/auth-gateway.mjs";
import { CLOUD_ADMIN_DETAIL_LIMIT, createCloudAdminService } from "../admin/application/service";
import { createCloudAdminSqliteStore } from "../admin/infrastructure/sqlite-store.mjs";
import { cloudModeEnabled } from "../devices/application/device-runtime";
import { createCloudNodeDirectory } from "../devices/infrastructure/sqlite-node-directory.mjs";
import { cloudWorkspaceIdentity, createCloudWorkspaces } from "../sessions/infrastructure/docker-workspaces.mjs";

export function createCloudGateway({ serverBaseDir, consoleStore, authenticateDesktop, handleLocal, standalone = false }) {
  const cloudMode = standalone || cloudModeEnabled();
  const workspaceAccount = process.env.AGENTROAM_CLOUD_WORKSPACE_ACCOUNT;
  const workspaceKey = process.env.AGENTROAM_CLOUD_WORKSPACE_KEY;
  const workspaceSocket = process.env.AGENTROAM_CLOUD_DEVICE_SOCKET;
  if ((workspaceAccount || workspaceKey || workspaceSocket) && !(cloudMode && workspaceAccount && workspaceKey && workspaceSocket)) {
    throw new Error("Incomplete cloud workspace configuration");
  }
  if (standalone && workspaceAccount) throw new Error("Run the account service outside the account workspace");
  const workspaceIdentity = workspaceAccount ? cloudWorkspaceIdentity(workspaceAccount, workspaceKey) : null;
  if (workspaceIdentity) {
    const store = new SQLiteAuthStore(serverBaseDir);
    if (!store.findUserById(workspaceAccount)) {
      const createdAt = new Date().toISOString();
      store.createUser({
        id: workspaceAccount, usernameNormalized: "workspace-owner", usernameDisplay: "Workspace owner",
        isAdmin: false, passwordHash: randomBytes(32), passwordSalt: randomBytes(16),
        passwordVersion: 1, createdAt, passwordChangedAt: createdAt,
      });
    }
  }
  const workspaceImage = process.env.AGENTROAM_CLOUD_WORKSPACE_IMAGE?.trim();
  const workspaceAccounts = new Set((process.env.AGENTROAM_CLOUD_WORKSPACE_ACCOUNT_IDS || "").split(",").map(value => value.trim()).filter(Boolean));
  const workspaceEnabled = userId => Boolean(workspaceImage) && (workspaceAccounts.size === 0 || workspaceAccounts.has(userId));
  if (workspaceImage && (!cloudMode || workspaceIdentity)) throw new Error("Workspaces require an account gateway");
  const cloudInternalToken = cloudMode ? randomBytes(32).toString("base64url") : "";
  if (cloudInternalToken) process.env.AGENT_CLOUD_INTERNAL_TOKEN = cloudInternalToken;
  const cloudAuthService = cloudMode && !workspaceIdentity ? createCloudAuthService(serverBaseDir) : null;
  const cloudNodeDirectory = cloudAuthService ? createCloudNodeDirectory(serverBaseDir) : null;
  const sharing = cloudAuthService ? new SharedRooms(new SQLiteSharedRoomRepository(getDatabase(serverBaseDir).db)) : null;
  const cloudWorkspaces = workspaceImage ? createCloudWorkspaces({
    dataDir: serverBaseDir, image: workspaceImage, sharing, auth: cloudAuthService, directory: cloudNodeDirectory,
    limit: Number(process.env.AGENTROAM_CLOUD_MAX_WORKSPACES || 12),
  }) : null;
  const adminStore = cloudMode ? createCloudAdminSqliteStore(getDatabase(serverBaseDir).db) : null;
  const ownsLegacyWorkspace = userId => adminStore.primaryWorkspaceOwner() === userId;
  const canAccessWorkspace = userId => workspaceEnabled(userId) || (!cloudWorkspaces && !standalone && ownsLegacyWorkspace(userId));
  const cloudAdmin = cloudAuthService ? createCloudAdminService({
    store: adminStore,
    async readBotSessions(userId, openWorkspace) {
      if (cloudWorkspaces) return workspaceEnabled(userId)
        ? cloudWorkspaces.adminSessions(userId, openWorkspace).catch(() => ({ rows: [], available: false })) : { rows: [], available: false };
      if (!ownsLegacyWorkspace(userId)) return { rows: [], available: false };
      return { rows: adminStore.listBotSessions(CLOUD_ADMIN_DETAIL_LIMIT), available: true };
    },
  }) : null;
  const cloudAuthGateway = cloudAuthService ? createCloudAuthGateway({
    service: cloudAuthService, sharing,
    consoleStore,
    internalToken: cloudInternalToken,
    authenticateDesktop,
    nodeDirectory: cloudNodeDirectory,
    canAccessWorkspace,
    adminData: cloudAdmin,
    standalone,
    hasWorkspaces: Boolean(cloudWorkspaces),
    readWorkspaceSettings: cloudWorkspaces?.readSettings,
    forwardWorkspaceAccount: (req, res) => cloudWorkspaces ? cloudWorkspaces.proxy(req, res) : handleLocal(req, res),
  }) : null;

  return {
    cloudMode, workspaceAccount, workspaceIdentity, cloudInternalToken, cloudWorkspaces, cloudAuthGateway, workspaceEnabled,
    workspaceAdminSessions: () => adminStore.listBotSessions(CLOUD_ADMIN_DETAIL_LIMIT),
  };
}
