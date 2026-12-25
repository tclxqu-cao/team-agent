import { relative, resolve, sep } from "node:path";

// Slim stdlib-only wiki memory component: ship only the core obsidian_wiki modules
// used by agentroam_service.py (capture -> ingest -> graph query). Web frameworks
// (FastAPI, uvicorn, MCP, pydantic) and unrelated CLI modules are never staged.
const coreFiles = new Set([
  "obsidian_wiki/__init__.py",
  "obsidian_wiki/agentroam_service.py",
  "obsidian_wiki/cache.py",
  "obsidian_wiki/clock.py",
  "obsidian_wiki/graph_analysis.py",
  "obsidian_wiki/graphrag.py",
  "obsidian_wiki/ingest_guard.py",
  "obsidian_wiki/links.py",
  "obsidian_wiki/memory.py",
  "obsidian_wiki/memory_transaction.py",
  "obsidian_wiki/page_names.py",
  "obsidian_wiki/provenance.py",
  "obsidian_wiki/snapshots.py",
  "obsidian_wiki/staging.py",
  "obsidian_wiki/temporal.py",
  "obsidian_wiki/trust.py",
  "obsidian_wiki/vault.py",
]);

export function wikiCoreFile(root, file) {
  const resolvedRoot = resolve(String(root));
  const resolvedFile = resolve(String(file));
  if (resolvedFile === resolvedRoot) return true;
  if (!resolvedFile.startsWith(resolvedRoot + sep)) return false;
  const name = relative(resolvedRoot, resolvedFile).split(sep).join("/");
  if (name === "obsidian_wiki") return true;
  return coreFiles.has(name);
}
