import { homedir } from "node:os";
import { delimiter } from "node:path";
import { HostPathPolicy, type IProjectStore, type ISessionStore, type Session } from "@agent/core";
import { newSessionMetadata } from "ca-agent/host";
import { sharedSettings } from "../../settings/shared-settings";
import { getServerBaseDir } from "../../host/server-data-dir";
import { projectPickerDirectory } from "../../file-workspace/project-picker-directory.mjs";

export class ProjectWorkingDirectoryError extends Error {
  constructor(
    message: string,
    readonly code: "PROJECT_NOT_FOUND" | "PROJECT_PATH_REQUIRED" | "PROJECT_PATH_INVALID",
    readonly status: 400 | 404,
  ) {
    super(message);
    this.name = "ProjectWorkingDirectoryError";
  }
}

export class HostedCaWorkspaces {
  constructor(
    private readonly projectStore: IProjectStore,
    private readonly sessionStore: ISessionStore,
    private readonly workingDirectory: string,
  ) {}

  async resolveProjectWorkingDirectory(projectId?: string, requirePath = false, defaultDirectory = sharedSettings().read().workingDirectory || this.workingDirectory): Promise<string> {
    if (!projectId) return defaultDirectory;
    const project = await this.projectStore.get(projectId);
    if (!project) {
      throw new ProjectWorkingDirectoryError("项目不存在", "PROJECT_NOT_FOUND", 404);
    }
    if (!project.description?.trim()) {
      if (!requirePath) return defaultDirectory;
      throw new ProjectWorkingDirectoryError("该项目没有宿主机目录", "PROJECT_PATH_REQUIRED", 400);
    }
    try {
      return this.validateSessionWorkingDirectory(project.description);
    } catch (error) {
      throw new ProjectWorkingDirectoryError(
        error instanceof Error ? error.message : "项目目录不可用",
        "PROJECT_PATH_INVALID",
        400,
      );
    }
  }

  private validateSessionWorkingDirectory(directory: string): string {
    const configuredRoots = (process.env.AGENT_WEB_ROOTS?.trim() || homedir()).split(delimiter);
    const policy = new HostPathPolicy([...configuredRoots, projectPickerDirectory(getServerBaseDir())]);
    return policy.assertDirectory(directory);
  }

  async resolveSessionWorkingDirectory(session: Pick<Session, "projectId" | "metadata">, defaultDirectory?: string): Promise<string> {
    const directory = session.metadata.engineSwitchWorkingDirectory;
    return typeof directory === "string"
      ? this.validateSessionWorkingDirectory(directory)
      : this.resolveProjectWorkingDirectory(session.projectId, false, defaultDirectory);
  }

  async createSession(title: string, projectId = "", switchDirectory?: string): Promise<Session> {
    const now = new Date().toISOString();
    const cwd = switchDirectory ? this.validateSessionWorkingDirectory(switchDirectory) : undefined;

    if (projectId) {
      const project = await this.projectStore.get(projectId);
      if (!project) {
        await this.projectStore.create({
          id: projectId,
          name: projectId,
          description: "",
          created: now,
          updated: now,
        });
      }
    }

    return this.sessionStore.create({
      id: crypto.randomUUID(),
      projectId,
      title,
      status: "idle",
      messages: [],
      events: [],
      created: now,
      updated: now,
      metadata: { ...newSessionMetadata(title), ...(cwd ? { engineSwitchWorkingDirectory: cwd } : {}) },
    });
  }
}
