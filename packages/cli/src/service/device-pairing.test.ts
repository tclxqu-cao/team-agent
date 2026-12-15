import { describe, expect, it, vi } from "vitest";
import { parseArgs } from "../args.js";
import { pairingQrPayload, printPairingCode, printPairingRoutes, resolveApprovalInput, watchPairingApproval, type pairingAdmin } from "./device-pairing.js";
import * as local from "./local-service-request.js";
import { withCliProgress } from "../../bin/cli-progress.mjs";

describe("local approval commands", () => {
  it("prints the selectable VPN, LAN, Tailscale and Cloudflare routes", async () => {
    const request = vi.spyOn(local, "localServiceRequest")
      .mockResolvedValueOnce({ routes: [
        { id: "10.8.0.2", kind: "vpn", address: "10.8.0.2", interfaceName: "wg0" },
        { id: "192.168.1.20", kind: "lan", address: "192.168.1.20", interfaceName: "en0" },
        { id: "100.121.10.115", kind: "tailscale", address: "100.121.10.115", interfaceName: "utun8" },
        { id: "cloudflare", kind: "cloudflare" },
      ] })
      .mockResolvedValueOnce({ phase: "unconfigured" });
    try {
      const log = vi.fn();
      await printPairingRoutes("/tmp/local-pairing", log);
      const output = log.mock.calls.flat().join("\n");
      expect(output).toContain("自建 VPN / 本机网络地址");
      expect(output).toContain("局域网");
      expect(output).toContain("Tailscale / 组网地址");
      expect(output).toContain("Cloudflare");
      expect(output).toContain("vpn  自动选择自建 VPN 地址");
    } finally { request.mockRestore(); }
  });

  it("encodes a separate QR invitation and validates the server URL", () => {
    expect(parseArgs(["pair", "--url", "https://phone.example/web"]).pairingUrl).toBe("https://phone.example/web");
    const link = new URL(pairingQrPayload("https://phone.example/web", "a".repeat(43)));
    expect(link.origin + link.pathname).toBe("https://phone.example/pair");
    expect(link.search).toBe(""); expect(link.hash).toBe(`#pair=${"a".repeat(43)}`);
    expect(() => pairingQrPayload("https://user:password@phone.example", "a".repeat(43))).toThrow();
  });
  it("prints a single HTTPS pairing QR without starting manual confirmation", async () => {
    const request = vi.spyOn(local, "localServiceRequest")
      .mockResolvedValueOnce({ phase: "ready", provider: "self-hosted", accessUrl: "https://d1.connect.example/web" })
      .mockResolvedValueOnce({ grant: "a".repeat(43) });
    try {
      const log = vi.fn();
      await printPairingCode("/tmp/local-pairing", log, { interactive: true });
      expect(request.mock.calls.map(call => call[1])).toEqual(["/api/desktop/tunnel", "/api/pairing/admin/qr"]);
      expect(log.mock.calls.flat().join(" ")).toContain("Scan with your phone to connect");
      expect(log.mock.calls.flat().join(" ")).not.toContain("Pairing code:");
    } finally {
      request.mockRestore();
    }
  });
  const id = "12345678-1234-1234-1234-123456789abc";
  it("suspends the outer heartbeat while the user checks the approval phrase", async () => {
    vi.useFakeTimers();
    try {
      const now = Date.now();
      const request = { id, name: "Phone", phrase: "松林·月光·1234", created: now, expires: now + 300_000, status: "waiting" };
      const admin = vi.fn().mockResolvedValue({ requests: [request], locked: false });
      const progress = vi.fn();
      const pending = withCliProgress("等待手机", () => watchPairingApproval("/tmp/unused", now + 300_000, {
        admin: admin as typeof pairingAdmin, log: vi.fn(),
        confirm: async () => { await new Promise((resolve) => setTimeout(resolve, 6000)); return true; },
      }), { log: progress });
      await vi.advanceTimersByTimeAsync(6000);
      await pending;
      expect(progress).not.toHaveBeenCalled();
      expect(admin).toHaveBeenLastCalledWith("/tmp/unused", "approve", { id, phrase: request.phrase });
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
  it("requires a request ID and matching phrase for explicit approval", () => {
    expect(() => parseArgs(["approve", id])).toThrow(/phrase/);
    expect(parseArgs(["approve", id, "--phrase", "松林·月光·1234"])).toMatchObject({ approvalRequestId: id, approvalPhrase: "松林·月光·1234" });
    for (const command of ["lock", "unlock", "audit", "approvals"]) expect(parseArgs([command]).command).toBe(command);
    expect(parseArgs(["deny", id]).approvalRequestId).toBe(id);
  });
  it.each([true, false])("displays the phrase and sends only the local user's %s decision", async (approve) => {
    const now = Date.now();
    const request = { id, name: "Phone\u001b[31m", phrase: "松林·月光·1234", created: now, expires: now + 300_000, status: "waiting" };
    const admin = vi.fn().mockResolvedValueOnce({ requests: [request], locked: false }).mockResolvedValueOnce({ status: approve ? "approved" : "denied" });
    const log = vi.fn(); const confirm = vi.fn(async () => approve);
    await watchPairingApproval("/tmp/unused", now + 300_000, { admin: admin as typeof pairingAdmin, log, confirm });
    expect(log).toHaveBeenCalledWith(`Verification phrase: ${request.phrase}`);
    expect(confirm).toHaveBeenCalledWith(request, undefined);
    expect(admin).toHaveBeenLastCalledWith("/tmp/unused", approve ? "approve" : "deny", { id, ...(approve ? { phrase: request.phrase } : {}) });
    expect(log.mock.calls.flat().join("\n")).not.toContain("\u001b");
  });
});

describe("approval phrase never comes from a piped stdin", () => {
  // `curl … | sh` hands the install script to the CLI as stdin. Reading it for
  // the phrase consumes the rest of the install, echoes the script to the
  // terminal, and answers with the next script line instead of the user's "yes".
  const fake = { read: () => null } as unknown as NodeJS.ReadableStream;

  it("falls back to the controlling terminal when stdin is the install script", () => {
    expect(resolveApprovalInput({ interactive: true, stdinIsTTY: false, stdoutIsTTY: true, openTerminal: () => fake })).toBe(fake);
  });

  it("gives up instead of reading stdin when no controlling terminal exists", () => {
    expect(resolveApprovalInput({ interactive: true, stdinIsTTY: false, stdoutIsTTY: true, openTerminal: () => undefined })).toBeUndefined();
    expect(resolveApprovalInput({ stdinIsTTY: false, stdoutIsTTY: false, openTerminal: () => fake })).toBeUndefined();
  });

  it("uses stdin only when it is a real terminal", () => {
    expect(resolveApprovalInput({ stdinIsTTY: true, stdoutIsTTY: true })).toBe(process.stdin);
    expect(resolveApprovalInput({ interactive: false, stdinIsTTY: true, stdoutIsTTY: true })).toBeUndefined();
  });

  it("denies a piped stdin without consuming it", async () => {
    const now = Date.now();
    const request = { id: "12345678-1234-1234-1234-123456789abc", name: "Phone", phrase: "松林·月光·1234", created: now, expires: now + 300_000, status: "waiting" };
    const admin = vi.fn().mockResolvedValueOnce({ requests: [request], locked: false }).mockResolvedValueOnce({ status: "denied" });
    const descriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    try {
      await watchPairingApproval("/tmp/unused", now + 300_000, { admin: admin as typeof pairingAdmin, log: vi.fn(), input: process.stdin });
    } finally {
      if (descriptor) Object.defineProperty(process.stdin, "isTTY", descriptor);
      else Reflect.deleteProperty(process.stdin, "isTTY");
    }
    expect(admin).toHaveBeenLastCalledWith("/tmp/unused", "deny", { id: request.id });
  });
});
