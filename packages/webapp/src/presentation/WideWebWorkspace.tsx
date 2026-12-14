import App from "@desktop/renderer/App";
import WebConsolePage from "../../../server/app/web/WebConsole";
import { announceWebappReady } from "./webapp-ready";
import "./wide-web-workspace.css";

export default function WideWebWorkspace() {
  return <WebConsolePage workspaceApp={App} onSharedWorkspaceReady={announceWebappReady} />;
}
