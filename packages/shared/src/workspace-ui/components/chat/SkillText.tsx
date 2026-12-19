import { Box } from "lucide-react";
import { Fragment, memo } from "react";
import { projectComposerSkills, type ComposerSkillProjection } from "../../lib/composer/composer-skill-labels";
import { messageSkillLabels, type MessageSkills } from "../../lib/composer/message-skills";

export function SkillText({ projection: { tokens, value }, mirror = false, limit = value.length }: {
  projection: ComposerSkillProjection;
  mirror?: boolean;
  limit?: number;
}) {
  const visible = limit < value.length ? tokens.filter(token => token.displayStart < limit) : tokens;
  return <>
    {visible.map((token, index) => (
      <Fragment key={token.start}>
        {value.slice(visible[index - 1]?.displayEnd ?? 0, token.displayStart)}
        <span className={mirror ? "composer-skill-name" : "composer-skill-name message-skill-name"}
          title={mirror ? undefined : token.command}>
          <Box size={16} strokeWidth={1.8} aria-hidden="true" />
          {mirror ? value.slice(token.displayStart, token.displayEnd) : <span>{token.label}</span>}
        </span>
      </Fragment>
    ))}
    {value.slice(visible.at(-1)?.displayEnd ?? 0, limit)}
    {value.length > limit && "…"}
    {mirror && value.endsWith("\n") && "\u200b"}
  </>;
}

export const UserMessageText = memo(function UserMessageText({ text, skills, limit }: {
  text: string;
  skills: MessageSkills;
  limit?: number;
}) {
  const labels = messageSkillLabels(text, skills);
  if (!labels.length) return limit !== undefined && text.length > limit ? text.slice(0, limit) + "…" : text;
  return <SkillText projection={projectComposerSkills(text, labels)} limit={limit} />;
});
