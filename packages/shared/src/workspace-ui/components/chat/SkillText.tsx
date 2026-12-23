import { Box, FileText, Folder, Image, X } from "lucide-react";
import { Fragment, memo } from "react";
import { projectComposerSkills, type ComposerSkillProjection } from "../../lib/composer/composer-skill-labels";
import { messageSkillLabels, type MessageSkills } from "../../lib/composer/message-skills";

export function SkillText({ projection: { tokens, value }, mirror = false, limit = value.length, onRemoveReference }: {
  projection: ComposerSkillProjection;
  mirror?: boolean;
  limit?: number;
  onRemoveReference?: (token: ComposerSkillProjection["tokens"][number]) => void;
}) {
  const visible = limit < value.length ? tokens.filter(token => token.displayStart < limit) : tokens;
  const text = (content: string) => mirror ? <span aria-hidden="true">{content}</span> : content;
  return <>
    {visible.map((token, index) => {
      const Icon = token.referenceKind === "folder" ? Folder : token.referenceKind === "image" ? Image : FileText;
      const typeName = token.referenceKind === "folder" ? "文件夹" : token.referenceKind === "image" ? "图片" : "文件";
      return <Fragment key={token.start}>
        {text(value.slice(visible[index - 1]?.displayEnd ?? 0, token.displayStart))}
        {mirror && token.referenceKind ? (
          <span className="composer-reference-name" data-reference-kind={token.referenceKind}>
            <Icon className="composer-reference-icon" size={15} strokeWidth={1.8} aria-hidden="true" />
            <span aria-hidden="true">{value.slice(token.displayStart, token.displayEnd)}</span>
            {onRemoveReference && <button type="button" className="composer-reference-remove"
              aria-label={`移除${typeName} ${token.label}`} title={`移除${typeName} ${token.label}`}
              onMouseDown={event => event.preventDefault()} onClick={() => onRemoveReference(token)}>
              <X size={12} strokeWidth={2} aria-hidden="true" />
            </button>}
          </span>
        ) : (
          <span className={mirror ? "composer-skill-name" : "composer-skill-name message-skill-name"}
            aria-hidden={mirror || undefined} title={mirror ? undefined : token.command}>
            <Box size={16} strokeWidth={1.8} aria-hidden="true" />
            {mirror ? value.slice(token.displayStart, token.displayEnd) : <span>{token.label}</span>}
          </span>
        )}
      </Fragment>;
    })}
    {text(value.slice(visible.at(-1)?.displayEnd ?? 0, limit))}
    {value.length > limit && "…"}
    {mirror && value.endsWith("\n") && text("\u200b")}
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
