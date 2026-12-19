import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { digest, physicalPath } from "./native-files";

type Asset = { name: string; hash: string; executable: boolean };
export type Bundle = { root: string; files: Asset[] };
export const importedSkill = (base: string, name: string) => join(physicalPath(base), ".agent-data", "imported-skills", digest(name), "SKILL.md");

function fingerprint(path: string, name: string): Asset {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw new Error("技能附件不是普通文件或超过 16 MB");
  return { name, hash: createHash("sha256").update(readFileSync(path)).digest("hex"), executable: !!(stat.mode & 0o111) };
}

// Follow a shared skill root once. Never follow links inside a bundle.
export function skillBundle(file: string): Bundle {
  const root = dirname(physicalPath(file));
  const files: Asset[] = [];
  let size = 0;
  function visit(dir: string) {
    for (const item of readdirSync(join(root, dir), { withFileTypes: true })) {
      if (item.name.startsWith(".") || ["node_modules", "__pycache__", "venv"].includes(item.name)
        || /\.(pyc|bak|pem|key|p12|env|sqlite|db|log)$|^credentials\.json$/i.test(item.name)) continue;
      if (!dir && ["SKILL.md", "README.md", "LICENSE"].includes(item.name)) continue;
      const name = join(dir, item.name);
      const path = join(root, name);
      if (item.isDirectory()) { visit(name); continue; }
      if (item.isSymbolicLink()) throw new Error("技能含链接附件，请先检查目录");
      size += lstatSync(path).size;
      if (size > 48 * 1024 * 1024 || files.length >= 1024) throw new Error("技能附件超过 48 MB 或 1024 个文件");
      files.push(fingerprint(path, name));
    }
  }
  visit("");
  return { root, files: files.sort((a, b) => a.name.localeCompare(b.name)) };
}

export function planAssets(bundle: Bundle, dest: string, owned: (key: string) => string | null) {
  const root = dirname(dest);
  return bundle.files.flatMap(asset => {
    const path = join(root, asset.name);
    if (physicalPath(path) !== path) throw new Error("附件路径指向其他位置");
    const owner = "nativeAsset:" + digest(path);
    const before = existsSync(path) ? fingerprint(path, asset.name) : undefined;
    if (before && digest(before) === digest(asset)) return [];
    if (before && owned(owner) !== digest(before)) throw new Error("目标已有不同的技能附件");
    return [{ path, source: join(bundle.root, asset.name), asset, before, owner }];
  });
}

export function writeAssets(plans: ReturnType<typeof planAssets>, commit: () => void) {
  const undo: (() => void)[] = [];
  try {
    for (const { path, asset, before, source } of plans) {
      if (physicalPath(path) !== path || (before ? digest(fingerprint(path, asset.name)) !== digest(before) : existsSync(path)))
        throw new Error("附件已变化，请重新预览");
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const tmp = path + "." + randomUUID();
      try {
        writeFileSync(tmp, readFileSync(source), { flag: "wx", mode: 0o600 });
        chmodSync(tmp, asset.executable ? 0o700 : 0o600);
        if (digest(fingerprint(tmp, asset.name)) !== digest(asset)) throw new Error("源附件已变化");
        const backup = tmp + ".agentroam.bak";
        if (before) copyFileSync(path, backup);
        renameSync(tmp, path);
        undo.push(() => before ? renameSync(backup, path) : rmSync(path, { force: true }));
      } finally { rmSync(tmp, { force: true }); }
    }
    commit();
  } catch (error) {
    for (const restore of undo.reverse()) restore();
    throw error;
  }
}
