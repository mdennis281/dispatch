/**
 * How messages leave and arrive.
 *
 * One idea, played in either direction: the LINES between messages are what
 * lasts. Leaving, the lines turn solid, the messages fade off them one after
 * another, and the bare lines slide to wherever the next thing has its edges.
 * Arriving is the same thing backwards. The loader is a ruled grid with evenly
 * spaced edges (TranscriptSkeleton), so "chat to loader", "loader to chat" and
 * "chat to chat" are one movement with different ends, not three animations.
 *
 * Only the DOM half lives here; WHEN it plays is `useTranscriptMotion`.
 *
 * Everything animates a message's children or its `::after`, never the message
 * element. Its box therefore stays exactly where layout put it, and the scroll
 * restore that measures it (pageAnchor.ts) can't be thrown off mid-animation.
 */

const FADE_MS = 90;
const STAGGER_MS = 12;
/** The cascade stops growing here, so a screenful of one-liners isn't a slow reveal. */
const MAX_STAGGER_MS = 50;
/** Old edges to even spacing, and even spacing to the new edges. */
const GATHER_MS = 110;
const SLIDE_MS = 140;
/** A line going from solid back to the ordinary faint divider. */
const RELAX_MS = 200;

const SLIDE_EASE = "cubic-bezier(0.65, 0, 0.2, 1)";

/** Children with this attribute are containers: their children are the items. */
export const ITEMS_ATTR = "data-motion-items";
/** A cell of the loader grid, which always gives way to messages. */
export const CELL_ATTR = "data-motion-cell";
/** Every cell is this tall. The even spacing is what says "not messages yet". */
export const CELL_PX = 72;
/** The column's bottom padding (`py-2`): where the last line sits above the pane's edge. */
const COLUMN_END_PX = 8;

/** When item `order` (0 = first) starts its fade, relative to the first. */
export function staggerDelay(order: number): number {
  return Math.min(order * STAGGER_MS, MAX_STAGGER_MS);
}

/**
 * Which old line becomes which new one, matched from the BOTTOM: a transcript
 * is read from its newest message, so that is where a line should travel least.
 * Returns, per target, the index of its source, or -1 for a line that is new.
 */
export function pairFromBottom(sources: number, targets: number): number[] {
  return Array.from({ length: targets }, (_, i) => {
    const source = sources - (targets - i);
    return source >= 0 ? source : -1;
  });
}

/** Evenly spaced lines covering `top` to `bottom`, laid out upward from `bottom`. */
export function evenLines(top: number, bottom: number): number[] {
  const count = Math.max(1, Math.floor((bottom - top) / CELL_PX) + 1);
  return Array.from({ length: count }, (_, i) => bottom - (count - 1 - i) * CELL_PX);
}

/**
 * How long until every one of `running` is done.
 *
 * Asked of the animations, not worked out from when they were created: they
 * start on the first frame after the commit, and committing a long transcript
 * can take longer than a whole fade.
 */
export function timeLeft(running: Animation[]): number {
  return Math.max(
    0,
    ...running.map((a) =>
      a.playState === "finished"
        ? 0
        : Number(a.effect?.getComputedTiming().endTime ?? 0) - Number(a.currentTime ?? 0),
    ),
  );
}

