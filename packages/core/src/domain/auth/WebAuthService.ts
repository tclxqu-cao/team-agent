import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type {
  AccountActivity,
  AuthSession,
  AuthStore,
  CloudDevice,
  DeviceRegistration,
  InviteIssue,
  RegisterDeviceInput,
  User,
} from "./index.js";
import { hashPassword, verifyPassword } from "./password.js";

const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES = 5;
const WS_NONCE_MS = 60 * 1000;
const INVITE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_INVITE_MS = 30 * 24 * 60 * 60 * 1000;

export type AuthErrorCode =
  | "INVALID_INPUT"
  | "SETUP_COMPLETED"
  | "INVALID_CREDENTIALS"
  | "RATE_LIMITED"
  | "UNAUTHENTICATED"
  | "INVALID_CSRF"
  | "INVALID_NONCE"
  | "INVITE_INVALID"
  | "FORBIDDEN"
  | "USERNAME_TAKEN"
  | "PHONE_TAKEN"
  | "PHONE_NOT_REGISTERED"
  | "DEVICE_CLAIMED";

export class WebAuthError extends Error {
  constructor(readonly code: AuthErrorCode, message: string, readonly status: number) { super(message); }
}

export interface AuthClientInfo { ip: string; userAgent: string; deviceId?: string; deviceName?: string }
export interface AuthResult { user: { id: string; username: string }; sessionId: string; authToken: string; csrfToken: string; expiresAt: string; deviceId: string }
export interface WebPrincipal { userId: string; username: string; sessionId: string; deviceId: string }
export interface AuthenticatedSession { principal: WebPrincipal; session: AuthSession }

export class WebAuthService {
  constructor(private readonly store: AuthStore, private readonly now: () => Date = () => new Date()) {}

  needsSetup(): boolean {
    return this.store.listRealAccounts().length === 0;
  }

  async setup(username: string, password: string, client: AuthClientInfo): Promise<AuthResult> {
    if (!this.needsSetup()) throw new WebAuthError("SETUP_COMPLETED", "初始化已完成", 409);
    const normalized = normalizeUsername(username);
    validateCredentials(normalized, password);
    const now = this.now().toISOString();
    const record = await hashPassword(password);
    let user: User;
    try {
      user = this.store.createFirstUser({
        id: randomUUID(),
        usernameNormalized: normalized,
        usernameDisplay: username.trim(),
        isAdmin: true,
        passwordHash: record.hash,
        passwordSalt: record.salt,
        passwordVersion: record.version,
        createdAt: now,
        passwordChangedAt: now,
      });
    } catch {
      throw new WebAuthError("SETUP_COMPLETED", "初始化已完成", 409);
    }
    return this.createLoginSession(user, client);
  }

  async login(username: string, password: string, client: AuthClientInfo): Promise<AuthResult> {
    return this.createLoginSession(await this.authenticateCredentials(username, password, client.ip), client);
  }

  recordActivity(event: Omit<AccountActivity, "occurredAt">): void {
    this.store.recordActivity({ ...event, occurredAt: this.now().toISOString() });
  }

  accountIdForLogin(username: string): string | null {
    return this.store.findUserByNormalizedUsername(normalizeUsername(username))?.id ?? null;
  }

  async changePassword(auth: AuthenticatedSession, current: string, next: string, ip: string): Promise<void> {
    if (typeof current !== "string" || !current || typeof next !== "string" || !next.trim()) {
      throw new WebAuthError("INVALID_INPUT", "请输入当前密码和新密码", 400);
    }
    const owner = this.store.findUserById(auth.principal.userId);
    if (!owner) throw new WebAuthError("UNAUTHENTICATED", "请重新登录", 401);
    if (owner.usernameNormalized.startsWith("phone:")) {
      throw new WebAuthError("INVALID_INPUT", "此账号使用手机验证码登录", 400);
    }
    validateCredentials(owner.usernameNormalized, next);
    if (current === next) throw new WebAuthError("INVALID_INPUT", "新密码需与当前密码不同", 400);
    const user = await this.authenticateCredentials(owner.usernameNormalized, current, ip);
    const record = await hashPassword(next);
    if (user.id !== owner.id || !this.store.changePassword(user, auth.principal.sessionId, record, ip, this.now().toISOString())) {
      throw new WebAuthError("UNAUTHENTICATED", "登录或密码已变更，请重新登录", 401);
    }
  }

