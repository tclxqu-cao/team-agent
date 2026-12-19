import "./motion.css";

const controls = 'button, [role="button"], [role="tab"], [role="switch"], summary, .terminal-tab';
const inactive = ':disabled, [aria-disabled="true"], [inert], [aria-busy="true"], [data-no-motion]';
const menuSelector = '[data-motion="menu"], .composer-picker, .appearance-panel, .computer-menu';
const optionSelector = 'button, [role="option"], [role^="menuitem"], .composer-agent-option';
const ease = "cubic-bezier(.215,.61,.355,1)";

export function highlightBox(menu: HTMLElement, item: Element) {
  // Measure in local pixels, including when a popup is still scaling into place.
  const bounds = menu.getBoundingClientRect();
  const row = item.getBoundingClientRect();
  if (!bounds.width || !bounds.height || !row.width || !row.height) return;
  const x = menu.offsetWidth / bounds.width;
  const y = menu.offsetHeight / bounds.height;
  return {
    x: (row.left - bounds.left) * x + menu.scrollLeft - menu.clientLeft,
    y: (row.top - bounds.top) * y + menu.scrollTop - menu.clientTop,
    width: row.width * x, height: row.height * y,
  };
}

function highlight(menu: HTMLElement, item: HTMLElement) {
  const box = highlightBox(menu, item);
  if (!box) return;
  const style = menu.style;
  for (const [key, value] of Object.entries(box)) style.setProperty("--glide-" + key, value + "px");
  menu.dataset.glide = "";
}

// Attachment tiles reuse index keys. Capture the old slots before React removes
// a tile and slide the survivors without delaying the change to the send payload.
function shiftAttachments(button: HTMLElement) {
  const grid = button.closest(".composer-attachment-grid");
  if (!grid) return;
  const tiles = Array.from(grid.querySelectorAll<HTMLElement>(".composer-attachment-tile"));
  const index = tiles.findIndex(tile => tile.contains(button));
  if (index < 0 || index === tiles.length - 1) return;
  const slots = tiles.slice(index + 1).map(tile => [tile.offsetLeft, tile.offsetTop]);
  requestAnimationFrame(() => {
    if (!grid.isConnected) return;
    const remaining = grid.querySelectorAll<HTMLElement>(".composer-attachment-tile");
    if (remaining.length !== tiles.length - 1) return;
    slots.forEach(([x, y], offset) => {
      const tile = remaining[index + offset];
      tile.animate?.([
        { translate: `${x - tile.offsetLeft}px ${y - tile.offsetTop}px` },
        { translate: "0 0" },
      ], { duration: 180, easing: ease });
    });
  });
}

/** A single set of listeners per renderer, including portals outside the React root. */
export function installInteractions(doc: Document) {
  const controller = new AbortController();
  const media = doc.defaultView?.matchMedia?.("(prefers-reduced-motion: reduce)");
  const playing = new WeakMap<Element, Animation>();
  const animate = (element: Element, frames: Keyframe[], duration: number) => {
    if (!element.animate) return;
    playing.get(element)?.cancel();
    playing.set(element, element.animate(frames, { duration, easing: ease }));
  };

  function activate(event: MouseEvent) {
    if (media?.matches || !(event.target instanceof Element)) return;
    const button = event.target.closest<HTMLElement>(controls);
    if (!button || button.closest(inactive)) return;
    if (button.matches(".composer-attachment-remove")) shiftAttachments(button);
    // Avoid scaling positioning anchors or entire rows that contain other controls.
    if (!button.matches(".queued-message-grip, .sidebar-session-button, .is-dragging, [draggable=true], [role=tab], [data-key], [aria-haspopup], [aria-expanded]")) {
      animate(button, [{ scale: "1" }, { scale: ".956", offset: .34 }, { scale: "1" }], 160);
    }
    const icon = button.querySelector("svg");
    if (icon && !icon.matches(".spin, .is-spinning, .animate-spin")) {
      if (icon.matches(".lucide-refresh-cw, .lucide-refresh-ccw, .lucide-rotate-cw")) {
        animate(icon, [{ rotate: "0deg" }, { rotate: "360deg" }], 420);
      } else if (button.matches(".web-native-send-button, [data-motion-action=send]")) {
        animate(icon, [{ translate: "0 0" }, { translate: "0 -45%", opacity: 0, offset: .45 },
          { translate: "0 40%", opacity: 0, offset: .46 }, { translate: "0 0", opacity: 1 }], 210);
      } else if (icon.matches(".lucide-pin, .lucide-pin-off, .lucide-star, .lucide-bookmark, .lucide-volume-2, .lucide-volume-x, .lucide-mic, .lucide-mic-off")) {
        animate(icon, [{ scale: "1" }, { scale: "1.2", offset: .52 }, { scale: "1" }], 180);
      } else if (icon.matches(".lucide-plus")) {
        animate(icon, [{ rotate: "0deg" }, { rotate: "90deg" }], 240);
      }
    }
  }

  function glide(event: Event) {
    if (media?.matches || !(event.target instanceof Element)) return;
    const row = event.target.closest<HTMLElement>(optionSelector);
    const menu = row?.closest<HTMLElement>(menuSelector);
    if (!row || !menu || row.closest(inactive)) return;
    if ((event instanceof MouseEvent || event instanceof FocusEvent) && event.relatedTarget instanceof Node && row.contains(event.relatedTarget)) return;
    // A multi-column action grid has no single selection track. Keep its
    // hover/focus feedback within each button instead of crossing row gaps.
    if (menu.dataset.motionHighlight === "item") {
      menu.removeAttribute("data-glide");
      return;
    }
    highlight(menu, row);
  }

  function clear(event: Event) {
    if (!(event.target instanceof Element)) return;
    const menu = event.target.closest<HTMLElement>(menuSelector);
    if (!menu) return;
    if ((event instanceof MouseEvent || event instanceof FocusEvent) && event.relatedTarget instanceof Node && menu.contains(event.relatedTarget)) return;
    menu.removeAttribute("data-glide");
  }

  const opts = { signal: controller.signal, capture: true, passive: true };
  doc.addEventListener("click", activate, opts);
  doc.addEventListener("pointerover", glide, opts);
  doc.addEventListener("focusin", glide, opts);
  doc.addEventListener("focusout", clear, opts);
  doc.addEventListener("pointerout", clear, opts);
  doc.addEventListener("scroll", clear, opts);
  return () => controller.abort();
}
