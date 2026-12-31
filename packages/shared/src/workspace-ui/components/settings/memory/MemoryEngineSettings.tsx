import { useSettingsScope } from "../layout/SettingsScope";
import type { AgentApi } from "../../../../contracts/agent-api";
import { useEffect, useId, useRef, useState } from "react";
import { Database, Folder, History, ListFilter, ScanText, Search, Sparkles, Waypoints } from "lucide-react";
import type { MemoryEngineId, MemoryEngineSettings as EngineSettings, MemoryEngineOptions, WikiRetrievalSettings } from "../../../../contracts/memory-engine-settings";
import { LOCAL_MEMORY_MODEL } from "../../../../contracts/memory-engine-settings";

const engineNames: Record<MemoryEngineId, string> = {
  openviking: "OpenViking",
  wiki: "Wiki",
  keyword: "关键词（SQLite）",
};

const wikiModels = [
  { field: "rerankModelPath", label: "重排模型", key: "rerank", Icon: ListFilter },
  { field: "queryExpansionModelPath", label: "查询扩写模型", key: "expansion", Icon: Search },
] as const;
const emptyWikiRetrieval: WikiRetrievalSettings = { rerankModelPath: "", queryExpansionModelPath: "" };

function automationSettings(settings: EngineSettings) {
  return { autoRecall: settings.autoRecall, autoExtract: settings.autoExtract,
    extractionProfileId: settings.extractionModelPath ? LOCAL_MEMORY_MODEL : settings.extractionProfileId,
    extractionModelPath: settings.extractionModelPath ?? "" };
}

async function waitForEngine(api: AgentApi, engine: MemoryEngineId, signal: AbortSignal): Promise<EngineSettings> {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    try {
      const current = await api.readMemoryEngineSettings(signal);
      if (current.activeEngine === engine && !current.restartRequired) return current;
    } catch {
      // Requests can fail until the launcher publishes the replacement gateway.
    }
    await new Promise(resolve => setTimeout(resolve, 750));
  }
  throw new Error("选择已保存，暂时无法确认网关是否已重启。");
}

