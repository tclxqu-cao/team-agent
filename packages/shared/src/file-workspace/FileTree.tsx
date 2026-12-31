"use client";
// FileTree lists one directory at a time. A session opens at its working
// directory, while nested directories load when expanded.

import { MotionCollapse } from "../motion/MotionCollapse";
import { useCallback, useEffect, useId, useRef, useState, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { flushSync } from "react-dom";
import FileTreeHeader from "./FileTreeHeader";
import {
  classifyFileContent,
  type FileContentKind,
  type FileWorkspaceEntry,
  type FileWorkspaceEventMessage,
  type FileWorkspaceGateway,
} from "@agent/core/browser";
import {
  ArrowUp,
  ChevronRight,
  Database,
  File,
  FileArchive,
  FileAudio,
  FileCode2,
  FileImage,
  FileJson2,
  FileSpreadsheet,
  FileText,
  FileVideo2,
  Folder,
  FolderOpen,
  LoaderCircle,
  LocateFixed,
  NotebookText,
  Palette,
  Presentation,
  Search,
  X,
  type LucideIcon,
} from "lucide-react";
import {
  ancestorDirectories,
  fileTreeRevealRoot,
  normalizeFileTreePath,
  parentDirectory,
  type FileTreeRevealRequest,
} from "./fileTreeReveal";

interface Props extends Pick<ComponentProps<typeof FileTreeHeader>, "onClose" | "tabs"> {
  gateway: FileWorkspaceGateway;
  onOpenFile: (path: string) => void;
  selectedPath: string | null;
  ready: boolean;
  visible?: boolean;
  fontSize?: number;
  fontControls?: ReactNode;
  /** The active session or terminal working directory. */
  cwd?: string | null;
  cwdSource?: "session" | "terminal";
  followCwd?: boolean;
  initialRoot?: string | null;
  initialFollow?: boolean;
  onTreeStateChange?: (root: string, following: boolean) => void;
  revealRequest?: FileTreeRevealRequest | null;
}

const fileIconDetails: Record<FileContentKind, { icon: LucideIcon; color: string; label: string }> = {
  code: { icon: FileCode2, color: "#7aa2f7", label: "代码文件" },
  style: { icon: Palette, color: "#bb9af7", label: "样式文件" },
  image: { icon: FileImage, color: "#9ece6a", label: "图片文件" },
  video: { icon: FileVideo2, color: "#f7768e", label: "视频文件" },
  audio: { icon: FileAudio, color: "#c099ff", label: "音频文件" },
  markdown: { icon: NotebookText, color: "#73daca", label: "Markdown 文件" },
  text: { icon: FileText, color: "#a9b1d6", label: "文本文件" },
  json: { icon: FileJson2, color: "#e0af68", label: "JSON 文件" },
  archive: { icon: FileArchive, color: "#ff9e64", label: "压缩文件" },
  spreadsheet: { icon: FileSpreadsheet, color: "#9ece6a", label: "表格文件" },
  presentation: { icon: Presentation, color: "#f7768e", label: "演示文件" },
  database: { icon: Database, color: "#2ac3de", label: "数据库文件" },
  file: { icon: File, color: "#c8c8d0", label: "文件" },
};

function fileIcon(name: string) {
  return fileIconDetails[classifyFileContent(name)];
}

function fmtSize(n: number): string {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}K`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)}M`;
  return `${(n / 1024 / 1024 / 1024).toFixed(1)}G`;
}

interface DirState {
  path: string;
  depth: number;
  expanded: boolean;
  children: FileWorkspaceEntry[] | null; // null = not yet fetched
  loading: boolean;
  error?: string;
}

