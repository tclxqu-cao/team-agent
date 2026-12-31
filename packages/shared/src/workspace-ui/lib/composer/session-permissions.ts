import type { ToolPermissionMode } from "../../../contracts/agent-api";

export const PERMISSION_OPTIONS: Array<{
  value: ToolPermissionMode;
  label: string;
  description: string;
}> = [
  { value: "request-approval", label: "请求批准", description: "编辑外部文件和使用互联网时始终询问" },
  { value: "auto-approval", label: "帮我批准", description: "仅对检测到的风险操作请求批准" },
  { value: "full-access", label: "完全访问权限", description: "可不受限制地访问互联网和你电脑上的任何文件" },
];

export function normalizePermissionMode(value: unknown): ToolPermissionMode {
  return PERMISSION_OPTIONS.some((option) => option.value === value)
    ? value as ToolPermissionMode
    : "full-access";
}
