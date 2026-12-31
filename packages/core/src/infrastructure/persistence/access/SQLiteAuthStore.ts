import type { Database } from "better-sqlite3";
import type { AccountActivity, PasswordRecord } from "../../../domain/auth/index.js";
import type { AuthSession, AuthStore, CloudDevice, CreateAuthSessionInput, CreateUserInput, InviteCode, User } from "../../../domain/auth/index.js";
import { getDatabase } from "../sqlite/SQLiteDatabase.js";

type UserRow = { id: string; username_normalized: string; username_display: string; is_admin: number; password_hash: Buffer; password_salt: Buffer; password_version: number; created_at: string; password_changed_at: string };
type SessionRow = { id: string; user_id: string; token_hash: Buffer; csrf_hash: Buffer; ws_nonce_hash: Buffer | null; ws_nonce_expires_at: string | null; device_id: string; device_name: string | null; user_agent: string | null; created_at: string; last_seen_at: string; expires_at: string; revoked_at: string | null };
type InviteRow = { id: string; code_hash: Buffer; created_by_user_id: string; created_at: string; expires_at: string; used_by_user_id: string | null; used_at: string | null; revoked_at: string | null };
type DeviceRow = { id: string; user_id: string; installation_id: string; name: string; platform: string; capabilities_json: string; token_hash: Buffer; created_at: string; last_seen_at: string; revoked_at: string | null };

export class SQLiteAuthStore implements AuthStore {
  private readonly db: Database;
  constructor(baseDir: string) { this.db = getDatabase(baseDir).db; }

  countUsers(): number { return (this.db.prepare("SELECT COUNT(*) AS count FROM users").get() as { count: number }).count; }

  listRealAccounts(): User[] {
    return (this.db.prepare(`SELECT * FROM users WHERE id <> 'local-web' AND username_normalized <> 'local'`).all() as UserRow[]).map(row => this.rowToUser(row));
  }

