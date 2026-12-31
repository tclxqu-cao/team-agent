import type { useWorkspaceSearch } from "../../lib/workspaces/use-workspace-search";
import { type SessionTreeNode } from "../../lib/sessions/session-tree";
import { type Session } from "../../lib/workspaces/workspace-session-state";

export default function WorkspaceSearchDialog({ search, renderSearchSession }: {
  search: ReturnType<typeof useWorkspaceSearch>;
  renderSearchSession(node: SessionTreeNode<Session>): React.ReactNode;
}) {
  const {
    searchOpen, setSearchOpen, sessionQuery, setSessionQuery, searchLoading, searchError,
    sessionQueryTrim, searchResults, bodySearchIndexing, bodySearchLoading, searchTree,
    searchListLimit, setSearchListLimit,
  } = search;
  if (!searchOpen) return null;
  return (
    <div
      onClick={() => setSearchOpen(false)}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1300,
        background: "rgba(17,24,39,0.34)",
        backdropFilter: "blur(2px)",
        WebkitBackdropFilter: "blur(2px)",
        display: "flex",
        alignItems: "flex-start",
        justifyContent: "center",
        padding: "12vh 16px 16px",
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: "min(560px, 100%)",
          maxHeight: "64vh",
          display: "flex",
          flexDirection: "column",
          borderRadius: 12,
          border: "1px solid var(--border-default)",
          background: "var(--bg-surface)",
          boxShadow: "0 18px 48px rgba(17,24,39,0.28)",
          overflow: "hidden",
        }}
      >
        <div style={{ padding: 10, borderBottom: "1px solid var(--border-subtle)" }}>
          <input
            autoFocus
            value={sessionQuery}
            onChange={(e) => setSessionQuery(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Escape") setSearchOpen(false); }}
            placeholder="搜索所有会话（标题或目录）…"
            aria-label="搜索所有会话"
            style={{
              width: "100%",
              padding: "9px 12px",
              borderRadius: 8,
              border: "1px solid var(--border-default)",
              background: "var(--bg-glass)",
              color: "var(--text-primary)",
              fontSize: 14,
              outline: "none",
              fontFamily: "var(--font-body)",
              boxSizing: "border-box",
            }}
          />
        </div>
        <div style={{ overflowY: "auto", padding: 8 }}>
          {searchLoading && <div role="status">正在加载所有会话</div>}
          {searchError && <div role="alert">{searchError}</div>}
          {sessionQueryTrim && searchResults && searchResults.length > 0 && (
            <div style={{
              padding: "4px 10px 3px",
              fontSize: 9,
              fontWeight: 700,
              letterSpacing: "0.08em",
              textTransform: "uppercase",
              color: "var(--text-muted)",
            }}>{searchResults.length} 个结果</div>
          )}
          {bodySearchIndexing && <div role="status">正在索引历史正文</div>}
          {bodySearchLoading && !searchLoading && searchTree.length === 0 && <div role="status">正在搜索正文</div>}
          {!bodySearchLoading && !searchLoading && !searchError && sessionQueryTrim && searchTree.length === 0 && (
            <div style={{ color: "var(--text-muted)", fontSize: 12, padding: "16px 10px", textAlign: "center", opacity: 0.7 }}>
              无匹配会话
            </div>
          )}
          {!searchLoading && !searchError && !sessionQueryTrim && searchTree.length === 0 && (
            <div style={{ color: "var(--text-muted)", fontSize: 12, padding: "16px 10px", textAlign: "center", opacity: 0.7 }}>
              暂无会话
            </div>
          )}
          {(sessionQueryTrim ? searchTree : searchTree.slice(0, searchListLimit)).map(renderSearchSession)}
          {!sessionQueryTrim && searchTree.length > searchListLimit && (
            <button
              type="button"
              onClick={() => setSearchListLimit((limit) => limit + 10)}
              style={{
                width: "100%",
                padding: "8px 10px",
                border: 0,
                borderTop: "1px solid var(--border-subtle)",
                background: "transparent",
                color: "var(--text-muted)",
                fontSize: 12,
                cursor: "pointer",
                textAlign: "center",
              }}
            >更多…</button>
          )}
        </div>
      </div>
    </div>
  );
}
