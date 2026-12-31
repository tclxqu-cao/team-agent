import { create } from "zustand";
import { persist } from "zustand/middleware";
import { workspaceHeaderActionIds, type WorkspaceHeaderActionId } from "../../workspace/WorkspaceHeaderAction";
import { desktopWorkspaceStorageKey } from "../lib/messages/workspace-storage-key";

const DEFAULT_PINNED: WorkspaceHeaderActionId[] = ["changes"];

export const useDesktopHeaderStore = create<{
  pinned: WorkspaceHeaderActionId[];
  togglePinned: (id: WorkspaceHeaderActionId) => void;
}>()(
  persist((set) => ({
    pinned: DEFAULT_PINNED,
    togglePinned: (id) => set(({ pinned }) => ({
      pinned: pinned.includes(id) ? pinned.filter(item => item !== id) : [...pinned, id],
    })),
  }), {
    name: desktopWorkspaceStorageKey("agentroam-desktop-header"),
    version: 2,
    migrate: (saved, version) => {
      const pinned = (saved as { pinned?: unknown } | null)?.pinned;
      if (!Array.isArray(pinned)) return { pinned: DEFAULT_PINNED };
      // Keep the existing choices and add the new defaults once during the
      // preference migration. Later user changes remain untouched.
      const migrated = version < 1 ? ["changes", ...pinned] : pinned;
      return version < 2 ? { ...(saved as object), pinned: [...new Set([...migrated, ...DEFAULT_PINNED])] } : saved;
    },
    merge: (saved, current) => {
      const pinned = (saved as { pinned?: unknown } | null)?.pinned;
      return Array.isArray(pinned)
        ? { ...current, pinned: [...new Set(pinned.filter((id): id is WorkspaceHeaderActionId => workspaceHeaderActionIds.includes(id)))] }
        : current;
    },
  }),
);