  createUser(input: CreateUserInput): User {
    const isAdmin = input.isAdmin ? 1 : 0;
    this.db.prepare(`INSERT INTO users (id, username_normalized, username_display, is_admin, password_hash, password_salt, password_version, created_at, password_changed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(input.id, input.usernameNormalized, input.usernameDisplay, isAdmin, input.passwordHash, input.passwordSalt, input.passwordVersion, input.createdAt, input.passwordChangedAt);
    return input;
  }

  createFirstUser(input: CreateUserInput): User {
    const create = this.db.transaction(() => {
      if (this.listRealAccounts().length !== 0) throw new Error("setup already completed");
      this.db.prepare(`INSERT INTO users (id, username_normalized, username_display, is_admin, password_hash, password_salt, password_version, created_at, password_changed_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)`)
        .run(input.id, input.usernameNormalized, input.usernameDisplay, input.passwordHash, input.passwordSalt, input.passwordVersion, input.createdAt, input.passwordChangedAt);
      return input;
    });
    return create.immediate();
  }

  findUserById(id: string): User | null { const row = this.db.prepare("SELECT * FROM users WHERE id = ?").get(id) as UserRow | undefined; return row ? this.rowToUser(row) : null; }
  findUserByNormalizedUsername(username: string): User | null { const row = this.db.prepare("SELECT * FROM users WHERE username_normalized = ?").get(username) as UserRow | undefined; return row ? this.rowToUser(row) : null; }

  recordActivity(event: AccountActivity): void {
    this.db.prepare(`INSERT INTO account_activity (user_id, category, operation, source, ip, status, occurred_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(event.userId, event.category, event.operation, event.source, event.ip, event.status, event.occurredAt);
  }

  changePassword(user: User, sessionId: string, password: PasswordRecord, ip: string, now: string): boolean {
    return this.db.transaction(() => {
      const result = this.db.prepare(`UPDATE users SET password_hash = ?, password_salt = ?, password_version = ?, password_changed_at = ?
        WHERE id = ? AND password_hash = ? AND EXISTS (
          SELECT 1 FROM auth_sessions WHERE id = ? AND user_id = users.id AND revoked_at IS NULL AND expires_at > ?
        )`).run(password.hash, password.salt, password.version, now, user.id, user.passwordHash, sessionId, now);
      if (!result.changes) return false;
      this.revokeUserSessions(user.id, sessionId, now);
      this.recordActivity({ userId: user.id, category: "configuration", operation: "修改密码", source: "网页", ip, status: 200, occurredAt: now });
      return true;
    }).immediate();
  }

  createSession(input: CreateAuthSessionInput): AuthSession {
    this.db.prepare(`INSERT INTO auth_sessions (id, user_id, token_hash, csrf_hash, ws_nonce_hash, ws_nonce_expires_at, device_id, device_name, user_agent, created_at, last_seen_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(input.id, input.userId, input.tokenHash, input.csrfHash, input.wsNonceHash, input.wsNonceExpiresAt, input.deviceId, input.deviceName, input.userAgent, input.createdAt, input.lastSeenAt, input.expiresAt, input.revokedAt);
    return input;
  }

  findSessionByTokenHash(tokenHash: Buffer, now: string): AuthSession | null {
    const row = this.db.prepare("SELECT * FROM auth_sessions WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?").get(tokenHash, now) as SessionRow | undefined;
    return row ? this.rowToSession(row) : null;
  }

  rotateCsrf(sessionId: string, csrfHash: Buffer, lastSeenAt: string, expiresAt: string): void {
    this.db.prepare("UPDATE auth_sessions SET csrf_hash = ?, last_seen_at = ?, expires_at = ? WHERE id = ? AND revoked_at IS NULL").run(csrfHash, lastSeenAt, expiresAt, sessionId);
  }

  issueWsNonce(sessionId: string, nonceHash: Buffer, expiresAt: string): void {
    this.db.prepare("UPDATE auth_sessions SET ws_nonce_hash = ?, ws_nonce_expires_at = ? WHERE id = ? AND revoked_at IS NULL").run(nonceHash, expiresAt, sessionId);
  }

  consumeWsNonce(sessionId: string, nonceHash: Buffer, now: string): boolean {
    return this.db.transaction(() => {
      const row = this.db.prepare("SELECT id FROM auth_sessions WHERE id = ? AND ws_nonce_hash = ? AND ws_nonce_expires_at > ? AND revoked_at IS NULL").get(sessionId, nonceHash, now) as { id: string } | undefined;
      if (!row) return false;
      return this.db.prepare("UPDATE auth_sessions SET ws_nonce_hash = NULL, ws_nonce_expires_at = NULL WHERE id = ? AND ws_nonce_hash = ?").run(sessionId, nonceHash).changes === 1;
    })();
  }

  revokeSession(sessionId: string, revokedAt: string): void { this.db.prepare("UPDATE auth_sessions SET revoked_at = ? WHERE id = ?").run(revokedAt, sessionId); }
  revokeUserSessions(userId: string, exceptSessionId: string | null, revokedAt: string): number {
    return (exceptSessionId
      ? this.db.prepare("UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND id <> ? AND revoked_at IS NULL").run(revokedAt, userId, exceptSessionId)
      : this.db.prepare("UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").run(revokedAt, userId)).changes;
  }
  recordLoginFailure(usernameNormalized: string, ip: string, attemptedAt: string): void { this.db.prepare("INSERT INTO login_attempts (username_normalized, ip, attempted_at) VALUES (?, ?, ?)").run(usernameNormalized, ip, attemptedAt); }
  countRecentLoginFailures(usernameNormalized: string, ip: string, since: string): number { return (this.db.prepare("SELECT COUNT(*) AS count FROM login_attempts WHERE username_normalized = ? AND ip = ? AND attempted_at >= ?").get(usernameNormalized, ip, since) as { count: number }).count; }
  clearLoginFailures(usernameNormalized: string, ip: string): void { this.db.prepare("DELETE FROM login_attempts WHERE username_normalized = ? AND ip = ?").run(usernameNormalized, ip); }

  createInvite(input: InviteCode): InviteCode {
    this.db.prepare(`INSERT INTO cloud_invites (id, code_hash, created_by_user_id, created_at, expires_at, used_by_user_id, used_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(input.id, input.codeHash, input.createdByUserId, input.createdAt, input.expiresAt, input.usedByUserId, input.usedAt, input.revokedAt);
    return input;
  }

  createUserWithInvite(input: { inviteCodeHash: Buffer; user: CreateUserInput; usedAt: string }): User {
    return this.db.transaction(() => {
      const invite = this.db.prepare(`
        SELECT * FROM cloud_invites
        WHERE code_hash = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?
      `).get(input.inviteCodeHash, input.usedAt) as InviteRow | undefined;
      if (!invite) throw new Error("invite invalid");
      if (this.db.prepare("SELECT 1 FROM users WHERE username_normalized = ?").get(input.user.usernameNormalized)) {
        throw new Error("username already exists");
      }
      this.db.prepare(`INSERT INTO users (id, username_normalized, username_display, is_admin, password_hash, password_salt, password_version, created_at, password_changed_at) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)`)
        .run(input.user.id, input.user.usernameNormalized, input.user.usernameDisplay, input.user.passwordHash, input.user.passwordSalt, input.user.passwordVersion, input.user.createdAt, input.user.passwordChangedAt);
      const used = this.db.prepare(`
        UPDATE cloud_invites SET used_by_user_id = ?, used_at = ?
        WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?
      `).run(input.user.id, input.usedAt, invite.id, input.usedAt);
      if (used.changes !== 1) throw new Error("invite invalid");
      return { ...input.user, isAdmin: false };
    }).immediate();
  }

  findInviteByCodeHash(codeHash: Buffer, now: string): InviteCode | null {
    const row = this.db.prepare("SELECT * FROM cloud_invites WHERE code_hash = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?").get(codeHash, now) as InviteRow | undefined;
    return row ? this.rowToInvite(row) : null;
  }

  registerDevice(input: CloudDevice): CloudDevice {
    return this.db.transaction(() => {
      const existing = this.db.prepare("SELECT * FROM cloud_devices WHERE installation_id = ?").get(input.installationId) as DeviceRow | undefined;
      if (existing) {
        if (existing.user_id !== input.userId && !existing.revoked_at) {
          throw new Error("installation already registered");
        }
        this.db.prepare(`
          UPDATE cloud_devices SET user_id = ?, name = ?, platform = ?, capabilities_json = ?, token_hash = ?, last_seen_at = ?, revoked_at = NULL
          WHERE id = ? AND user_id = ?
        `).run(input.userId, input.name, input.platform, JSON.stringify(input.capabilities), input.tokenHash, input.lastSeenAt, existing.id, existing.user_id);
        return this.rowToDevice({
          ...existing,
          user_id: input.userId,
          name: input.name,
          platform: input.platform,
          capabilities_json: JSON.stringify(input.capabilities),
          token_hash: input.tokenHash,
          last_seen_at: input.lastSeenAt,
          revoked_at: null,
        });
      }
      this.db.prepare(`
        INSERT INTO cloud_devices (id, user_id, installation_id, name, platform, capabilities_json, token_hash, created_at, last_seen_at, revoked_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(input.id, input.userId, input.installationId, input.name, input.platform, JSON.stringify(input.capabilities), input.tokenHash, input.createdAt, input.lastSeenAt, input.revokedAt);
      return input;
    }).immediate();
  }

  findDeviceByTokenHash(tokenHash: Buffer, now: string): CloudDevice | null {
    const row = this.db.prepare("SELECT * FROM cloud_devices WHERE token_hash = ? AND revoked_at IS NULL").get(tokenHash) as DeviceRow | undefined;
    if (!row) return null;
    this.db.prepare("UPDATE cloud_devices SET last_seen_at = ? WHERE id = ?").run(now, row.id);
    return this.rowToDevice({ ...row, last_seen_at: now });
  }

  listDevices(userId: string): CloudDevice[] {
    const rows = this.db.prepare("SELECT * FROM cloud_devices WHERE user_id = ? ORDER BY created_at, id").all(userId) as DeviceRow[];
    return rows.map(row => this.rowToDevice(row));
  }

  revokeDevice(userId: string, deviceId: string, revokedAt: string): boolean {
    return this.db.prepare("UPDATE cloud_devices SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL").run(revokedAt, deviceId, userId).changes === 1;
  }

  private rowToUser(row: UserRow): User { return { id: row.id, usernameNormalized: row.username_normalized, usernameDisplay: row.username_display, isAdmin: row.is_admin === 1, passwordHash: row.password_hash, passwordSalt: row.password_salt, passwordVersion: row.password_version, createdAt: row.created_at, passwordChangedAt: row.password_changed_at }; }
  private rowToSession(row: SessionRow): AuthSession { return { id: row.id, userId: row.user_id, tokenHash: row.token_hash, csrfHash: row.csrf_hash, wsNonceHash: row.ws_nonce_hash, wsNonceExpiresAt: row.ws_nonce_expires_at, deviceId: row.device_id, deviceName: row.device_name ?? "", userAgent: row.user_agent ?? "", createdAt: row.created_at, lastSeenAt: row.last_seen_at, expiresAt: row.expires_at, revokedAt: row.revoked_at }; }
  private rowToInvite(row: InviteRow): InviteCode { return { id: row.id, codeHash: row.code_hash, createdByUserId: row.created_by_user_id, createdAt: row.created_at, expiresAt: row.expires_at, usedByUserId: row.used_by_user_id, usedAt: row.used_at, revokedAt: row.revoked_at }; }
  private rowToDevice(row: DeviceRow): CloudDevice { return { id: row.id, userId: row.user_id, installationId: row.installation_id, name: row.name, platform: row.platform, capabilities: JSON.parse(row.capabilities_json) as string[], tokenHash: row.token_hash, createdAt: row.created_at, lastSeenAt: row.last_seen_at, revokedAt: row.revoked_at }; }
}
