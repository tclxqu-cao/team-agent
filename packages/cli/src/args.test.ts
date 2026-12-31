import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseArgs } from "./args.js";

describe("parseArgs", () => {
  it("allows listing pairing routes or choosing one without overriding the service relay", () => {
    expect(parseArgs(["pair", "--list-routes"])).toMatchObject({ pairingListRoutes: true, relay: "auto" });
    expect(parseArgs(["pair", "--via", "10.22.32.45"])).toMatchObject({ pairingVia: "10.22.32.45", relay: "auto" });
    expect(parseArgs(["pair", "--via", "tailscale"])).toMatchObject({ pairingVia: "tailscale" });
    expect(parseArgs(["pair", "--via", "vpn"])).toMatchObject({ pairingVia: "vpn" });
    expect(() => parseArgs(["pair", "--via", "example.org"])).toThrow("local IPv4");
    expect(() => parseArgs(["pair", "--via", "cloudflare", "--no-qr"])).toThrow("cannot be combined");
  });
  it("limits local desktop authorization commands to explicit actions and data directories", () => {
    for (const action of ["authorize", "status", "disable"]) {
      expect(parseArgs(["desktop", action, "--data-dir", "/tmp/desktop"]))
        .toMatchObject({ command: "desktop", desktopAction: action, dataDir: "/tmp/desktop" });
    }
    expect(() => parseArgs(["desktop"])).toThrow("requires");
    expect(() => parseArgs(["desktop", "enable"])).toThrow("requires");
    expect(() => parseArgs(["desktop", "authorize", "--local-only"])).toThrow("accepts only");
    expect(() => parseArgs(["desktop", "authorize", "--url", "https://remote.example"])).toThrow("accepts only");
  });
  it("uses auto relay and the current directory by default", () => {
    const value = parseArgs([]);
    expect(value.command).toBe("start");
    expect(value.serviceAction).toBeNull();
    expect(value.unlockServiceAction).toBeNull();
    expect(value.roots).toEqual([process.cwd()]);
    expect(value.relay).toBe("auto");
  });

  it("makes Desktop restart explicit and limits its command options", () => {
    expect(parseArgs(["codex-desktop"])).toMatchObject({ command: "codex-desktop" });
    expect(parseArgs(["codex-desktop"]).desktopRestart).toBeUndefined();
    expect(parseArgs(["codex-desktop", "--restart", "--dry-run", "--data-dir", "/tmp/agentroam"]))
      .toMatchObject({ desktopRestart: true, desktopDryRun: true, dataDir: "/tmp/agentroam" });
    expect(() => parseArgs(["start", "--restart"])).toThrow("unknown argument");
    expect(() => parseArgs(["codex-desktop", "--local-only"])).toThrow("accepts only");
  });

  it("limits installation setup flags to their intended commands", () => {
    expect(parseArgs(["codex-desktop", "--setup"]).desktopSetup).toBe(true);
    expect(parseArgs(["service", "install", "--setup-codex-desktop"]).desktopSetup).toBe(true);
    expect(() => parseArgs(["start", "--setup-codex-desktop"])).toThrow("unknown argument");
    expect(() => parseArgs(["codex-desktop", "--setup", "--dry-run"])).toThrow("cannot be combined");
    expect(() => parseArgs(["codex-desktop", "--setup", "--restart"])).toThrow("cannot be combined");
  });

  it("parses Windows unlock service actions", () => {
    for (const action of ["install", "uninstall", "status"] as const) {
      expect(parseArgs(["unlock-service", action])).toMatchObject({ command: "unlock-service", unlockServiceAction: action });
    }
    expect(() => parseArgs(["unlock-service"])).toThrow("requires install");
    expect(() => parseArgs(["unlock-service", "restart"])).toThrow("requires install");
    expect(() => parseArgs(["unlock-service", "status", "--data-dir", "/tmp/x"])).toThrow("accepts no options");
  });

  it("parses every supported relay", () => {
    expect(parseArgs(["--relay", "cloudflare"]).relay).toBe("cloudflare");
    expect(parseArgs(["--relay", "pinggy"]).relay).toBe("pinggy");
    expect(parseArgs(["--relay", "custom", "--tunnel-command", "relay {port}"]).relay).toBe("custom");
  });

  it("parses repeatable roots and custom relay options", () => {
    const value = parseArgs([
      "start", "--root", ".", "--root", "..", "--relay", "custom", "--tunnel-command", "relay {port}", "--no-qr",
    ]);
    expect(value.roots).toHaveLength(2);
    expect(value.tunnelCommand).toContain("{port}");
    expect(value.qr).toBe(false);
  });

  it("rejects invalid ports and relay names", () => {
    expect(() => parseArgs(["--port", "70000"])).toThrow();
    expect(() => parseArgs(["--relay", "unknown"])).toThrow("relay must be auto");
  });

  it("parses every service action", () => {
    for (const action of ["install", "start", "stop", "status", "url", "logs", "restart", "uninstall"] as const) {
      const value = parseArgs(["service", action]);
      expect(value.command).toBe("service");
      expect(value.serviceAction).toBe(action);
    }
  });

  it("parses service install using the existing start options", () => {
    const value = parseArgs([
      "service", "install", "--root", ".", "--root", "..", "--port", "3210", "--relay", "cloudflare",
      "--data-dir", "./service-data", "--no-qr", "--server", "https://accounts.example.com",
    ]);
    expect(value.roots).toHaveLength(2);
    expect(value.port).toBe(3210);
    expect(value.relay).toBe("cloudflare");
    expect(value.dataDir).toBe(resolve(process.cwd(), "service-data"));
    expect(value.qr).toBe(false);
    expect(value.cloudServerUrl).toBe("https://accounts.example.com");
  });

  it("rejects missing service actions and options on non-install actions", () => {
    expect(() => parseArgs(["service"])).toThrow("service requires");
    expect(() => parseArgs(["service", "unknown"])).toThrow("service requires");
    expect(() => parseArgs(["service", "status", "--root", "."])).toThrow("does not accept options");
    expect(() => parseArgs(["service", "start", "--port", "3000"])).toThrow("does not accept options");
    expect(() => parseArgs(["service", "stop", "--local-only"])).toThrow("does not accept options");
  });

  it("parses update with an exact version or a read-only check", () => {
    expect(parseArgs(["update"]).updateVersion).toBeNull();
    expect(parseArgs(["update", "1.2.3", "--data-dir", "./data"])).toMatchObject({ command: "update", updateVersion: "1.2.3" });
    expect(parseArgs(["update", "1.2.3-preview.1"]).updateVersion).toBe("1.2.3-preview.1");
    expect(parseArgs(["update", "--check"]).updateCheckOnly).toBe(true);
    expect(parseArgs(["update", "--status"]).updateStatusOnly).toBe(true);
    expect(() => parseArgs(["update", "preview"])).toThrow("exact version");
    expect(() => parseArgs(["update", "1.2.3", "--check"])).toThrow("exact version");
    expect(() => parseArgs(["update", "1.2.3", "--status"])).toThrow("exact version");
    expect(() => parseArgs(["update", "--check", "--status"])).toThrow("exact version");
  });
});

