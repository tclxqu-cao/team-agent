import type { PhoneRoute } from "../../devices/domain/phone-connection";

type ReadResult<T> = T | Promise<T>;

export interface CloudAdminAccount {
  id: string;
  username: string;
  admin: number | boolean;
  createdAt: string;
}

export interface CloudAdminDevice extends PhoneRoute {
  name: string;
  platform: string;
  revokedAt: string | null;
}

export interface CloudAdminLogin {
  device: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  revokedAt: string | null;
}

export interface CloudAdminInvite {
  id: string;
  createdAt: string;
  expiresAt: string;
  usedAt: string | null;
  usedBy: string | null;
  revokedAt: string | null;
}

export type ActivityCategory = "login" | "configuration";
export type ActivityScope = { kind: "account"; userId: string } | { kind: "admin"; query: string };
export interface CloudAdminActivity {
  username: string | null;
  ip: string;
  source: string;
  operation: string;
  occurredAt: string;
  status: number;
}

export interface CloudAdminBotSession {
  id: string;
  title: string;
  status: string;
  updated: string;
  sourceDeviceId?: string | null;
}

export interface CloudAdminBotSnapshot {
  rows: CloudAdminBotSession[];
  available: boolean;
  stopped?: boolean;
}

export interface CloudAdminStore {
  isAdmin(userId: string): ReadResult<boolean>;
  activeDeviceOwner(deviceId: string): ReadResult<(PhoneRoute & { username: string }) | null>;
  hasAccount(userId: string): ReadResult<boolean>;
  countAccounts(query: string): ReadResult<number>;
  listAccounts(query: string, limit: number, offset: number): ReadResult<CloudAdminAccount[]>;
  countInvites(): ReadResult<number>;
  listInvites(limit: number, offset: number): ReadResult<CloudAdminInvite[]>;
  issueInvites<T>(count: number, issue: () => T): T[];
  revokeInvite(id: string, now: string): ReadResult<boolean>;
  listDevices(userId: string, limit: number): ReadResult<CloudAdminDevice[]>;
  listLogins(userId: string, limit: number): ReadResult<CloudAdminLogin[]>;
  countActivity(category: ActivityCategory, scope: ActivityScope): ReadResult<number>;
  listActivity(category: ActivityCategory, scope: ActivityScope, limit: number, offset: number): ReadResult<CloudAdminActivity[]>;
  readSourceDeviceLabels(userId: string, ids: string[]): ReadResult<Map<string, string>>;
}
