import { isPageActive } from "@agent/shared/workspace-ui/lib/connection/page-activity";
import { setWorkspaceStorageScope } from "@agent/shared/workspace-ui/lib/messages/workspace-storage-key";
import { installBrowserCompatibility } from "./infrastructure/browser-compatibility";
import { BrowserLiveHeaderContext, WebAppHeaderActionsContext, WebRemoteDesktopContext } from "@agent/shared/workspace-ui/components/live-view/browser-live-header-context";
import { SKINS, useUIStore } from "@agent/shared/workspace-ui/stores/uiStore";
import RemoteDesktopReminder from "./presentation/RemoteDesktopReminder";
import { localRemoteDesktopClient } from "./infrastructure/remote-authorization";
import WebMobilePairingButton from "./presentation/WebMobilePairingButton";
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { HttpClient, UnauthorizedError } from "@agent/shared/http/client";
import { installClientErrorReporter } from "./infrastructure/client-error-reporter";
import { AgentHttpGateway } from "@agent/shared/http/agent-gateway";
import { withCodexHistoryImageFallback } from "@agent/shared/http/codex-history-image-fallback";
import { browserRunStreamPool, prepareNativeRunStreamUrl } from "./infrastructure/http/bounded-event-source";
import { supportsWebTaskSplit } from "@agent/shared/workspace-ui/web/webTaskSplit";
import { BrowserDictation } from "./infrastructure/voice/browser-dictation";
import { LocalSettingsRepository } from "@agent/shared/workspace/local-settings";
import { installBrowserCryptoCompatibility } from "./infrastructure/browser-crypto";
import { installParentTabSwipeBridge } from "./presentation/parent-tab-swipe";
import { installWebShellSkinBridge } from "./presentation/web-shell-skin";
import { installWebShellNavigationBridge } from "./presentation/web-shell-navigation";
import { installWebShellLiveBridge } from "./presentation/web-shell-live";
import { announceWebappReady } from "./presentation/webapp-ready";
import { redirectMobileSessionReload, reloadDeployedBuild } from "./presentation/reload-deployed-build";
// The desktop renderer's design-token sheet — the Electron entry imports it
// via its own main.tsx; without it every var(--…) in the shared UI is void.
import "@agent/shared/workspace-ui/styles/global.css";
import "@agent/shared/workspace-ui/styles/composer.css";
import "./presentation/web.css";
import "@agent/shared/motion";
import type { AgentApi } from "@agent/shared/contracts/agent-api";
import { WebShellProjectBridge } from "@agent/shared/workspace/project-bridge";
import { WebShellBrowserBridge } from "./infrastructure/web-shell-browser-bridge";
import { MobileConnectionService } from "./mobile/domain/connection-service";
import { ServerEndpoint } from "./mobile/domain/server-endpoint";
import { CapacitorNativeEnvironment } from "./mobile/infrastructure/capacitor-native-environment";
import { LocalEndpointStorage } from "./mobile/infrastructure/local-endpoint-storage";
import { HttpConnectivityProbe } from "./mobile/infrastructure/http-connectivity-probe";
import UnpairedHome from "./mobile/presentation/UnpairedHome";
import { MobileUpdateNotice } from "./mobile/presentation/MobileUpdateNotice";
import { mountNativeConsole, rememberNativeEndpoint } from "./mobile/presentation/native-console";
import WorkspaceBoot from "@agent/shared/console/WorkspaceBoot";
import "@agent/shared/console/neural-boot.css";
import { NativePairingClient, NativeCredentialStorage, scanPairingQr } from "./mobile/infrastructure/native-pairing";
import { nativeFrameBridge, nativeFrameFetch } from "./mobile/infrastructure/native-frame-bridge";
import { createNativeConsoleFetch } from "./mobile/infrastructure/native-console-transport";
import { installNativeStatusBarBridge } from "./mobile/infrastructure/native-status-bar";
import { startPushNotifications } from "./push/push-notifications";
import { EventSource as AuthenticatedEventSource } from "eventsource";

/**
 * Composition root: wire infrastructure adapters to the AgentApi port and
 * mount the shared desktop renderer UI behind the gateway device-pairing gate.
 * Order matters — window.agentApi must exist before App evaluates.
 */