export default function MemoryEngineSettings() {
  const { api } = useSettingsScope();
  const [settings, setSettings] = useState<EngineSettings>();
  const [selected, setSelected] = useState<MemoryEngineId>();
  const [paths, setPaths] = useState({ wikiVault: "", openVikingRoot: "" });
  const [embeddingModelPath, setEmbeddingModelPath] = useState("");
  const [wikiRetrieval, setWikiRetrieval] = useState(emptyWikiRetrieval);
  const modelListId = useId();
  const [automation, setAutomation] = useState({ autoRecall: true, autoExtract: false, extractionProfileId: null as string | null, extractionModelPath: "" });
  const [saving, setSaving] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const pending = useRef<AbortController>();
  useEffect(() => () => pending.current?.abort(), []);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const current = await api.readMemoryEngineSettings();
        if (!cancelled) {
          setSettings(current);
          setSelected(current.configuredEngine);
          setPaths({ wikiVault: current.wikiPaths.wikiVault, openVikingRoot: current.openVikingRoot });
          setWikiRetrieval(current.wikiRetrieval ?? emptyWikiRetrieval);
          setEmbeddingModelPath(current.embeddingModelPath ?? "");
          setAutomation(automationSettings(current));
        }
      } catch (error) {
        if (!cancelled) setError(error instanceof Error ? error.message : "无法获取记忆引擎配置");
      }
    }
    void load();
    return () => { cancelled = true; };
  }, [api]);

  async function save() {
    if (!selected || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setSaving(true);
    setError("");
    try {
      const options: MemoryEngineOptions = {};
      if (selected === "wiki" && !settings?.wikiPathsLocked) options.wikiVault = paths.wikiVault;
      if (selected === "wiki") options.wikiRetrieval = wikiRetrieval;
      if (selected === "wiki" && !settings?.embeddingModelLocked) options.embeddingModelPath = embeddingModelPath;
      if (selected === "openviking" && !settings?.openVikingRootLocked) options.openVikingRoot = paths.openVikingRoot;
      if (!settings?.autoRecallLocked) options.autoRecall = automation.autoRecall;
      if (!settings?.autoExtractLocked) options.autoExtract = automation.autoExtract;
      if (!settings?.extractionProfileLocked) {
        const local = automation.extractionProfileId === LOCAL_MEMORY_MODEL;
        options.extractionProfileId = local ? null : automation.extractionProfileId;
        options.extractionModelPath = local ? automation.extractionModelPath : "";
      }
      let current = await api.saveMemoryEngine(selected, options);
      if (controller.signal.aborted) return;
      setSettings(current);
      if (current.restartRequired) {
        setRestarting(true);
        current = await waitForEngine(api, current.configuredEngine, controller.signal);
      }
      if (controller.signal.aborted) return;
      setSettings(current);
      setSelected(current.configuredEngine);
      setPaths({ wikiVault: current.wikiPaths.wikiVault, openVikingRoot: current.openVikingRoot });
      setWikiRetrieval(current.wikiRetrieval ?? emptyWikiRetrieval);
      setEmbeddingModelPath(current.embeddingModelPath ?? "");
      setAutomation(automationSettings(current));
    } catch (error) {
      if (!controller.signal.aborted) setError(error instanceof Error ? error.message : "保存记忆引擎失败");
    } finally {
      pending.current = undefined;
      if (!controller.signal.aborted) {
        setSaving(false);
        setRestarting(false);
      }
    }
  }

  const disabled = !settings || !settings.restartSupported || saving;
  const root = selected === "wiki" && settings ? {
    key: "wikiVault" as const, label: "Wiki 根目录", locked: settings.wikiPathsLocked,
    configured: settings.wikiPaths.wikiVault, placeholder: settings.defaultWikiVault,
  } : selected === "openviking" && settings ? {
    key: "openVikingRoot" as const, label: "OpenViking 根目录", locked: settings.openVikingRootLocked,
    configured: settings.openVikingRoot, placeholder: settings.defaultOpenVikingRoot,
  } : undefined;
  const pathChanged = root && !root.locked && paths[root.key].trim() !== root.configured;
  const wikiModelsChanged = selected === "wiki" && wikiModels.some(({ field }) =>
    wikiRetrieval[field].trim() !== (settings?.wikiRetrieval?.[field] ?? ""));

  const embeddingChanged = selected === "wiki" && !settings?.embeddingModelLocked
    && embeddingModelPath.trim() !== (settings?.embeddingModelPath ?? "");

  const savedAutomation = settings && automationSettings(settings);
  const localModel = automation.extractionProfileId === LOCAL_MEMORY_MODEL;
  const automationChanged = savedAutomation && (automation.autoRecall !== savedAutomation.autoRecall
    || automation.autoExtract !== savedAutomation.autoExtract || automation.extractionProfileId !== savedAutomation.extractionProfileId
    || (localModel && automation.extractionModelPath.trim() !== savedAutomation.extractionModelPath));

  const engineNotices = settings && [
    !restarting && settings.restartRequired && `已保存 ${engineNames[settings.configuredEngine]} 的设置，等待网关重启后生效。`,
    !restarting && !settings.activeAvailable && `${engineNames[settings.activeEngine]} 暂不可用。`,
    !restarting && !settings.restartRequired && settings.autoExtract && !settings.autoExtractionEnabled && "自动提取尚未就绪。",
    settings.managedByEnvironment && "引擎由启动环境指定。",
    !settings.managedByEnvironment && !settings.restartSupported && "当前网关由外部进程管理。",
  ].filter(Boolean).join("");

  return (
    <section className="settings-group settings-memory-engine" aria-label="引擎设置">
      <div className="settings-actions">
        <label className="settings-field">
          <span><Database size={16} aria-hidden="true" />记忆引擎</span>
          <select value={selected ?? ""} disabled={disabled || settings?.managedByEnvironment} onChange={event => setSelected(event.target.value as MemoryEngineId)}>
            {!settings && <option value="">{error ? "状态不可用" : "正在读取…"}</option>}
            {Object.entries(engineNames).map(([engine, label]) => {
              const available = settings?.availableEngines.includes(engine as MemoryEngineId);
              return <option key={engine} value={engine} disabled={!available}>{label}{settings && !available ? "（未安装或连接）" : ""}</option>;
            })}
          </select>
        </label>
        <button className="settings-button settings-button--primary" type="button"
          disabled={disabled || (automation.autoExtract && localModel && !automation.extractionModelPath.trim())
            || (!pathChanged && !wikiModelsChanged && !embeddingChanged && !automationChanged && !settings?.restartRequired && selected === settings?.configuredEngine)} onClick={() => void save()}>
          {restarting ? "正在重启…" : saving ? "正在保存…" : "保存并重启"}
        </button>
      </div>
      {engineNotices && <p className="settings-copy" role="status">{engineNotices}</p>}
      {root && (
        <div className="settings-memory-engine__paths">
          <label className="settings-field">
            <span><Folder size={16} aria-hidden="true" />{root.label}</span>
            <input type="text" spellCheck={false} value={paths[root.key]} placeholder={root.placeholder}
              disabled={disabled || root.locked}
              title={root.locked ? "根目录由启动配置管理" : undefined}
              onChange={event => setPaths({ ...paths, [root.key]: event.target.value })} />
          </label>
        </div>
      )}
      {settings && selected === "wiki" && <label className="settings-field settings-wiki-embedding">
        <span><Waypoints size={16} aria-hidden="true" />向量模型</span>
        <input type="text" spellCheck={false} list={`${modelListId}-embedding`} value={embeddingModelPath}
          placeholder={settings.embeddingModelName || "默认 EmbeddingGemma，或填写本地 GGUF"}
          disabled={disabled || settings.embeddingModelLocked}
          onChange={event => setEmbeddingModelPath(event.target.value)} />
        <datalist id={`${modelListId}-embedding`}>{settings.wikiLocalModelFiles?.embedding?.map(path =>
          <option key={path} value={path} label={path.split(/[\\/]/).at(-1)} />
        )}</datalist>
      </label>}
      {settings && selected === "wiki" && <div className="settings-wiki-models">
        {wikiModels.map(({ field, label, key, Icon }) => {
          const list = `${modelListId}-${key}`;
          const unavailable = settings.activeEngine === "wiki" && !settings.restartRequired && settings.wikiRetrieval?.[field]
            && !settings.wikiRetrievalAvailable?.[key];
          return <label key={field} className="settings-field">
            <span><Icon size={16} aria-hidden="true" />{label}</span>
            <input type="text" spellCheck={false} list={list} value={wikiRetrieval[field]} placeholder="未启用，选择或填写本地 GGUF" disabled={disabled}
              title={unavailable ? "模型暂不可用" : undefined}
              onChange={event => setWikiRetrieval({ ...wikiRetrieval, [field]: event.target.value })} />
            <datalist id={list}>{settings.wikiLocalModelFiles?.[key]?.map(path => <option key={path} value={path}
              label={path.split(/[\\/]/).at(-1)} />)}</datalist>
          </label>;
        })}
      </div>}
      {settings && <div className="settings-memory-engine__automation">
        <label className="settings-row">
          <History size={18} aria-hidden="true" /><span>自动召回</span>
          <input type="checkbox" role="switch" className="settings-switch" aria-label="自动召回"
            checked={automation.autoRecall} disabled={disabled || settings.autoRecallLocked}
            onChange={event => setAutomation({ ...automation, autoRecall: event.target.checked })} />
        </label>
        <label className="settings-row">
          <ScanText size={18} aria-hidden="true" /><span>自动提取</span>
          <input type="checkbox" role="switch" className="settings-switch" aria-label="自动提取"
            checked={automation.autoExtract} disabled={disabled || settings.autoExtractLocked}
            onChange={event => setAutomation({ ...automation, autoExtract: event.target.checked })} />
        </label>
        {automation.autoExtract && !settings.extractionProfileLocked && (
          <label className="settings-field">
            <span><Sparkles size={16} aria-hidden="true" />提取模型</span>
            <select value={automation.extractionProfileId ?? ""} disabled={disabled}
              onChange={event => setAutomation({ ...automation, extractionProfileId: event.target.value || null })}>
              <option value="">{settings.extractionModelConfigured && !settings.extractionProfileId && !settings.extractionModelPath
                ? "使用已配置的提取模型" : "选择模型"}</option>
              {settings.extractionProfiles.map(profile => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
              <option value={LOCAL_MEMORY_MODEL}>本地 GGUF 文件</option>
            </select>
          </label>
        )}
        {automation.autoExtract && !settings.extractionProfileLocked && localModel && (
          <label className="settings-field">
            <span><Folder size={16} aria-hidden="true" />模型文件</span>
            <input type="text" spellCheck={false} value={automation.extractionModelPath} placeholder="/path/to/model.gguf" disabled={disabled}
              onChange={event => setAutomation({ ...automation, extractionModelPath: event.target.value })} />
          </label>
        )}
      </div>}
      {error && <p className="settings-copy settings-memory-engine__error" role="alert">{error}</p>}
    </section>
  );
}
