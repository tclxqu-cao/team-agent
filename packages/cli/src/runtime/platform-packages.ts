import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import type { PlatformTarget } from "../platform.js";
import { MINIMUM_NODE_VERSION, assertSupportedNodeVersion } from "../../bin/runtime-policy.mjs";

const CLI_PACKAGE_JSON: { version: string; optionalDependencies: Record<string, string> } = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
);

/**
 * CLI 自身版本。
 *
 * **唯一源头是 packages/cli/package.json 的 version** —— 发版时只改那一处，
 * 本文件、bin/node-preflight.mjs、tunnel/public-readiness.ts 全部自动跟随。
 */
export const AGENTROAM_VERSION: string = CLI_PACKAGE_JSON.version;

export const PLATFORM_DEPENDENCY_VERSIONS: Record<string, string> = CLI_PACKAGE_JSON.optionalDependencies;

export interface RuntimePackageManifest {
  packageVersion: string;
  target: PlatformTarget;
  schemaVersion: 2;
  minimumNodeVersion: string;
  nativeFiles: Record<string, string>;
}

export interface PlatformPackageSet {
  runtime: string;
  cloudflared: string;
  tailscale: string;
}

export const PLATFORM_PACKAGES: Partial<Record<PlatformTarget, PlatformPackageSet>> = {
  "darwin-arm64": {
    runtime: "agentroam-runtime-darwin-arm64",
    cloudflared: "agentroam-cloudflared-darwin-arm64",
    tailscale: "agentroam-tailscale-darwin-arm64",
  },
  "windows-amd64": {
    runtime: "agentroam-runtime-win32-x64",
    cloudflared: "agentroam-cloudflared-win32-x64",
    tailscale: "agentroam-tailscale-win32-x64",
  },
};

export interface ResolvedRuntimePackage {
  packageName: string;
  runtimeRoot: string;
  manifestPath: string;
  manifest: RuntimePackageManifest;
}

export function requirePlatformPackages(target: PlatformTarget): PlatformPackageSet {
  const packages = PLATFORM_PACKAGES[target];
  if (!packages) throw new Error(`AgentRoam packages are unavailable for ${target}`);
  return packages;
}

export function resolvePlatformRuntime(
  target: PlatformTarget,
  requireFromCli: NodeRequire = createRequire(import.meta.url),
): ResolvedRuntimePackage {
  const packageName = requirePlatformPackages(target).runtime;
  let manifestPath: string;
  let runtimePackageJson: string;
  try {
    manifestPath = requireFromCli.resolve(`${packageName}/manifest.json`);
    runtimePackageJson = requireFromCli.resolve(`${packageName}/runtime`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "MODULE_NOT_FOUND") {
      throw new Error(`AgentRoam runtime package missing for ${target}; reinstall agentroam@${AGENTROAM_VERSION}`);
    }
    throw error;
  }

  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Partial<RuntimePackageManifest>;
  if (
    manifest.packageVersion !== PLATFORM_DEPENDENCY_VERSIONS[packageName]
    || manifest.target !== target
    || manifest.schemaVersion !== 2
    || manifest.minimumNodeVersion !== MINIMUM_NODE_VERSION
    || !manifest.nativeFiles
    || typeof manifest.nativeFiles !== "object"
    || Array.isArray(manifest.nativeFiles)
  ) {
    throw new Error(`invalid AgentRoam runtime manifest: ${manifestPath}`);
  }
  assertSupportedNodeVersion();

  return {
    packageName,
    runtimeRoot: dirname(runtimePackageJson),
    manifestPath,
    manifest: manifest as RuntimePackageManifest,
  };
}

export function resolvePlatformTui(
  target: PlatformTarget,
  requireFromCli: NodeRequire = createRequire(import.meta.url),
): string {
  const packageName = requirePlatformPackages(target).runtime;
  try {
    const runtimeRoot = dirname(requireFromCli.resolve(`${packageName}/runtime`));
    return requireFromCli.resolve(resolve(runtimeRoot, "node_modules", "ca-agent", "dist", "terminal.js"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "MODULE_NOT_FOUND") {
      throw new Error(`CA terminal missing from the AgentRoam runtime for ${target}; reinstall agentroam@${AGENTROAM_VERSION}`);
    }
    throw error;
  }
}
