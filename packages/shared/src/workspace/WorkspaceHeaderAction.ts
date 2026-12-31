import type { ReactNode } from "react";

export const workspaceHeaderActionIds = [
  "changes", "files", "replace-task", "receipts", "session-desktop", "top-tools",
  "new-session", "groups", "bots", "calendar", "phone", "cloud-account", "desktop-live",
  "appearance", "welcome-portrait", "settings", "update",
  "refresh", "terminal", "install", "computers", "codex-check", "open-page", "release-codex",
] as const;

export type WorkspaceHeaderActionId = typeof workspaceHeaderActionIds[number];

export interface WorkspaceHeaderAction {
  id: WorkspaceHeaderActionId;
  label: string;
  group: "workspace" | "apps" | "settings";
  control: ReactNode;
  pinned?: boolean;
}
