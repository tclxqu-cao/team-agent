import { homedir } from "node:os";
import { resolve } from "node:path";
import { isIPv4 } from "node:net";
import { parseAgentRoamVersion } from "./update/update-channel.js";
import type { AccountAction } from "./account/cloud-account.js";

export type RelayMode = "auto" | "cloudflare" | "pinggy" | "custom" | "self-hosted";
export type CliCommand = "start" | "doctor" | "version" | "service" | "unlock-service" | "update" | "update-worker" | "pair" | "devices" | "revoke" | "approvals" | "approve" | "deny" | "lock" | "unlock" | "audit" | "codex-desktop" | "desktop" | "mesh" | "account";
export type DesktopAction = "authorize" | "status" | "disable";
export type MeshAction = "status" | "onboard" | "offboard" | "qr" | "nodes";
export type ServiceAction = "install" | "start" | "stop" | "status" | "url" | "logs" | "restart" | "uninstall";
export type UnlockServiceAction = "install" | "uninstall" | "status";

export interface CliOptions {
  command: CliCommand;
  serviceAction: ServiceAction | null;
  unlockServiceAction: UnlockServiceAction | null;
  roots: string[];
  port: number | null;
  relay: RelayMode;
  tunnelCommand: string | null;
  relayUrl?: string;
  localOnly: boolean;
  testNoPairing?: boolean;
  qr: boolean;
  dataDir: string;
  revokeDeviceId?: string | null;
  revokeAll?: boolean;
  approvalRequestId?: string;
  approvalPhrase?: string;
  pairingUrl?: string;
  pairingVia?: string;
  pairingListRoutes?: boolean;
  updateVersion?: string | null;
  updateCheckOnly?: boolean;
  updateStatusOnly?: boolean;
  updateStateFile?: string | null;
  desktopDryRun?: boolean;
  desktopRestart?: boolean;
  desktopSetup?: boolean;
  desktopSharingStatus?: boolean;
  desktopRepair?: boolean;
  desktopAction?: DesktopAction;
  meshAction?: MeshAction;
  meshNodeName?: string;
  accountAction?: AccountAction;
  cloudServerUrl?: string;
}