installBrowserCompatibility();
installBrowserCryptoCompatibility();
installParentTabSwipeBridge();
installWebShellSkinBridge();
installWebShellNavigationBridge();
installWebShellLiveBridge();
// 全局错误采集：浏览器侧报错批量上报 /api/client-logs（server 落盘到按天日志）。
// sseBase 在移动端 boot() 后才指向远端服务器，这里用 getter 延迟解析。
const clientErrorReporter = installClientErrorReporter({ baseUrl: () => sseBase, source: "webapp" });
const nativeEnvironment = new CapacitorNativeEnvironment();
const frameBridge = nativeFrameBridge();
const nativeWorkspace = nativeEnvironment.isNativeApp() || !!frameBridge;
const wideWorkspace = !nativeWorkspace && window.parent !== window && new URLSearchParams(location.search).get("workspace") === "wide";
if (wideWorkspace) document.body.dataset.webWorkspace = "wide";
else document.body.dataset.webShell = "1";
if (nativeWorkspace) document.body.dataset.nativeApp = "1";
installNativeStatusBarBridge();
if (!nativeEnvironment.isNativeApp() && window.parent === window) {
  const manifest = document.createElement("link"); manifest.rel = "manifest"; manifest.href = "/manifest.webmanifest"; document.head.append(manifest);
  const icon = document.querySelector<HTMLLinkElement>('link[rel="apple-touch-icon"]'); if (icon) icon.href = "/pwa/apple-touch-icon.png";
  const install = document.createElement("script"); install.src = "/pwa/install.js"; document.head.append(install);
}
// Standalone document (home-screen PWA opened directly, not in the /web
// shell): keep the OS chrome on the active skin, mirroring the shell's own
// document-chrome sync. In iframes there is no status bar, so skip it.
if (window.parent === window) {
  const syncStandaloneChrome = () => {
    const skin = SKINS.find((entry) => entry.id === useUIStore.getState().skin) ?? SKINS[0];
    document.body.style.background = skin.preview[0];
    let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (!meta) {
      meta = document.createElement("meta");
      meta.name = "theme-color";
      document.head.append(meta);
    }
    meta.content = skin.preview[0];
  };
  syncStandaloneChrome();
  useUIStore.subscribe(syncStandaloneChrome);
}
const nativeTransport = globalThis.fetch.bind(globalThis);
const nativePairing = nativeEnvironment.isNativeApp() && !frameBridge ? new NativePairingClient(new NativeCredentialStorage(), nativeTransport) : null;
const authorizedFetch = frameBridge ? nativeFrameFetch(frameBridge) : nativePairing?.fetch;
if (frameBridge && authorizedFetch) globalThis.fetch = createNativeConsoleFetch(frameBridge.origin, location.href, { fetch: authorizedFetch }, nativeTransport);
const http = new HttpClient(authorizedFetch);
if (!authorizedFetch) {
  const csrf = /(?:^|;\s*)customer_agent_csrf=([A-Za-z0-9_-]+)/.exec(document.cookie)?.[1];
  if (csrf) http.setCsrfToken(csrf);
}
if (window.parent !== window) {
  window.addEventListener("message", event => {
    if (event.origin !== location.origin || event.source !== window.parent && !(wideWorkspace && event.source === window)) return;
    if (event.data?.type === "agent-cloud:csrf:v1" && typeof event.data.csrfToken === "string") {
      http.setCsrfToken(event.data.csrfToken);
    }
  });
}
const mobileViewer = nativeWorkspace || /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
const remoteDesktop = localRemoteDesktopClient(http, location.hostname, mobileViewer);
const consoleHost = wideWorkspace ? window : window.parent;
const projectBridge = window.parent === window ? undefined : new WebShellProjectBridge(window, undefined, consoleHost);
const browserBridge = window.parent === window ? undefined : new WebShellBrowserBridge(window, undefined, consoleHost);
// Transport follows device eligibility, not the current window width: a
// desktop window can start narrow and later expand into the split workspace.
const desktopWebStreams = supportsWebTaskSplit({
  width: 900,
  userAgent: navigator.userAgent,
  coarsePointer: window.matchMedia("(pointer: coarse)").matches,
  nativeApp: nativeWorkspace,
});
// Phones share the same HTTP/1 connection limit as desktop browser frames.
const runStreamPool = !nativeWorkspace ? browserRunStreamPool() : null;
const runStreamSources = new Set<EventSource>();
window.addEventListener("pagehide", event => {
  if (!event.persisted) for (const source of runStreamSources) source.close();
});
// SSE 也要指向远端服务器：基址在 boot() 里按连接方案填充（web 模式保持空）。
let sseBase = "";
async function openVoiceSocket(path: string): Promise<WebSocket> {
  const { wsNonce } = await http.get<{ wsNonce: string }>("/api/web-console/bootstrap");
  const url = new URL(path, sseBase || location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("nonce", wsNonce);
  return new WebSocket(url);
}
const gateway = new AgentHttpGateway(
  http,
  new LocalSettingsRepository(),
  projectBridge,
  (url) => {
    if (!runStreamPool || !url.startsWith("/api/agent/stream?")) {
      return authorizedFetch ? new AuthenticatedEventSource(sseBase + url, { fetch: authorizedFetch }) as unknown as EventSource : new EventSource(sseBase + url);
    }
    const source = runStreamPool.open(url, () => prepareNativeRunStreamUrl(url, id =>
      http.get(`/api/sessions/${encodeURIComponent(id)}?limit=1&view=core`)));
    runStreamSources.add(source);
    const close = source.close.bind(source);
    source.close = () => { runStreamSources.delete(source); close(); };
    return source;
  },
  new BrowserDictation({ openSocket: () => openVoiceSocket("/ws/voice") }),
  { historyObservation: desktopWebStreams ? "polling" : "sse" },
);
withCodexHistoryImageFallback(gateway);
window.browserLiveApi = browserBridge;

const container = document.getElementById("root");
if (!container) throw new Error("#root missing");
const root = createRoot(container);
if (nativePairing && window.parent === window) root.render(<WorkspaceBoot />);

function WebappReadySignal() {
  useEffect(() => {
    announceWebappReady();
  }, []);
  return null;
}

void (async () => {
  if (nativePairing) window.addEventListener("webapp:unauthorized", () => location.reload());
  // 移动端「服务器连接」上下文：浏览器走同源，原生壳必须解析出远端基址。
  const connection = new MobileConnectionService(
    nativeEnvironment,
    new LocalEndpointStorage(),
    new HttpConnectivityProbe(nativePairing ? async (input, init) => {
      const endpoint = ServerEndpoint.parse(String(input));
      if (endpoint) await nativePairing.resume(endpoint);
      return nativePairing.fetch(input, init);
    } : undefined),
  );
  if (frameBridge) {
    await boot(ServerEndpoint.parse(frameBridge.origin));
    return;
  }
  const plan = await connection.planStartup();
  if (plan.mode === "setup") {
    showUnpairedHome(plan.failure);
    return;
  }
  await boot(plan.mode === "ready" ? plan.endpoint : null);
})().catch(error => {
  if (nativePairing) showUnpairedHome(error instanceof Error ? error.message : "连接失败，请重新扫码。");
});

function showUnpairedHome(failure = ""): void {
  globalThis.fetch = nativeTransport;
  delete window.__agentroamNativeFrame;
  root.render(<MobileUpdateNotice><UnpairedHome initialFailure={failure} onScan={async () => {
    const raw = await scanPairingQr();
    if (!raw || !nativePairing) return;
    const endpoint = await nativePairing.pair(raw);
    rememberNativeEndpoint(endpoint);
    await boot(endpoint);
  }} /></MobileUpdateNotice>);
}

async function boot(endpoint: ServerEndpoint | null): Promise<void> {
  try {
    if (redirectMobileSessionReload(nativeWorkspace)) return;
    if (endpoint) {
      await nativePairing?.resume(endpoint);
      http.setBaseUrl(endpoint.url);
      sseBase = endpoint.url;
    }
    if (nativePairing && endpoint && window.parent === window) {
      await mountNativeConsole(root, endpoint, nativePairing, nativeTransport);
      setInterval(() => { void nativePairing.checkAuthorization().catch(() => {}); }, 10_000);
      return;
    }
    window.agentApi = gateway as unknown as AgentApi;
    const query = new URLSearchParams(location.search);
    const view = query.get("view");
    const sessionWindow = query.get("newSessionWindow") === "1";
    if (view === "bots" && query.get("surface") === "console" && window.parent !== window && !nativeWorkspace) {
      document.documentElement.dataset.consoleSurface = "1";
    }
    const appModule = wideWorkspace ? import("./presentation/WideWebWorkspace") : sessionWindow
      ? import("@agent/shared/workspace-ui/NewSessionWindow")
      : view === "collaboration"
      ? import("@agent/shared/workspace-ui/components/collaboration/CollaborationPage")
      : view === "collaboration-dashboard"
      ? import("@agent/shared/workspace-ui/components/collaboration/CollaborationDashboard")
      : view === "session-dashboard"
      ? import("@agent/shared/workspace-ui/components/collaboration/SessionDashboard")
      : view === "remote-desktop"
      ? import("./presentation/RemoteDesktopPage")
      : view === "calendar"
      ? import("./presentation/CalendarPage")
      : view === "model-quotas"
      ? import("@agent/shared/workspace-ui/components/settings/ModelQuotasPage")
      : view === "bots"
      ? import("@agent/shared/workspace-ui/components/agents/PersonalAgentWorkspace")
      : view === "todo"
      ? import("./presentation/TodoPage")
      : import("@agent/shared/workspace-ui/App");
    // Download the UI while settings/migration runs; mount only after both succeed.
    const [storageScope, { default: App }] = await Promise.all([gateway.refreshServerModel(), appModule]);
    setWorkspaceStorageScope(storageScope);
    // 浏览器（同源、https/localhost）才启用 Web Push：原生壳 WebView 不支持。
    if (!sessionWindow && !nativeWorkspace && window.parent === window) startPushNotifications(http);
    root.render(
      <StrictMode>
        <WebAppHeaderActionsContext.Provider value={<WebMobilePairingButton />}>
          <WebRemoteDesktopContext.Provider value={remoteDesktop}>
            <BrowserLiveHeaderContext.Provider value={remoteDesktop ? null : <RemoteDesktopReminder mobile={mobileViewer} />}>
              <App />
            </BrowserLiveHeaderContext.Provider>
          </WebRemoteDesktopContext.Provider>
        </WebAppHeaderActionsContext.Provider>
        {!wideWorkspace && <WebappReadySignal />}
      </StrictMode>,
    );
    if (nativePairing) setInterval(() => { void nativePairing.checkAuthorization().catch(() => {}); }, 10_000);
    // 构建看门狗轮询相对路径的 /api/agent/model，只在同源 web 模式有意义；
    // 原生壳是打包进 App 的静态资源，没有"换构建要自愈"的问题。
    if (!endpoint) {
      window.addEventListener("webapp:unauthorized", () => location.reload());
      startBuildWatchdog();
    }
  } catch (error) {
    if (error instanceof UnauthorizedError && !nativeWorkspace && window.parent === window) {
      location.replace("/pair");
      return;
    }
    if (nativePairing && window.parent === window) {
      showUnpairedHome(error instanceof Error ? error.message : "连接失败，请重新扫码。");
      return;
    }
    // 原生壳里启动失败绝不能静默白屏：把错误直接画到屏幕上，用户才能反馈。
    root.render(<>
      <div style={{ minHeight: "100dvh", display: "flex", alignItems: "center", justifyContent: "center", padding: 24, background: "#f5f6fa", boxSizing: "border-box" }}>
        <div style={{ maxWidth: 560, background: "#fff", borderRadius: 12, padding: 20, boxShadow: "0 4px 16px rgba(0,0,0,0.08)" }}>
          <h2 style={{ margin: "0 0 8px", fontSize: 16, color: "#dc2626" }}>界面启动失败</h2>
          <p style={{ margin: "0 0 12px", fontSize: 13, color: "#374151", wordBreak: "break-all" }}>
            {error instanceof Error ? `${error.name}: ${error.message}` : String(error)}
          </p>
          <button
            type="button"
            onClick={() => location.reload()}
            style={{ padding: "8px 20px", fontSize: 14, borderRadius: 8, border: "1px solid #d6d9e0", background: "#fff", cursor: "pointer" }}
          >
            重试
          </button>
        </div>
      </div>
      <WebappReadySignal />
    </>);
  }
}

/**
 * Stale-tab self-heal: a page left open across rebuilds keeps running old
 * code forever (and old builds may even freeze). Poll the server's build id
 * once a minute; force-reload when a newer build has been deployed.
 */
function startBuildWatchdog(): void {
  const ownMatch = [...document.scripts]
    .map((s) => s.src)
    .join(",")
    .match(/index-([^/]+)\.js/);
  const own = ownMatch ? ownMatch[1] : null;
  if (!own) return;
  setInterval(async () => {
    if (!isPageActive()) return;
    try {
      const res = await fetch("/api/agent/model", {
        credentials: "same-origin",
        cache: "no-store",
      });
      if (res.status === 401 || res.status === 423) { location.reload(); return; }
      const info = (await res.json()) as { buildId?: string };
      const server = (info.buildId || "").replace(/^index-|\.js$/g, "");
      if (server && server !== own) reloadDeployedBuild();
    } catch { /* offline — retry next tick */ }
  }, 60000);
}
