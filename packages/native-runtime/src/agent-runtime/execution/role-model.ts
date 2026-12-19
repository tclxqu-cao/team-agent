import { dirname } from "node:path";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { SQLiteAgentStore, SQLiteSettingsStore } from "@agent/core";
import type { RuntimeModelInfo } from "../types.js";

export async function roleModel(descriptor: string, ids: string[], list: () => Promise<RuntimeModelInfo[]>) {
  const root = dirname(dirname(dirname(realpathSync(descriptor))));
  const store = new SQLiteSettingsStore(root);
  const active = JSON.parse(store.get("activeAgentIds") || "[]");
  const agents = new SQLiteAgentStore(root);
  const profiles = new Set<string>();
  for (const id of ids) {
    const role = await agents.get(id);
    if (!role || !active.includes(id)) throw new Error("智能体已隐藏或不存在，请重新选择");
    if (role.capabilities.profileId) profiles.add(role.capabilities.profileId);
  }
  if (!profiles.size) return;
  if (profiles.size > 1) throw new Error("所选智能体指定了不同模型，请分开发送");
  const [id] = profiles;
  const profile = store.getAll().profiles.find(p => p.id === id);
  if (!profile) throw new Error("所选智能体的模型配置已删除");
  const key = "ar-" + createHash("sha256").update(JSON.stringify(id)).digest("hex").slice(0, 12);
  const models = (await list()).filter(m => m.id === profile.modelId);
  const model = models.find(m => m.providerID === key) ?? (models.length === 1 ? models[0] : undefined);
  if (!model) throw new Error("当前引擎没有唯一匹配的角色模型，请在智能体设置中选择跟随会话或同步模型");
  return { id: model.id, ...(model.providerID ? { providerID: model.providerID } : {}) };
}
