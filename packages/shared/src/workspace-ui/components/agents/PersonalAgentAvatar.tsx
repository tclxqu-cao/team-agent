import { Bot } from "lucide-react";

export default function PersonalAgentAvatar({ src, botId, connected }: { src?: string; botId?: string; connected?: boolean }) {
  let color = 0;
  if (botId) for (const character of botId) color = (color + character.charCodeAt(0)) % 4;
  const status = connected === undefined ? undefined : connected ? "已连接服务端" : "未连接服务端";
  return <span className="personal-agent-avatar" data-bot-color={botId ? color : undefined}
    aria-hidden={status ? undefined : true} data-connected={connected}>
    <Bot size={16} aria-hidden="true" />
    {src && <img key={src} src={src} alt="" draggable={false} onError={event => { event.currentTarget.hidden = true; }} />}
    {status && <span className="personal-agent-connection" title={status} role="img" aria-label={status} />}
  </span>;
}
