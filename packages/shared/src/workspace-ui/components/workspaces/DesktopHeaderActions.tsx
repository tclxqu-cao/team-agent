import { useCallback, useState, type CSSProperties, type ReactNode } from "react";
import { SlidersHorizontal } from "lucide-react";
import { useDesktopHeaderStore } from "../../stores/desktopHeaderStore";
import type { WorkspaceHeaderAction } from "../../../workspace/WorkspaceHeaderAction";
import HeaderActionMenu from "./HeaderActionMenu";
import "../../styles/desktop-chat-header.css";

export type DesktopHeaderAction = WorkspaceHeaderAction;

export function DesktopHeaderPreferences({ actions }: { actions: DesktopHeaderAction[] }) {
  const pinned = useDesktopHeaderStore(state => state.pinned);
  const togglePinned = useDesktopHeaderStore(state => state.togglePinned);
  return <div className="desktop-header-menu__grid desktop-header-menu__preferences">
    {actions.filter(action => action.control && action.pinned === undefined).map(({ id, label }) => <label key={id}>
      <input type="checkbox" checked={pinned.includes(id)} onChange={() => togglePinned(id)} />
      <span>{label}</span>
    </label>)}
  </div>;
}

const GROUPS = [
  { id: "workspace", label: "工作区" },
  { id: "apps", label: "应用与设备" },
  { id: "settings", label: "" },
] as const;

export default function DesktopHeaderActions({ actions, engine, inWorkspaceTabs, pinsOnly = false }: {
  actions: DesktopHeaderAction[];
  engine?: ReactNode;
  inWorkspaceTabs?: boolean;
  pinsOnly?: boolean;
}) {
  const pinned = useDesktopHeaderStore(state => state.pinned);
  const [editing, setEditing] = useState(false);
  const stopEditing = useCallback(() => setEditing(false), []);
  const availableActions = actions.filter(action => Boolean(action.control));
  const topActions = [
    ...availableActions.filter(action => action.pinned === true),
    ...pinned.flatMap(id => availableActions.find(action => action.id === id && action.pinned === undefined) ?? []),
  ];
  const menuActions = availableActions.filter(action => !topActions.includes(action));

  if (!availableActions.length && !engine) return null;
  return <div className="desktop-header-actions">
    <div className="desktop-header-pins">
      {topActions.map(action => <div key={action.id} className="desktop-header-pin" data-header-action={action.id}>{action.control}</div>)}
    </div>
    {pinsOnly ? engine : <HeaderActionMenu onClose={stopEditing} aboveWorkspace={inWorkspaceTabs}>
      <div className="desktop-header-menu">
        <div className="desktop-header-menu__actions" hidden={editing}>
          {GROUPS.map(({ id, label }) => {
            const items = menuActions.filter(action => action.group === id);
            if (!items.length && !(id === "workspace" && engine)) return null;
            return <div key={id} className="desktop-header-menu__group" data-header-group={id}>
              {label && <div className="desktop-header-menu__heading">{label}</div>}
              <div className="desktop-header-menu__grid">
                {items.map(action => <div key={action.id} className="desktop-header-menu__item" data-header-action={action.id}
                  style={{ "--desktop-header-menu-label": JSON.stringify(action.label) } as CSSProperties}>{action.control}</div>)}
                {id === "workspace" && engine}
              </div>
            </div>;
          })}
        </div>
        {editing && <DesktopHeaderPreferences actions={availableActions} />}
        <button className="ui-quiet-button desktop-header-menu__customize" type="button"
          aria-expanded={editing} onClick={() => setEditing(value => !value)}>
          <SlidersHorizontal size={15} aria-hidden="true" />{editing ? "完成" : "自定义顶栏"}
        </button>
      </div>
    </HeaderActionMenu>}
  </div>;
}
