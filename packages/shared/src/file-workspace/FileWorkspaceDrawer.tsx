import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import type { FileWorkspaceGateway } from "@agent/core/browser";
import FilePreview, { type FilePreviewSelection } from "./FilePreview";
import FileTree from "./FileTree";
import FileTreeHeader, { type FileTreeTab } from "./FileTreeHeader";
import type { FileTreeRevealRequest } from "./fileTreeReveal";
import FileWorkspaceResizeHandle from "./FileWorkspaceResizeHandle";

export type FileWorkspaceDrawerTab = FileTreeTab;

const TREE_FONT_SIZE_KEY = "agentroam.desktop-file-tree.font-size";
const DEFAULT_TREE_FONT_SIZE = 11;
const MIN_TREE_FONT_SIZE = 10;
const MAX_TREE_FONT_SIZE = 20;

function readTreeFontSize() {
  try {
    const size = Number(window.localStorage.getItem(TREE_FONT_SIZE_KEY));
    if (Number.isInteger(size) && size >= MIN_TREE_FONT_SIZE && size <= MAX_TREE_FONT_SIZE) return size;
  } catch { /* Local preferences may be unavailable. */ }
  return DEFAULT_TREE_FONT_SIZE;
}

interface Props {
  treeOpen: boolean;
  gateway: FileWorkspaceGateway;
  cwd: string | null;
  selection: FilePreviewSelection | null;
  revealRequest: FileTreeRevealRequest | null;
  onSelectPath: (path: string | null) => void;
  onClose: () => void;
  onToggleTree: () => void;
  tabs?: {
    active: FileWorkspaceDrawerTab;
    onChange: (tab: FileWorkspaceDrawerTab) => void;
    history: ReactNode;
  };
  treeOptions?: Pick<ComponentProps<typeof FileTree>, "ready" | "cwdSource" | "initialRoot" | "initialFollow" | "onTreeStateChange">;
}

export default function FileWorkspaceDrawer({
  treeOpen,
  gateway,
  cwd,
  selection,
  revealRequest,
  onSelectPath,
  onClose,
  onToggleTree,
  tabs,
  treeOptions,
}: Props) {
  const selectedPath = selection?.path ?? null;
  const hasPreview = Boolean(selectedPath);
  const showFiles = tabs?.active !== "history";
  const showTree = showFiles && Boolean(cwd || revealRequest || treeOptions);
  const [fontSize, setFontSize] = useState(() => tabs ? DEFAULT_TREE_FONT_SIZE : readTreeFontSize());
  const updateFontSize = (size: number) => {
    setFontSize(size);
    try { window.localStorage.setItem(TREE_FONT_SIZE_KEY, String(size)); } catch { /* Keep the selected size for this view. */ }
  };
  const workspaceRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const workspace = workspaceRef.current;
    const chat = workspace?.parentElement?.querySelector(":scope > :is(.workspace-conversation-area, .app-chat-surface, .personal-agent-workspace-chat)");
    if (!workspace || !chat) return;

    let titleBar: HTMLElement | null = null;
    const matchHeight = () => {
      const height = titleBar?.getBoundingClientRect().height;
      if (height) workspace.style.setProperty("--file-preview-toolbar-height", `${height}px`);
      else workspace.style.removeProperty("--file-preview-toolbar-height");
    };
    const resize = new ResizeObserver(matchHeight);
    const observeTitleBar = () => {
      const next = chat.querySelector<HTMLElement>(".chat-top-bar--desktop, .personal-agent-workspace-empty-header");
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
      <FileWorkspaceResizeHandle key={hasPreview ? "preview" : "drawer"} preview={hasPreview} />
      {treeOpen && <aside className="desktop-file-drawer">
        {showTree ? (
          <FileTree
            gateway={gateway}
            tabs={tabs}
            onClose={onClose}
            fontSize={tabs ? undefined : fontSize}
            fontControls={!tabs && <div className="tree-font-controls" role="group" aria-label="文件树字号">
              <button type="button" className="file-tree-icon-button" onClick={() => updateFontSize(fontSize - 1)}
                disabled={fontSize <= MIN_TREE_FONT_SIZE} title="减小字体" aria-label="减小文件树字体">A−</button>
              <button type="button" className="file-tree-icon-button" onClick={() => updateFontSize(fontSize + 1)}
                disabled={fontSize >= MAX_TREE_FONT_SIZE} title="增大字体" aria-label="增大文件树字体">A+</button>
            </div>}
            ready
            followCwd
            cwd={cwd}
            onOpenFile={onSelectPath}
            selectedPath={selectedPath}
            revealRequest={revealRequest}
            {...treeOptions}
          />
        ) : <>
          <FileTreeHeader tabs={tabs} onClose={onClose} />
          {showFiles ? <div className="desktop-file-workspace-empty">请先选择一个项目目录</div> : tabs?.history}
        </>}
      </aside>}
      {selection && (
        <div className="desktop-file-preview">
          <FilePreview
            desktopToolbar
            selection={selection}
            gateway={gateway}
            onClose={() => onSelectPath(null)}
            treeOpen={treeOpen && showFiles}
            onToggleTree={onToggleTree}
          />
        </div>
      )}
    </section>
  );
}
