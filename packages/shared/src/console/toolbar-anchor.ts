export function toolbarAnchor(control: HTMLElement): HTMLElement {
  const panel = control.closest<HTMLElement>(".header-action-menu-panel[id]");
  if (panel) return control.ownerDocument.querySelector<HTMLElement>(`button[aria-controls="${CSS.escape(panel.id)}"]`) ?? control;
  if (control.closest(".glass-desktop-menu")) {
    return control.ownerDocument.querySelector<HTMLElement>('.glass-desktop-actions button[aria-label="更多功能"]') ?? control;
  }
  if (control.closest(".glass-tools-sheet")) {
    return control.ownerDocument.querySelector<HTMLElement>('.glass-mobile-actions button[aria-label="更多功能"]') ?? control;
  }
  return control;
}
