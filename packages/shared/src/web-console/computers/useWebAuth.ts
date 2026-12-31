"use client";
import { useCallback, useEffect, useRef, useState } from "react";

export type AuthStatus = "loading" | "needsSetup" | "needsLogin" | "authenticated";
export interface WebUser { id: string; username: string; avatarUrl?: string }
export type WebAuthMode = "local" | "cloud";

export function unauthorizedLocation(isCloud: boolean, pathname: string, search: string): string {
  const next = encodeURIComponent(`${pathname}${search}`);
  return isCloud ? `/login?next=${next}` : "/pair";
}

async function requestCloudGateway(): Promise<boolean> {
  try {
    const response = await fetch("/api/cloud-auth/status", {
      credentials: "same-origin",
      cache: "no-store",
    });
    if (!response.ok) return false;
    const body = await response.json();
    return body?.authMode === "cloud" && typeof body.needsSetup === "boolean";
  } catch {
    return false;
  }
}

function readAccountConsoleOrigin(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (url.origin !== value) return null;
    if (url.protocol === "https:" || url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return url.origin;
  } catch { /* Ignore an invalid account origin. */ }
  return null;
}

/** The outer gateway owns local pairing or cloud account authentication. */
export function useWebAuth(enabled = true) {
  const [status, setStatus] = useState<AuthStatus>("loading");
  const [user, setUser] = useState<WebUser | null>(null);
  const [authMode, setAuthMode] = useState<WebAuthMode>("local");
  const authModeRef = useRef<WebAuthMode>("local");
  authModeRef.current = authMode;
  const [csrfToken, setCsrfToken] = useState("same-origin");
  const [accountConsoleOrigin, setAccountConsoleOrigin] = useState<string | null>(null);
  const [accountId, setAccountId] = useState<string | undefined>();
  const [accountName, setAccountName] = useState<string | undefined>();
  const [accountAvatarUrl, setAccountAvatarUrl] = useState<string | undefined>();
  const [error, setError] = useState<string | null>(null);
  const applyBootstrap = useCallback((body: {
    user: WebUser; authMode?: unknown; accountConsoleOrigin?: unknown; accountId?: unknown;
    accountDisplayName?: string; accountAvatarUrl?: string; csrfToken?: unknown;
  }) => {
    const cloud = body.authMode === "cloud";
    const origin = readAccountConsoleOrigin(body.accountConsoleOrigin);
    setUser(body.user);
    setAuthMode(cloud ? "cloud" : "local");
    setAccountConsoleOrigin(origin);
    setAccountId(typeof body.accountId === "string" ? body.accountId : undefined);
    setAccountName(cloud ? body.user?.username : origin ? body.accountDisplayName || "已登录" : undefined);
    setAccountAvatarUrl(cloud ? body.user?.avatarUrl : origin ? body.accountAvatarUrl : undefined);
    if (typeof body.csrfToken === "string" && body.csrfToken) setCsrfToken(body.csrfToken);
    setStatus("authenticated");
  }, []);
  const handleUnauthorized = useCallback(async () => {
    const cloud = authModeRef.current === "cloud" || await requestCloudGateway();
    if (cloud) window.location.assign(unauthorizedLocation(cloud, window.location.pathname, window.location.search));
    else window.location.reload();
  }, []);

  const refresh = useCallback(async () => {
    setStatus("loading");
    setError(null);
    try {
      const response = await fetch("/api/web-console/bootstrap", {
        credentials: "same-origin",
        cache: "no-store",
      });
      if (response.status === 401 || response.status === 423) { await handleUnauthorized(); return; }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      applyBootstrap(await response.json());
    } catch {
      setError("无法连接远程控制台");
      setStatus("needsLogin");
    }
  }, [applyBootstrap, handleUnauthorized]);

  useEffect(() => { if (enabled) void refresh(); }, [refresh, enabled]);

  const getWsNonce = useCallback(async (): Promise<string> => {
    const response = await fetch("/api/web-console/bootstrap", {
      credentials: "same-origin",
      cache: "no-store",
    });
    if (response.status === 401 || response.status === 423) {
      await handleUnauthorized();
      throw new Error("authentication expired");
    }
    if (!response.ok) throw new Error("bootstrap failed");
    const body = await response.json();
    applyBootstrap(body);
    return body.wsNonce;
  }, [applyBootstrap, handleUnauthorized]);

  const pairRequired = useCallback(async () => { window.location.reload(); return false; }, []);
  const logout = useCallback(async () => {
    const response = await fetch(authMode === "cloud" ? "/api/cloud-auth/logout" : "/api/pairing/logout", {
      method: "POST",
      credentials: "same-origin",
      headers: authMode === "cloud" ? { "x-csrf-token": csrfToken } : undefined,
    });
    if (!response.ok && response.status !== 401 && response.status !== 423) throw new Error("退出失败，请重试");
    const target = new URL("/web", window.location.origin);
    const top = window.top ?? window;
    top.location.replace(target.href);
  }, [authMode, csrfToken]);
  return {
    status,
    user,
    authMode,
    accountConsoleOrigin,
    accountId,
    accountName,
    accountAvatarUrl,
    error,
    csrfToken,
    setup: pairRequired,
    login: pairRequired,
    logout,
    refresh,
    getWsNonce,
  };
}
