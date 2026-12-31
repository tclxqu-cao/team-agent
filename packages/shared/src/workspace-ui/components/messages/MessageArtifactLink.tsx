import { useConversationApi } from "../../lib/connection/ConversationApiContext";
import type { ReactNode } from "react";
import { requestArtifactFileContextMenu } from "../../lib/messages/artifact-file-context-menu";
import { MessageLinkActions, useMessageLinkActions } from "./MessageLinkActions";

export default function MessageArtifactLink({ path, label, line, purpose, onOpen, children }: {
  path: string;
  label: string;
  line?: number;
  purpose?: "source";
  onOpen(path: string, line?: number): void;
  children: ReactNode;
}) {
  const actions = useMessageLinkActions<HTMLButtonElement>();
  const location = line ? `${path}:${line}` : path;
  const locationLabel = line && !new RegExp(`(?::|#L)${line}(?:[-:][L]?\\d+)?$`, "i").test(label) ? `L${line}` : undefined;
  const conversationApi = useConversationApi();
  const displayedText = () => actions.trigger.current?.textContent || label;

  return <>
    <button
      ref={actions.trigger}
      type="button"
      className="chat-message-artifact-link"
      title={location}
      aria-label={line ? `预览 ${label}，第 ${line} 行` : purpose === "source" ? `打开来源文件 ${label}` : `打开交付物 ${label}`}
      {...actions.handlers}
      onClick={(event) => {
        if (actions.consumeClick(event)) return;
        if (line) onOpen(path, line);
        else onOpen(path);
      }}
      onContextMenu={(event) => actions.handlers.onContextMenu(event, () => {
        const pending = requestArtifactFileContextMenu(event, path, conversationApi?.showFileContextMenu, { label: displayedText(), line });
        void pending?.catch(actions.show);
        return Boolean(pending);
      })}
    >{children}{locationLabel && <small className="chat-artifact-line">{locationLabel}</small>}</button>
    {actions.open && <MessageLinkActions layerProps={actions.layerProps} title="文件链接" fieldLabel="文件路径"
      primary={{ label: "复制路径", value: location }}
      secondary={displayedText() === location ? undefined : { label: "复制链接文字", value: displayedText() }}
      onClose={actions.close} />}
  </>;
}
