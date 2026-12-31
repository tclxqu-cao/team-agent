import { useSettingsScope } from "../layout/SettingsScope";
import { useEffect, useState } from "react";
import { Plus, Search } from "lucide-react";
import type { MemoryScope } from "@agent/core";
import MemoryEngineSettings from "./MemoryEngineSettings";

interface MemoryEntry {
  name: string; description: string; type: string; content: string; created: string; updated: string;
  /** Present once memories are scoped; older payloads omit them. */
  scope?: MemoryScope; scopeId?: string; tags?: string[];
}

export default function MemoryViewer() {
  const { api } = useSettingsScope();
  const [memories, setMemories] = useState<MemoryEntry[]>([]);
  const [search, setSearch] = useState("");
  const [request, setRequest] = useState({ query: "" });
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [editing, setEditing] = useState<MemoryEntry | null>(null);
  const [showNew, setShowNew] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [type, setType] = useState("user");
  const [content, setContent] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [noticeType, setNoticeType] = useState<"success" | "error">("success");

  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoadError("");
    const { query } = request;
    const load = async (): Promise<MemoryEntry[]> => {
      if (!query) return await api.listMemories() as MemoryEntry[];
      const results = await api.searchMemories(query) as { entry: MemoryEntry }[];
      return results.map(result => result.entry);
    };
    void load().then(list => {
      if (active) setMemories(list);
    }).catch(error => {
      if (active) setLoadError(error instanceof Error ? error.message : "无法读取记忆");
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [api, request]);

  const refresh = () => setRequest(current => ({ ...current }));

  const handleSave = async () => {
    if (!name.trim() || !api) return;
    try {
      await api.setMemory({
        name: name.trim(), description, type, content,
        scope: editing?.scope, scopeId: editing?.scopeId, tags: editing?.tags,
        created: editing?.created ?? new Date().toISOString(),
        updated: new Date().toISOString(),
      });
      setShowNew(false); setEditing(null);
      setName(""); setDescription(""); setContent(""); setType("user");
      setNotice("保存成功");
      setNoticeType("success");
      refresh();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "保存失败");
      setNoticeType("error");
    }
  };

  const handleEdit = (m: MemoryEntry) => {
    setEditing(m); setName(m.name); setDescription(m.description);
    setType(m.type); setContent(m.content); setShowNew(true);
  };

  return (
    <div className="settings-page settings-page--stacked">
      <MemoryEngineSettings />

      <form className="settings-toolbar settings-memory-search" role="search" onSubmit={event => {
        event.preventDefault(); setRequest({ query: search.trim() });
      }}>
        <label className="settings-search">
          <Search size={16} aria-hidden="true" />
          <input type="search" aria-label="搜索记忆" value={search} onChange={event => setSearch(event.target.value)} placeholder="搜索记忆" />
        </label>
        <button type="submit" className="settings-button settings-icon-action" aria-label="搜索" title="搜索">
          <Search size={16} aria-hidden="true" />
        </button>
        <button type="button" className="settings-button settings-button--primary settings-icon-action" aria-label="新建记忆" title="新建记忆"
          onClick={() => { setShowNew(true); setEditing(null); setName(""); setDescription(""); setContent(""); setType("user"); }}>
          <Plus size={18} aria-hidden="true" />
        </button>
      </form>

      {loading && <p className="settings-copy" role="status">正在读取记忆…</p>}
      {loadError && <div className="settings-actions">
        <p className="settings-copy" role="alert">读取记忆失败：{loadError}</p>
        <button type="button" className="settings-button" onClick={refresh}>重试</button>
      </div>}

      {notice && (
        <div style={{
          padding: "10px 12px",
          borderRadius: "var(--radius-sm)",
          border: noticeType === "success"
            ? "1px solid color-mix(in srgb, var(--success) 35%, var(--border-subtle))"
            : "1px solid color-mix(in srgb, var(--danger) 35%, var(--border-subtle))",
          background: noticeType === "success"
            ? "color-mix(in srgb, var(--success) 10%, var(--settings-card))"
            : "color-mix(in srgb, var(--danger) 10%, var(--settings-card))",
          color: noticeType === "success" ? "var(--success)" : "var(--danger)",
          fontSize: "var(--settings-text-size, 13px)",
          marginBottom: "var(--settings-block-margin, 16px)",
        }}>
          {notice}
        </div>
      )}

      {/* New/Edit form */}
      {showNew && (
        <div style={{
          padding: "var(--settings-section-padding, 20px)", marginBottom: "var(--settings-block-margin, 24px)", background: "var(--settings-card, var(--bg-surface))", borderRadius: "var(--radius-md)",
          border: "1px solid var(--border-subtle)", backdropFilter: "blur(12px)",
          WebkitBackdropFilter: "blur(12px)",
        }}>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="名称" style={{ ...inputStyle, marginBottom: 10 }} disabled={!!editing} />
          <input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="描述" style={{ ...inputStyle, marginBottom: 10 }} />
          <select value={type} onChange={(e) => setType(e.target.value)} style={{ ...inputStyle, marginBottom: 10 }}>
            <option value="user">用户</option>
            <option value="feedback">反馈</option>
            <option value="project">项目</option>
            <option value="reference">参考</option>
          </select>
          <textarea value={content} onChange={(e) => setContent(e.target.value)} placeholder="内容" rows={5} style={{ ...inputStyle, marginBottom: 12, resize: "vertical" }} />
          <div style={{ display: "flex", gap: 8 }}>
            <button onClick={handleSave} style={{
              padding: "9px 20px", borderRadius: "var(--radius-sm)", border: "none",
              background: "var(--settings-primary, var(--accent))", color: "var(--text-inverse)", fontSize: "var(--settings-text-size, 13px)", fontWeight: 600,
              cursor: "pointer", fontFamily: "var(--font-body)",
            }}>保存</button>
            <button onClick={() => setShowNew(false)} style={btnSecondaryStyle}>取消</button>
          </div>
        </div>
      )}

      {/* Cards */}
      {!loading && !loadError && memories.map((m) => (
        <div key={`${m.scope ?? "global"}:${m.scopeId ?? ""}:${m.name}`} style={{
          padding: "14px 16px", marginBottom: "var(--settings-block-margin, 8px)", background: "var(--settings-card, var(--bg-surface))",
          borderRadius: "var(--radius-sm)", border: "1px solid var(--border-subtle)",
          transition: "border-color 0.2s",
        }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <span style={{ color: "var(--text-primary)", fontWeight: 600, fontSize: "var(--settings-text-size, 13px)" }}>{m.name}</span>
              <span style={{
                fontSize: "var(--settings-meta-size, 11px)", padding: "2px 8px", borderRadius: 10,
                background: "var(--settings-quiet)", color: "var(--text-muted)",
                textTransform: "uppercase", letterSpacing: "0.06em", fontWeight: 500,
              }}>
                {m.type}
              </span>
              <span style={{
                fontSize: "var(--settings-meta-size, 11px)", padding: "2px 8px", borderRadius: 10,
                background: "var(--settings-selected)", color: "var(--settings-ink)",
                letterSpacing: "0.04em", fontWeight: 500,
              }}>
                {m.tags?.includes("wiki-reference") ? "Wiki" : m.scope ?? "global"}
              </span>
            </div>
            {!m.tags?.includes("wiki-reference") && <div style={{ display: "flex", gap: 6 }}>
              <button onClick={() => handleEdit(m)} style={btnSmStyle}>编辑</button>
              <button onClick={async () => {
                if (!api) return;
                try {
                  await api.deleteMemory(m.name, { scope: m.scope ?? "global", scopeId: m.scopeId ?? "" });
                  setNotice("删除成功");
                  setNoticeType("success");
                  refresh();
                } catch (err) {
                  setNotice(err instanceof Error ? err.message : "删除失败");
                  setNoticeType("error");
                }
              }}
                style={{ ...btnSmStyle, color: "var(--danger)" }}>删除</button>
            </div>}
          </div>
          {m.description && (
            <div style={{ fontSize: "var(--settings-detail-size, 12px)", color: "var(--text-secondary)", marginTop: 4 }}>{m.description}</div>
          )}
          <div style={{ fontSize: "var(--settings-detail-size, 12px)", color: "var(--text-muted)", marginTop: 4, lineHeight: 1.5 }}>
            {m.content.slice(0, 180)}{m.content.length > 180 ? "…" : ""}
          </div>
        </div>
      ))}

      {!loading && !loadError && memories.length === 0 && !showNew && (
        <div style={{ color: "var(--text-muted)", fontSize: "var(--settings-text-size, 13px)", padding: "60px 0", textAlign: "center" }}>
          {request.query ? "没有匹配的记忆。" : "暂无记忆，点击「新建」创建一条。"}
        </div>
      )}
    </div>
  );
}

const inputStyle: React.CSSProperties = {
  width: "100%", padding: "11px 14px", borderRadius: "var(--radius-sm)",
  border: "1px solid var(--border-default)", background: "var(--settings-control, var(--bg-surface))",
  color: "var(--text-primary)", fontSize: "var(--settings-text-size, 13px)", outline: "none",
  fontFamily: "var(--font-body)", boxSizing: "border-box",
};

const btnSecondaryStyle: React.CSSProperties = {
  padding: "10px 16px", borderRadius: "var(--radius-sm)",
  border: "1px solid var(--border-default)", background: "var(--settings-card, var(--bg-surface))",
  color: "var(--text-secondary)", fontSize: "var(--settings-text-size, 13px)", fontWeight: 500,
  cursor: "pointer", fontFamily: "var(--font-body)",
};

const btnSmStyle: React.CSSProperties = {
  padding: "4px 10px", borderRadius: 6, fontSize: "var(--settings-meta-size, 11px)",
  border: "none", background: "var(--settings-control)",
  color: "var(--text-secondary)", cursor: "pointer",
  fontFamily: "var(--font-body)", fontWeight: 500,
};
