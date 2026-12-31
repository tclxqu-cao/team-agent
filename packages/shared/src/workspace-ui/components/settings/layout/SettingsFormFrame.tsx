import { useId, type FormEvent, type ReactNode } from "react";
import { Check, LoaderCircle, X, type LucideIcon } from "lucide-react";
import SessionLoading from "../../sessions/SessionLoading";
import "../../../styles/settings-dialog.css";
import "../../../styles/bot-settings.css";

export interface SettingsFormFrameProps<T extends string> {
  titleId: string;
  title: string;
  mobile: boolean;
  profile?: ReactNode;
  titleIcon?: ReactNode;
  categoriesLabel: string;
  sections: readonly { id: T; label: ReactNode; icon?: LucideIcon }[];
  active: T;
  onSelect: (id: T) => void;
  ready: boolean;
  busy: boolean;
  saveLabel: string;
  closeLabel?: string;
  busyLabel?: string;
  saveDisabled?: boolean;
  preserveSections?: boolean;
  noValidate?: boolean;
  notice?: { message: string; error?: boolean };
  onRetry?: () => void;
  onDismiss: () => void;
  onSave: (event: FormEvent<HTMLFormElement>) => void;
  children: ReactNode;
}

export default function SettingsFormFrame<T extends string>({
  titleId, title, mobile, profile, titleIcon, categoriesLabel, sections, active, onSelect, ready, busy,
  saveLabel, closeLabel = "关闭" + title, busyLabel = "处理中…", saveDisabled, preserveSections, noValidate,
  notice, onRetry, onDismiss, onSave, children,
}: SettingsFormFrameProps<T>) {
  const formId = useId();
  const close = <button type="button" className={mobile ? "bot-settings__action" : "ui-icon-button app-settings__close"}
    aria-label={closeLabel} disabled={busy} onClick={onDismiss}><X size={20} aria-hidden="true" /></button>;
  const submitLabel = busy ? busyLabel : saveLabel;
  const save = <button type="submit" form={formId} disabled={busy || !ready || saveDisabled}
    className={mobile ? "app-settings__header-action app-settings__header-action--save" : "settings-button settings-button--primary"}
    aria-label={mobile ? submitLabel : undefined} aria-busy={busy}>
    {!mobile ? submitLabel : busy ? <LoaderCircle size={19} aria-hidden="true" /> : <Check size={22} aria-hidden="true" />}
  </button>;
  const status = notice && <div className="bot-settings__notice">
    <p className="personal-agent-notice" data-error={notice.error} role={notice.error ? "alert" : "status"}>{notice.message}</p>
    {notice.error && onRetry && <button className="settings-button" type="button" disabled={busy}
      onClick={onRetry}>{ready ? "重新加载设置" : "刷新"}</button>}
  </div>;

  return <>
    {/* Keep mobile focus on the header when the dialog opens. */}
    <header className="app-settings__header" tabIndex={mobile ? -1 : undefined}>
      {mobile ? <>{close}<h1 id={titleId}>{title}</h1>{save}</> : <>
        {profile ?? <h1 id={titleId}>{titleIcon}{title}</h1>}
        {close}
      </>}
    </header>
    {!mobile && <nav className="app-settings__nav" aria-label={categoriesLabel}>
      {sections.map(({ id, label, icon: Icon }) => <button key={id} type="button"
        aria-current={active === id ? "page" : undefined} onClick={() => onSelect(id)}>
        {Icon && <Icon size={14} aria-hidden="true" />}{label}
      </button>)}
    </nav>}
    {mobile && status}
    <form key={mobile || preserveSections ? "settings" : active} id={formId} className="app-settings__content bot-settings__form"
      noValidate={noValidate} onSubmit={onSave}>
      {ready ? children : !notice && <SessionLoading label="正在打开设置" />}
    </form>
    {!mobile && <footer className="app-settings__footer">
      {status}<button type="button" disabled={busy} className="settings-button" onClick={onDismiss}>取消</button>{save}
    </footer>}
  </>;
}
