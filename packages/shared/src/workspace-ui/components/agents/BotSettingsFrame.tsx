import { Bot } from "lucide-react";
import SettingsFormFrame, { type SettingsFormFrameProps } from "../settings/layout/SettingsFormFrame";

type BotSettingsFrameProps<T extends string> = Omit<SettingsFormFrameProps<T>,
  "titleIcon" | "categoriesLabel" | "saveLabel" | "onRetry"> & {
  creating?: boolean;
  onRetry: () => void;
};

export default function BotSettingsFrame<T extends string>({ creating, onRetry, ...props }: BotSettingsFrameProps<T>) {
  return <SettingsFormFrame {...props} titleIcon={<Bot size={26} aria-hidden="true" />}
    categoriesLabel="Bot 设置分类" saveLabel={creating ? "创建 Bot" : props.mobile ? "保存" : "保存设置"}
    onRetry={creating ? undefined : onRetry} />;
}
