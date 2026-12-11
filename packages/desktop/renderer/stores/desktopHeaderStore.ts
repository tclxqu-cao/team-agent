import { create } from "zustand";
import { persist } from "zustand/middleware";

const headerActions = [
  "changes", "files", "replace-task", "receipts", "session-desktop",
  "running", "split", "groups", "hub", "bots", "calendar", "phone", "desktop-live",
  "cloud-account", "appearance", "welcome-portrait", "settings", "update", "background",
] as const;

export type DesktopHeaderActionId = typeof headerActions[number];

export const useDesktopHeaderStore = create<{
  pinned: DesktopHeaderActionId[];
  togglePinned: (id: DesktopHeaderActionId) => void;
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
        ? { ...current, pinned: [...new Set(pinned.filter((id): id is DesktopHeaderActionId => headerActions.includes(id)))] }
        : current;
    },
  }),
);
