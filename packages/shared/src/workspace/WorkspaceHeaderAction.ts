import type { ReactNode } from "react";

export const workspaceHeaderActionIds = [
  "changes", "files", "replace-task", "receipts", "session-desktop", "top-tools",
  "running", "split", "groups", "bots", "calendar", "model-quotas", "phone", "cloud-account", "desktop-live",
  "appearance", "welcome-portrait", "settings", "update", "background",
  "refresh", "terminal", "install", "computers", "default-home", "shortcuts", "codex-check", "open-page", "release-codex",
] as const;

export type WorkspaceHeaderActionId = typeof workspaceHeaderActionIds[number];

export interface WorkspaceHeaderAction {
  id: WorkspaceHeaderActionId;
  label: string;
  group: "workspace" | "apps" | "settings";
  control: ReactNode;
  pinned?: boolean;
}
