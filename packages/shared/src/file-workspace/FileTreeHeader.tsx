import { X } from "lucide-react";
import { useRef, type ReactNode } from "react";
import { useTabMotion } from "../motion/layout";
import "./FileTreeHeader.css";

export type FileTreeTab = "files" | "history";

interface FileTreeHeaderProps {
  onClose: () => void;
  tabs?: { active: FileTreeTab; onChange: (tab: FileTreeTab) => void };
  actions?: ReactNode;
  filter?: ReactNode;
}

export default function FileTreeHeader({ onClose, tabs, actions, filter }: FileTreeHeaderProps) {
  const tabList = useRef<HTMLDivElement>(null);
  useTabMotion(tabList, tabs?.active ?? "files");
  return <header className="file-tree-header">
    <div className="file-tree-header-row">
      {tabs ? <div ref={tabList} className="file-tree-header-tabs" role="tablist" aria-label="文件工作区视图">
        <button type="button" role="tab" aria-selected={tabs.active === "files"} onClick={() => tabs.onChange("files")}>文件</button>
        <button type="button" role="tab" aria-selected={tabs.active === "history"} onClick={() => tabs.onChange("history")}>历史</button>
      </div> : <span className="file-tree-header-title">文件</span>}
      <div className="file-tree-header-actions">
        {actions}
        <button type="button" className="file-tree-icon-button" onClick={onClose} aria-label="关闭我的文件" title="关闭">
          <X size={17} aria-hidden="true" />
        </button>
      </div>
    </div>
    {filter}
  </header>;
}
