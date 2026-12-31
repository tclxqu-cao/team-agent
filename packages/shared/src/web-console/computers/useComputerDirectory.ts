"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { validateComputerConnections, type SavedComputerConnection } from "@agent/core/browser";
import { readComputers, rememberComputer, saveComputers } from "@agent/shared/browser/computer-directory";
import { consoleOrigin } from "../../console/console-environment";

export type DirectoryRequest = (path: string, method: string, body?: string) => Promise<{ status: number; body: string }>;

const directoryPath = "/api/web-console/computers";

async function requestDirectory(csrfToken: string, desktopRequest: DirectoryRequest | undefined, method = "GET", body?: unknown): Promise<SavedComputerConnection[]> {
  if (desktopRequest) {
    const { status, body: json } = await desktopRequest(directoryPath, method, JSON.stringify(body));
    const result = JSON.parse(json);
    if (status < 200 || status >= 300) throw new Error(result?.error?.message ?? "无法读取或保存电脑列表。");
    return validateComputerConnections(result?.computers);
  }
  const response = await fetch(directoryPath, {
    method, credentials: "same-origin", cache: "no-store",
    headers: body ? { "content-type": "application/json", "x-csrf-token": csrfToken } : undefined,
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15_000),
  }).catch(() => { throw new Error("无法连接当前电脑，请检查连接后重试。"); });
  const result = await response.json().catch(() => null);
  if (!response.ok) throw new Error(result?.error?.message ?? "电脑列表保存失败，请重试。");
  return validateComputerConnections(result?.computers);
}

/** SQLite owns the directory; browser storage only imports old connections and carries legacy pages. */
export function useComputerDirectory(csrfToken: string, desktopOrigin?: string, desktopRequest?: DirectoryRequest, enabled = true) {
  const [computers, setComputers] = useState<SavedComputerConnection[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const mounted = useRef(true);
  const busy = useRef(false);
  const generation = useRef(0);
  const imported = useRef(false);
  const apply = useCallback((connections: SavedComputerConnection[]) => {
    if (!mounted.current) return;
    setComputers(previous => previous.length === connections.length
      && previous.every((connection, index) => connection.origin === connections[index].origin && connection.name === connections[index].name)
      ? previous : connections);
    setLoaded(true);
    if (desktopOrigin) return;
    try {
      const legacy = readComputers();
      saveComputers(connections.map(connection => ({
        ...legacy.find(entry => entry.origin === connection.origin), ...connection,
      })));
    } catch { /* A browser cache failure does not invalidate persisted database connections. */ }
  }, [desktopOrigin]);

  const reload = useCallback(async () => {
    if (!enabled || busy.current) return;
    const attempt = ++generation.current;
    try {
      const legacy = !imported.current
        ? rememberComputer(desktopOrigin ?? consoleOrigin(), undefined, desktopOrigin ? [] : undefined).map(({ origin, name }) => ({ origin, name }))
        : undefined;
      const connections = await requestDirectory(csrfToken, desktopRequest, legacy ? "POST" : "GET", legacy ? { computers: legacy } : undefined);
      if (!mounted.current || attempt !== generation.current) return;
      imported.current = true;
      apply(connections);
      setError("");
    } catch (cause) {
      if (mounted.current && attempt === generation.current) setError(cause instanceof Error ? cause.message : "无法读取电脑列表。");
    }
  }, [apply, csrfToken, desktopOrigin, desktopRequest, enabled]);

  useEffect(() => {
    mounted.current = true;
    if (!enabled) {
      setComputers([]);
      setLoaded(false);
      setSaving(false);
      setError("");
      return () => {
        mounted.current = false;
        generation.current++;
      };
    }
    void reload();
    const refresh = () => { if (!document.hidden) void reload(); };
    window.addEventListener("focus", refresh);
    window.addEventListener("pageshow", refresh);
    const timer = window.setInterval(refresh, 15_000);
    return () => {
      mounted.current = false; generation.current++;
      window.removeEventListener("focus", refresh); window.removeEventListener("pageshow", refresh);
      window.clearInterval(timer);
    };
  }, [enabled, reload]);

  const mutate = useCallback(async (method: string, body: unknown) => {
    if (!enabled || !loaded || busy.current) throw new Error("电脑列表尚未就绪，请稍后重试。");
    busy.current = true; generation.current++;
    setSaving(true); setError("");
    try { apply(await requestDirectory(csrfToken, desktopRequest, method, body)); }
    catch (cause) {
      const message = cause instanceof Error ? cause.message : "电脑列表保存失败，请重试。";
      if (mounted.current) setError(message);
      throw new Error(message);
    } finally {
      busy.current = false;
      if (mounted.current) setSaving(false);
    }
  }, [apply, csrfToken, desktopRequest, enabled, loaded]);

  const rename = useCallback((origin: string, name: string) => mutate("PATCH", validateComputerConnections([{ origin, name }])[0]), [mutate]);
  const remove = useCallback(async (origin: string) => {
    if (new URL(origin).origin === (desktopOrigin ?? consoleOrigin())) throw new Error("不能删除当前连接的电脑。");
    await mutate("DELETE", { origin });
  }, [mutate, desktopOrigin]);
  const add = useCallback((origin: string, name: string) => mutate("POST", { computers: validateComputerConnections([{ origin, name }]), restore: true }), [mutate]);
  return { computers, loaded, saving, error, reload, rename, remove, add };
}
