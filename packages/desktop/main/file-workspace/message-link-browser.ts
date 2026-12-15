import { execFile } from "node:child_process";
import { posix, win32 } from "node:path";
import { promisify } from "node:util";
import type { BrowserWindow, Session } from "electron";

const run = promisify(execFile);

export function httpLink(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

// Launch Services reports all URL handlers, including apps that only intercept
// URLs. Browser bundles also register as handlers for HTML documents.
const macBrowserQuery = String.raw`
ObjC.import('AppKit')
function run(argv) {
  const workspace = $.NSWorkspace.sharedWorkspace
  const apps = workspace.URLsForApplicationsToOpenURL($.NSURL.URLWithString(argv[0]))
  const browsers = []
  for (let i = 0; i < apps.count; i++) {
    const app = apps.objectAtIndex(i)
    const bundle = $.NSBundle.bundleWithURL(app)
    const types = ObjC.deepUnwrap(bundle.objectForInfoDictionaryKey('CFBundleDocumentTypes'))
    if (!Array.isArray(types) || !types.some(type =>
      (type.LSItemContentTypes || []).some(name => name === 'public.html' || name === 'public.xhtml')
      || (type.CFBundleTypeExtensions || []).some(ext => /^(html?|xhtml)$/i.test(ext)))) continue
    const name = ObjC.unwrap(bundle.objectForInfoDictionaryKey('CFBundleDisplayName'))
      || ObjC.unwrap(bundle.objectForInfoDictionaryKey('CFBundleName'))
      || ObjC.unwrap(app.lastPathComponent).replace(/\.app$/i, '')
    browsers.push({ name, path: ObjC.unwrap(app.path) })
  }
  return JSON.stringify(browsers)
}`;

const windowsBrowserQuery = String.raw`
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$browsers = @(foreach ($hive in @('CurrentUser', 'LocalMachine')) {
  foreach ($view in @('Registry64', 'Registry32')) {
    $root = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, $view)
    $clients = $root.OpenSubKey('SOFTWARE\Clients\StartMenuInternet')
    if ($null -eq $clients) { continue }
    foreach ($key in $clients.GetSubKeyNames()) {
      $entry = $clients.OpenSubKey($key)
      $command = $entry.OpenSubKey('shell\open\command')
      if ($null -eq $command) { continue }
      $value = [Environment]::ExpandEnvironmentVariables([string]$command.GetValue(''))
      if ($value -match '^\s*"([^"]+\.exe)"' -or $value -match '^\s*(.+?\.exe)(?:\s|$)') {
        $path = $Matches[1]
        if (Test-Path -LiteralPath $path -PathType Leaf) {
          $name = $entry.GetValue('')
          if (!$name -or $name.StartsWith('@')) { $name = [IO.Path]::GetFileNameWithoutExtension($path) }
          @{ name = $name; path = $path }
        }
      }
    }
  }
})
ConvertTo-Json -Compress -InputObject $browsers`;

type InstalledBrowser = { name: string; path: string };

export function parseInstalledBrowsers(output: string, platform: "darwin" | "win32"): InstalledBrowser[] {
  const entries: unknown = JSON.parse(output);
  if (!Array.isArray(entries)) return [];
  const filePath = platform === "win32" ? win32 : posix;
  const extension = platform === "win32" ? ".exe" : ".app";
  const unique = new Map<string, InstalledBrowser>();
  for (const entry of entries) {
    if (!entry || typeof entry.name !== "string" || !entry.name.trim()
      || typeof entry.path !== "string" || /[\0\r\n]/.test(entry.path)
      || !filePath.isAbsolute(entry.path) || filePath.extname(entry.path).toLowerCase() !== extension) continue;
    const key = platform === "win32" ? entry.path.toLowerCase() : entry.path;
    if (!unique.has(key)) unique.set(key, { name: entry.name.trim(), path: entry.path });
  }
  const browsers = [...unique.values()];
  return browsers.map(browser => browsers.some(other => other !== browser && other.name === browser.name)
    ? { ...browser, name: `${browser.name} (${filePath.dirname(browser.path)})` }
    : browser).sort((a, b) => a.name.localeCompare(b.name));
}

export async function listInstalledBrowsers(url: string): Promise<InstalledBrowser[]> {
  const options = { timeout: 5000, windowsHide: true, maxBuffer: 128 * 1024 };
  if (process.platform === "darwin") {
    const scheme = new URL(url).protocol;
    const { stdout } = await run("/usr/bin/osascript", ["-l", "JavaScript", "-e", macBrowserQuery, `${scheme}//example.com`], options);
    return parseInstalledBrowsers(stdout, "darwin");
  }
  if (process.platform === "win32") {
    const { stdout } = await run("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", windowsBrowserQuery], options);
    return parseInstalledBrowsers(stdout, "win32");
  }
  return [];
}

export function installMessageLinkPopups(owner: BrowserWindow, Window: typeof BrowserWindow, browserSession: Session): void {
  owner.webContents.setWindowOpenHandler(({ url }) => {
    const address = httpLink(url);
    if (address) {
      const popup = new Window({
        width: 1120,
        height: 760,
        title: "AgentRoam 浏览器",
        parent: owner.isFullScreen() ? owner : undefined,
        webPreferences: { session: browserSession, sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      popup.webContents.on("will-navigate", event => { if (!httpLink(event.url)) event.preventDefault(); });
      popup.webContents.on("will-redirect", event => { if (event.isMainFrame && !httpLink(event.url)) event.preventDefault(); });
      installMessageLinkPopups(popup, Window, browserSession);
      void popup.loadURL(address).catch(() => { /* Page or navigation was interrupted. */ });
    }
    return { action: "deny" };
  });
}
