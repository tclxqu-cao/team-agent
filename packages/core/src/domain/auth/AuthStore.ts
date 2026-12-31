import type {
  AuthSession,
  CloudDevice,
  CreateAuthSessionInput,
  CreateUserInput,
  InviteCode,
  User,
} from './entities.js';
import type { PasswordRecord } from './password.js';

export interface AccountActivity {
  userId: string | null;
  category: "login" | "configuration";
  operation: string;
  source: string;
  ip: string;
  status: number;
  occurredAt: string;
}

export interface AuthStore {
  countUsers(): number;
  listRealAccounts(): User[];
  createUser(input: CreateUserInput): User;
  createFirstUser(input: CreateUserInput): User;
  findUserById(id: string): User | null;
  findUserByNormalizedUsername(username: string): User | null;
  recordActivity(event: AccountActivity): void;
  changePassword(user: User, sessionId: string, password: PasswordRecord, ip: string, now: string): boolean;
  createSession(input: CreateAuthSessionInput): AuthSession;
  findSessionByTokenHash(tokenHash: Buffer, now: string): AuthSession | null;
  rotateCsrf(sessionId: string, csrfHash: Buffer, lastSeenAt: string, expiresAt: string): void;
  issueWsNonce(sessionId: string, nonceHash: Buffer, expiresAt: string): void;
  consumeWsNonce(sessionId: string, nonceHash: Buffer, now: string): boolean;
  revokeSession(sessionId: string, revokedAt: string): void;
  revokeUserSessions(userId: string, exceptSessionId: string | null, revokedAt: string): number;
  recordLoginFailure(usernameNormalized: string, ip: string, attemptedAt: string): void;
  countRecentLoginFailures(usernameNormalized: string, ip: string, since: string): number;
  clearLoginFailures(usernameNormalized: string, ip: string): void;
  createInvite(input: InviteCode): InviteCode;
  createUserWithInvite(input: {
    inviteCodeHash: Buffer;
    user: CreateUserInput;
    usedAt: string;
  }): User;
  findInviteByCodeHash(codeHash: Buffer, now: string): InviteCode | null;
  registerDevice(input: CloudDevice): CloudDevice;
  findDeviceByTokenHash(tokenHash: Buffer, now: string): CloudDevice | null;
  listDevices(userId: string): CloudDevice[];
  revokeDevice(userId: string, deviceId: string, revokedAt: string): boolean;
}
