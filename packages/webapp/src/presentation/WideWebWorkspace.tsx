import App from "@agent/shared/workspace-ui/App";
import WebConsolePage from "@agent/shared/web-console";
import { announceWebappReady } from "./webapp-ready";
import "./wide-web-workspace.css";

export default function WideWebWorkspace() {
  return <WebConsolePage workspaceApp={App} onSharedWorkspaceReady={announceWebappReady} />;
}
