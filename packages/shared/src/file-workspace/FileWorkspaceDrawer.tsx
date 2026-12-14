import { X } from "lucide-react";
import { useEffect, useRef, type ComponentProps, type ReactNode } from "react";
import type { FileWorkspaceGateway } from "../../../core/src/application/file-workspace/FileWorkspaceGateway";
import FilePreview, { type FilePreviewSelection } from "./FilePreview";
import FileTree from "./FileTree";
import type { FileTreeRevealRequest } from "./fileTreeReveal";
import FileWorkspaceResizeHandle from "./FileWorkspaceResizeHandle";

export type FileWorkspaceDrawerTab = "files" | "history";

interface Props {
  treeOpen: boolean;
  tab: FileWorkspaceDrawerTab;
  gateway: FileWorkspaceGateway;
  cwd: string | null;
  selection: FilePreviewSelection | null;
  revealRequest: FileTreeRevealRequest | null;
  onTabChange: (tab: FileWorkspaceDrawerTab) => void;
  onSelectPath: (path: string | null) => void;
  onClose: () => void;
  onToggleTree: () => void;
  history?: ReactNode;
  treeOptions?: Pick<ComponentProps<typeof FileTree>, "ready" | "cwdSource" | "initialRoot" | "initialFollow" | "onTreeStateChange">;
}

export default function FileWorkspaceDrawer({
  treeOpen,
  tab,
  gateway,
  cwd,
  selection,
  revealRequest,
  onTabChange,
  onSelectPath,
  onClose,
  onToggleTree,
  history,
  treeOptions,
}: Props) {
  const selectedPath = selection?.path ?? null;
  const hasPreview = Boolean(selectedPath);
  const workspaceRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const workspace = workspaceRef.current;
    const chat = workspace?.parentElement?.querySelector(":scope > :is(.app-chat-surface, .personal-agent-workspace-chat)");
    if (!workspace || !chat) return;

    let titleBar: HTMLElement | null = null;
    const matchHeight = () => {
      const height = titleBar?.getBoundingClientRect().height;
      if (height) workspace.style.setProperty("--file-preview-toolbar-height", `${height}px`);
      else workspace.style.removeProperty("--file-preview-toolbar-height");
    };
    const resize = new ResizeObserver(matchHeight);
    const observeTitleBar = () => {
      const next = chat.querySelector<HTMLElement>(".task-workspace-toolbar--desktop, .chat-top-bar--desktop, .personal-agent-workspace-empty-header");
      if (next === titleBar) return;
      resize.disconnect();
      titleBar = next;
      if (titleBar) resize.observe(titleBar);
      matchHeight();
    };
    const mutation = new MutationObserver(observeTitleBar);
    mutation.observe(chat, { childList: true, subtree: true });
    observeTitleBar();

    return () => {
      mutation.disconnect();
      resize.disconnect();
      workspace.style.removeProperty("--file-preview-toolbar-height");
    };
  }, [hasPreview, treeOpen]);

  if (!treeOpen && !selectedPath) return null;
  return (
    <section
      ref={workspaceRef}
      className={`desktop-file-workspace${treeOpen ? " has-drawer" : ""}${selectedPath ? " has-preview" : ""}`}
      aria-label="我的文件"
    >
      {selectedPath && <FileWorkspaceResizeHandle />}
      {treeOpen && <aside className="desktop-file-drawer">
        <header className="desktop-file-drawer-header">
          <div className="desktop-file-drawer-tabs" role="tablist" aria-label="文件工作区视图">
            <button
              type="button"
              role="tab"
              aria-selected={tab === "files"}
              className={tab === "files" ? "is-active" : ""}
              onClick={() => onTabChange("files")}
            >文件</button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "history"}
              className={tab === "history" ? "is-active" : ""}
              onClick={() => onTabChange("history")}
            >历史</button>
          </div>
          <button type="button" className="desktop-file-workspace-close ui-icon-button ui-icon-button--small" onClick={onClose} aria-label="关闭我的文件" title="关闭">
            <X size={15} aria-hidden="true" />
          </button>
        </header>
        {tab === "files" ? (
          cwd || revealRequest || treeOptions ? (
            <FileTree
              gateway={gateway}
              ready
              followCwd
              cwd={cwd}
              onOpenFile={(path) => onSelectPath(path)}
              selectedPath={selectedPath}
              revealRequest={revealRequest}
              {...treeOptions}
            />
          ) : (
            <div className="desktop-file-workspace-empty">请先选择一个项目目录</div>
          )
        ) : history ?? (
          <div className="desktop-file-workspace-empty">
            <strong>终端历史在 Web 控制台中可用</strong>
            <span>Electron 当前没有终端上下文，因此不会提供填入或执行操作。</span>
          </div>
        )}
        <footer className="desktop-file-drawer-footer"><span />实时同步</footer>
      </aside>}
      {selection && (
        <div className="desktop-file-preview">
          <FilePreview
            desktopToolbar
            selection={selection}
            gateway={gateway}
            onClose={() => onSelectPath(null)}
            treeOpen={treeOpen && tab === "files"}
            onToggleTree={onToggleTree}
          />
        </div>
      )}
    </section>
  );
}
