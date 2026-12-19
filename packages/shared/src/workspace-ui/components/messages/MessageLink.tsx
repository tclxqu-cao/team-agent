import type { ReactNode } from "react";
import { isPlainWebLinkClick, requestTaskPaneWebLink } from "../../lib/workspaces/task-pane-web-links";
import { MessageLinkActions, useMessageLinkActions } from "./MessageLinkActions";

/** Empty task panes may claim navigation. Desktop links also have a native browser menu. */
export default function MessageLink({ href, children, code = false }: { href: string; children: ReactNode; code?: boolean }) {
  const actions = useMessageLinkActions<HTMLAnchorElement>();
  return <>
    <a ref={actions.trigger} className={`chat-message-link${code ? " chat-message-link--code" : ""}`} href={href} target="_blank"
      rel="noopener noreferrer" title="右键或长按查看更多链接操作" {...actions.handlers}
      onContextMenu={(event) => actions.handlers.onContextMenu(event, () => {
        const showMenu = window.agentApi?.showLinkContextMenu;
        if (!showMenu) return false;
        void showMenu(href).catch(actions.show);
        return true;
      })}
      onClick={(event) => {
        if (actions.consumeClick(event)) return;
        if (isPlainWebLinkClick(event) && requestTaskPaneWebLink(href)) event.preventDefault();
      }}
    >{children}</a>
    {actions.open && <MessageLinkActions layerProps={actions.layerProps} title="链接地址" fieldLabel="原始链接地址"
      primary={{ label: "复制地址", value: href }} onClose={actions.close} />}
  </>;
}
