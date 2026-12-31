// Only persist labels from this list. Request bodies may include secrets, prompts and tool arguments.
const businessWrites = new Map(Object.entries({
  createAgentDef: "新增智能体", updateAgentDef: "修改智能体", deleteAgentDef: "删除智能体",
  setActiveAgentDef: "切换智能体", mcpSave: "保存 MCP 服务", mcpDelete: "删除 MCP 服务",
  mcpSetEnabled: "切换 MCP 服务状态", saveSkill: "保存技能", deleteSkill: "删除技能",
  setSkillEnabled: "切换技能状态", importSkill: "导入技能", lspSave: "保存 LSP 服务",
  lspDelete: "删除 LSP 服务", lspSetEnabled: "切换 LSP 服务状态",
  saveMemoryEngine: "修改记忆引擎", importLegacy: "导入旧版配置",
}));
const botWrites = new Map([
  ["create-bot", "新增 Bot"], ["delete-bot", "删除 Bot"], ["configure", "修改 Bot"],
]);

function settingsOperations(body, previous) {
  const operations = [];
  if (Array.isArray(body.profiles)) {
    if (Array.isArray(previous?.profiles)) {
      const before = new Map(previous.profiles.map(profile => [profile.id, profile]));
      const after = new Map(body.profiles.map(profile => [profile?.id, profile]));
      if ([...before.keys()].some(id => !after.has(id))) operations.push("删除模型");
      if ([...after.keys()].some(id => !before.has(id))) operations.push("新增模型");
      const changed = [...after].some(([id, profile]) => {
        const old = before.get(id);
        if (!old || !profile) return false;
        return Object.keys(profile).some(key => profile[key] !== undefined &&
          JSON.stringify(profile[key]) !== JSON.stringify(old[key]));
      });
      if (changed || !operations.length) operations.push("修改模型");
    } else operations.push("保存模型配置");
  }
  if ("enabledSkills" in body || "enabledMCPServers" in body) operations.push("修改 Bot 默认设置");
  else if ("activeProfileId" in body && !("profiles" in body)) operations.push("切换默认模型");
  if ("activeAgentIds" in body) operations.push("修改启用的智能体");
  if ("taskNotifications" in body) operations.push("修改通知设置");
  if (["modelProvider", "modelId", "apiKey", "baseUrl", "reasoningEffort", "contextWindow"].some(key => key in body)) {
    operations.push("修改模型参数");
  }
  return operations.join("、") || "保存通用设置";
}

function operationFor(path, body, previous) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return;
  if (path === "/api/settings") return settingsOperations(body, previous);
  if (path === "/api/personal-agent") return botWrites.get(body.action);
  if (body.method === "mcpSave" && previous?.mcpIds && typeof body.args?.[0]?.id === "string") {
    return previous.mcpIds.includes(body.args[0].id) ? "修改 MCP 服务" : "新增 MCP 服务";
  }
  if (body.method === "nativeSettings") {
    if (body.args?.[0]?.action === "sync") return "同步原生配置";
    if (body.args?.[0]?.action === "import") return "导入原生配置";
  }
  return businessWrites.get(body.method);
}

const inspectPaths = new Set(["/api/settings", "/api/business", "/api/personal-agent"]);
const maxInspectionBytes = 1024 * 1024;

// Put the bytes back synchronously, before the stream emits "end". This lets the
// normal proxy forward the original request, including chunked and oversized bodies.
function peekBody(req) {
  const length = Number(req.headers["content-length"]);
  if (length === 0 || length > maxInspectionBytes) return null;
  const size = Number.isSafeInteger(length) && length > 0 ? length : maxInspectionBytes + 1;
  return new Promise(resolve => {
    function finish(body) {
      req.off("readable", inspect);
      req.off("close", closed);
      req.off("end", closed);
      resolve(body);
    }
    function closed() { finish(null); }
    function inspect() {
      const chunk = req.read(size);
      if (chunk === null) return;
      req.unshift(chunk);
      if (chunk.length > maxInspectionBytes) return finish(null);
      try { finish(JSON.parse(chunk.toString())); }
      catch { finish(null); }
    }
    req.once("close", closed);
    req.once("end", closed);
    req.on("readable", inspect);
    inspect();
  });
}

export async function observeConfiguration(req, res, path, record, readSettings) {
  const pathname = path.split("?", 1)[0];
  if (req.method === "PATCH" && pathname === "/api/settings/magpie/models") {
    res.once("finish", () => record("更新 Magpie 模型"));
    return;
  }
  if (req.method !== "POST" || !inspectPaths.has(pathname)) return;
  const body = await peekBody(req);
  let previous;
  if (readSettings && pathname === "/api/business" && body?.method === "mcpSave") {
    previous = await readSettings("mcp").catch(() => null);
  } else if (readSettings && pathname === "/api/settings" && Array.isArray(body?.profiles)) {
    previous = await readSettings("profiles").catch(() => null);
  }
  const operation = operationFor(pathname, body, previous) ?? (pathname === "/api/settings" ? "保存设置" : null);
  if (operation) res.once("finish", () => record(operation));
}
