import { Bot } from "lucide-react";

export default function PersonalAgentAvatar({ src, botId }: { src?: string; botId?: string }) {
  let color = 0;
  if (botId) for (const character of botId) color = (color + character.charCodeAt(0)) % 4;
  return <span className="personal-agent-avatar" data-bot-color={botId ? color : undefined} aria-hidden="true">
    <Bot size={16} />
    {src && <img key={src} src={src} alt="" draggable={false} onError={event => { event.currentTarget.hidden = true; }} />}
  </span>;
}