export default function FileTree({ gateway, onOpenFile, onClose, tabs, selectedPath, ready, visible = true, fontSize, fontControls, cwd, cwdSource = "terminal", followCwd, initialRoot, initialFollow = true, onTreeStateChange, revealRequest }: Props) {
  const rpc = gateway.request;
  const onEvent = gateway.subscribe;
  const [root, setRoot] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [filterOpen, setFilterOpen] = useState(false);
  const filterId = useId();
  const filterInputRef = useRef<HTMLInputElement>(null);
  const filterButtonRef = useRef<HTMLButtonElement>(null);
  const [manualRoot, setManualRoot] = useState(!initialFollow);
  /** dirPath → children state map for all EXPANDED dirs */
  const dirsRef = useRef<Map<string, DirState>>(new Map());
  const lastRootRef = useRef<string | null>(null);
  const treeScrollRef = useRef<HTMLDivElement>(null);
  const latestRevealRequestRef = useRef(0);
  const startedRevealRequestRef = useRef(0);
  const [, bump] = useState(0);
  const rerender = () => bump((x) => x + 1);

  useEffect(() => {
    if (visible) return;
    setFilterOpen(false);
    setFilter("");
  }, [visible]);

  const fetchDir = useCallback(
    async (dirPath: string, depth: number): Promise<DirState> => {
      const st: DirState = { path: dirPath, depth, expanded: true, children: null, loading: true };
      dirsRef.current.set(dirPath, st);
      rerender();
      try {
        const res = await rpc<{ entries: FileWorkspaceEntry[] }>("fs:list", { path: dirPath });
        st.children = res.entries;
        // Watch exactly this loaded level. Claude/Codex/TUI edits then push an
        // fs:event and refresh the visible listing without recursive prefetch.
        if (dirsRef.current.get(dirPath) === st) void rpc("fs:watch", { path: dirPath }).catch(() => {});
      } catch (err: any) {
        st.children = [];
        st.error = err?.message ?? "read failed";
      }
      st.loading = false;
      rerender();
      return st;
    },
    [rpc],
  );

  const followingCwd = Boolean(followCwd) && !manualRoot;
  const sessionTree = cwdSource === "session";

  const applyRoot = useCallback((nextPath: string, expand = true) => {
    const normalized = normalizeFileTreePath(nextPath);
    lastRootRef.current = normalized;
    dirsRef.current.clear();
    setRoot(normalized);
    if (expand) void fetchDir(normalized, 0);
  }, [fetchDir]);

  // (re-)root the tree when cwd becomes known or changes
  useEffect(() => {
    if (!ready || !visible || !cwd || !followingCwd) return;
    if (lastRootRef.current === normalizeFileTreePath(cwd)) return;
    latestRevealRequestRef.current = 0;
    applyRoot(cwd, !revealRequest || startedRevealRequestRef.current === revealRequest.requestId);
    onTreeStateChange?.(cwd, true);
  }, [ready, visible, cwd, followingCwd, applyRoot, revealRequest]);

  useEffect(() => {
    if (!ready || !visible || !initialRoot || initialFollow || lastRootRef.current) return;
    setManualRoot(true);
    applyRoot(initialRoot, !revealRequest || startedRevealRequestRef.current === revealRequest.requestId);
  }, [ready, visible, initialRoot, initialFollow, applyRoot, revealRequest]);

  // fallback root: home (~) — sent by hello()
  useEffect(() => {
    if (!ready || !visible || sessionTree || !followingCwd || cwd || lastRootRef.current) return;
    let cancelled = false;
    rpc<{ home: string }>("hello").then(({ home }) => {
      if (!cancelled && home && !lastRootRef.current) applyRoot(home);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [ready, visible, cwd, followingCwd, rpc, applyRoot, sessionTree]);

  const browseDirectory = (target: string) => {
    latestRevealRequestRef.current = 0;
    setManualRoot(true);
    setFilter("");
    applyRoot(target, true);
    onTreeStateChange?.(target, false);
  };

  const join = (dir: string, name: string) => (dir.endsWith("/") ? dir + name : `${dir}/${name}`);

  const resumeFollowing = () => {
    latestRevealRequestRef.current = 0;
    setManualRoot(false);
    if (!cwd) return;
    setFilter("");
    applyRoot(cwd);
    onTreeStateChange?.(cwd, true);
  };

  const toggleDir = useCallback(
    async (p: string) => {
      let st = dirsRef.current.get(p);
      if (!st) {
        // root (or never-visited dir): register it first
        st = { path: p, depth: 0, expanded: false, children: null, loading: false };
        dirsRef.current.set(p, st);
      }
      if (st.expanded) {
        st.expanded = false;
      } else {
        st.expanded = true;
        if (!st.children && !st.loading) await fetchDir(p, st.depth);
      }
      rerender();
    },
    [fetchDir],
  );

  const openDirAtDepth = useCallback(
    async (p: string, depth: number) => {
      let st = dirsRef.current.get(p);
      if (!st) {
        st = await fetchDir(p, depth);
      } else if (!st.children && !st.loading) {
        await fetchDir(p, depth);
      }
      st.expanded = true;
      rerender();
    },
    [fetchDir],
  );

  const revealFile = useCallback(async (request: FileTreeRevealRequest) => {
    const { path, requestId, rootAtParent, sessionRoot } = request;
    const targetPath = normalizeFileTreePath(path);
    const currentRoot = lastRootRef.current;
    const revealRoot = fileTreeRevealRoot(request, currentRoot);
    if (sessionRoot || rootAtParent || currentRoot !== revealRoot) {
      setManualRoot(!sessionRoot);
      if (currentRoot !== revealRoot) applyRoot(revealRoot, false);
      onTreeStateChange?.(revealRoot, Boolean(sessionRoot));
    }
    setFilter("");

    const ancestors = ancestorDirectories(revealRoot, targetPath);
    if (!ancestors.length) {
      await openDirAtDepth(revealRoot, 0);
      return;
    }
    for (let depth = 0; depth < ancestors.length; depth += 1) {
      if (latestRevealRequestRef.current !== requestId) return;
      await openDirAtDepth(ancestors[depth], depth);
    }

    const scrollToTarget = () => {
      if (latestRevealRequestRef.current !== requestId) return;
      const row = Array.from(treeScrollRef.current?.querySelectorAll<HTMLElement>("[data-tree-path]") ?? [])
        .find((element) => element.dataset.treePath === targetPath);
      row?.scrollIntoView({ block: "center", inline: "nearest" });
    };
    requestAnimationFrame(() => requestAnimationFrame(scrollToTarget));
  }, [applyRoot, onTreeStateChange, openDirAtDepth]);

  useEffect(() => {
    if (!ready || !visible || !revealRequest) return;
    if (startedRevealRequestRef.current === revealRequest.requestId) return;
    startedRevealRequestRef.current = revealRequest.requestId;
    latestRevealRequestRef.current = revealRequest.requestId;
    void revealFile(revealRequest);
  }, [ready, visible, revealFile, revealRequest?.requestId]);

  // realtime refresh of loaded+expanded dirs when fs events arrive nearby
  useEffect(() => {
    return onEvent("fs:event", (msg: FileWorkspaceEventMessage) => {
      for (const ev of msg.events ?? []) {
        const changed = normalizeFileTreePath(ev.path);
        const parent = parentDirectory(changed);
        const st = dirsRef.current.get(parent);
        if (st?.expanded && st.children && !st.loading) {
          fetchDir(parent, st.depth).catch(() => {});
        }
      }
    });
  }, [onEvent, fetchDir]);

  const selectedFile = selectedPath && normalizeFileTreePath(selectedPath);

  const normalizedFilter = filter.trim().toLowerCase();
  const matchesLoadedTree = (parentPath: string, entry: FileWorkspaceEntry): boolean => {
    if (!normalizedFilter || entry.name.toLowerCase().includes(normalizedFilter)) return true;
    if (!entry.dir) return false;
    const childPath = join(parentPath, entry.name);
    const loaded = dirsRef.current.get(childPath)?.children;
    return loaded?.some((child) => matchesLoadedTree(childPath, child)) ?? false;
  };

  const renderEntries = (parentPath: string, entries: FileWorkspaceEntry[], depth: number): ReactElement[] =>
    entries.filter((child) => matchesLoadedTree(parentPath, child)).map((child) => {
      const full = join(parentPath, child.name);
      if (child.dir) {
        const st = dirsRef.current.get(full);
        const expanded = st?.expanded ?? false;
        return (
          <div key={full}>
            <div className="tree-row" role="button" tabIndex={0} aria-expanded={expanded}
              onKeyDown={event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); void toggleDir(full); } }}
              onClick={() => toggleDir(full)} style={{ paddingLeft: 6 + depth * 12 }}>
              <span className="tree-disclosure" aria-hidden="true">
                {st?.loading ? <LoaderCircle className="tree-spin" size={13} /> : <ChevronRight size={13} />}
              </span>
              <span className="tree-entry-icon tree-folder-icon" aria-hidden="true">
                {expanded ? <FolderOpen size={16} /> : <Folder size={16} />}
              </span>
              <span className="tree-entry-name">{child.name}</span>
            </div>
            <MotionCollapse open={expanded && Boolean(st?.children || st?.error)}>
              {st?.error ? (
                <div className="tree-error" role="alert" style={{ paddingLeft: 22 + depth * 12 }}>
                  {st!.error}
                </div>
              ) : st?.children ? (
                renderEntries(full, st!.children!, depth + 1)
              ) : (
                <div className="tree-row" style={{ paddingLeft: 22 + depth * 12, color: "#556" }}>
                  …
                </div>
              )}
            </MotionCollapse>
          </div>
        );
      }
      const details = fileIcon(child.name);
      const EntryIcon = details.icon;
      return (
        <div
          key={full}
          className="tree-row"
          data-tree-path={full}
          data-selected={full === selectedFile ? "1" : undefined}
          onClick={() => onOpenFile(full)}
          title={`${details.label} · ${full} · ${fmtSize(child.size)}`}
          style={{ paddingLeft: 6 + depth * 12 }}
        >
          <span className="tree-disclosure" aria-hidden="true" />
          <span className="tree-entry-icon" style={{ color: details.color }} aria-hidden="true">
            <EntryIcon size={16} strokeWidth={1.8} />
          </span>
          <span className="tree-entry-name">{child.name}</span>
          <span className="tree-size">{fmtSize(child.size)}</span>
        </div>
      );
    });

  const closeFilter = () => {
    setFilter("");
    setFilterOpen(false);
    filterButtonRef.current?.focus();
  };

  const toggleFilter = () => {
    if (filterOpen) {
      closeFilter();
      return;
    }
    // Focus on the tap so a phone can open the keyboard.
    flushSync(() => setFilterOpen(true));
    filterInputRef.current?.focus();
  };

  const parent = root && parentDirectory(root);
  const rootSt = root ? dirsRef.current.get(root) : undefined;
  const followLabel = sessionTree ? "定位当前会话目录" : "定位当前目录";
  const entries = root && rootSt?.children ? renderEntries(root, rootSt.children, 0) : [];
  return <>
    <FileTreeHeader onClose={onClose} tabs={tabs}
      actions={<>
        {fontControls}
        <button type="button" className="file-tree-icon-button" onClick={() => parent && browseDirectory(parent)}
          disabled={!parent || parent === root} title="返回上级目录" aria-label="返回上级目录">
          <ArrowUp size={17} aria-hidden="true" />
        </button>
        <button type="button" ref={filterButtonRef} className="file-tree-icon-button" onClick={toggleFilter}
          disabled={!root} title="筛选文件树" aria-label="筛选文件树"
          aria-expanded={filterOpen} aria-controls={filterOpen ? filterId : undefined}>
          <Search size={17} aria-hidden="true" />
        </button>
        <button type="button" className="file-tree-icon-button" onClick={resumeFollowing}
          disabled={sessionTree && !cwd} title={followLabel} aria-label={followLabel}
          data-active={followingCwd ? "1" : undefined}>
          <LocateFixed size={17} aria-hidden="true" />
        </button>
      </>}
      filter={filterOpen && <div className="file-tree-filter" id={filterId}>
        <Search size={16} aria-hidden="true" />
        <input ref={filterInputRef} value={filter}
          onChange={event => setFilter(event.target.value)}
          onKeyDown={event => {
            if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            closeFilter();
          }}
          placeholder="筛选已加载文件" aria-label="筛选已加载文件" />
        {filter && <button type="button" className="file-tree-icon-button"
          onClick={() => { setFilter(""); filterInputRef.current?.focus(); }} aria-label="清除筛选">
          <X size={13} aria-hidden="true" />
        </button>}
      </div>}
    />
    <div className={fontSize ? "tree-scroll tree-scroll--desktop" : "tree-scroll"}
      style={fontSize ? { fontSize } : undefined} ref={treeScrollRef}>
      {!root ? <p className="file-tree-message">
        {followingCwd ? ready ? sessionTree ? "会话目录暂不可用" : "等待终端目录…" : "连接中…" : "加载目录…"}
      </p> : rootSt?.error ? <div className="tree-error" role="alert">{rootSt.error}</div>
        : !rootSt?.children ? <p className="file-tree-message">加载目录…</p>
        : entries.length ? entries
        : <p className="file-tree-message">{normalizedFilter ? "没有匹配的文件" : "目录为空"}</p>}
    </div>
  </>;
}
