// ── Auth Domain ──

export interface User {
  id: string;
  usernameNormalized: string;
  usernameDisplay: string;
  /** The first account owns invite issuance and server administration. */
  isAdmin?: boolean;
  passwordHash: Buffer;
  passwordSalt: Buffer;
  passwordVersion: number;
  createdAt: string;
  passwordChangedAt: string;
}

export interface AuthSession {
  id: string;
  userId: string;
  tokenHash: Buffer;
  csrfHash: Buffer;
  wsNonceHash: Buffer | null;
  wsNonceExpiresAt: string | null;
  deviceId: string;
  deviceName: string;
  userAgent: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  revokedAt: string | null;
}

export interface InviteCode {
  id: string;
  codeHash: Buffer;
  createdByUserId: string;
  createdAt: string;
  expiresAt: string;
  usedByUserId: string | null;
  usedAt: string | null;
  revokedAt: string | null;
}

export interface CloudDevice {
  id: string;
  userId: string;
  installationId: string;
  name: string;
  platform: string;
  capabilities: string[];
  tokenHash: Buffer;
  createdAt: string;
  lastSeenAt: string;
  revokedAt: string | null;
}

export interface InviteIssue {
  id: string;
  code: string;
  expiresAt: string;
}

export interface RegisterDeviceInput {
  installationId: string;
  name: string;
  platform: string;
  capabilities?: string[];
}

export interface DeviceRegistration {
  device: CloudDevice;
  token: string;
}

export type CreateUserInput = User;
export type CreateAuthSessionInput = AuthSession;
