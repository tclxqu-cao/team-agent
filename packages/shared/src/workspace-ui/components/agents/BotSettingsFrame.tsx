import { useId, type FormEvent, type ReactNode } from "react";
import { Bot, X } from "lucide-react";
import SessionLoading from "../sessions/SessionLoading";
import "../../styles/settings-dialog.css";
import "../../styles/bot-settings.css";

export default function BotSettingsFrame<T extends string>({ titleId, title, mobile, profile, sections, active,
  onSelect, ready, busy, creating, notice, onRetry, onDismiss, onSave, children }: {
  titleId: string;
  title: string;
  mobile: boolean;
  profile?: ReactNode;
  sections: readonly { id: T; label: string }[];
  active: T;
  onSelect: (id: T) => void;
  ready: boolean;
  busy: boolean;
  creating?: boolean;
  notice?: { message: string; error?: boolean };
  onRetry: () => void;
  onDismiss: () => void;
  onSave: (event: FormEvent) => void;
  children: ReactNode;
}) {
  const formId = useId();
  const close = <button type="button" className="ui-icon-button app-settings__close" aria-label={"关闭" + title}
    disabled={busy} onClick={onDismiss}><X size={20} aria-hidden="true" /></button>;
  const cancel = <button type="button" disabled={busy} className="settings-button" onClick={onDismiss}>取消</button>;
  const save = <button type="submit" form={formId} className="settings-button settings-button--primary"
    disabled={busy || !ready}>{busy ? "处理中…" : creating ? "创建 Bot" : mobile ? "保存" : "保存设置"}</button>;
  const status = notice && <div className="bot-settings__notice">
    <p className="personal-agent-notice" data-error={notice.error} role={notice.error ? "alert" : "status"}>{notice.message}</p>
    {notice.error && !creating && <button className="settings-button" type="button" disabled={busy}
      onClick={onRetry}>{ready ? "重新加载设置" : "刷新"}</button>}
  </div>;

  return <>
    <header className="app-settings__header">
      {mobile ? <>{close}<h1 id={titleId}>{title}</h1>{save}</> : <>
        {profile ?? <h1 id={titleId}><Bot size={26} aria-hidden="true" />{title}</h1>}
        {close}
      </>}
    </header>
    {!mobile && <nav className="app-settings__nav" aria-label="Bot 设置分类">
      {sections.map(({ id, label }) => <button key={id} type="button"
        aria-current={active === id ? "page" : undefined} onClick={() => onSelect(id)}>{label}</button>)}
    </nav>}
    {mobile && status}
    <form key={mobile ? "mobile" : active} id={formId} className="app-settings__content bot-settings__form" onSubmit={onSave}>
      {ready ? children : !notice && <SessionLoading label="正在打开设置" />}
    </form>
    {!mobile && <footer className="app-settings__footer">{status}{cancel}{save}</footer>}
  </>;
}
