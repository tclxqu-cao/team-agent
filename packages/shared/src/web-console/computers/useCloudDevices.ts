"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { parseCloudDevices, type CloudDevice } from "./cloud-device-directory";

async function requestCloudDevices(csrfToken: string, method = "GET", deviceId?: string): Promise<CloudDevice[]> {
  const response = await fetch(deviceId ? `/api/cloud-devices/${encodeURIComponent(deviceId)}` : "/api/cloud-devices", {
    method,
    credentials: "same-origin",
    cache: "no-store",
    headers: method === "DELETE" ? { "x-csrf-token": csrfToken } : undefined,
    signal: AbortSignal.timeout(15_000),
  }).catch(() => {
    throw new Error("无法连接云端设备目录，请检查网络后重试。");
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(body?.error?.message ?? `云端设备请求失败（HTTP ${response.status}）`);
  }
  return method === "DELETE" ? [] : parseCloudDevices(body);
}

/** Account-owned devices are discovered by the server. They are distinct from local pairing origins. */
export function useCloudDevices(enabled: boolean, csrfToken: string) {
  const [devices, setDevices] = useState<CloudDevice[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [directoryFailed, setDirectoryFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const mounted = useRef(true);
  const generation = useRef(0);
  const busy = useRef(false);
  const revoking = useRef(false);

  const reload = useCallback(async () => {
    if (!enabled || busy.current || revoking.current) return;
    const attempt = ++generation.current;
    busy.current = true;
    setRefreshing(true);
    try {
      const next = await requestCloudDevices(csrfToken);
      if (!mounted.current || attempt !== generation.current) return;
      setDevices(next);
      setError("");
      setDirectoryFailed(false);
    } catch (cause) {
      if (mounted.current && attempt === generation.current) {
        setError(cause instanceof Error ? cause.message : "无法读取云端设备。");
        setDirectoryFailed(true);
      }
    } finally {
      if (attempt === generation.current) busy.current = false;
      if (mounted.current && attempt === generation.current) {
        setLoaded(true);
        setRefreshing(false);
      }
    }
  }, [csrfToken, enabled]);

  useEffect(() => {
    mounted.current = true;
    if (!enabled) {
      setDevices([]);
      setLoaded(false);
      setRefreshing(false);
      setError("");
      setDirectoryFailed(false);
      return () => { mounted.current = false; generation.current++; };
    }
    void reload();
    const refresh = () => { if (!document.hidden) void reload(); };
    window.addEventListener("focus", refresh);
    window.addEventListener("pageshow", refresh);
    const timer = window.setInterval(refresh, 15_000);
    return () => {
      mounted.current = false;
      generation.current++;
      busy.current = false;
      window.removeEventListener("focus", refresh);
      window.removeEventListener("pageshow", refresh);
      window.clearInterval(timer);
    };
  }, [enabled, reload]);

  const revoke = useCallback(async (deviceId: string) => {
    if (!enabled || revoking.current) return;
    revoking.current = true;
    generation.current++;
    busy.current = false;
    setRefreshing(false);
    setRevokingId(deviceId);
    setError("");
    try {
      await requestCloudDevices(csrfToken, "DELETE", deviceId);
      if (mounted.current) setDevices(current => current.filter(device => device.id !== deviceId));
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "撤销设备失败，请重试。";
      if (mounted.current) setError(message);
      throw new Error(message);
    } finally {
      revoking.current = false;
      if (mounted.current) setRevokingId(null);
    }
  }, [csrfToken, enabled]);

  return { devices, loaded, directoryFailed, refreshing, revokingId, error, reload, revoke };
}