  async loginDevice(username: string, password: string, ip: string, input: RegisterDeviceInput): Promise<DeviceRegistration> {
    const user = await this.authenticateCredentials(username, password, ip);
    return this.registerDevice(user.id, input);
  }

  async registerDeviceAccount(username: string, password: string, input: RegisterDeviceInput): Promise<DeviceRegistration> {
    const normalized = normalizeUsername(username);
    validateCredentials(normalized, password);
    const taken = new WebAuthError("USERNAME_TAKEN", "用户名已被使用，请登录或换一个用户名", 409);
    const user = await this.createPublicUser(normalized, username.trim(), password, taken);
    return this.registerDevice(user.id, input);
  }

  /** The account gateway consumes a code for this phone and installation before calling this method. */
  async connectVerifiedPhoneDevice(phone: string, register: boolean, input: RegisterDeviceInput): Promise<DeviceRegistration> {
    if (!/^\+[1-9]\d{7,14}$/.test(phone)) throw new WebAuthError("INVALID_INPUT", "手机号格式不正确", 400);
    const username = `phone:${phone}`;
    if (register) {
      const taken = new WebAuthError("PHONE_TAKEN", "该手机号已注册，请使用验证码登录", 409);
      const user = await this.createPublicUser(username, `手机尾号 ${phone.slice(-4)}`, randomToken(), taken);
      return this.registerDevice(user.id, input);
    }
    const user = this.store.findUserByNormalizedUsername(username);
    if (!user) throw new WebAuthError("PHONE_NOT_REGISTERED", "该手机号尚未注册", 404);
    return this.registerDevice(user.id, input);
  }

  private async createPublicUser(usernameNormalized: string, usernameDisplay: string, password: string, taken: WebAuthError): Promise<User> {
    if (this.needsSetup()) throw new WebAuthError("FORBIDDEN", "请先在服务器初始化管理员账号", 403);
    if (this.store.findUserByNormalizedUsername(usernameNormalized)) throw taken;
    const record = await hashPassword(password);
    const now = this.now().toISOString();
    try {
      return this.store.createUser({
        id: randomUUID(), usernameNormalized, usernameDisplay, isAdmin: false,
        passwordHash: record.hash, passwordSalt: record.salt, passwordVersion: record.version,
        createdAt: now, passwordChangedAt: now,
      });
    } catch (error) {
      if (this.store.findUserByNormalizedUsername(usernameNormalized)) throw taken;
      throw error;
    }
  }

  private async authenticateCredentials(username: string, password: string, ip: string): Promise<User> {
    const normalized = normalizeUsername(username);
    if (normalized.startsWith("phone:")) throw new WebAuthError("INVALID_CREDENTIALS", "用户名或密码错误", 401);
    const now = this.now();
    const since = new Date(now.getTime() - FAILURE_WINDOW_MS).toISOString();
    if (this.store.countRecentLoginFailures(normalized, ip, since) >= MAX_FAILURES) {
      throw new WebAuthError("RATE_LIMITED", "登录尝试过多，请稍后再试", 429);
    }
    const user = this.store.findUserByNormalizedUsername(normalized);
    const valid = user ? await verifyPassword(password, { hash: user.passwordHash, salt: user.passwordSalt, version: user.passwordVersion }) : false;
    if (!user || !valid || !this.store.findUserById(user.id)?.passwordHash.equals(user.passwordHash)) {
      this.store.recordLoginFailure(normalized, ip, now.toISOString());
      throw new WebAuthError("INVALID_CREDENTIALS", "用户名或密码错误", 401);
    }
    this.store.clearLoginFailures(normalized, ip);
    return user;
  }

  createInvite(userId: string, expiresAt?: string): InviteIssue {
    const user = this.store.findUserById(userId);
    if (!user) throw new WebAuthError("UNAUTHENTICATED", "用户不存在", 401);
    if (!user.isAdmin) throw new WebAuthError("FORBIDDEN", "只有管理员可以创建邀请码", 403);
    const now = this.now();
    const expiry = expiresAt ? new Date(expiresAt) : new Date(now.getTime() + INVITE_MS);
    if (!Number.isFinite(expiry.getTime()) || expiry <= now || expiry.getTime() - now.getTime() > MAX_INVITE_MS) {
      throw new WebAuthError("INVALID_INPUT", "邀请码有效期必须晚于当前时间且不超过 30 天", 400);
    }
    const code = randomToken();
    const invite = {
      id: randomUUID(),
      codeHash: hashToken(code),
      createdByUserId: userId,
      createdAt: now.toISOString(),
      expiresAt: expiry.toISOString(),
      usedByUserId: null,
      usedAt: null,
      revokedAt: null,
    };
    this.store.createInvite(invite);
    return { id: invite.id, code, expiresAt: invite.expiresAt };
  }

