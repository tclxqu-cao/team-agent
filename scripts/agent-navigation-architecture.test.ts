import { readFileSync, readdirSync } from "node:fs";
import { builtinModules } from "node:module";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));
const domainRoot = resolve(root, "packages/core/src/domain");
const nodeModules = new Set(builtinModules.map(name => name.replace(/^node:/, "")));

function dependencies(source: string): string[] {
  const file = ts.createSourceFile("module.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const result: string[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      result.push(node.moduleSpecifier.text);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      result.push(node.argument.literal.text);
    } else if (ts.isCallExpression(node) && (
      node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === "require")
    ) && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
      result.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return result;
}

describe("Agent navigation DDD boundaries", () => {
  it("checks side-effect imports, re-exports and dynamic process imports", () => {
    expect(dependencies('import "node:fs"; export { x } from "./port"; import("node:child_process"); require("path");'))
      .toEqual(["node:fs", "./port", "node:child_process", "path"]);
  });

  it.each([
    "packages/core/src/shared-kernel/agent-type.ts",
    "packages/core/src/domain/web-console/navigation-layout.ts",
  ])("keeps %s independent of infrastructure and browser state", path => {
    const source = readFileSync(resolve(root, path), "utf8");
    for (const dependency of dependencies(source)) {
      expect(dependency.startsWith("."), `${path}: ${dependency}`).toBe(true);
      const target = resolve(root, path, "..", dependency);
      expect(target.startsWith(domainRoot + sep), `${path}: ${dependency}`).toBe(true);
    }
    expect(source).not.toMatch(/\b(?:window|document|process|localStorage|sessionStorage)\b/);
  });

  it.each([
    "packages/shared/src/workspace-ui/App.tsx",
    "packages/shared/src/workspace-ui/components/workspaces/AgentWorkspaceHeader.tsx",
    "packages/shared/src/workspace-ui/components/workspaces/AgentWorkspaceSwitcher.tsx",
    "packages/shared/src/workspace-ui/components/chat/ChatHeaderActions.tsx",
    "packages/shared/src/workspace-ui/components/chat/ChatView.tsx",
    "packages/shared/src/workspace-ui/components/workspaces/HeaderActionMenu.tsx",
    "packages/shared/src/workspace-ui/stores/uiStore.ts",
    "packages/shared/src/workspace-ui/lib/composer/native-agent-run-prefs.ts",
    "packages/shared/src/web-console/shell/NavigationLayoutSwitcher.tsx",
    "packages/shared/src/web-console/shell/navigation-layout-preference.ts",
    "packages/webapp/src/presentation/web-shell-navigation.ts",
  ])("keeps native processes and protocol implementations out of %s", path => {
    for (const dependency of dependencies(readFileSync(resolve(root, path), "utf8"))) {
      expect(dependency.startsWith("node:") || nodeModules.has(dependency), `${path}: ${dependency}`).toBe(false);
      expect(dependency, path).not.toMatch(/(?:@agent\/native-runtime|native-runtime\/src|agent-runtime\/.*(?:client|adapter))/);
    }
  });

  it.each([
    "qoder/qoder-client", "qoder/qoder-runtime-adapter", "qoder/qoder-session-history",
    "zcode/zcode-client", "zcode/zcode-runtime-adapter", "zcode/zcode-model-progress",
    "workbuddy/workbuddy-client", "workbuddy/workbuddy-runtime-adapter", "transport/stdio-native-runtime-adapter",
    "transport/native-cli-command", "transport/native-rpc-client", "transport/native-stdio-channel",
    "acp/acp-cli-client", "acp/acp-cli-runtime-adapter", "acp/acp-attachments", "acp/acp-questions", "acp/acp-session-projection",
  ])("keeps %s behind the native-runtime boundary", name => {
    const path = `packages/agents/native-runtime/src/agent-runtime/${name}.ts`;
    for (const dependency of dependencies(readFileSync(resolve(root, path), "utf8"))) {
      expect(dependency, path).not.toMatch(/(?:^react(?:-dom)?(?:\/|$)|@agent\/(?:desktop|server|webapp)|(?:^|\/)packages\/(?:desktop|server|webapp)(?:\/|$))/);
      if (dependency.startsWith(".")) {
        const target = resolve(root, path, "..", dependency);
        for (const outer of ["desktop", "server", "webapp"]) {
          expect(target.startsWith(resolve(root, "packages", outer) + sep), `${path}: ${dependency}`).toBe(false);
        }
      }
    }
  });
});

