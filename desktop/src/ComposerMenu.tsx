import { type ReactNode, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";

// Keep the menu inside the active native dialog so it inherits its focus
// boundary. Fixed coordinates let it escape the scroll area in Settings.
export function ComposerMenu({
  anchor,
  label,
  align = "start",
  close,
  children,
}: {
  anchor: HTMLButtonElement;
  label: string;
  align?: "start" | "end";
  close: (restore?: boolean) => void;
  children: ReactNode;
}) {
  const panel = useRef<HTMLElement>(null);
  const latest = useRef(close);
  useLayoutEffect(() => {
    latest.current = close;
  });
  useLayoutEffect(() => {
    const node = panel.current;
    if (!node) return;
    function place() {
      if (!node || !anchor.isConnected) return;
      const box = anchor.getBoundingClientRect();
      const margin = 10;
      const above = box.top - 6 - margin;
      const below = innerHeight - box.bottom - 6 - margin;
      const down = below >= 370 || below >= above;
      const available = Math.min(innerHeight - 2 * margin, Math.max(320, down ? below : above));
      node.style.maxHeight = `${available}px`;
      const { width, height } = node.getBoundingClientRect();
      const x = align === "end" ? box.right - width : box.left;
      const y = down ? box.bottom + 6 : box.top - height - 6;
      node.style.left = `${Math.max(margin, Math.min(innerWidth - width - margin, x))}px`;
      node.style.top = `${Math.max(margin, Math.min(innerHeight - height - margin, y))}px`;
    }
    function outside(e: Event) {
      // WebKit focuses the dialog itself between mousedown and click on a
      // button. The pointerdown already tells us if the click was outside.
      if (e.type === "focusin" && e.target === node?.closest("dialog")) return;
      if (e.target instanceof Node && !node?.contains(e.target) && !anchor.contains(e.target))
        latest.current(false);
    }
    function key(e: KeyboardEvent) {
      if (e.isComposing) return;
      const backToTrigger =
        e.key === "Tab" && e.shiftKey && e.target === node?.querySelector("[data-initial]");
      if (e.key === "Escape" || backToTrigger) {
        e.preventDefault();
        e.stopPropagation();
        latest.current(true);
      }
    }
    place();
    const resize = new ResizeObserver(place);
    resize.observe(node);
    resize.observe(anchor);
    window.addEventListener("resize", place);
    document.addEventListener("scroll", place, true);
    document.addEventListener("keydown", key, true);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    node.querySelector<HTMLElement>("[data-initial]")?.focus({ preventScroll: true });
    return () => {
      resize.disconnect();
      window.removeEventListener("resize", place);
      document.removeEventListener("scroll", place, true);
      document.removeEventListener("keydown", key, true);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
    };
  }, [anchor, align]);
  return createPortal(
    <section ref={panel} className="composer-menu" aria-label={label}>
      {children}
    </section>,
    anchor.closest("dialog") ?? document.body,
  );
}
