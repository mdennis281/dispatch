import {
  Component,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import {
  captureGhosts,
  dropIn,
  liftOut,
  prefersReducedMotion,
  timeLeft,
  transcriptItems,
  type Ghost,
} from "./transcriptMotion.js";

/**
 * How long a loading transcript stays blank before the pane shows what it has.
 *
 * Most loads land inside this, so everything comes down together and no loading
 * state flashes. Past it, whatever has arrived comes down on its own under a
 * skeleton, and the rest follows when it lands. Longer than the exit, so the
 * skeleton never appears underneath messages that are still leaving.
 */
export const LOAD_GRACE_MS = 450;

/**
 * Whether `chatId` has been open longer than {@link LOAD_GRACE_MS}.
 *
 * Timed from the open, not from each load: a Retry or a reconnect also loads,
 * and holding the pane back again there would blank rows already being read.
 */
export function useLoadGrace(chatId: string): boolean {
  // The chat it ran out FOR, not a boolean: a boolean would still be true from
  // the previous chat on the very render that switches.
  const [expiredFor, setExpiredFor] = useState<string | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => setExpiredFor(chatId), LOAD_GRACE_MS);
    return () => {
      clearTimeout(timer);
      setExpiredFor(null);
    };
  }, [chatId]);
  return expiredFor === chatId;
}

/**
 * Calls `capture` when `chatId` changes, while the old chat is still in the DOM.
 *
 * A class because `getSnapshotBeforeUpdate` is the only place React offers that:
 * by the time any hook runs, the old rows are gone.
 */
class BeforeSwitch extends Component<{ chatId: string; capture: () => void }> {
  override getSnapshotBeforeUpdate(prev: { chatId: string }): null {
    if (prev.chatId !== this.props.chatId) this.props.capture();
    return null;
  }
  // React warns about a snapshot with no componentDidUpdate to receive it.
  override componentDidUpdate(): void {}
  override render(): ReactNode {
    return null;
  }
}

/** A transcript whose messages have not all come down yet. */
interface Opening {
  ghosts: Ghost[];
  /** The old messages' way out; the new ones wait for it. */
  leaving: Animation[];
  /** Items already brought down, so a late page animates only what it added. */
  landed: WeakSet<Element>;
}

/**
 * Plays the message animation: a switch sends the old chat's messages out, and
 * a switch or a first load (a Retry, say) brings the new ones in.
 *
 * Rows streamed into an open chat, older pages and reconnects arrive as they
 * always did. Render the returned node inside the pane's
 * `relative` box, over the scroller.
 *
 * Call AFTER the effect that resets the scroll follow for the new chat, since
 * layout effects run in order and this one measures where rows ended up.
 */
export function useTranscriptSwitch(opts: {
  chatId: string;
  scrollRef: RefObject<HTMLDivElement | null>;
  columnRef: RefObject<HTMLDivElement | null>;
  rowsRef: RefObject<HTMLDivElement | null>;
  /** More of this transcript is still on its way. */
  loading: boolean;
  /** The pane is holding its contents back (see `transcriptView`). */
  held: boolean;
  /** Follow the newest row, if the reader hasn't scrolled away. */
  pin: () => void;
}): ReactNode {
  const { chatId, scrollRef, columnRef, rowsRef, loading, held, pin } = opts;
  const layerRef = useRef<HTMLDivElement>(null);
  const opening = useRef<Opening | null>(null);
  const wasLoading = useRef(false);

  const capture = useCallback(() => {
    const scroller = scrollRef.current;
    const column = columnRef.current;
    if (!scroller || !column) return;
    opening.current = {
      ghosts: prefersReducedMotion()
        ? []
        : captureGhosts(transcriptItems(column, rowsRef.current), scroller),
      leaving: [],
      landed: new WeakSet(),
    };
  }, [scrollRef, columnRef, rowsRef]);

  // Every commit, deliberately: what can add a row mid-opening is open-ended
  // (the page, a live append, a permission card, the stream), and outside an
  // opening this is one null check.
  useLayoutEffect(() => {
    if (loading && !wasLoading.current) {
      opening.current ??= { ghosts: [], leaving: [], landed: new WeakSet() };
    }
    wasLoading.current = loading;

    const state = opening.current;
    const scroller = scrollRef.current;
    const column = columnRef.current;
    if (!state || !scroller || !column) return;

    if (state.ghosts.length && layerRef.current) {
      state.leaving = liftOut(state.ghosts, layerRef.current);
      state.ghosts = [];
    }
    if (held) return;

    const items = transcriptItems(column, rowsRef.current);
    if (items.some((el) => !state.landed.has(el))) {
      dropIn({
        items,
        fresh: (el) => !state.landed.has(el),
        scroller,
        column,
        delay: timeLeft(state.leaving),
        pin,
      });
      for (const el of items) state.landed.add(el);
    }
    if (!loading) opening.current = null;
  });

  return (
    <>
      <BeforeSwitch chatId={chatId} capture={capture} />
      <div
        ref={layerRef}
        aria-hidden
        className="cm-ghosts pointer-events-none absolute inset-0 divide-y divide-line-soft/70 overflow-hidden"
      />
    </>
  );
}
