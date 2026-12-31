interface WideWorkspaceDevice {
  width: number;
  userAgent: string;
  coarsePointer: boolean;
  nativeApp: boolean;
}

/** A wide mobile viewport must not turn on a desktop workspace. */
export function supportsWideWorkspace(device: WideWorkspaceDevice): boolean {
  return Number.isFinite(device.width) && device.width >= 900 && !device.nativeApp && !device.coarsePointer
    && !/Android|iPhone|iPad|iPod|IEMobile|Opera Mini|Mobile/i.test(device.userAgent);
}

function currentWideWorkspaceEnabled(host: Window): boolean {
  return supportsWideWorkspace({
    width: host.innerWidth,
    userAgent: host.navigator.userAgent,
    coarsePointer: host.matchMedia("(pointer: coarse)").matches,
    nativeApp: host.document.body.dataset.nativeApp === "1",
  });
}

// The /web shell and the session must agree after resizing or restoring a window.
export function observeWideWorkspace(host: Window, onChange: (wide: boolean) => void): () => void {
  const update = () => onChange(currentWideWorkspaceEnabled(host));
  const pointer = host.matchMedia("(pointer: coarse)");
  update();
  host.addEventListener("resize", update);
  host.addEventListener("pageshow", update);
  pointer.addEventListener("change", update);
  return () => {
    host.removeEventListener("resize", update);
    host.removeEventListener("pageshow", update);
    pointer.removeEventListener("change", update);
  };
}
