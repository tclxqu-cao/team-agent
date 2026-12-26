export interface CloudDevice {
  id: string;
  nodeId: string;
  name: string;
  platform: string;
  capabilities: string[];
  createdAt: string;
  lastSeenAt: string;
  online: boolean;
  revokedAt: string | null;
}

const CAPABILITY_LABELS: Record<string, string> = {
  "agent-sessions": "Agent 会话",
  "computer-use": "电脑操作",
  "desktop-unlock": "桌面解锁",
};

export function parseCloudDevices(value: unknown): CloudDevice[] {
  if (!value || typeof value !== "object" || !Array.isArray((value as { devices?: unknown }).devices)) return [];
  return (value as { devices: unknown[] }).devices.flatMap(item => {
    if (!item || typeof item !== "object") return [];
    const device = item as Partial<CloudDevice>;
    if (typeof device.id !== "string" || !device.id
      || typeof device.nodeId !== "string" || !device.nodeId
      || typeof device.name !== "string" || !device.name
      || typeof device.platform !== "string"
      || !Array.isArray(device.capabilities)
      || !device.capabilities.every(capability => typeof capability === "string")
      || typeof device.createdAt !== "string"
      || typeof device.lastSeenAt !== "string"
      || typeof device.online !== "boolean") return [];
    const revokedAt = typeof device.revokedAt === "string" ? device.revokedAt : null;
    if (revokedAt) return [];
    return [{
      id: device.id,
      nodeId: device.nodeId,
      name: device.name,
      platform: device.platform,
      capabilities: device.capabilities,
      createdAt: device.createdAt,
      lastSeenAt: device.lastSeenAt,
      online: device.online,
      revokedAt,
    }];
  }).sort((left, right) => Number(right.online) - Number(left.online) || left.name.localeCompare(right.name));
}

export function cloudDevicePlatform(platform: string): string {
  const normalized = platform.trim().toLowerCase();
  if (normalized.startsWith("darwin") || normalized === "macos" || normalized === "mac") return "macOS";
  if (normalized.startsWith("win32") || normalized === "windows") return "Windows";
  if (normalized.startsWith("linux")) return "Linux";
  return platform.trim() || "未知系统";
}

export function cloudDeviceCapabilities(capabilities: string[]): string {
  return capabilities.map(capability => CAPABILITY_LABELS[capability] ?? capability).join(" · ");
}

export function cloudDeviceLastSeen(lastSeenAt: string, online: boolean, now = Date.now()): string {
  if (online) return "在线";
  const timestamp = Date.parse(lastSeenAt);
  if (!Number.isFinite(timestamp)) return "最近在线时间未知";
  const elapsed = Math.max(0, now - timestamp);
  if (elapsed < 60_000) return "最近在线：刚刚";
  if (elapsed < 60 * 60_000) return `最近在线：${Math.floor(elapsed / 60_000)} 分钟前`;
  if (elapsed < 24 * 60 * 60_000) return `最近在线：${Math.floor(elapsed / (60 * 60_000))} 小时前`;
  return `最近在线：${new Date(timestamp).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  })}`;
}
