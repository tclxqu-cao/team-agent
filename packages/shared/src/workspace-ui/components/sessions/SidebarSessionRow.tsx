import type { ReactNode } from "react";
import { sessionPreviewText } from "@agent/core/browser";
import { CircleAlert, CircleHelp, LockKeyhole, Pin, Trash2 } from "lucide-react";
import type { SidebarSessionVisualState } from "../../lib/workspaces/sidebar-session-status";
import type { AgentType, SessionCompatibility } from "../../../contracts/agent-api";
import AgentBrandIcon from "../agents/AgentBrandIcon";
import SessionDisclosureButton from "./SessionDisclosureButton";
import SessionStatusDot from "./SessionStatusDot";
import { AGENT_LABELS } from "../../lib/agents/agent-catalog";
import { sessionDisplayTitle } from "../../lib/sessions/session-display-title";

export interface SidebarSessionRowModel {
  id: string;
  title: string;
  visualState: SidebarSessionVisualState;
  statusLabel: string;
  occupiedExternally: boolean;
  canDelete: boolean;
  active: boolean;
  child?: boolean;
  expanded?: boolean;
  compatibility?: SessionCompatibility;
  pinned?: boolean;
  agentType?: AgentType;
  workspacePath?: string;
  completedAt?: string;
}

export interface SidebarDeleteAnchor {
  top: number;
  left: number;
  width: number;
  height: number;
}

interface SidebarSessionRowProps {
  session: SidebarSessionRowModel;
  preview?: { text?: string; dateTime: string; time: string };
  /** 自定义预览头像块（用于 Bot / 群聊条目），默认使用 Agent 品牌图标 */
  previewAvatar?: ReactNode | ((status: ReactNode) => ReactNode);
  showCompactAgent?: boolean;
  deleteLabel?: string;
  onSelect(): void;
  onToggleChildren?(): void;
  onPin?(): void;
  onDelete?(anchor: SidebarDeleteAnchor): void;
}

export default function SidebarSessionRow({
  session,
  preview,
  previewAvatar,
  showCompactAgent = true,
  deleteLabel = "删除会话",
  onSelect,
  onToggleChildren,
  onPin,
  onDelete,
}: SidebarSessionRowProps) {
  const title = sessionDisplayTitle(session.title);
  const previewText = preview?.text ? sessionPreviewText(preview.text) : "";
  const pinMarker = session.pinned && !session.child && <Pin size={11} className="session-pin-marker" aria-label="已置顶" />;
  const status = <SessionStatusDot session={session} visualState={session.visualState} statusLabel={session.statusLabel} active={session.active} />;
  const agent = session.agentType && <span className="sidebar-session-agent" role="img" aria-label={AGENT_LABELS[session.agentType]} title={AGENT_LABELS[session.agentType]}>
    <AgentBrandIcon agentType={session.agentType} size={preview ? 22 : 18} />
  </span>;
  return (
    <div
      className={`sidebar-row sidebar-session-row${preview ? " sidebar-session-row--preview" : ""}${session.child ? " sidebar-session-row--child" : ""}${session.active ? " sidebar-row-active" : ""}`}
    >
      <button
        type="button"
        className="sidebar-session-button"
        onClick={onSelect}
        aria-pressed={session.active}
        title={[title, session.workspacePath].filter(Boolean).join("\n")}
      >
        {preview ? <>
          {typeof previewAvatar === "function" ? previewAvatar(status) : previewAvatar ?? <span className="session-preview-avatar" data-agent={session.agentType}>{agent}{status}</span>}
          <span className="session-preview-body">
            <span className="session-preview-heading">
              {pinMarker}
              <span className="sidebar-session-title">{title}</span>
              {preview.time && <time dateTime={preview.dateTime}>{preview.time}</time>}
            </span>
            <span className="session-preview-message" title={previewText || undefined}>{previewText || "暂无消息预览"}</span>
          </span>
        </> : <>
          {status}
          {pinMarker}
          <span className="sidebar-session-title">{title}</span>
          {showCompactAgent && agent}
        </>}
        {session.compatibility?.status === "checking" && (
          <span
            className="sidebar-session-compatibility"
            title={`Codex ${session.compatibility.producerVersion ?? "未知版本"} 会话兼容性待验证，打开会话时检查`}
            aria-label="会话兼容性待验证，打开会话时检查"
          >
            <CircleHelp size={13} aria-hidden="true" />
          </span>
        )}
        {session.compatibility?.status === "incompatible" && (
          <span
            className="sidebar-session-compatibility"
            title={session.compatibility.reason ?? "Codex 版本不兼容"}
            aria-label="Codex 版本不兼容"
          >
            <CircleAlert size={13} aria-hidden="true" />
          </span>
        )}
        {session.occupiedExternally && (
          <span
            className="sidebar-session-lock"
            title="原客户端正在使用，只读"
            aria-label="原客户端正在使用，只读"
          >
            <LockKeyhole size={13} aria-hidden="true" />
          </span>
        )}
      </button>
      {onToggleChildren && (
        <SessionDisclosureButton title={title} expanded={Boolean(session.expanded)} onToggle={onToggleChildren} />
      )}
      {onPin && !session.child && (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onPin();
          }}
          title={session.pinned ? "取消置顶" : "置顶会话"}
          aria-label={`${session.pinned ? "取消置顶" : "置顶会话"}：${title}`}
          aria-pressed={Boolean(session.pinned)}
          className={`sidebar-session-pin sidebar-row-action ui-icon-button ui-icon-button--small${session.pinned ? " sidebar-row-action--accent" : ""}`}
        >
          <Pin size={14} aria-hidden="true" />
        </button>
      )}
      {session.canDelete && onDelete && (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            const rect = event.currentTarget.getBoundingClientRect();
            onDelete({ top: rect.top, left: rect.left, width: rect.width, height: rect.height });
          }}
          title={deleteLabel}
          aria-label={`${deleteLabel}：${title}`}
          className="sidebar-session-delete sidebar-row-action ui-icon-button ui-icon-button--small ui-icon-button--danger"
        >
          <Trash2 size={14} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
