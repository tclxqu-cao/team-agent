import { SyncButton, useSettingsFilter } from "../settings/NativeSettings";
import { useCallback, useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { FileUp, Plus } from "lucide-react";
import { parseSkillMarkdown } from "@agent/core/browser";
import { isBrowserRuntime } from "../../web/webLayout";
import AppActionNotice, { type AppActionNoticeValue } from "../notifications/AppActionNotice";
import "../../styles/skill-settings.css";

interface Skill {
  name: string;
  description: string;
  triggers: string[];
  prompt?: string;
  filePath?: string;
  enabled?: boolean;
}

const emptySkill = (): Skill => ({ name: "", description: "", triggers: [], prompt: "" });
type SkillAction = "import" | "save" | "toggle" | "delete";

export default function SkillManager() {
  const matches = useSettingsFilter();
  const form = useRef<HTMLFormElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const busy = useRef(false);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [editing, setEditing] = useState<Skill | null>(null);
  const [isNew, setIsNew] = useState(false);
  const [notice, setNotice] = useState<AppActionNoticeValue | null>(null);
  const [triggersInput, setTriggersInput] = useState("");
  const [pending, setPending] = useState<SkillAction | null>(null);
  const browser = isBrowserRuntime();
  const editTarget = isNew ? null : editing?.name;

  const load = useCallback(async () => {
    const list = await window.agentApi.listSkills() as Skill[];
    setSkills(list);
    return list;
  }, []);

  useEffect(() => {
    void load().catch(() => setNotice({ type: "error", message: "无法读取技能列表" }));
  }, [load]);

  useEffect(() => {
    form.current?.scrollIntoView({ block: "nearest" });
  }, [isNew, editTarget]);

  function startDraft(skill: Skill, creating: boolean) {
    setEditing({ ...skill });
    setTriggersInput((skill.triggers ?? []).join(", "));
    setIsNew(creating);
    setNotice(null);
  }

  function cancelEdit() {
    setEditing(null);
    setIsNew(false);
  }

  async function runAction(action: SkillAction, operation: () => Promise<void>, errorMessage: string) {
    if (busy.current) return;
    busy.current = true;
    setPending(action);
    setNotice(null);
    try {
      await operation();
    } catch (error) {
      setNotice({ type: "error", message: error instanceof Error ? error.message : errorMessage });
    } finally {
      busy.current = false;
      setPending(null);
    }
  }

  function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editing) return;
    const name = editing.name.trim();
    if (!name) {
      setNotice({ type: "error", message: "名称不能为空" });
      return;
    }
    const nameKey = name.toLowerCase().replace(/\s+/g, "-");
    if (isNew && skills.some(skill => skill.name.toLowerCase().replace(/\s+/g, "-") === nameKey)) {
      setNotice({ type: "error", message: "技能名称已存在，请换一个名称" });
      return;
    }
    void runAction("save", async () => {
      await window.agentApi.saveSkill({
        name,
        description: editing.description,
        triggers: triggersInput.split(",").map(trigger => trigger.trim()).filter(Boolean),
        prompt: editing.prompt ?? "",
        filePath: editing.filePath ?? "",
      });
      cancelEdit();
      await load();
      setNotice({ type: "success", message: isNew ? "技能已创建" : "技能已保存" });
    }, "保存失败");
  }

  function handleDelete(name: string) {
    void runAction("delete", async () => {
      await window.agentApi.deleteSkill(name);
      if (editing?.name === name) cancelEdit();
      const list = await load();
      setNotice({ type: "success", message: list.some(skill => skill.name === name) ? "已移除自定义配置" : "技能已删除" });
    }, "删除失败");
  }

  function handleToggle(skill: Skill) {
    void runAction("toggle", async () => {
      await window.agentApi.setSkillEnabled(skill.name, skill.enabled === false);
      await load();
    }, "更新技能状态失败");
  }

  function handleImport() {
    if (browser) {
      picker.current?.click();
      return;
    }
    void runAction("import", async () => {
      const result = await window.agentApi.importSkill();
      if (!result) return;
      await load();
      setNotice({ type: "success", message: `已导入技能「${result.name}」` });
    }, "导入失败");
  }

  function readImportedSkill(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file) return;
    void runAction("import", async () => {
      const text = await file.text();
      if (!text.trim()) throw new Error("技能文件内容为空");
      const { name, description, triggers, prompt } = parseSkillMarkdown(text, file.name.replace(/\.(?:md|markdown)$/i, ""));
      startDraft({ name, description, triggers, prompt }, true);
      setNotice({ type: "info", message: "已读取文件，确认后保存" });
    }, "无法读取技能文件");
  }

  const feedback = <AppActionNotice notice={notice} onDismiss={setNotice} inline />;
  return (
    <div className="settings-page skill-settings">
      <header className="skill-settings__header">
        <div className="skill-settings__intro">
          <h2>技能管理</h2>
          <p className="settings-copy">配置触发词和提示词，让 Agent 自动激活专属技能。</p>
        </div>
        <div className="settings-actions skill-settings__toolbar">
          <button type="button" className="settings-button" onClick={handleImport} disabled={pending !== null}>
            <FileUp size={14} aria-hidden="true" />{pending === "import" ? "读取中…" : "导入技能"}
          </button>
          <button type="button" className="settings-button settings-button--primary" onClick={() => startDraft(emptySkill(), true)} disabled={pending !== null}>
            <Plus size={14} aria-hidden="true" />新建技能
          </button>
          {browser && <input ref={picker} type="file" accept=".md,.markdown,text/markdown" aria-label="选择技能 Markdown 文件" hidden onChange={readImportedSkill} />}
        </div>
      </header>

      {!editing && feedback}
      {editing && (
        <form ref={form} className="settings-card settings-fields skill-settings__editor" onSubmit={handleSave}>
          <h3>{isNew ? "新建技能" : "编辑技能"}</h3>
          <label className="settings-field">
            名称
            <input value={editing.name} disabled={!isNew || pending !== null} placeholder="如 meeting-notes"
              onChange={event => setEditing({ ...editing, name: event.currentTarget.value })} />
          </label>
          <label className="settings-field">
            描述
            <input value={editing.description} disabled={pending !== null} placeholder="简短说明这个技能的用途"
              onChange={event => setEditing({ ...editing, description: event.currentTarget.value })} />
          </label>
          <label className="settings-field">
            触发词（逗号分隔）
            <input value={triggersInput} disabled={pending !== null} placeholder="会议纪要, minutes"
              onChange={event => setTriggersInput(event.currentTarget.value)} />
          </label>
          <label className="settings-field">
            提示词
            <textarea value={editing.prompt ?? ""} disabled={pending !== null} rows={4}
              onChange={event => setEditing({ ...editing, prompt: event.currentTarget.value })} />
          </label>
          {feedback}
          <div className="settings-actions">
            <button type="submit" className="settings-button settings-button--primary" disabled={pending !== null}>
              {pending === "save" ? "保存中…" : "保存"}
            </button>
            <button type="button" className="settings-button" onClick={cancelEdit} disabled={pending !== null}>取消</button>
          </div>
        </form>
      )}

      <div className="settings-provider-list">
        {skills.length === 0 && !editing && <p className="settings-copy settings-card__empty">暂无技能</p>}
        {skills.filter(skill => matches(skill.name, skill.description)).map(skill => {
          const enabled = skill.enabled !== false;
          const builtin = skill.filePath?.startsWith("builtin://");
          return (
            <article key={skill.name} className="settings-card skill-settings__row">
              <div className="skill-settings__summary">
                <strong>{skill.name}</strong>
                {skill.description && <p>{skill.description}</p>}
                {skill.triggers?.length > 0 && <p>触发词：{skill.triggers.slice(0, 3).join(" · ")}{skill.triggers.length > 3 ? "…" : ""}</p>}
                {skill.prompt && <p className="skill-settings__prompt">{skill.prompt}</p>}
              </div>
              {builtin ? <span className="skill-settings__badge">系统内置</span> : (
                <button type="button" role="switch" className="skill-settings__switch" aria-label={`${skill.name} 启用状态`}
                  aria-checked={enabled} onClick={() => handleToggle(skill)} disabled={pending !== null}>
                  <span aria-hidden="true" />
                </button>
              )}
              {!builtin && <div className="settings-actions skill-settings__row-actions">
                <SyncButton id={skill.name} name={skill.name} />
                {!skill.filePath && <>
                <button type="button" className="settings-button" onClick={() => startDraft(skill, false)} disabled={pending !== null}>编辑</button>
                <button type="button" className="settings-button settings-button--danger" onClick={() => handleDelete(skill.name)} disabled={pending !== null}>删除</button></>}
              </div>}
            </article>
          );
        })}
      </div>
    </div>
  );
}
