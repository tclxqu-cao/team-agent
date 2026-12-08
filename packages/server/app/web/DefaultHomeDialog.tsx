"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Bot, Layers, X } from "lucide-react";
import type { WebConsoleHome } from "../../../core/src/domain/web-console/default-home";

const choices = [
  { value: "agents", title: "Agents 会话列表", description: "按电脑进入对应的会话列表", Icon: Layers },
  { value: "bots", title: "我的 Bot", description: "打开默认 Bot 的主会话", Icon: Bot },
] as const;

export default function DefaultHomeDialog({ value, onSave, onClose }: {
  value: WebConsoleHome;
  onSave(home: WebConsoleHome): Promise<void>;
  onClose(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [choice, setChoice] = useState(value);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { if (element?.open) element.close(); };
  }, []);

  async function save() {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      await onSave(choice);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "保存失败，请重试。");
    } finally {
      setSaving(false);
    }
  }

  return <dialog ref={dialog} className="default-home-dialog" aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); if (!saving) onClose(); }}
    onClick={event => {
      if (saving || event.currentTarget !== event.target) return;
      const bounds = event.currentTarget.getBoundingClientRect();
      if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) onClose();
    }}>
    <form onSubmit={event => { event.preventDefault(); void save(); }}>
      <header>
        <div><h2 id={titleId}>默认首页</h2><p>下次打开 AgentRoam 时生效</p></div>
        <button className="default-home-close" type="button" aria-label="关闭默认首页设置" onClick={onClose} disabled={saving}><X size={18} /></button>
      </header>
      <div className="default-home-choices" role="radiogroup" aria-label="选择默认首页">
        {choices.map(({ value, title, description, Icon }) => <label key={value} className="default-home-choice">
          <Icon size={20} aria-hidden="true" />
          <span><strong>{title}</strong><small>{description}</small></span>
          <input type="radio" name="default-home" value={value} checked={choice === value} disabled={saving}
            onChange={() => setChoice(value)} />
        </label>)}
      </div>
      {error && <p role="alert" className="default-home-error">{error}</p>}
      <button type="submit" className="default-home-save" disabled={saving}>{saving ? "保存中…" : "保存"}</button>
    </form>
    <style>{styles}</style>
  </dialog>;
}

const styles = `
.default-home-dialog{box-sizing:border-box;width:min(400px,calc(100% - 28px));max-height:calc(100dvh - 28px);border:1px solid var(--ui-glass-border);border-radius:22px;padding:0;background:var(--ui-glass-menu);color:var(--ui-text);box-shadow:0 16px 52px #121b382b;font:14px/1.45 system-ui,sans-serif}
.default-home-dialog::backdrop{background:#17253655}
.default-home-dialog form{padding:18px}
.default-home-dialog header{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:15px}
.default-home-dialog h2{margin:0;font-size:19px;font-weight:650}
.default-home-dialog p{margin:4px 0 0;font-size:13px;color:var(--ui-muted-text)}
.default-home-close{width:34px;height:34px;display:grid;place-items:center;border:0;border-radius:9px;color:inherit;background:var(--ui-glass-cell);cursor:pointer}
.default-home-choices{display:grid;gap:8px}
.default-home-choice{display:flex;align-items:center;gap:11px;min-height:58px;padding:8px 11px;border:1px solid var(--ui-glass-border);border-radius:13px;background:var(--ui-glass-cell);cursor:pointer}
.default-home-choice:has(input:checked){border-color:var(--ui-tab-accent);background:color-mix(in srgb,var(--ui-tab-accent) 12%,var(--ui-glass-cell))}
.default-home-choice>svg{flex:none;color:var(--ui-tab-accent)}
.default-home-choice>span{flex:1;min-width:0}
.default-home-choice strong,.default-home-choice small{display:block}
.default-home-choice small{margin-top:2px;font-size:11px;color:var(--ui-muted-text)}
.default-home-choice input{width:17px;height:17px;accent-color:var(--ui-tab-accent)}
.default-home-save{display:block;width:100%;min-height:42px;margin-top:14px;border:0;border-radius:11px;background:var(--ui-tab-accent,#5267e8);color:var(--ui-tab-accent-text,#fff);font:650 14px system-ui,sans-serif;cursor:pointer}
.default-home-dialog button:disabled{cursor:default;opacity:.6}
.default-home-dialog .default-home-error{color:var(--ui-error);margin-top:9px}
@media(max-width:600px){
  .default-home-dialog{inset:auto 0 0;width:100%;max-width:none;margin:0;border-radius:24px 24px 0 0}
  .default-home-dialog form{padding-bottom:max(18px,env(safe-area-inset-bottom))}
}
`;
