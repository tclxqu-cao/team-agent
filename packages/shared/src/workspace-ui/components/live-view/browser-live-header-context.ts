import { createContext, type ReactNode } from "react";
import type { RemoteDesktopClient } from "../../lib/live-view/remote-desktop-client";
export type { RemoteDesktopClient, RemoteDesktopStatus } from "../../lib/live-view/remote-desktop-client";
/** Web-only controls are supplied by the WebApp composition root. */
export const BrowserLiveHeaderContext = createContext<ReactNode>(null);
export const WebAppHeaderActionsContext = createContext<ReactNode>(null);
export const WebRemoteDesktopContext = createContext<RemoteDesktopClient | null>(null);
