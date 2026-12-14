import { create } from "zustand";
import { persist } from "zustand/middleware";
import { workspaceHeaderActionIds, type WorkspaceHeaderActionId } from "../../../shared/src/workspace/WorkspaceHeaderAction";

export const useDesktopHeaderStore = create<{
  pinned: WorkspaceHeaderActionId[];
  togglePinned: (id: WorkspaceHeaderActionId) => void;
}>()(
  persist((set) => ({
    pinned: ["changes", "files"],
    togglePinned: (id) => set(({ pinned }) => ({
      pinned: pinned.includes(id) ? pinned.filter(item => item !== id) : [...pinned, id],
    })),
  }), {
    name: "agentroam-desktop-header",
    version: 1,
    migrate: (saved, version) => {
      const pinned = (saved as { pinned?: unknown } | null)?.pinned;
      // The changes button was previously built into the header.
      return version === 0 && Array.isArray(pinned) ? { pinned: ["changes", ...pinned] } : saved;
    },
    merge: (saved, current) => {
      const pinned = (saved as { pinned?: unknown } | null)?.pinned;
      return Array.isArray(pinned)
        ? { ...current, pinned: [...new Set(pinned.filter((id): id is WorkspaceHeaderActionId => workspaceHeaderActionIds.includes(id)))] }
        : current;
    },
  }),
);
