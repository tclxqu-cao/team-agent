# AgentRoam Cloud Account And Device Access Implementation Plan

> **For the main agent:** Follow the requested execution scope. This task authorizes implementation. Complete the listed work, run the focused checks, and report verified results.

**Goal:** Add invite-only cloud accounts, revocable browser sessions, and account-owned device registration to AgentRoam without changing the existing local pairing mode.

**Architecture:** Extend the existing SQLite authentication domain with invite and device records, then place a fail-closed cloud gateway in front of HTTP and WebSocket traffic when `AGENTROAM_CLOUD_MODE=1`. Existing local pairing remains the default for desktop and LAN use.

**Tech Stack:** Node 22, TypeScript, Next.js 14, better-sqlite3, WebSocket, Vitest.

**Spec:** `/Users/caoqu/.obsidian/wiki/_raw/2026-12-04-agentroam-relay-and-dots.md`

## Global Constraints

- New accounts require an unexpired, unused invite code.
- Invite code and device token plaintext values are returned once and stored only as SHA-256 hashes.
- Unauthenticated business HTTP, SSE, and WebSocket requests fail closed with 401.
- Cross-account resources return 404.
- Existing local mode behavior stays available unless `AGENTROAM_CLOUD_MODE=1`.
- All cookie-authenticated writes validate both Origin and CSRF.

## Review Focus

- Concurrent registration using one invite code must create at most one account.
- A revoked session or device must stop existing HTTP streams and WebSocket connections.
- A client-supplied identity header must never become trusted authentication state.
- Re-registering the same installation must reuse its account-owned device record.
- Direct access to a Next API route without gateway authentication must not create cloud data.

---

### Task 1: Invite And Device Domain

**Files:**
- Modify: `packages/core/src/domain/auth/entities.ts`
- Modify: `packages/core/src/domain/auth/AuthStore.ts`
- Modify: `packages/core/src/domain/auth/WebAuthService.ts`
- Modify: `packages/core/src/domain/auth/index.ts`
- Modify: `packages/core/src/infrastructure/SQLiteDatabase.ts`
- Modify: `packages/core/src/infrastructure/SQLiteAuthStore.ts`
- Modify: `packages/core/src/infrastructure/index.ts`
- Create: `packages/core/src/domain/auth/WebAuthService.cloud.test.ts`

**Interfaces:**
- Produces: `createInvite(userId: string, expiresAt?: string): InviteIssue`
- Produces: `registerWithInvite(code: string, username: string, password: string, client: AuthClientInfo): Promise<AuthResult>`
- Produces: `registerDevice(userId: string, input: RegisterDeviceInput): DeviceRegistration`
- Produces: `authenticateDevice(rawToken: string): CloudDevice`
- Produces: `listDevices(userId: string): CloudDevice[]`
- Produces: `revokeDevice(userId: string, deviceId: string): boolean`

- [x] **Step 1: Add invite and cloud-device entities**

Add `InviteCode`, `CloudDevice`, `RegisterDeviceInput`, `InviteIssue`, and `DeviceRegistration` types with explicit account ownership and revocation timestamps.

- [x] **Step 2: Add transactional SQLite methods**

Create `cloud_invites` and `cloud_devices` tables. `createUserWithInvite` must atomically recheck the hashed invite, create the user, and mark the invite used.

- [x] **Step 3: Add service behavior and tests**

Test concurrent reuse, expired and revoked invites, duplicate usernames, device re-registration, cross-account revoke, and device authentication.

### Task 2: Fail-Closed Cloud Gateway

**Files:**
- Create: `packages/server/lib/cloud-auth-gateway.mjs`
- Create: `packages/server/lib/cloud-auth-gateway.test.mjs`
- Create: `packages/server/lib/cloud-auth-page.mjs`
- Modify: `packages/server/ws-server.mjs`