  async registerWithInvite(code: string, username: string, password: string, client: AuthClientInfo): Promise<AuthResult> {
    if (!code.trim()) throw new WebAuthError("INVITE_INVALID", "邀请码无效或已使用", 403);
    const normalized = normalizeUsername(username);
    validateCredentials(normalized, password);
    if (this.store.findUserByNormalizedUsername(normalized)) {
      throw new WebAuthError("USERNAME_TAKEN", "用户名已被使用", 409);
    }
    const now = this.now();
    const record = await hashPassword(password);
    let user: User;
    try {
      user = this.store.createUserWithInvite({
        inviteCodeHash: hashToken(code.trim()),
        usedAt: now.toISOString(),
        user: {
          id: randomUUID(),
          usernameNormalized: normalized,
          usernameDisplay: username.trim(),
          isAdmin: false,
          passwordHash: record.hash,
          passwordSalt: record.salt,
          passwordVersion: record.version,
          createdAt: now.toISOString(),
          passwordChangedAt: now.toISOString(),
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (message === "username already exists") throw new WebAuthError("USERNAME_TAKEN", "用户名已被使用", 409);
      throw new WebAuthError("INVITE_INVALID", "邀请码无效或已使用", 403);
    }
    return this.createLoginSession(user, client);
  }

  registerDevice(userId: string, input: RegisterDeviceInput): DeviceRegistration {
    if (!this.store.findUserById(userId)) throw new WebAuthError("UNAUTHENTICATED", "用户不存在", 401);
    const installationId = input.installationId.trim();
    const name = input.name.trim();
    const platform = input.platform.trim();
    if (!/^[A-Za-z0-9._:-]{8,200}$/.test(installationId) && !/^[A-Za-z0-9_-]{43}$/.test(installationId)) {
      throw new WebAuthError("INVALID_INPUT", "设备安装标识格式无效", 400);
    }
    if (!name || name.length > 80 || !platform || platform.length > 40) {
      throw new WebAuthError("INVALID_INPUT", "设备名称或平台格式无效", 400);
    }
    const capabilities = [...new Set((input.capabilities ?? []).map(value => value.trim()).filter(Boolean))];
    if (capabilities.length > 40 || capabilities.some(value => value.length > 80)) {
      throw new WebAuthError("INVALID_INPUT", "设备能力列表格式无效", 400);
    }
    const token = randomToken();
    const now = this.now().toISOString();
    let device: CloudDevice;
    try {
      device = this.store.registerDevice({
        id: randomUUID(),
        userId,
        installationId,
        name,
        platform,
        capabilities,
        tokenHash: hashToken(token),
        createdAt: now,
        lastSeenAt: now,
        revokedAt: null,
      });
    } catch (error) {
      if (error instanceof Error && error.message === "installation already registered") {
        throw new WebAuthError("DEVICE_CLAIMED", "这台电脑已绑定其他账号，请先退出或撤销该设备", 409);
      }
      throw error;
    }
    return { device, token };
  }

  authenticateDevice(rawToken: string | null | undefined): CloudDevice {
    if (!rawToken) throw new WebAuthError("UNAUTHENTICATED", "缺少设备凭证", 401);
    const device = this.store.findDeviceByTokenHash(hashToken(rawToken), this.now().toISOString());
    if (!device) throw new WebAuthError("UNAUTHENTICATED", "设备凭证无效或已撤销", 401);
    return device;
  }

  listDevices(userId: string): CloudDevice[] {
    return this.store.listDevices(userId);
  }

  accountDisplayName(userId: string): string | undefined {
    return this.store.findUserById(userId)?.usernameDisplay;
  }

  revokeDevice(userId: string, deviceId: string): boolean {
    return this.store.revokeDevice(userId, deviceId, this.now().toISOString());
  }

  authenticateToken(rawToken: string | null | undefined): AuthenticatedSession {
    if (!rawToken) throw new WebAuthError("UNAUTHENTICATED", "请先登录", 401);
    const now = this.now().toISOString();
    const session = this.store.findSessionByTokenHash(hashToken(rawToken), now);
    if (!session) throw new WebAuthError("UNAUTHENTICATED", "登录已失效", 401);
    const user = this.store.findUserById(session.userId);
    if (!user) throw new WebAuthError("UNAUTHENTICATED", "用户不存在", 401);
    return { principal: { userId: user.id, username: user.usernameDisplay, sessionId: session.id, deviceId: session.deviceId }, session };
  }

  refresh(rawToken: string): { principal: WebPrincipal; csrfToken: string; expiresAt: string } {
    const authenticated = this.authenticateToken(rawToken);
    const csrfToken = randomToken();
    const now = this.now();
    const expiresAt = new Date(now.getTime() + SESSION_MS).toISOString();
    this.store.rotateCsrf(authenticated.session.id, hashToken(csrfToken), now.toISOString(), expiresAt);
    return { principal: authenticated.principal, csrfToken, expiresAt };
  }

  validateCsrf(authenticated: AuthenticatedSession, rawCsrf: string | null | undefined): void {
    if (!rawCsrf || !safeEqual(hashToken(rawCsrf), authenticated.session.csrfHash)) {
      throw new WebAuthError("INVALID_CSRF", "CSRF 校验失败", 403);
    }
  }

  issueWsNonce(rawToken: string): { nonce: string; expiresAt: string; principal: WebPrincipal } {
    const authenticated = this.authenticateToken(rawToken);
    const nonce = randomToken();
    const expiresAt = new Date(this.now().getTime() + WS_NONCE_MS).toISOString();
    this.store.issueWsNonce(authenticated.session.id, hashToken(nonce), expiresAt);
    return { nonce, expiresAt, principal: authenticated.principal };
  }

  consumeWsNonce(rawToken: string, nonce: string): WebPrincipal {
    const authenticated = this.authenticateToken(rawToken);
    if (!this.store.consumeWsNonce(authenticated.session.id, hashToken(nonce), this.now().toISOString())) {
      throw new WebAuthError("INVALID_NONCE", "连接凭证无效", 403);
    }
    return authenticated.principal;
  }

  logout(rawToken: string): void { const auth = this.authenticateToken(rawToken); this.store.revokeSession(auth.session.id, this.now().toISOString()); }
  revokeAll(rawToken: string, keepCurrent = true): number { const auth = this.authenticateToken(rawToken); return this.store.revokeUserSessions(auth.principal.userId, keepCurrent ? auth.session.id : null, this.now().toISOString()); }

  private createLoginSession(user: User, client: AuthClientInfo): AuthResult {
    const now = this.now();
    const authToken = randomToken();
    const csrfToken = randomToken();
    const deviceId = client.deviceId || randomUUID();
    const expiresAt = new Date(now.getTime() + SESSION_MS).toISOString();
    const session: AuthSession = { id: randomUUID(), userId: user.id, tokenHash: hashToken(authToken), csrfHash: hashToken(csrfToken), wsNonceHash: null, wsNonceExpiresAt: null, deviceId, deviceName: client.deviceName || "", userAgent: client.userAgent, createdAt: now.toISOString(), lastSeenAt: now.toISOString(), expiresAt, revokedAt: null };
    this.store.createSession(session);
    return { user: { id: user.id, username: user.usernameDisplay }, sessionId: session.id, authToken, csrfToken, expiresAt, deviceId };
  }
}

export function normalizeUsername(value: string): string { return value.trim().normalize("NFKC").toLowerCase(); }
export function hashToken(value: string): Buffer { return createHash("sha256").update(value).digest(); }
function randomToken(): string { return randomBytes(32).toString("base64url"); }
function safeEqual(a: Buffer, b: Buffer): boolean { return a.byteLength === b.byteLength && timingSafeEqual(a, b); }
function validateCredentials(username: string, password: string): void {
  if (!/^[a-z0-9._-]{3,64}$/.test(username)) throw new WebAuthError("INVALID_INPUT", "用户名需为 3-64 位字母、数字或 ._-", 400);
  if (password.length < 10) throw new WebAuthError("INVALID_INPUT", "密码至少 10 位", 400);
}
