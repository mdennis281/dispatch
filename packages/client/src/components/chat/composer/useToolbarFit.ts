import { useCallback, useLayoutEffect, useRef, useState } from "react";
import {
  demote,
  evictedCount,
  promote,
  reconcile,
  widestSizes,
  type ComposerSizes,
} from "../../../lib/composerFit.js";
import type { ComposerVisibility, useComposerRegistry } from "../../../lib/composerPrefs.js";

/**
 * How big to draw each toolbar control so the row fits, found by measuring.
 *
 * Everything passed in can change the row's natural width without changing its box, which
 * is why it is asked for: a new label has to be measured again.
 */
export function useToolbarFit({
  visible,
  runtimeControls,
  phone,
  running,
  model,
  modeId,
  modeName,
  agentId,
  agentName,
  effort,
  personaLabel,
}: {
  visible: ComposerVisibility;
  runtimeControls: ReturnType<typeof useComposerRegistry.getState>["runtime"];
  phone: boolean;
  running: boolean;
  model: string;
  modeId: string;
  modeName: string;
  agentId: string | undefined;
  agentName: string | undefined;
  effort: string;
  personaLabel: string | null;
}) {
  // How big each control is currently drawn — derived from measurement, never
  // stored. Starts at everything's widest and gets walked down by `fit` below.
  const [sizes, setSizes] = useState<ComposerSizes>(() => widestSizes(visible));
  const evicted = evictedCount(sizes, visible);
  const toolbarRef = useRef<HTMLDivElement>(null);
  // The row width at which the CURRENT layout was last seen to overflow. Growing
  // a control back is only retried once the row is meaningfully wider than that,
  // which is the hysteresis that stops the two states flip-flopping on the
  // boundary pixel.
  const blockedWidthRef = useRef(0);
  // `step` is memoized with no deps (the ResizeObserver must not be torn down and
  // rebuilt on every preference change), so it reads visibility through a ref.
  const visibleRef = useRef(visible);
  visibleRef.current = visible;

  // One measurement step. The row is `flex-nowrap` with non-shrinking children,
  // so `scrollWidth > clientWidth` means the current layout genuinely doesn't
  // fit — and the fix is to shrink exactly ONE control by one rung and measure
  // again. Each step re-renders and re-runs this effect, so the row converges on
  // the widest layout that fits, in at most (controls × rungs) passes. All of it
  // happens in layout effects, before paint, so the walk is never visible.
  //
  // Growing back is the same loop in reverse, gated on `blockedWidthRef`: the
  // width at which we last saw an overflow. Without that gate a promotion that
  // doesn't fit would be undone by the next demotion, forever.
  const step = useCallback(() => {
    const el = toolbarRef.current;
    if (!el) return;
    const width = el.clientWidth;
    if (el.scrollWidth > width + 1) {
      // Remember that THIS layout is too wide here, so we don't immediately try
      // to grow back into the space we just proved isn't there.
      blockedWidthRef.current = width;
      setSizes((cur) => demote(cur, visibleRef.current) ?? cur);
      return;
    }
    if (width > blockedWidthRef.current + 4) {
      setSizes((cur) => promote(cur, visibleRef.current) ?? cur);
    }
  }, []);

  // Re-measure on width changes (debounced so a drag-resize doesn't thrash) and
  // once synchronously on mount — before paint, so an overflowing first render
  // never flashes. A ResizeObserver on the row catches container width changes.
  useLayoutEffect(() => {
    const el = toolbarRef.current;
    if (!el) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onResize = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(step, 90);
    };
    step();
    const ro = new ResizeObserver(onResize);
    ro.observe(el);
    return () => {
      if (timer) clearTimeout(timer);
      ro.disconnect();
    };
  }, [step]);

  // Drive the convergence loop: every accepted step changes `sizes`, which runs
  // this again until neither `demote` nor `promote` has anything left to do.
  useLayoutEffect(() => {
    step();
  }, [step, sizes]);

  // The control labels (model / agent / mode name) change the natural width
  // without changing the row's box, so ResizeObserver won't fire. Worse, they
  // can only ever make the row NARROWER or wider by an amount we can't predict —
  // so clear the hysteresis gate and let the loop re-derive the whole layout from
  // scratch. `visible` belongs here for the same reason: switching a control on
  // changes the natural width without changing the box.
  useLayoutEffect(() => {
    blockedWidthRef.current = 0;
    setSizes((cur) => reconcile(cur, visible));
    step();
  }, [
    step,
    phone,
    // Stop appears beside Send mid-turn, which is ~60px the row suddenly hasn't
    // got — the layout has to be re-derived when a turn starts and ends.
    running,
    model,
    modeId,
    agentId,
    effort,
    agentName,
    personaLabel,
    modeName,
    visible,
    // A plugin control registering is a new icon the row has to make room for.
    runtimeControls,
  ]);

  return { toolbarRef, sizes, evicted };
}
