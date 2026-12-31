"use client";

import { useId, useState } from "react";
import { Bot, Layers } from "lucide-react";
import type { WebConsoleHome } from "@agent/core/browser";
import "./default-home-settings.css";

const choices = [
  { value: "agents", title: "Agents 会话列表", description: "按电脑进入对应的会话列表", Icon: Layers },
  { value: "bots", title: "我的 Bot", description: "打开默认 Bot 的主会话", Icon: Bot },
] as const;

export default function DefaultHomeSettings({ value, onSave }: {
  value: WebConsoleHome;
  onSave(home: WebConsoleHome): Promise<void>;
}) {
  const inputName = useId();
  const [choice, setChoice] = useState(value);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);

  async function save() {
    setSaving(true);
    setMessage("");
    setFailed(false);
    try {
      await onSave(choice);
      setMessage("已保存，下次打开 AgentRoam 时生效。");
    } catch (cause) {
      setFailed(true);
      setMessage(cause instanceof Error ? cause.message : "保存失败，请重试。");
    } finally {
      setSaving(false);
    }
  }

  return <form className="default-home-settings" onSubmit={event => { event.preventDefault(); void save(); }}>
    <div className="default-home-settings__choices" role="radiogroup" aria-label="选择默认首页">
      {choices.map(({ value, title, description, Icon }) => <label key={value}>
        <Icon size={18} aria-hidden="true" />
        <span><strong>{title}</strong><small>{description}</small></span>
        <input type="radio" name={inputName} value={value} checked={choice === value} disabled={saving}
          onChange={() => { setChoice(value); setMessage(""); }} />
      </label>)}
    </div>
    <div className="default-home-settings__actions">
      <button type="submit" className="settings-button settings-button--primary" disabled={saving || choice === value}>
        {saving ? "保存中…" : "保存"}
      </button>
      {message && <span role={failed ? "alert" : "status"}>{message}</span>}
    </div>
  </form>;
}
