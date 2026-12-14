/**
 * Ambient view of the reused desktop renderer UI module.
 *
 * The desktop renderer is transpiled by Vite (esbuild) exactly as the
 * Electron build does — it is deliberately NOT part of this package's
 * strict tsc program (the desktop tsconfig excludes renderer sources too,
 * so they were never tsc-checked there either). Vite aliases
 * `@desktop/renderer` to ../desktop/renderer for the actual build.
 * Port types are imported straight from the renderer's global.d.ts.
 */
declare module "@desktop/renderer/App" {
  import type { ComponentType } from "react";
  const App: ComponentType<{ browserWorkspace?: import("../../shared/src/workspace/BrowserWorkspace").BrowserWorkspace }>;
  export default App;
}

declare module "@desktop/renderer/NewSessionWindow" {
  import type { ComponentType } from "react";
  const NewSessionWindow: ComponentType;
  export default NewSessionWindow;
}

declare module "@desktop/renderer/stores/uiStore" {
  export type SkinId = "pearl" | "scifi" | "noir" | "mist" | "pine" | "graphite" | "glass";
  interface UIStateSlice {
    skin: SkinId;
    setSkin: (skin: SkinId) => void;
    navigationLayout: import("@agent/core/domain/web-console/navigation-layout").NavigationLayout;
    setNavigationLayout: (layout: import("@agent/core/domain/web-console/navigation-layout").NavigationLayout) => void;
  }
  export const SKINS: Array<{ id: SkinId; label: string; preview: [string, string] }>;
  export const useUIStore: {
    getState: () => UIStateSlice;
    subscribe: (listener: (state: UIStateSlice, previous: UIStateSlice) => void) => () => void;
    persist: {
      getOptions: () => { name: string };
      rehydrate: () => Promise<void> | void;
    };
  };
}

declare module "@desktop/renderer/components/browser-live-header-context" {
  export const WebAppHeaderActionsContext: import("react").Context<import("react").ReactNode>;
  export const BrowserLiveHeaderContext: import("react").Context<import("react").ReactNode>;
}

declare module "@desktop/renderer/components/BrowserLivePanel" {
  import type { ComponentType } from "react";
  const BrowserLivePanel: ComponentType<{ open: boolean; active?: boolean; embedded?: boolean; agentSessionId?: string | null; onClose: () => void; onFullscreenChange?: (fullscreen: boolean) => void }>;
  export default BrowserLivePanel;
}

declare module "next/dynamic" {
  import type { ComponentType, ReactNode } from "react";
  export default function dynamic<P extends object>(
    load: () => Promise<{ default: ComponentType<P> }>,
    options?: { ssr?: boolean; loading?: () => ReactNode },
  ): ComponentType<P>;
}
