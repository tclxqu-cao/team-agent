import type { CSSProperties, ReactNode } from "react";

interface Props {
  children: ReactNode;
  tabs?: ReactNode;
  desktopLayout: boolean;
  nativePlatform?: "darwin";
  viewportHeight: string;
  sidebarCollapsed: boolean;
  sidebarDragging: boolean;
}

export default function WorkspaceShell({ children, tabs, desktopLayout, nativePlatform, viewportHeight, sidebarCollapsed, sidebarDragging }: Props) {
  const className = ["app-shell", sidebarCollapsed && "is-sidebar-collapsed", sidebarDragging && "is-sidebar-dragging", tabs && "has-workspace-tabs"].filter(Boolean).join(" ");
  return <div className={className}
    data-desktop-platform={nativePlatform}
    data-desktop-workspace={desktopLayout ? "" : undefined}
    data-desktop-workspace-tabs={desktopLayout && tabs ? "" : undefined}
    style={{
      display: "flex", height: viewportHeight, width: "100vw", background: "var(--bg-deepest)",
      position: "relative", overflow: "hidden", boxSizing: "border-box",
      paddingTop: tabs ? "var(--workspace-tab-bar-height, 52px)" : 0,
    } as CSSProperties}>
    {tabs}
    {children}
  </div>;
}
