"use client";

import { Bot, CalendarDays, ChartPie, Globe, LayoutGrid, MessagesSquare, MonitorUp, SquareTerminal, UsersRound } from "lucide-react";
import "./workspace-tab-loading.css";

const tabLoading = {
  webapp: { icon: MessagesSquare, label: "AGENTS", message: "正在打开 Agents", caption: "正在准备会话与工作区" },
  bots: { icon: Bot, label: "MY BOTS", message: "正在打开 Bot", caption: "正在读取 Bot 与会话" },
  calendar: { icon: CalendarDays, label: "CALENDAR", message: "正在打开日历", caption: "正在读取日程与待办" },
  "model-quotas": { icon: ChartPie, label: "MODEL QUOTAS", message: "正在读取模型额度", caption: "正在查询账号与模型的剩余额度" },
  "session-dashboard": { icon: UsersRound, label: "AGENT COLLABORATION", message: "正在打开会话 Dashboard", caption: "正在核对运行会话与待决策事项" },
  "collaboration-dashboard": { icon: UsersRound, label: "AGENT COLLABORATION", message: "正在打开群聊列表", caption: "正在加载已保存的群聊" },
  collaboration: { icon: UsersRound, label: "AGENT COLLABORATION", message: "正在进入群聊", caption: "正在加载群成员与聊天记录" },
  "remote-desktop": { icon: MonitorUp, label: "REMOTE DESKTOP", message: "正在打开远程桌面", caption: "正在准备桌面与连接" },
  "remote-page": { icon: Globe, label: "REMOTE PAGE", message: "正在打开远程页面", caption: "正在连接页面" },
  flowstudio: { icon: Bot, label: "FLOW STUDIO", message: "正在打开 Flow Studio", caption: "即将进入你的创作空间" },
  aihub: { icon: LayoutGrid, label: "AI HUB", message: "正在打开 AI Hub", caption: "正在准备工作区" },
  terminal: { icon: SquareTerminal, label: "TERMINAL", message: "正在启动终端", caption: "正在连接终端会话" },
};

/** Use the same surface while loading a module, mounting its frame and reading initial data. */
export default function WorkspaceTabLoading({ tab, title, overlay = false }: {
  tab: keyof typeof tabLoading;
  title?: string;
  overlay?: boolean;
}) {
  const { icon: Icon, label, message, caption } = tabLoading[tab];
  return (
    <div className={overlay ? "workspace-tab-loading is-overlay" : "workspace-tab-loading"} role="status" aria-live="polite" aria-label={title ?? message}>
      <div className="tab-loader-art" aria-hidden="true">
        <div className="tab-loader-halo" />
        <div className="tab-loader-orbit orbit-outer"><i /></div>
        <div className="tab-loader-orbit orbit-inner"><i /></div>
        <div className="tab-loader-core"><Icon size={36} strokeWidth={1.5} /></div>
        <span className="tab-loader-node node-one" />
        <span className="tab-loader-node node-two" />
        <span className="tab-loader-node node-three" />
      </div>
      <div className="tab-loader-copy">
        <span className="tab-loader-label">{label}</span>
        <strong>{title ?? message}</strong>
        <span className="tab-loader-caption">{caption}</span>
      </div>
      <div className="tab-loader-track" aria-hidden="true"><span /></div>
    </div>
  );
}
