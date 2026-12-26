import type { ReactNode } from "react";
import type { NavigationLayout } from "@agent/core/browser";
import type { WebThemeId } from "../console/themes";
import type { SessionDashboardIntent } from "../contracts/session-dashboard-navigation";
import type { SessionDirectory } from "../browser/session-directory-bridge";
import type { WorkspaceTab } from "./WorkspaceTabs";
import type { WorkspaceHeaderAction } from "./WorkspaceHeaderAction";

export interface BrowserWorkspace {
  tabs: WorkspaceTab[];
  activeId: string;
  assistantId: string;
  dashboardActive: boolean;
  fullscreen: boolean;
  headerActions: WorkspaceHeaderAction[];
  headerAccessory?: ReactNode;
  panes: ReactNode;
  skin: WebThemeId;
  navigationLayout?: NavigationLayout;
  files?: ReactNode;
  treeOpen: boolean;
  previewOpen: boolean;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onReorder: (source: string, target: string) => void;
  onNavigate: (intent: SessionDashboardIntent) => void;
  onSessionDirectory: (directory: SessionDirectory | null) => void;
  onOpenArtifact: (path: string, line?: number) => void;
  onToggleFiles: () => void;
}
