import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, extname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const configPath = fileURLToPath(new URL("../tsconfig.json", import.meta.url));
const diagnostics = {
  getCanonicalFileName: name => name,
  getCurrentDirectory: () => dirname(configPath),
  getNewLine: () => "\n",
};

function check(errors) {
  if (errors.length) throw new Error(ts.formatDiagnosticsWithColorAndContext(errors, diagnostics));
}

const config = ts.getParsedCommandLineOfConfigFile(configPath, {
  declarationMap: false,
  emitDeclarationOnly: true,
}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: error => check([error]) });
check(config.errors);
const program = ts.createProgram(config.fileNames, config.options);
check(ts.getPreEmitDiagnostics(program));

const declarations = new Map();
const output = program.emit(undefined, (name, source) => declarations.set(name, source));
check(output.diagnostics);

// SDK and host consumers resolve the bundled declarations from the tarball.
// Give extensionless imports JS suffixes for NodeNext consumers as well.
const coreEntry = resolve(config.options.outDir, "core/src/ca-runtime.js");
const printer = ts.createPrinter();
rmSync(config.options.outDir, { recursive: true, force: true });
for (const [name, source] of declarations) {
  const ast = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
  const result = ts.transform(ast, [context => {
    function visit(node) {
      if (ts.isStringLiteral(node) && isModuleSpecifier(node)) {
        if (node.text === "@agent/core") {
          const path = relative(dirname(name), coreEntry).split(sep).join("/");
          return ts.factory.createStringLiteral(path.startsWith(".") ? path : "./" + path);
        }
        if (node.text.startsWith(".") && !extname(node.text)) {
          const path = resolve(dirname(name), node.text);
          if (declarations.has(path + ".d.ts")) return ts.factory.createStringLiteral(node.text + ".js");
          if (declarations.has(resolve(path, "index.d.ts"))) {
            return ts.factory.createStringLiteral(node.text + "/index.js");
          }
        }
      }
      return ts.visitEachChild(node, visit, context);
    }
    return visit;
  }]);
  mkdirSync(dirname(name), { recursive: true });
  writeFileSync(name, printer.printFile(result.transformed[0]));
  result.dispose();
}

function isModuleSpecifier(node) {
  const parent = node.parent;
  if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) return parent.moduleSpecifier === node;
  return ts.isLiteralTypeNode(parent) && ts.isImportTypeNode(parent.parent) && parent.parent.argument === parent;
}
