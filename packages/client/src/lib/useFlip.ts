import { useLayoutEffect, useRef, type RefObject } from "react";

/**
 * Minimal, dependency-free FLIP animation for a reordering list. After every
 * commit it measures each `[data-flip-id]` child's position (scroll-independent
 * `offsetTop`) and, when a row has moved since the previous commit, plays it
 * from its old spot to the new one with a short transform transition. Rows that
 * appeared or were removed don't animate. Deliberately "minor": a ~220ms ease,
 * `transform`-only (no layout cost, respects `prefers-reduced-motion` below).
 *
 * Pass the container ref; tag each animating child with `data-flip-id={id}`. The
 * container must not be positioned, or `offsetTop` would mean two different things.
 *
 * `active` exists for the mobile sidebar drawer and for the sidebar's closed
 * groups. While the drawer is parked off-canvas the list still reorders as chats gain activity, and every one of
 * those moves would be queued up as a delta against a layout nobody has seen —
 * so the first frame after opening plays a burst of animations from positions
 * the rows never visibly occupied. Passing `false` while the container is
 * hidden drops the remembered positions, which makes every row read as "new"
 * on the next open, and new rows don't animate.
 */
export function useFlipReorder(
  containerRef: RefObject<HTMLElement | null>,
  active = true,
): void {
  const prev = useRef<Map<string, number>>(new Map());

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    if (!active) {
      prev.current = new Map();
      return;
    }
    const reduce =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

    const rows = el.querySelectorAll<HTMLElement>("[data-flip-id]");
    const next = new Map<string, number>();
    // From the list, not from the offset parent, which is not always the same element: the
    // boot animation's transform makes the column's inner box one for as long as it runs.
    // Every row then read 48px off at each end of it, and the whole list slid.
    const top = el.offsetTop;
    rows.forEach((row) => next.set(row.dataset.flipId!, row.offsetTop - top));

    if (!reduce) {
      rows.forEach((row) => {
        const id = row.dataset.flipId!;
        const was = prev.current.get(id);
        const now = next.get(id)!;
        if (was === undefined || was === now) return;
        const dy = was - now;
        if (Math.abs(dy) < 1) return;
        // Invert: jump back to the old position with no transition…
        row.style.transition = "none";
        row.style.transform = `translateY(${dy}px)`;
        void row.offsetHeight; // force reflow so the start position sticks
        // …then Play to the new position.
        requestAnimationFrame(() => {
          row.style.transition = "transform 220ms cubic-bezier(0.2,0.8,0.2,1)";
          row.style.transform = "";
        });
      });
    }
    prev.current = next;
  });
}
