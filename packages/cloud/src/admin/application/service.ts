import type { ActivityCategory, ActivityScope, CloudAdminBotSnapshot, CloudAdminStore } from "../domain/admin-store";
import { phoneConnection } from "../../devices/application/relay-policy.js";

const PAGE_SIZE = 30;
export const CLOUD_ADMIN_DETAIL_LIMIT = 50;
export const MAX_INVITE_BATCH = 20;
export const MAX_INVITE_DAYS = 30;

export function createCloudAdminService({
  store, readBotSessions,
}: {
  store: CloudAdminStore;
  readBotSessions: (userId: string, open: boolean) => CloudAdminBotSnapshot | Promise<CloudAdminBotSnapshot>;
}) {
  async function readActivity(category: ActivityCategory, scope: ActivityScope, page: number) {
    const total = await store.countActivity(category, scope);
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    page = Math.min(pages, Math.max(1, page));
    const events = await store.listActivity(category, scope, PAGE_SIZE, (page - 1) * PAGE_SIZE);
    return { page, pages, total, events };
  }

  return {
    isAdmin(userId: string) { return store.isAdmin(userId); },
    async deviceOwnerForAdmin(viewerId: string, deviceId: string, now: number) {
      if (!await store.isAdmin(viewerId)) return null;
      const owner = await store.activeDeviceOwner(deviceId);
      return owner && { username: owner.username, connection: phoneConnection(owner, now) };
    },
    issueInvites(count: number, days: number, now: number, issue: (expiresAt: string) => { id: string; code: string; expiresAt: string }) {
      if (!Number.isInteger(count) || count < 1 || count > MAX_INVITE_BATCH) {
        throw Object.assign(new Error(`每次可生成 1 至 ${MAX_INVITE_BATCH} 个邀请码`), { status: 400 });
      }
      if (!Number.isInteger(days) || days < 1 || days > MAX_INVITE_DAYS) {
        throw Object.assign(new Error(`有效期为 1 至 ${MAX_INVITE_DAYS} 天`), { status: 400 });
      }
      const expiresAt = new Date(now + days * 86_400_000).toISOString();
      return store.issueInvites(count, () => issue(expiresAt));
    },
    revokeInvite(id: string, now: number) {
      return store.revokeInvite(id, new Date(now).toISOString());
    },
    readOwnActivity(userId: string, category: ActivityCategory, page = 1) {
      return readActivity(category, { kind: "account", userId }, page);
    },
    async startWorkspace(userId: string) {
      if (!await store.hasAccount(userId)) return false;
      return (await readBotSessions(userId, true)).available;
    },
    async read({ query = "", page = 1, userId, deviceId, section }: {
      query?: string;
      page?: number;
      userId?: string | null;
      deviceId?: string | null;
      section?: string;
    }, now: number) {
      if (section === "invites") {
        const total = await store.countInvites();
        const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
        page = Math.min(pages, Math.max(1, page));
        const rows = await store.listInvites(PAGE_SIZE, (page - 1) * PAGE_SIZE);
        const invites = rows.map(row => ({ ...row, status: row.usedAt ? "used" : row.revokedAt ? "revoked"
          : Date.parse(row.expiresAt) <= now ? "expired" : "available" }));
        return { page, pages, total, invites };
      }
      if (section === "login" || section === "configuration") {
        return { query, ...await readActivity(section, { kind: "admin", query }, page) };
      }
      const total = await store.countAccounts(query);
      const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
      page = Math.min(pages, Math.max(1, page));
      const users = await store.listAccounts(query, PAGE_SIZE, (page - 1) * PAGE_SIZE);
      const result = { query, page, pages, total, users };
      if (section === "bots") {
        const snapshots = await Promise.all(users.map(async user => {
          const { rows, available, stopped } = await readBotSessions(user.id, false);
          const ids = [...new Set(rows.map(row => row.sourceDeviceId).filter((id): id is string => typeof id === "string" && Boolean(id)))];
          const labels = await store.readSourceDeviceLabels(user.id, ids);
          return { user, available, stopped, rows: rows.map(row => ({ ...row, owner: user.username,
            device: row.sourceDeviceId ? labels.get(row.sourceDeviceId) || `设备 ${String(row.sourceDeviceId).slice(0, 8)}` : "未记录" })) };
        }));
        return { ...result, cloudSessions: snapshots.flatMap(item => item.rows).sort((a, b) => String(b.updated).localeCompare(String(a.updated))),
          unreadWorkspaces: snapshots.filter(item => !item.available) };
      }
      const selected = userId ? users.find(user => user.id === userId) : null;
      if (!selected) return { ...result, selected: null };
      const [devices, logins] = await Promise.all([
        store.listDevices(selected.id, CLOUD_ADMIN_DETAIL_LIMIT),
        store.listLogins(selected.id, CLOUD_ADMIN_DETAIL_LIMIT),
      ]);
      const deviceViews = devices.map(device => ({ ...device, connection: phoneConnection(device, now) }));
      const selectedDevice = deviceId ? deviceViews.find(device => device.id === deviceId) : null;
      const deviceSnapshot = selectedDevice ? await readBotSessions(selected.id, false) : null;
      return { ...result, selected, showUser: true, selectedDevice,
        deviceSessions: deviceSnapshot?.rows.filter(session => session.sourceDeviceId === selectedDevice?.id) ?? [],
        deviceSessionsAvailable: deviceSnapshot?.available ?? false,
        devices: deviceViews,
        logins: logins.map(login => ({ ...login, active: !login.revokedAt && Date.parse(login.expiresAt) > now })),
      };
    },
  };
}
