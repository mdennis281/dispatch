import {
  Component,
  useCallback,
  useLayoutEffect,
  useRef,
  type ReactNode,
  type RefObject,
} from "react";
import {
  bringIn,
  captureLeavers,
  CELL_ATTR,
  fadeOut,
  isWaiting,
  motionItems,
  prefersReducedMotion,
  type Leaver,
} from "./transcriptMotion.js";

/**
 * How long a loading transcript shows only its lines before it shows more.
 *
 * About as long as the old messages take to go and the lines to space out, so
 * the loader follows straight on. A load quicker than that never shows it, and
 * everything comes in together.
 */
const LOADER_AFTER_MS = 200;

/**
 * Calls `capture` when `id` changes, while the old rows are still in the DOM.
 *
 * A class because `getSnapshotBeforeUpdate` is the only place React offers that:
 * by the time any hook runs, they are gone.
 */
class BeforeChange extends Component<{ id: string; capture: () => void }> {
  override getSnapshotBeforeUpdate(prev: { id: string }): null {
    if (prev.id !== this.props.id) this.props.capture();
    return null;
  }
  // React warns about a snapshot with no componentDidUpdate to receive it.
  override componentDidUpdate(): void {}
  override render(): ReactNode {
    return null;
  }
}

/**
 * Plays messages out and in (see transcriptMotion.ts) when the chat changes,
 * when its first page lands, and when an older page lands under the reader.
 *
 * Rows streamed into an open chat and reconnects arrive as they always did.
 * Render the returned node inside the pane's `relative` box, over the scroller.
 *
 * Call AFTER the effects that reset or restore the scroll position: layout
 * effects run in order, and this one measures where rows ended up.
 */
export function useTranscriptMotion(opts: {
  chatId: string;
  scrollRef: RefObject<HTMLDivElement | null>;
  columnRef: RefObject<HTMLDivElement | null>;
  /** The first page is still on its way. */
  awaiting: boolean;
  /** An older page is still on its way. */
  loadingOlder: boolean;
  /** Follow the newest row, if the reader hasn't scrolled away. */
  pin: () => void;
}): ReactNode {
  const { chatId, scrollRef, columnRef, awaiting, loadingOlder, pin } = opts;
  const layerRef = useRef<HTMLDivElement>(null);
  /** Set by `capture`, used by the effect of the same commit. */
  const before = useRef<{ items: Set<Element>; leavers: Leaver[] } | null>(null);
  const known = useRef<Set<Element>>(new Set());
  const leaving = useRef<Animation[]>([]);
  const last = useRef({ chatId: "", awaiting: false });
  const waitingSince = useRef(0);

  const capture = useCallback(() => {
    const scroller = scrollRef.current;
    const column = columnRef.current;
    if (!scroller || !column) return;
    const items = motionItems(column);
    before.current = { items: new Set(items), leavers: captureLeavers(items, scroller) };
  }, [scrollRef, columnRef]);

  // Every commit, deliberately: while the first page is out, what can add a row
  // is open-ended (a live append, a permission card, the stream). The rest of
  // the time this is one check.
  useLayoutEffect(() => {
    const change = before.current;
    before.current = null;
    const switched = last.current.chatId !== chatId;
    if (switched || (awaiting && !last.current.awaiting)) waitingSince.current = performance.now();
    last.current = { chatId, awaiting };

    const scroller = scrollRef.current;
    const column = columnRef.current;
    const layer = layerRef.current;
    if (!scroller || !column || !layer || (!change && !awaiting)) return;

    const items = motionItems(column);
    // React reuses elements across chats, so after a switch nothing is "already
    // there". Within a chat, an item that is still waiting to show starts over,
    // so that it comes in together with the page that just landed.
    const already = switched ? new Set<Element>() : (change?.items ?? known.current);
    const fresh = new Set(
      items.filter((el) => !already.has(el) || (change !== null && isWaiting(el))),
    );
    known.current = new Set(items);
    if (!fresh.size) return;

    const leavers = (change?.leavers ?? []).filter(
      ({ el }) => switched || !el.isConnected || el.hasAttribute(CELL_ATTR),
    );
    if (!prefersReducedMotion()) leaving.current.push(...fadeOut(leavers, layer));
    leaving.current = leaving.current.filter((a) => a.playState !== "finished");

    bringIn({
      items,
      fresh,
      lines: leavers.flatMap(({ line }) => line ?? []),
      leaving: leaving.current,
      holdFor: awaiting ? waitingSince.current + LOADER_AFTER_MS - performance.now() : 0,
      scroller,
      column,
      layer,
      pin,
    });
  });

  return (
    <>
      <BeforeChange id={`${chatId}|${awaiting}|${loadingOlder}`} capture={capture} />
      <div
        ref={layerRef}
        aria-hidden
        className="cm-motion-layer pointer-events-none absolute inset-0 overflow-hidden"
      />
    </>
  );
}