export function parseArgs(argv: string[]): CliOptions {
  const values = [...argv];
  let command: CliOptions["command"] = "start";
  if (values[0] && ["start", "doctor", "version", "service", "unlock-service", "update", "update-worker", "pair", "devices", "revoke", "approvals", "approve", "deny", "lock", "unlock", "audit", "codex-desktop", "desktop", "mesh", "account"].includes(values[0])) {
    command = values.shift() as CliOptions["command"];
  }
  let serviceAction: ServiceAction | null = null;
  let unlockServiceAction: UnlockServiceAction | null = null;
  let desktopAction: DesktopAction | undefined;
  let meshAction: MeshAction | undefined;
  let accountAction: AccountAction | undefined;
  if (command === "account") {
    const action = values.shift();
    if (!action || !["login", "register", "status", "logout"].includes(action)) throw cliError("account requires login, register, status, or logout");
    accountAction = action as AccountAction;
  }
  if (command === "mesh") {
    const action = values.shift();
    if (!action || !["status", "onboard", "offboard", "qr", "nodes"].includes(action)) {
      throw cliError("mesh requires status, onboard, offboard, qr, or nodes");
    }
    meshAction = action as MeshAction;
  }
  if (command === "desktop") {
    const action = values.shift();
    if (!action || !["authorize", "status", "disable"].includes(action)) throw cliError("desktop requires authorize, status, or disable");
    desktopAction = action as DesktopAction;
  }
  if (command === "service") {
    const action = values.shift();
    if (!action || !(["install", "start", "stop", "status", "url", "logs", "restart", "uninstall"] as string[]).includes(action)) {
      throw cliError("service requires install, start, stop, status, url, logs, restart, or uninstall");
    }
    serviceAction = action as ServiceAction;
    if (serviceAction !== "install" && values.length > 0) {
      throw cliError(`service ${serviceAction} does not accept options`);
    }
  }
  if (command === "unlock-service") {
    const action = values.shift();
    if (!action || !(["install", "uninstall", "status"] as string[]).includes(action) || values.length > 0) {
      throw cliError("unlock-service requires install, uninstall, or status and accepts no options");
    }
    unlockServiceAction = action as UnlockServiceAction;
  }
  let revokeDeviceId: string | null = null;
  let revokeAll = false;
  if (command === "revoke") {
    const device = values.shift();
    if (device === "--all") revokeAll = true;
    else if (device && /^[a-f0-9-]{36}$/.test(device)) revokeDeviceId = device;
    else throw cliError("revoke requires a device ID or --all");
  }
  let approvalRequestId: string | undefined;
  if (command === "approve" || command === "deny") {
    approvalRequestId = values.shift();
    if (!approvalRequestId || !/^[a-f0-9-]{36}$/.test(approvalRequestId)) throw cliError(`${command} requires a request ID`);
  }
  let updateVersion: string | null = null;
  let updateStateFile: string | null = null;
  if (command === "update" && values[0] && !values[0].startsWith("--")) updateVersion = values.shift()!;
  if (command === "update-worker") {
    const stateFile = values.shift();
    if (!stateFile || values.length > 0) throw cliError("update-worker requires one state file");
    updateStateFile = resolve(stateFile);
  }
  const options: CliOptions = {
    command,
    serviceAction,
    unlockServiceAction,
    roots: [],
    port: null,
    relay: "auto",
    tunnelCommand: null,
    localOnly: false,
    qr: true,
    dataDir: resolve(homedir(), ".agentroam"),
    ...(command === "revoke" ? { revokeDeviceId, revokeAll } : {}),
    ...(approvalRequestId ? { approvalRequestId } : {}),
    updateVersion,
    updateStateFile,
    ...(desktopAction ? { desktopAction } : {}),
    ...(meshAction ? { meshAction } : {}),
    ...(accountAction ? { accountAction } : {}),
  };

  for (let index = 0; index < values.length && command !== "update-worker"; index++) {
    const arg = values[index];
    if (command === "desktop" && !["--data-dir", "--help", "-h"].includes(arg!)) {
      throw cliError("desktop accepts only --data-dir");
    }
    if (command === "mesh" && !["--data-dir", "--node-name", "--no-qr", "--help", "-h"].includes(arg!)) {
      throw cliError("mesh accepts only --data-dir, --node-name and --no-qr");
    }
    if (command === "codex-desktop" && !["--restart", "--dry-run", "--setup", "--status", "--repair", "--data-dir", "--help", "-h"].includes(arg!)) {
      throw cliError("codex-desktop accepts only --setup, --restart, --dry-run, --status, --repair and --data-dir");
    }
    if (command === "account" && !["--server", "--data-dir", "--help", "-h"].includes(arg!)) {
      throw cliError("account accepts only --server and --data-dir");
    }
    const next = () => {
      const value = values[++index];
      if (!value) throw cliError(`missing value for ${arg}`);
      return value;
    };
    if (arg === "--check" && command === "update") options.updateCheckOnly = true;
    else if (arg === "--status" && command === "update") options.updateStatusOnly = true;
    else if (arg === "--restart" && command === "codex-desktop") options.desktopRestart = true;
    else if (arg === "--dry-run" && command === "codex-desktop") options.desktopDryRun = true;
    else if (arg === "--status" && command === "codex-desktop") options.desktopSharingStatus = true;
    else if (arg === "--repair" && command === "codex-desktop") options.desktopRepair = true;
    else if (arg === "--setup" && command === "codex-desktop") options.desktopSetup = true;
    else if (arg === "--setup-codex-desktop" && command === "service" && serviceAction === "install") options.desktopSetup = true;
    else if (arg === "--url" && command === "pair") options.pairingUrl = next();
    else if (arg === "--list-routes" && command === "pair") options.pairingListRoutes = true;
    else if (arg === "--via" && command === "pair") {
      const via = next();
      if (!["self-hosted", "cloudflare", "lan", "tailscale", "vpn", "headscale"].includes(via) && !isIPv4(via)) throw cliError("pair --via requires self-hosted, cloudflare, lan, tailscale, vpn, headscale or a local IPv4 address");
      options.pairingVia = via;
    }
    else if (arg === "--node-name" && command === "mesh") {
      const name = next();
      if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(name)) throw cliError("node name must be 1-63 letters, digits or hyphens and cannot start or end with a hyphen");
      options.meshNodeName = name;
    }
    else if (arg === "--server" && command === "account") options.cloudServerUrl = next();
    else if (arg === "--root") options.roots.push(resolve(next()));
    else if (arg === "--port") {
      const port = Number(next());
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw cliError("port must be 1-65535");
      options.port = port;
    } else if (arg === "--relay") {
      const relay = next();
      if (!(["auto", "cloudflare", "pinggy", "custom", "self-hosted"] as string[]).includes(relay)) {
        throw cliError("relay must be auto, cloudflare, pinggy, custom, or self-hosted");
      }
      options.relay = relay as RelayMode;
    } else if (arg === "--relay-url") options.relayUrl = next();
    else if (arg === "--tunnel-command") options.tunnelCommand = next();
    else if (arg === "--data-dir") options.dataDir = resolve(next());
    else if (arg === "--phrase" && command === "approve") options.approvalPhrase = next();
    else if (arg === "--local-only") options.localOnly = true;
    else if (arg === "--test-no-pairing") options.testNoPairing = true;
    else if (arg === "--no-qr") options.qr = false;
    else if (arg === "--help" || arg === "-h") throw Object.assign(new Error("help"), { exitCode: 0 });
    else throw cliError(`unknown argument: ${arg}`);
  }

  if (command === "approve" && !options.approvalPhrase) throw cliError("approve requires --phrase matching the phone");
  if (command === "account" && (options.accountAction === "login" || options.accountAction === "register") && !options.cloudServerUrl) {
    throw cliError(`account ${options.accountAction} requires --server https://your-server`);
  }
  if (command === "codex-desktop" && options.desktopSetup && (options.desktopRestart || options.desktopDryRun)) {
    throw cliError("--setup cannot be combined with --restart or --dry-run");
  }

  if (command === "codex-desktop" && (options.desktopSharingStatus || options.desktopRepair)
    && [options.desktopSharingStatus, options.desktopRepair, options.desktopSetup, options.desktopRestart, options.desktopDryRun].filter(Boolean).length !== 1) {
    throw cliError("--status and --repair cannot be combined with other desktop actions");
  }

  if (command === "update" && (
    (updateVersion && (!parseAgentRoamVersion(updateVersion) || options.updateCheckOnly || options.updateStatusOnly))
    || (options.updateCheckOnly && options.updateStatusOnly)
  )) {
    throw cliError("update accepts --check, --status or an exact version (X.Y.Z or X.Y.Z-preview.N)");
  }

  if (options.testNoPairing && (command !== "start" || !options.localOnly || options.tunnelCommand || options.relayUrl || options.relay !== "auto")) throw cliError("--test-no-pairing requires start --local-only and cannot use a tunnel or background service");

  if ((options.pairingVia || options.pairingListRoutes) && (options.pairingUrl || !options.qr || (options.pairingVia && options.pairingListRoutes))) {
    throw cliError("pair --via and --list-routes cannot be combined with each other, --url or --no-qr");
  }
  if (!options.roots.length) options.roots = [process.cwd()];
  if (options.relay === "custom" && !options.tunnelCommand) throw cliError("--relay custom requires --tunnel-command");
  return options;
}

function cliError(message: string): Error {
  return Object.assign(new Error(message), { exitCode: 2 });
}
