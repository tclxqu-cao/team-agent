export type WebConsoleHome = "agents" | "bots";

export const DEFAULT_WEB_CONSOLE_HOME: WebConsoleHome = "agents";

export function isWebConsoleHome(value: unknown): value is WebConsoleHome {
  return value === "agents" || value === "bots";
}

export function readWebConsoleHome(value: unknown): WebConsoleHome {
  return isWebConsoleHome(value) ? value : DEFAULT_WEB_CONSOLE_HOME;
}