describe("Shared and Core dependency direction", () => {
  it.each([
    "packages/agents/ca-agent/src/application",
    "packages/core/src/application",
    "packages/capabilities/remote-desktop/application",
    "packages/cloud/src",
  ])("keeps use cases independent of concrete adapters in %s", directory => {
    const base = resolve(root, directory);
    for (const file of readdirSync(base, { recursive: true, encoding: "utf8" })) {
      if (!/\.(?:tsx?|m?js)$/.test(file) || file.includes(".test.")) continue;
      const path = resolve(base, file);
      const layers = path.split(sep);
      const cloudDomain = directory === "packages/cloud/src" && layers.includes("domain");
      if (!cloudDomain && !layers.includes("application")) continue;
      const source = readFileSync(path, "utf8");
      if (cloudDomain) expect(source, file).not.toMatch(/\bprocess\s*\.\s*env\b/);
      for (const dependency of dependencies(source)) {
        if (cloudDomain) expect(dependency, file).not.toMatch(/^(?:node:)?(?:fs|os|child_process)(?:\/|$)/);
        if (!dependency.startsWith(".")) continue;
        const target = resolve(path, "..", dependency).split(sep);
        expect(target, file).not.toContain("infrastructure");
        if (cloudDomain) {
          expect(target, file).not.toContain("application");
          expect(target, file).not.toContain("interfaces");
        }
      }
    }
  });

  it("blocks concrete storage imports through the Core barrel in broker orchestration", () => {
    const base = resolve(root, "packages/agents/native-runtime/src/agent-runtime/broker");
    for (const file of ["runtime-coordinator.ts", "services.ts"]) {
      const source = readFileSync(resolve(base, file), "utf8");
      expect(source, file).not.toMatch(/\bSQLite\w+/);
      for (const dependency of dependencies(source)) {
        expect(dependency, file).not.toMatch(/^(?:@agent\/memory-providers|better-sqlite3)|(?:^|\/)infrastructure\//);
      }
    }
  });

  it.each([
    "session/unified-session-service.ts",
    "workspace/agent-workspace-index.ts",
    "broker/runtime-coordinator.ts",
    "broker/state.ts",
    "broker/session-projection.ts",
  ])("keeps storage, socket and Codex compatibility implementations out of %s", file => {
    const path = resolve(root, "packages/agents/native-runtime/src/agent-runtime", file);
    for (const dependency of dependencies(readFileSync(path, "utf8"))) {
      expect(dependency, file).not.toMatch(
        /^(?:node:)?(?:fs(?:\/|$)|net$)|(?:sqlite-state|socket-server|codex-runtime-adapter|codex-workspace-sessions|codex-session-compatibility|codex-session-disk-catalog)/,
      );
    }
  });

  it("keeps reusable client contracts and adapters independent from application packages", () => {
    const directory = resolve(root, "packages/shared/src");
    for (const file of readdirSync(directory, { recursive: true, encoding: "utf8" })) {
      if (!/\.tsx?$/.test(file) || file.includes(".test.")) continue;
      const path = resolve(directory, file);
      for (const dependency of dependencies(readFileSync(path, "utf8"))) {
        if (dependency.startsWith(".")) {
          const target = resolve(path, "..", dependency);
          for (const application of ["desktop", "server", "webapp"]) {
            expect(target.startsWith(resolve(root, "packages", application) + sep), `${file}: ${dependency}`).toBe(false);
          }
        }
        expect(dependency, file).not.toMatch(/^@agent\/(desktop|server|webapp)(?:\/|$)/);
      }
    }
  });

  it("keeps WebApp independent of desktop and server implementation modules", () => {
    const directory = resolve(root, "packages/webapp/src");
    const desktop = resolve(root, "packages/desktop") + sep;
    const server = resolve(root, "packages/server") + sep;
    for (const file of readdirSync(directory, { recursive: true, encoding: "utf8" })) {
      if (!/\.tsx?$/.test(file) || file.includes(".test.")) continue;
      const path = resolve(directory, file);
      for (const dependency of dependencies(readFileSync(path, "utf8"))) {
        expect(dependency, file).not.toMatch(/^@agent\/(desktop|server)(?:\/|$)/);
        if (dependency.startsWith(".")) {
          const target = resolve(path, "..", dependency);
          expect(target.startsWith(desktop) || target.startsWith(server), `${file}: ${dependency}`).toBe(false);
        }
      }
    }
  });

  it("keeps filesystem and browser transport implementations outside Core domain modules", () => {
    const outer = ["infrastructure", "bootstrap", "application"].map(layer => resolve(domainRoot, "..", layer) + sep);
    for (const file of readdirSync(domainRoot, { recursive: true, encoding: "utf8" })) {
      if (!file.endsWith(".ts") || file.includes(".test.")) continue;
      const path = resolve(domainRoot, file);
      const source = readFileSync(path, "utf8");
      expect(source, file).not.toMatch(/\b(?:window|document)[ \t]*\.[ \t]*[\w$]|\blocation[ \t]*\.[ \t]*assign\b/);
      for (const dependency of dependencies(source)) {
        if (dependency.startsWith(".")) {
          const target = resolve(path, "..", dependency);
          expect(outer.some(layer => target.startsWith(layer)), `${file}: ${dependency}`).toBe(false);
        } else {
          expect(dependency, file).not.toMatch(/^(?:node:)?(?:fs(?:\/|$)|child_process$|net$|https?$|os$|electron$|better-sqlite3$)/);
        }
      }
    }
  });
});

describe("Workspace package entry points", () => {
  it.each([
    ["desktop", ["main", "renderer", "scripts", "shared"]],
    ["server", ["app", "lib"]],
    ["webapp", ["src"]],
    ["cli", ["src"]],
  ] as const)("resolves production modules in %s through public package entry points", (pkg, directories) => {
    const packages = resolve(root, "packages");
    const own = resolve(packages, pkg) + sep;
    for (const directory of directories) {
      const source = resolve(own, directory);
      for (const file of readdirSync(source, { recursive: true, encoding: "utf8" })) {
        if (!/\.(?:tsx?|mjs|js)$/.test(file) || /(?:\.test\.|\.bench\.)/.test(file)) continue;
        const path = resolve(source, file);
        for (const specifier of dependencies(readFileSync(path, "utf8"))) {
          if (!specifier.startsWith(".")) continue;
          const target = resolve(path, "..", specifier);
          expect(target.startsWith(packages + sep) && !target.startsWith(own), `${pkg}/${directory}/${file}: ${specifier}`).toBe(false);
        }
      }
    }
  });
});
