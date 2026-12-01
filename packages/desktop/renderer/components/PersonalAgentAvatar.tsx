import { Bot } from "lucide-react";

export default function PersonalAgentAvatar({ src }: { src?: string }) {
  return <span className="personal-agent-avatar" aria-hidden="true">
    <Bot size={16} />
    {src && <img key={src} src={src} alt="" draggable={false} onError={event => { event.currentTarget.hidden = true; }} />}
  </span>;
}
