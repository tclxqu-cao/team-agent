/** Type declarations for the shared workspace UI consumed by the web shell. */
declare module "@agent/shared/workspace-ui/App" {
  import type { ComponentType } from "react";
  const App: ComponentType<{ browserWorkspace?: import("@agent/shared/workspace/BrowserWorkspace").BrowserWorkspace }>;
  export default App;
}

declare module "@agent/shared/workspace-ui/NewSessionWindow" {
  import type { ComponentType } from "react";
  const NewSessionWindow: ComponentType;
  export default NewSessionWindow;
}

declare module "@agent/shared/workspace-ui/stores/uiStore" {
  export type SkinId = "pearl" | "scifi" | "noir" | "mist" | "pine" | "graphite" | "glass";
  interface UIStateSlice {
    skin: SkinId;
    setSkin: (skin: SkinId) => void;
    navigationLayout: import("@agent/core/browser").NavigationLayout;
    setNavigationLayout: (layout: import("@agent/core/browser").NavigationLayout) => void;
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

declare module "@agent/shared/workspace-ui/components/live-view/browser-live-header-context" {
  export const WebAppHeaderActionsContext: import("react").Context<import("react").ReactNode>;
  export const BrowserLiveHeaderContext: import("react").Context<import("react").ReactNode>;
}

declare module "@agent/shared/workspace-ui/components/live-view/BrowserLivePanel" {
  import type { ComponentType } from "react";
  const BrowserLivePanel: ComponentType<{ open: boolean; active?: boolean; embedded?: boolean; agentSessionId?: string | null; showPlayoutExperiment?: boolean; onClose: () => void; onFullscreenChange?: (fullscreen: boolean) => void }>;
  export default BrowserLivePanel;
}
