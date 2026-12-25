/**
 * The movement of a chat switch: the old chat's messages lift out through the
 * top of the pane, the new one's come down into their places.
 *
 * Only the DOM half lives here. WHEN each half plays is `useTranscriptSwitch`,
 * and what the pane shows meanwhile is `transcriptView`.
 *
 * Web Animations rather than CSS classes because both the set of rows and their
 * delays are only known at the moment of the switch, and because a finished
 * animation leaves nothing behind: a leftover `transform` on a row would be the
 * containing block for every `position: fixed` descendant.
 */

/** One row's travel out, and how far apart neighbouring rows set off. */
const LIFT_MS = 180;
const DROP_MS = 320;
const STAGGER_MS = 16;
/** The stagger stops growing here, so thirty one-line rows aren't a slow reveal. */
const MAX_STAGGER_MS = 80;

/** With reduced motion nothing travels; the new messages just fade in. */
const FADE_MS = 140;

const LIFT_EASE = "cubic-bezier(0.5, 0, 0.85, 0.5)";
const DROP_EASE = "cubic-bezier(0.22, 1, 0.36, 1)";

/** When row `order` (0 = first to move) sets off, relative to the first. */
export function staggerDelay(order: number): number {
  return Math.min(order * STAGGER_MS, MAX_STAGGER_MS);
}

export function prefersReducedMotion(): boolean {
  return (
    typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * Everything in the pane that moves as one unit: each transcript row, plus
 * whatever sits beside the transcript in the column (a placeholder, the loading
 * skeleton, the failure banner, "Load earlier messages").
 */
export function transcriptItems(column: HTMLElement, rows: HTMLElement | null): HTMLElement[] {
  return (Array.from(column.children) as HTMLElement[]).flatMap((child) =>
    child === rows ? (Array.from(child.children) as HTMLElement[]) : [child],
  );
}

function inView(items: HTMLElement[], scroller: HTMLElement): { el: HTMLElement; rect: DOMRect }[] {
  const pane = scroller.getBoundingClientRect();
  return items
    .map((el) => ({ el, rect: el.getBoundingClientRect() }))
    .filter(({ rect }) => rect.height > 0 && rect.bottom > pane.top && rect.top < pane.bottom);
}

/** A picture of one row, taken before React removed the row itself. */
export interface Ghost {
  node: HTMLElement;
  rect: DOMRect;
  opacity: number;
}

/**
 * Copy the rows on screen. Must run BEFORE React commits the next chat.
 *
 * Copies, rather than keeping the old transcript mounted for the length of the
 * exit: that would leave another chat's live permission buttons under the new
 * chat's header, and delay the new transcript's render to pay for it.
 */
export function captureGhosts(items: HTMLElement[], scroller: HTMLElement): Ghost[] {
  const ghosts: Ghost[] = [];
  for (const { el, rect } of inView(items, scroller)) {
    const style = getComputedStyle(el);
    // Mid-switch already: a row still waiting for its turn was never seen, and
    // must not flash up on its way out.
    const opacity = Number(style.opacity);
    if (style.visibility === "hidden" || opacity < 0.05) continue;
    const node = el.cloneNode(true) as HTMLElement;
    node.inert = true;
    node.removeAttribute("data-row-id");
    // A copied player would start fetching (and, with autoplay, playing) again.
    for (const media of node.querySelectorAll("iframe, video, audio")) {
      media.removeAttribute("src");
      media.removeAttribute("srcdoc");
      media.removeAttribute("autoplay");
    }
    ghosts.push({ node, rect, opacity });
  }
  return ghosts;
}

/** Send the copies up out of the pane, topmost first so they never overlap. */
export function liftOut(ghosts: Ghost[], layer: HTMLElement): Animation[] {
  // Measured now, not at capture: the new chat's task strip can appear or go
  // above the pane in the same commit, and the copies have to stay put on screen.
  const pane = layer.getBoundingClientRect();
  return ghosts.map(({ node, rect, opacity }, order) => {
    Object.assign(node.style, {
      position: "absolute",
      boxSizing: "border-box",
      margin: "0",
      top: `${rect.top - pane.top}px`,
      left: `${rect.left - pane.left}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
      contentVisibility: "visible",
    });
    layer.append(node);
    const travel = node.animate(
      [
        { transform: "translateY(0)", opacity },
        { opacity, offset: 0.6 },
        { transform: `translateY(${-pane.height}px)`, opacity: 0 },
      ],
      { duration: LIFT_MS, delay: staggerDelay(order), easing: LIFT_EASE, fill: "both" },
    );
    travel.onfinish = travel.oncancel = () => node.remove();
    return travel;
  });
}

/**
 * How long until every one of `travels` is done.
 *
 * Asked of the animations, not worked out from when they were created: they
 * start on the first frame after the commit, and committing a long transcript
 * can take longer than the whole exit. Timed by the clock, the new messages
 * came down through the old ones.
 */
export function timeLeft(travels: Animation[]): number {
  return Math.max(
    0,
    ...travels.map((t) =>
      t.playState === "finished"
        ? 0
        : Number(t.effect?.getComputedTiming().endTime ?? 0) - Number(t.currentTime ?? 0),
    ),
  );
}

/**
 * Give the newest screenful its real height.
 *
 * A row nobody has looked at is a 90px `content-visibility` guess (see
 * `.cm-row-cv`), and a row waiting above the pane still counts as off screen.
 * Left alone, rows swapped guess for truth halfway down and shoved each other.
 */
function renderNewest(items: HTMLElement[], paneHeight: number): () => void {
  const forced: HTMLElement[] = [];
  let height = 0;
  for (let i = items.length - 1; i >= 0 && height < paneHeight; i--) {
    const el = items[i]!;
    el.style.contentVisibility = "visible";
    forced.push(el);
    height += el.offsetHeight;
  }
  return () => forced.forEach((el) => el.style.removeProperty("content-visibility"));
}

/**
 * Bring `fresh` down into place from above the pane, bottom row first: it has
 * the furthest to be read from and the others stack onto it.
 */
export function dropIn(opts: {
  items: HTMLElement[];
  fresh: (el: HTMLElement) => boolean;
  scroller: HTMLElement;
  column: HTMLElement;
  delay: number;
  /** Re-pin the scroll once heights are real, before anything is measured. */
  pin: () => void;
}): void {
  const { items, fresh, scroller, column, delay, pin } = opts;
  const height = scroller.clientHeight;
  const still = prefersReducedMotion();
  const release = renderNewest(items, height);
  pin();
  // Rows just ABOVE the pane also trade their guessed height for the real one,
  // a frame or two from now, and with rows in transit the browser's own scroll
  // anchoring doesn't absorb it. Unpinned, the chat opened short of its newest
  // message and stopped following the stream.
  const resized = new ResizeObserver(pin);
  resized.observe(column);
  const travels = inView(items, scroller)
    .filter(({ el }) => fresh(el))
    .reverse()
    .map(({ el }, order) =>
      el.animate(
        still
          ? [{ opacity: 0 }, { opacity: 1 }]
          : [
              { transform: `translateY(${-height}px)`, opacity: 0 },
              { opacity: 1, offset: 0.4 },
              { transform: "translateY(0)", opacity: 1 },
            ],
        {
          duration: still ? FADE_MS : DROP_MS,
          delay: still ? 0 : delay + staggerDelay(order),
          easing: DROP_EASE,
          // Hidden through the delay, and nothing kept once it has landed.
          fill: "backwards",
        },
      ),
    );
  void Promise.allSettled(travels.map((t) => t.finished)).then(() => {
    release();
    resized.disconnect();
  });
}