export function prefersReducedMotion(): boolean {
  return (
    typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** Everything in the column that comes and goes as one unit, top to bottom. */
export function motionItems(column: HTMLElement): HTMLElement[] {
  return (Array.from(column.children) as HTMLElement[]).flatMap((child) =>
    child.hasAttribute(ITEMS_ATTR) ? (Array.from(child.children) as HTMLElement[]) : [child],
  );
}

const contents = (item: Element) => Array.from(item.children) as HTMLElement[];

function inView(items: HTMLElement[], scroller: HTMLElement): { el: HTMLElement; rect: DOMRect }[] {
  const pane = scroller.getBoundingClientRect();
  return items
    .map((el) => ({ el, rect: el.getBoundingClientRect() }))
    .filter(({ rect }) => rect.height > 0 && rect.bottom > pane.top && rect.top < pane.bottom);
}

/**
 * Whether an item has a line under it. Not every row does: two messages from
 * one speaker read as one, with no divider between them (`undividedItemIndices`).
 * The last row has none either, but its edge is still where the transcript ends.
 */
function hasLine(el: HTMLElement): boolean {
  if (!el.parentElement?.hasAttribute(ITEMS_ATTR)) return false;
  return !el.nextElementSibling || parseFloat(getComputedStyle(el).borderBottomWidth) > 0;
}

/* ------------------------------------------------------------------ leaving */

/** Where a line was, in viewport px. */
export interface Line {
  y: number;
  /** Already the stronger line rather than the ordinary faint divider. */
  solid: boolean;
  /** At rest in the loader grid, so already evenly spaced. */
  even: boolean;
}

/** One item on screen, recorded before React removed it. */
export interface Leaver {
  el: HTMLElement;
  /** A copy to fade out, or null if its contents weren't showing yet. */
  copy: HTMLElement | null;
  rect: DOMRect;
  /** Null if it has none. */
  line: Line | null;
}

/**
 * Record what is on screen. Must run BEFORE React commits the change.
 *
 * Copies, rather than keeping the old transcript mounted until it has faded:
 * that would leave one chat's live permission buttons under another's header.
 */
export function captureLeavers(items: HTMLElement[], scroller: HTMLElement): Leaver[] {
  const pane = scroller.getBoundingClientRect();
  return inView(items, scroller).map(({ el, rect }) => {
    let line: Leaver["line"] = null;
    if (hasLine(el)) {
      // Still sliding from the last change: carry on from where it has got to.
      const moving = el.dataset.lined !== undefined;
      const { transform } = getComputedStyle(el, "::after");
      const offset = moving && transform !== "none" ? new DOMMatrix(transform).m42 : 0;
      const cell = el.hasAttribute(CELL_ATTR);
      const y = rect.bottom + offset;
      // Only a line that can be seen. Scrolled up, the last message on screen is
      // cut off and its line is below the pane; starting one down there made the
      // next chat taller than it is, so the pane followed it down and every other
      // line jumped up off the divider it was meant to start on.
      if (y >= pane.top && y <= pane.bottom) {
        line = { y, solid: moving || cell, even: cell && Math.abs(offset) < 1 };
      }
    }

    const shown = contents(el).map((child) => Number(getComputedStyle(child).opacity));
    if (!shown.some((opacity) => opacity > 0.05)) return { el, copy: null, rect, line };
    const copy = el.cloneNode(true) as HTMLElement;
    copy.inert = true;
    copy.removeAttribute("data-row-id");
    delete copy.dataset.lined;
    contents(copy).forEach((child, i) => (child.style.opacity = String(shown[i])));
    // The loader's pulse stops in a copy; stop it where it was, not at full.
    const pulsing = el.querySelectorAll(".cm-skeleton");
    copy.querySelectorAll<HTMLElement>(".cm-skeleton").forEach((bars, i) => {
      bars.style.opacity = getComputedStyle(pulsing[i]!).opacity;
    });
    // A copied player would start fetching (and, with autoplay, playing) again.
    for (const media of copy.querySelectorAll("iframe, video, audio")) {
      for (const attr of ["src", "srcdoc", "autoplay"]) media.removeAttribute(attr);
    }
    return { el, copy, rect, line };
  });
}

/** Fade the copies away where they stood, top to bottom. */
export function fadeOut(leavers: Leaver[], layer: HTMLElement): Animation[] {
  // Measured now, not at capture: the new chat's task strip can appear or go
  // above the pane in the same commit, and the copies have to stay put on screen.
  const pane = layer.getBoundingClientRect();
  return leavers
    .filter((l) => l.copy)
    .map(({ copy, rect }, order) => {
      const node = copy!;
      Object.assign(node.style, {
        position: "absolute",
        boxSizing: "border-box",
        margin: "0",
        border: "0",
        top: `${rect.top - pane.top}px`,
        left: `${rect.left - pane.left}px`,
        width: `${rect.width}px`,
        height: `${rect.height}px`,
        contentVisibility: "visible",
      });
      layer.append(node);
      const fade = node.animate([{ opacity: 1 }, { opacity: 0 }], {
        duration: FADE_MS,
        delay: staggerDelay(order),
        easing: "ease-out",
        fill: "both",
      });
      fade.onfinish = fade.oncancel = () => node.remove();
      return fade;
    });
}

/* ----------------------------------------------------------------- arriving */

/** Animations still bringing an item in, so an interrupted one can be restarted. */
const arriving = new WeakMap<Element, Animation[]>();

/** Laid out, but its contents have not begun to show. */
export function isWaiting(el: Element): boolean {
  const fade = arriving.get(el)?.[0];
  return (
    !!fade &&
    fade.playState === "running" &&
    Number(fade.currentTime ?? 0) < Number(fade.effect?.getComputedTiming().delay ?? 0)
  );
}

/** Panes' worth of rows to measure: the one on screen, and the ones Chrome would
 *  lay out a frame later because they are close above it. */
const MEASURED_PANES = 2.5;

/**
 * Give the rows on screen, and just above it, their real heights, ending at `last`.
 *
 * A row nobody has looked at is a 90px `content-visibility` guess (`.cm-row-cv`).
 * Lines have to slide to where the edges ARE, and that rule's paint containment
 * would also clip a line on its way in from outside its row.
 */
function measureRows(items: HTMLElement[], last: number, paneHeight: number): () => void {
  const forced: HTMLElement[] = [];
  let height = 0;
  for (let i = last; i >= 0 && height < paneHeight * MEASURED_PANES; i--) {
    const el = items[i]!;
    el.style.contentVisibility = "visible";
    forced.push(el);
    height += el.offsetHeight;
  }
  return () => forced.forEach((el) => el.style.removeProperty("content-visibility"));
}

/**
 * Slide lines from where the old edges were to `fresh` items' own, then fade the
 * items in.
 *
 * Always by way of the even grid, also when the messages are already here and
 * no loader will show. Straight from one chat's edges to another's, the lines
 * crowded together on the way and read as a glitch.
 */
export function bringIn(opts: {
  items: HTMLElement[];
  fresh: ReadonlySet<HTMLElement>;
  /** Lines the old items left behind, top to bottom. */
  lines: Line[];
  /** Fades the lines wait for before they set off. */
  leaving: Animation[];
  /** Keep contents hidden at least this long (ms). */
  holdFor: number;
  scroller: HTMLElement;
  column: HTMLElement;
  layer: HTMLElement;
  /** Follow the newest row, if the reader is at the bottom. */
  pin: () => void;
}): void {
  const { items, fresh, lines, leaving, holdFor, scroller, column, layer, pin } = opts;
  const lastFresh = items.findLastIndex((el) => fresh.has(el));
  if (lastFresh < 0) return;

  // Real heights above the reader push them down; put them back. At the bottom
  // `pin` has the last word.
  const reader = items[lastFresh + 1];
  const readerTop = reader?.getBoundingClientRect().top;
  const release = measureRows(items, lastFresh, scroller.clientHeight);
  if (reader) scroller.scrollTop += reader.getBoundingClientRect().top - readerTop!;
  pin();
  // Anything that still resizes (an image, a row further up) would leave the chat
  // short of its newest message and no longer following the stream. But any write
  // to scrollTop cancels a smooth scroll, and the attention queue starts one to a
  // card right after switching: so only write when there is a gap to close, and
  // stop for good once something else has scrolled up.
  let rest = scroller.scrollTop;
  const resized = new ResizeObserver(() => {
    if (scroller.scrollTop < rest - 1) return resized.disconnect();
    if (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight > 1) pin();
    rest = scroller.scrollTop;
  });
  resized.observe(column);

  const still = prefersReducedMotion();
  const arrivals = inView(items, scroller).filter(({ el }) => fresh.has(el));
  const ruled = still ? [] : arrivals.filter(({ el }) => hasLine(el));
  // The lines set off while the last message is still fading, and the first
  // message starts to show as they settle; end to end it all took too long.
  const slideAt = timeLeft(leaving) * 0.6;
  const toCells = arrivals.some(({ el }) => el.hasAttribute(CELL_ATTR));
  const gather = !still && !toCells && lines.some((line) => !line.even);
  const gatheredAt = slideAt + (gather ? GATHER_MS : 0);
  const showAt = Math.max(still ? 0 : gatheredAt + SLIDE_MS * 0.75, holdFor);

  // The grid in between, or just the lines as they are if that is a grid already.
  const pane = scroller.getBoundingClientRect();
  const gridEnd = reader ? reader.getBoundingClientRect().top : pane.bottom - COLUMN_END_PX;
  const grid = gather ? evenLines(pane.top, gridEnd) : lines.map((line) => line.y);
  const sources = pairFromBottom(lines.length, grid.length);
  const slots = pairFromBottom(grid.length, ruled.length);
  /** A line's way through the grid to `end`, as offsets from `end`. */
  const wayTo = (slot: number, end: number, total: number): Keyframe[] => {
    const from = lines[sources[slot] ?? -1];
    const even = grid[slot] ?? end;
    const start = `translateY(${(from?.y ?? even) - end}px)`;
    const middle = `translateY(${even - end}px)`;
    const at = (ms: number) => ms / total;
    return [
      { transform: start, opacity: from ? (from.solid ? 1 : 0.4) : 0 },
      { transform: start, opacity: from ? 1 : 0, offset: at(slideAt), easing: SLIDE_EASE },
      // A line with no source has to be in by now, or the grid has gaps.
      { transform: middle, opacity: from || gather ? 1 : 0, offset: at(gatheredAt), easing: SLIDE_EASE },
    ];
  };

  const animations: Animation[] = [];
  // Newest first: the reverse of the way they leave.
  [...arrivals].reverse().forEach(({ el }, order) => {
    arriving.get(el)?.forEach((a) => a.cancel());
    const fades = contents(el).map((child) =>
      child.animate([{ opacity: 0 }, {}], {
        duration: FADE_MS,
        delay: showAt + (still ? 0 : staggerDelay(order)),
        easing: "ease-out",
        fill: "backwards",
      }),
    );
    arriving.set(el, fades);
    animations.push(...fades);
  });

  const settledAt = showAt + staggerDelay(arrivals.length) + FADE_MS;
  ruled.forEach(({ el, rect }, i) => {
    const total = settledAt + RELAX_MS;
    const at = (ms: number) => ms / total;
    el.dataset.lined = "";
    const line = el.animate(
      [
        ...wayTo(slots[i]!, rect.bottom, total),
        { transform: "none", opacity: 1, offset: at(gatheredAt + SLIDE_MS) },
        { transform: "none", opacity: 1, offset: at(settledAt) },
        { transform: "none", opacity: 0 },
      ],
      { duration: total, pseudoElement: "::after", fill: "backwards" },
    );
    // The row's own faint divider would give away where the line is heading.
    const divider = el.animate([{ borderColor: "transparent" }, { borderColor: "transparent" }], {
      duration: settledAt,
    });
    line.onfinish = () => delete el.dataset.lined;
    arriving.get(el)!.push(line, divider);
    animations.push(line, divider);
  });

  // More lines in the grid than the new screen has edges: the spare ones fade
  // where they stand while the rest slide away.
  if (!still) {
    const layerTop = layer.getBoundingClientRect().top;
    const total = gatheredAt + SLIDE_MS * 0.6;
    grid.slice(0, Math.max(0, grid.length - ruled.length)).forEach((y, slot) => {
      const node = document.createElement("div");
      node.className = "cm-motion-line";
      node.style.top = `${y - layerTop - 1}px`;
      layer.append(node);
      const fade = node.animate([...wayTo(slot, y, total), { transform: "none", opacity: 0 }], {
        duration: total,
        fill: "both",
      });
      fade.onfinish = fade.oncancel = () => node.remove();
    });
  }

  void Promise.allSettled(animations.map((a) => a.finished)).then(() => {
    release();
    resized.disconnect();
  });
}
