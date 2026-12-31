import type { ComponentProps } from "react";
import RemoteSettings from "@agent/remote-desktop/ui/desktop/DesktopLiveSettings";
import { useSettingsScope } from "../../settings/layout/SettingsScope";

export default function DesktopLiveSettings(props: Omit<ComponentProps<typeof RemoteSettings>, "api">) {
  const { api } = useSettingsScope();
  return <RemoteSettings {...props} api={api} />;
}
