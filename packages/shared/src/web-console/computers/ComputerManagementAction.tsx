import { createContext } from "react";
import { Monitor } from "lucide-react";
import type { WorkspaceHeaderAction } from "../../workspace/WorkspaceHeaderAction";

export const DesktopServiceOrigin = createContext<string | null>(null);

export function computerManagementAction(open: () => void): WorkspaceHeaderAction {
  return {
    id: "computers", label: "电脑管理", group: "apps",
    control: <button type="button" className="ui-icon-button file-drawer-toggle" aria-label="电脑管理"
      title="电脑管理" aria-haspopup="dialog" onClick={open}><Monitor size={17} aria-hidden="true" /></button>,
  };
}
