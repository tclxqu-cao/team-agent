import type { ReactNode } from "react";
import type { NavigationLayout } from "@agent/core/browser";
import type { WebThemeId } from "../console/themes";
import type { SessionDirectory } from "../browser/session-directory-bridge";
import type { WorkspaceTab } from "./WorkspaceTabs";
import type { WorkspaceHeaderAction } from "./WorkspaceHeaderAction";

export interface BrowserWorkspace {
  tabs: WorkspaceTab[];
  activeId: string;
  assistantId: string;
  accountName?: string;
  accountAvatarUrl?: string;
  accountId?: string;
  accountOrigin?: string;
  workspaceDeviceName?: string;
  onLogout?(): Promise<void>;
  onOpenDevices?(): void;
  fullscreen: boolean;
  headerActions: WorkspaceHeaderAction[];
  headerAccessory?: ReactNode;
  computersSettings?: ReactNode;
  panes: ReactNode;
  skin: WebThemeId;
  navigationLayout?: NavigationLayout;
  files?: ReactNode;
  treeOpen: boolean;
  previewOpen: boolean;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onReorder: (source: string, target: string) => void;
  onSessionDirectory: (directory: SessionDirectory | null) => void;
  onOpenFileManager: () => void;
  onOpenArtifact: (path: string, line?: number) => void;
}
