import { cn } from "../../lib/cn.js";

/**
 * The 3px bar marking the selected row.
 *
 * Always mounted, never conditionally rendered: it has to be here to animate
 * OUT of, and a rail that only exists while selected can only ever pop. Active
 * plays `cm-rail-in` (slide from the edge, overshoot, recover — see index.css);
 * inactive is a plain transition back to nothing, so clicking down the list
 * reads as one selection travelling rather than two unrelated bars blinking.
 */
export function ActiveRail({ active }: { active: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        // `cm-rail` is the hook reduced-motion needs: the retract is a Tailwind
        // transition on the inactive branch below, which a rule naming only
        // `cm-rail-in` cannot reach.
        "cm-rail pointer-events-none absolute inset-y-0 left-0 w-[3px] origin-left bg-accent",
        active
          ? "cm-rail-in scale-x-100 opacity-100"
          // `scale`, NOT `transform`, and the difference is the whole retract.
          // Tailwind v4 compiles `scale-x-*` to the independent `scale`
          // property (`scale: var(--tw-scale-x) var(--tw-scale-y)`), so a
          // hand-written `transition-[transform,opacity]` covers nothing here:
          // `scale` snapped 100% → 0% on one frame and the fade had a
          // zero-width bar left to fade. The named `transition-transform` would
          // work — v4 expands it to `transform, translate, scale, rotate` — but
          // it can't carry opacity too, so the list stays explicit and names
          // `scale` itself. The entry keyframes are unaffected: they animate
          // `transform`, which composes with `scale` independently.
          : "scale-x-0 opacity-0 transition-[scale,opacity] duration-200 ease-[var(--ease-out)]",
      )}
    />
  );
}