describe("device authorization commands", () => {
  it("parses pairing, listing and individual/all revocation", () => {
    expect(parseArgs(["account", "login", "--server", "https://dots.example.com"])).toMatchObject({
      command: "account",
      accountAction: "login",
      cloudServerUrl: "https://dots.example.com",
    });
    expect(parseArgs(["account", "register", "--server", "https://dots.example.com"])).toMatchObject({
      command: "account",
      accountAction: "register",
      cloudServerUrl: "https://dots.example.com",
    });
    expect(parseArgs(["account", "status"]).accountAction).toBe("status");
    expect(parseArgs(["account", "login"])).toMatchObject({ command: "account", accountAction: "login" });
    expect(parseArgs(["account", "register"])).toMatchObject({ command: "account", accountAction: "register" });
    expect(() => parseArgs(["account", "unknown"])).toThrow("requires login");
    expect(parseArgs(["pair"]).command).toBe("pair");
    expect(parseArgs(["devices"]).command).toBe("devices");
    expect(parseArgs(["revoke", "--all"]).revokeAll).toBe(true);
    expect(parseArgs(["revoke", "12345678-1234-1234-1234-123456789abc"]).revokeDeviceId).toBe("12345678-1234-1234-1234-123456789abc");
    expect(() => parseArgs(["revoke"])).toThrow();
    expect(parseArgs(["pair", "--data-dir", "/tmp/device-test"]).dataDir).toBe("/tmp/device-test");
  });
});


it("restricts no-pairing test mode to explicit local foreground starts", () => {
  expect(parseArgs(["start", "--local-only", "--test-no-pairing"]).testNoPairing).toBe(true);
  expect(parseArgs([]).testNoPairing).toBeUndefined();
  for (const args of [["--test-no-pairing"], ["service", "install", "--local-only", "--test-no-pairing"], ["start", "--local-only", "--test-no-pairing", "--relay", "pinggy"]]) expect(() => parseArgs(args)).toThrow();
});

 it("keeps status/repair actions mutually exclusive and read-only status distinct", () => {
   expect(parseArgs(["codex-desktop", "--status"]).desktopSharingStatus).toBe(true);
   expect(parseArgs(["codex-desktop", "--repair"]).desktopRepair).toBe(true);
   for (const other of ["--restart", "--dry-run", "--setup", "--repair"]) {
     expect(() => parseArgs(["codex-desktop", "--status", other])).toThrow("cannot be combined");
   }
 });
