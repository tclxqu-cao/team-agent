import { SettingsListSearch, SyncButton, useSettingsFilter } from "./NativeSettings";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { FileInput, Layers, Plus, Plug, Trash2 } from "lucide-react";
import type { MCPServer } from "../../../contracts/agent-api";
import SettingsSplitPane from "./SettingsSplitPane";

type Transport = "stdio" | "sse" | "streamableHttp";
type ToolInfo = { name: string; description: string };

const EMPTY_FORM = { id: "", name: "", command: "", args: "", url: "", headersRaw: "" };

export default function MCPServerList() {
  const matches = useSettingsFilter();
  const serverFormId = useId();
  const [servers, setServers] = useState<MCPServer[]>([]);
  const [panel, setPanel] = useState<"server" | "import" | null>(null);
  const [editingServer, setEditingServer] = useState<MCPServer>();
  const lastSelectedId = useRef<string | undefined>(undefined);
  const [formError, setFormError] = useState("");
  const [savedMessage, setSavedMessage] = useState("");
  const [transport, setTransport] = useState<Transport>("stdio");
  const [form, setForm] = useState(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [touched, setTouched] = useState({ id: false, command: false, url: false });
  // tools per server id
  const [toolsMap, setToolsMap] = useState<Record<string, ToolInfo[]>>({});
  const [probeErrors, setProbeErrors] = useState<Record<string, string>>({});
  const [probingIds, setProbingIds] = useState<Set<string>>(new Set());
  // auth dialog
  const [authDialog, setAuthDialog] = useState<{ server: MCPServer } | null>(null);
  const [authToken, setAuthToken] = useState("");
  const [authSaving, setAuthSaving] = useState(false);

  const probeTools = async (server: MCPServer) => {
    if (!window.agentApi?.mcpProbe) return;
    setProbingIds((prev) => new Set([...prev, server.id]));
    setProbeErrors((prev) => { const n = { ...prev }; delete n[server.id]; return n; });
    // 15s timeout so UI never gets stuck
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("连接超时（15s）")), 15000)
    );
    try {
      const tools = await Promise.race([window.agentApi.mcpProbe(server), timeout]);
      setToolsMap((prev) => ({ ...prev, [server.id]: tools }));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.warn(`[MCP] probe failed for ${server.id}:`, msg);
      setToolsMap((prev) => { const n = { ...prev }; delete n[server.id]; return n; });
      setProbeErrors((prev) => ({ ...prev, [server.id]: msg }));
      // auto-open auth dialog: SSE servers often need a token; also trigger on explicit auth errors
      if (server.transport === "sse" || /401|403|unauthorized|forbidden|需要认证|访问被拒绝/i.test(msg)) {
        setAuthToken("");
        setAuthDialog({ server });
      }
    } finally {
      setProbingIds((prev) => { const n = new Set(prev); n.delete(server.id); return n; });
    }
  };

  useEffect(() => {
    if (!window.agentApi) return;
    window.agentApi.mcpList().then((list) => {
      setServers(list);
      // probe tools for all enabled servers on load
      list.filter((s) => s.enabled !== false).forEach((s) => probeTools(s));
    }).catch(console.error);
  }, []);

  const [importRaw, setImportRaw] = useState("");
  const [importError, setImportError] = useState("");
  const [importing, setImporting] = useState(false);

  // Parse standard MCP JSON config (Claude Desktop / Cursor format)
  const importFromJson = async () => {
    setImportError("");
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(importRaw.trim());
      // Support both raw map and wrapped { mcpServers: {...} }
      const map = (parsed.mcpServers ?? parsed) as Record<string, unknown>;
      const entries = Object.entries(map);
      if (entries.length === 0) { setImportError("未找到任何服务器"); return; }
      setImporting(true);
      const added: MCPServer[] = [];
      for (const [id, cfg] of entries) {
        const c = cfg as Record<string, unknown>;
        const name = (c.name as string) || id;
        const disabled = c.disabled as boolean | undefined;
        const enabled = disabled !== true;
        let server: MCPServer;
        if (c.url || c.type === "streamableHttp" || c.type === "sse") {
          const transport: "sse" | "streamableHttp" =
            c.type === "sse" ? "sse" : "streamableHttp";
          server = {
            id, name, transport,
            url: c.url as string,
            headers: (c.headers as Record<string, string>) ?? {},
            env: (c.env as Record<string, string>) ?? {},
            enabled,
          };
        } else {
          server = {
            id, name, transport: "stdio",
            command: c.command as string,
            args: (c.args as string[]) ?? [],
            env: (c.env as Record<string, string>) ?? {},
            enabled,
          };
        }
        await window.agentApi.mcpSave(server);
        added.push(server);
      }
      const updated = await window.agentApi.mcpList();
      setServers(updated);
      setImportRaw("");
      openServer(updated.find(server => server.id === added[0]?.id) ?? updated[0]);
      setSavedMessage(`已导入 ${added.length} 个服务器`);
      added.filter((s) => s.enabled !== false).forEach((s) => probeTools(s));
    } catch (e) {
      setImportError(e instanceof Error ? e.message : "JSON 解析失败");
    } finally {
      setImporting(false);
    }
  };

  const isLocalValid = () => form.id.trim() !== "" && form.command.trim() !== "";
  const isRemoteValid = () => form.id.trim() !== "" && form.url.trim() !== "";

  // Parse "key: value" lines into a headers object
  const parseHeaders = (raw: string): Record<string, string> => {
    const result: Record<string, string> = {};
    for (const line of raw.split("\n")) {
      const idx = line.indexOf(":");
      if (idx < 1) continue;
      const k = line.slice(0, idx).trim();
      const v = line.slice(idx + 1).trim();
      if (k) result[k] = v;
    }
    return result;
  };

  const openServer = useCallback((server?: MCPServer) => {
    if (server) lastSelectedId.current = server.id;
    setEditingServer(server);
    setTransport(server?.transport ?? "stdio");
    setForm(server ? {
      id: server.id, name: server.name, command: server.command ?? "", args: (server.args ?? []).join(" "),
      url: server.url ?? "", headersRaw: Object.entries(server.headers ?? {}).map(([key, value]) => `${key}: ${value}`).join("\n"),
    } : EMPTY_FORM);
    setFormError("");
    setSavedMessage("");
    setTouched({ id: false, command: false, url: false });
    setPanel("server");
  }, []);

  useEffect(() => {
    if (panel === null && servers[0]) openServer(servers[0]);
  }, [panel, servers, openServer]);

  const resetEditor = () => {
    const server = servers.find(item => item.id === lastSelectedId.current) ?? servers[0];
    if (server) openServer(server);
    else setPanel(null);
  };

  const saveServer = async () => {
    if (saving) return;
    setTouched({ id: true, command: true, url: true });
    if (transport === "stdio" ? !isLocalValid() : !isRemoteValid()) return;
    setSaving(true);
    setFormError("");
    setSavedMessage("");
    try {
      const id = form.id.trim();
      const base = { id, name: form.name.trim() || id, enabled: editingServer?.enabled ?? true, env: editingServer?.env };
      const originalArgs = editingServer?.args ?? [];
      const args = form.args === originalArgs.join(" ") ? originalArgs : form.args.trim().split(/\s+/).filter(Boolean);
      const server: MCPServer = transport === "stdio"
        ? { ...base, transport, command: form.command.trim(), args }
        : { ...base, transport, url: form.url.trim(), headers: parseHeaders(form.headersRaw) };
      await window.agentApi.mcpSave(server);
      setServers(current => current.some(item => item.id === server.id)
        ? current.map(item => item.id === server.id ? server : item) : [...current, server]);
      openServer(server);
      setSavedMessage("服务器配置已保存");
      if (server.enabled) void probeTools(server);
    } catch (e) {
      setFormError(e instanceof Error ? e.message : "保存服务器失败");
    } finally {
      setSaving(false);
    }
  };

  const removeServer = async (id: string) => {
    setSaving(true);
    setFormError("");
    setSavedMessage("");
    try {
      await window.agentApi.mcpDelete(id);
      setServers(current => current.filter(server => server.id !== id));
      setEditingServer(undefined);
      setPanel(null);
    } catch (error) {
      setFormError(error instanceof Error ? error.message : "移除服务器失败");
    } finally {
      setSaving(false);
    }
  };

  const toggleEnabled = async (id: string, enabled: boolean) => {
    setSaving(true);
    setFormError("");
    setSavedMessage("");
    try {
      await window.agentApi.mcpSetEnabled(id, enabled);
      setServers(current => current.map(server => server.id === id ? { ...server, enabled } : server));
      setEditingServer(current => current?.id === id ? { ...current, enabled } : current);
    } catch (error) {
      setFormError(error instanceof Error ? error.message : "更新服务器状态失败");
    } finally {
      setSaving(false);
    }
  };

  const confirmAuth = async () => {
    if (!authDialog || !authToken.trim()) return;
    setAuthSaving(true);
    try {
      // For streamableHttp, token goes into headers; for sse/stdio, into env
      const updated: MCPServer = authDialog.server.transport === "streamableHttp"
        ? { ...authDialog.server, headers: { ...(authDialog.server.headers ?? {}), Authorization: `Bearer ${authToken.trim()}` } }
        : { ...authDialog.server, env: { ...(authDialog.server.env ?? {}), Authorization: `Bearer ${authToken.trim()}` } };
      await window.agentApi.mcpSave(updated);
      const list = await window.agentApi.mcpList();
      setServers(list);
      setAuthDialog(null);
      setAuthToken("");
      // re-probe with new token
      const saved = list.find((s) => s.id === updated.id) ?? updated;
      if (panel === "server" && editingServer?.id === saved.id) {
        setEditingServer(saved);
        setForm(current => ({
          ...current,
          headersRaw: Object.entries(saved.headers ?? {}).map(([key, value]) => `${key}: ${value}`).join("\n"),
        }));
      }
      probeTools(saved);
    } finally {
      setAuthSaving(false);
    }
  };

  const transportLabel = (t: MCPServer["transport"]) =>
    t === "stdio" ? "本地" : t === "streamableHttp" ? "HTTP" : "SSE";

  const renderTools = (s: MCPServer) => probingIds.has(s.id) ? (
      <p className="settings-split__empty" role="status">探测工具中…</p>
    ) : probeErrors[s.id] ? (
      <div className="settings-actions settings-mcp-probe">
        <span className="settings-notice">{probeErrors[s.id]}</span>
        {(s.transport === "sse" || /401|403|unauthorized|forbidden|需要认证|访问被拒绝/i.test(probeErrors[s.id])) ? (
          <button onClick={() => { setAuthToken(""); setAuthDialog({ server: s }); }} type="button" className="settings-button">
            输入 Token
          </button>
        ) : null}
        <button onClick={() => probeTools(s)} type="button" className="settings-button">
          重试
        </button>
      </div>
    ) : toolsMap[s.id] && toolsMap[s.id].length > 0 ? (
      <details className="settings-mcp-tools">
        <summary>{toolsMap[s.id].length} 个工具</summary>
        <div>
        {toolsMap[s.id].map((t) => (
          <span key={t.name} title={t.description}>
            {t.name}
          </span>
        ))}
        </div>
      </details>
    ) : toolsMap[s.id] !== undefined ? (
      <p className="settings-split__empty">无可用工具</p>
    ) : null;

  const visibleServers = servers.filter(server => matches(server.name, server.id));
  const selected = panel === "server" ? editingServer : undefined;
  const busy = saving || importing;

  return (
    <div className="settings-page">
      <SettingsSplitPane label="MCP 服务器"
        title={panel === "import" ? "导入 JSON" : selected ? selected.name || selected.id : panel === "server" ? "添加服务器" : "MCP 配置"}
        icon={panel === "import" ? <FileInput size={20} aria-hidden="true" /> : <Plug size={20} aria-hidden="true" />}
        toolbar={<>
          <SettingsListSearch label="搜索服务器" />
          <button type="button" className="settings-button settings-button--primary settings-icon-action"
            aria-label="添加 MCP 服务器" title="添加 MCP 服务器" disabled={busy} onClick={() => openServer()}>
            <Plus size={18} aria-hidden="true" />
          </button>
          <button type="button" className="settings-button settings-icon-action"
            aria-label="导入 JSON" title="导入 JSON" disabled={busy}
            onClick={() => { setImportError(""); setPanel("import"); }}>
            <FileInput size={17} aria-hidden="true" />
          </button>
        </>}
        list={visibleServers.length ? visibleServers.map(server => (
          <button key={server.id} type="button" className="settings-split__item" disabled={busy}
            aria-pressed={selected?.id === server.id} onClick={() => { if (selected?.id !== server.id) openServer(server); }}>
            <Layers size={17} aria-hidden="true" />
            <span className="settings-split__item-label"><strong>{server.name || server.id}</strong></span>
            <span className="settings-split__badge">{transportLabel(server.transport)}</span>
          </button>
        )) : <p className="settings-split__empty">{servers.length ? "没有匹配的服务器" : "尚未配置服务器"}</p>}
        actions={selected && <div className="settings-actions">
          <label className="settings-row settings-mcp-toggle" title={selected.enabled !== false ? "停用" : "启用"}>
            <input type="checkbox" role="switch" className="settings-switch" aria-label={`启用 ${selected.name || selected.id}`}
              checked={selected.enabled !== false} disabled={busy} onChange={e => void toggleEnabled(selected.id, e.target.checked)} />
          </label>
          <SyncButton compact id={selected.id} name={selected.name} />
          <button type="button" className="settings-button settings-row-action settings-button--danger" disabled={busy}
            aria-label={`移除 ${selected.name || selected.id}`} title="移除" onClick={() => void removeServer(selected.id)}>
            <Trash2 size={16} aria-hidden="true" />
          </button>
        </div>}>
        {panel === "server" && <>
          <form id={serverFormId} className="settings-fields" onSubmit={e => { e.preventDefault(); void saveServer(); }}>
            <div className="settings-detail-segment" role="group" aria-label="连接类型">
              {(["stdio", "sse", "streamableHttp"] as const).map((type, i) => (
                <button key={type} type="button" aria-pressed={transport === type} disabled={saving}
                  onClick={() => { setTransport(type); setTouched({ id: false, command: false, url: false }); }}>
                  {["本地 stdio", "远程 SSE", "HTTP"][i]}
                </button>
              ))}
            </div>
            <label className="settings-field">
              <span>服务器 ID</span>
              <input value={form.id} onChange={e => setForm(f => ({ ...f, id: e.target.value }))}
                onBlur={() => setTouched(t => ({ ...t, id: true }))} disabled={saving || Boolean(editingServer)}
                placeholder="my-server" aria-required="true" aria-invalid={touched.id && !form.id.trim()} />
            </label>
            <label className="settings-field">
              <span>显示名称</span>
              <input value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} disabled={saving} />
            </label>
            {transport === "stdio" ? <>
              <label className="settings-field">
                <span>命令</span>
                <input value={form.command} onChange={e => setForm(f => ({ ...f, command: e.target.value }))}
                  onBlur={() => setTouched(t => ({ ...t, command: true }))} placeholder="例如 npx"
                  disabled={saving} aria-required="true" aria-invalid={touched.command && !form.command.trim()} />
              </label>
              <label className="settings-field">
                <span>参数</span>
                <input value={form.args} onChange={e => setForm(f => ({ ...f, args: e.target.value }))} disabled={saving} />
              </label>
            </> : <>
              <label className="settings-field">
                <span>服务器地址</span>
                <input value={form.url} onChange={e => setForm(f => ({ ...f, url: e.target.value }))}
                  onBlur={() => setTouched(t => ({ ...t, url: true }))} placeholder="https://mcp.example.com/mcp"
                  disabled={saving} aria-required="true" aria-invalid={touched.url && !form.url.trim()} />
              </label>
              <details className="settings-disclosure">
                <summary>请求头</summary>
                <label className="settings-field">
                  <textarea aria-label="请求头" value={form.headersRaw} onChange={e => setForm(f => ({ ...f, headersRaw: e.target.value }))}
                    placeholder="每行一个请求头：名称: 值" rows={3} disabled={saving} />
                </label>
              </details>
            </>}
            {formError && <p className="settings-notice" role="alert">{formError}</p>}
          </form>
          <div className="settings-actions settings-detail-actions">
            <button type="button" className="settings-button" disabled={saving} onClick={resetEditor}>取消</button>
            <button type="submit" form={serverFormId} className="settings-button settings-button--primary"
              disabled={saving || !(transport === "stdio" ? isLocalValid() : isRemoteValid())}>
              {saving ? "保存中…" : editingServer ? "保存" : "添加服务器"}
            </button>
          </div>
          {savedMessage && <p className="settings-notice" role="status">{savedMessage}</p>}
          {selected && renderTools(selected)}
        </>}
        {panel === "import" && <div className="settings-fields">
          <label className="settings-field">
            <span>MCP 配置</span>
            <textarea className="settings-detail-code" value={importRaw} disabled={importing}
              onChange={e => { setImportRaw(e.target.value); setImportError(""); }}
              placeholder={'{\n  "mcpServers": {}\n}'} rows={9} />
          </label>
          {importError && <p className="settings-notice" role="alert">{importError}</p>}
          <div className="settings-actions settings-detail-actions">
            <button type="button" className="settings-button" disabled={importing} onClick={resetEditor}>取消</button>
            <button type="button" className="settings-button settings-button--primary" disabled={!importRaw.trim() || importing}
              onClick={() => void importFromJson()}>{importing ? "导入中…" : "导入"}</button>
          </div>
        </div>}

        {!panel && <p className="settings-split__empty">点击左侧 + 添加服务器，或导入 JSON 配置</p>}
      </SettingsSplitPane>

      {/* Auth dialog */}
      {authDialog && (
        <div style={{ position: "fixed", inset: 0, zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", background: "rgb(0 0 0 / 22%)", backdropFilter: "blur(4px)" }}
          onClick={(e) => { if (e.target === e.currentTarget) setAuthDialog(null); }}>
          <div style={{ width: 420, background: "var(--settings-card-tone, var(--bg-surface))", borderRadius: "var(--radius-md)", border: "1px solid var(--border-default)", padding: 28, boxShadow: "var(--shadow-md)" }}>
            <h3 style={{ margin: "0 0 6px", fontSize: 16, fontWeight: 600, color: "var(--text-primary)" }}>需要认证</h3>
            <p style={{ margin: "0 0 20px", fontSize: 13, color: "var(--text-muted)" }}>
              服务器 <strong style={{ color: "var(--text-primary)" }}>{authDialog.server.name || authDialog.server.id}</strong> 返回了 401/403，请输入访问令牌（Bearer Token）。
            </p>
            <input
              autoFocus
              type="password"
              value={authToken}
              onChange={(e) => setAuthToken(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") confirmAuth(); if (e.key === "Escape") setAuthDialog(null); }}
              placeholder="sk-… 或 Bearer token"
              style={{ ...inputStyle, width: "100%", boxSizing: "border-box", marginBottom: 16 }}
            />
            <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
              <button onClick={() => setAuthDialog(null)} style={{ padding: "8px 18px", borderRadius: "var(--radius-sm)", border: "1px solid var(--border-default)", background: "transparent", color: "var(--text-muted)", fontSize: 13, cursor: "pointer", fontFamily: "var(--font-body)" }}>
                取消
              </button>
              <button onClick={confirmAuth} disabled={!authToken.trim() || authSaving} style={{ padding: "8px 18px", borderRadius: "var(--radius-sm)", border: "none", background: "var(--settings-primary, var(--accent))", color: "var(--text-inverse)", fontSize: 13, fontWeight: 600, cursor: authToken.trim() && !authSaving ? "pointer" : "not-allowed", fontFamily: "var(--font-body)", opacity: authToken.trim() && !authSaving ? 1 : 0.5 }}>
                {authSaving ? "保存中…" : "保存并重试"}
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
}

const inputStyle: React.CSSProperties = {
  padding: "10px 14px",
  borderRadius: "var(--radius-sm)",
  border: "1px solid var(--border-default)",
  background: "var(--settings-control, var(--bg-surface))",
  color: "var(--text-primary)",
  fontSize: 13,
  outline: "none",
  fontFamily: "var(--font-body)",
};
