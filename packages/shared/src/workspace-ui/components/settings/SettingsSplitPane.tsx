import { useId, type ReactNode } from "react";

export default function SettingsSplitPane({ label, toolbar, list, title, icon, actions, children }: {
  label: string;
  toolbar: ReactNode;
  list: ReactNode;
  title: string;
  icon: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const headingId = useId();
  return (
    <div className="settings-split" aria-label={label} role="group">
      <div className="settings-split__sidebar">
        <div className="settings-split__toolbar">{toolbar}</div>
        <div className="settings-split__list" role="group" aria-label={label + "列表"}>{list}</div>
      </div>
      <section className="settings-split__detail" aria-labelledby={headingId}>
        <div className="settings-split__heading">
          <h3 id={headingId}>{icon}<span>{title}</span></h3>
          {actions}
        </div>
        {children}
      </section>
    </div>
  );
}