**Interfaces:**
- Consumes: the Task 1 `WebAuthService` methods.
- Produces: `createCloudAuthGateway(options).handle(req, res): Promise<boolean>`
- Produces: `authenticateUpgrade(req): WebPrincipal | null`
- Produces: `track(ws, principal): void`
- Produces: `close(): void`

- [x] **Step 1: Implement public setup, login, registration, and status routes**

Serve setup only on loopback or with `AGENT_SETUP_TOKEN`. Registration returns 409/403 without consuming an invalid invite.

- [x] **Step 2: Enforce identity and CSRF on protected routes**

Strip client identity headers, authenticate the session cookie or Bearer token, validate Origin and CSRF on writes, and inject trusted `x-agentroam-user-id` and session headers only after authentication.

- [x] **Step 3: Add account APIs and WebSocket nonces**

Expose invite creation, device registration, device listing, revocation, logout, and one-time WebSocket nonce issuance. Track long-lived responses and sockets so revocation closes them.

- [x] **Step 4: Add the cloud login page and mode switch**

Keep local pairing unchanged. Enable the cloud gateway only with `AGENTROAM_CLOUD_MODE=1`, serve login/registration HTML for unauthenticated navigation, and preserve `/api/client-logs`.

### Task 3: Mobile Session Integration

**Files:**
- Modify: `packages/server/app/web/useWebAuth.ts`
- Modify: `packages/server/app/web/AuthGate.tsx`
- Modify: `packages/server/app/web/useComputerDirectory.ts`
- Modify: `packages/server/app/api/web-console/bootstrap/route.ts`

**Interfaces:**
- Consumes: cloud gateway cookies, CSRF token, bootstrap response, and trusted user headers.
- Produces: one authenticated WebSocket nonce per browser connection and a refreshable CSRF token.

- [x] **Step 1: Use the server-issued CSRF token**

Replace the fixed `"same-origin"` token with the token returned by `/api/web-console/bootstrap`.

- [x] **Step 2: Expose the cloud account in the mobile shell**

Show the logged-in account and provide logout/device management without exposing pairing-only actions in cloud mode.

- [x] **Step 3: Preserve local mode**

Continue using the pairing gateway bootstrap in local mode and keep all current phone layout behavior.

### Task 4: Device Discovery Contract

**Files:**
- Create: `packages/server/app/api/cloud-devices/route.ts`
- Create: `packages/server/app/api/cloud-devices/route.test.ts`
- Modify: `packages/shared/src/contracts/agent-api.d.ts`

**Interfaces:**
- Produces: `GET /api/cloud-devices` with account-owned online/offline device summaries.
- Produces: `DELETE /api/cloud-devices/:id` to revoke one device.

- [x] **Step 1: Resolve account identity from the trusted gateway header**

Fail closed when the cloud identity header is absent.

- [x] **Step 2: Return only account-owned devices**

Return 404 for another account's device ID and include stable node, platform, capability, online, and last-seen fields.

### Task 5: Verification

**Files:**
- Unit tests from Tasks 1-4.

- [x] **Step 1: Run focused tests**

Run: `node node_modules/vitest/vitest.mjs run packages/core/src/domain/auth/WebAuthService.cloud.test.ts packages/server/lib/cloud-auth-gateway.test.mjs packages/server/app/api/cloud-devices/route.test.ts`

- [x] **Step 2: Run type checking**

Run: `node node_modules/typescript/bin/tsc --noEmit -p packages/server/tsconfig.json`

- [x] **Step 3: Run the existing auth and gateway tests**

Run: `node node_modules/vitest/vitest.mjs run packages/core/src/domain/auth/WebAuthService.test.ts packages/core/src/infrastructure/SQLiteAuthStore.test.ts packages/server/lib/web-auth`

## Final Unit Test Verification

- [x] **Main agent: run affected unit tests after development is complete**

Run the three commands above. Fix failures until all pass. Report exact results and any environment-only verification still pending.
