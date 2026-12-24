import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { Editor } from "@tiptap/react";
import { blockingQuestion, composerDeferred, isDoubleTap } from "../../../lib/composerDefer.js";
import { isTouchPrimary } from "../../../lib/submitHint.js";
import { useAttention } from "../../../stores/attention.js";
import { focusAttentionItem } from "../../attention/focus.js";

/** The composer stepping aside while a question waits, and the way to get it back. */
export function useQuestionStandDown({
  chatId,
  editor,
  hasDraft,
}: {
  chatId: string;
  editor: Editor | null;
  /** Something typed, attached or uploading. Never collapsed away. */
  hasDraft: boolean;
}) {
  // An open AskUserQuestion on THIS chat, if there is one. See lib/composerDefer
  // for why the composer gets out of its way, and for the reclaim latch.
  const question = useAttention((s) => blockingQuestion(s.items, chatId));
  const [reclaimed, setReclaimed] = useState<string | null>(null);
  const deferred = composerDeferred(question, reclaimed, hasDraft);
  // Scoped to the question it was aimed at, not a bare timestamp: the Composer
  // is NOT remounted on a chat switch, so one tap on chat A's stub followed
  // within the window by one on chat B's — exactly what triaging the Attention
  // Queue looks like — would otherwise read as a double-tap and hand back a
  // composer nobody asked for.
  const lastStubTapRef = useRef<{ id: string; at: number }>({ id: "", at: 0 });

  /**
   * How tall the stood-down composer actually is, measured.
   *
   * The stand-down bar stops following the keyboard by giving up exactly
   * `--dp-kb` of layout height (see the wrapper in `Composer`), and that
   * subtraction has to start from the box's REAL height or it leaves a dead
   * band under the bar at rest. It cannot be a constant: the row below the bar
   * is the live control row, which is a different height with a Stop button in
   * it, at a different UI scale, or after the fit walk drops a rung. Observed
   * rather than read once, for the same reason.
   *
   * Only while deferred — the composer grows with every line you type, and an
   * observer that re-rendered on each of those would be a cost paid by everyone
   * for a number nothing reads.
   */
  const deferBoxRef = useRef<HTMLDivElement>(null);
  const [deferHeight, setDeferHeight] = useState(0);
  useLayoutEffect(() => {
    if (!deferred) {
      setDeferHeight(0);
      return;
    }
    const el = deferBoxRef.current;
    if (!el) return;
    const read = () => setDeferHeight(el.offsetHeight);
    read();
    // The wrapper constrains its OWN height, never the box's — the box is a
    // block that simply overflows it — so this cannot feed back on itself.
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [deferred]);
  // Named per device: there is no "tap" on a desktop and no "click" on a phone,
  // and this hint is the ONLY place the way back is written down.
  const reclaimHint = useMemo(
    () => (isTouchPrimary() ? "double-tap to type" : "double-click to type"),
    [],
  );

  /**
   * Hand the real composer back.
   *
   * `flushSync` so the editor is out of `display: none` and focusable BEFORE
   * this handler returns: iOS only raises the keyboard for a focus that happens
   * inside the gesture that asked for it, and a `requestAnimationFrame` here
   * would land outside it — giving back a composer with no keyboard, which on a
   * phone is giving back nothing.
   */
  const reclaimComposer = useCallback(() => {
    if (!question) return;
    flushSync(() => setReclaimed(question.id));
    editor?.commands.focus("end");
  }, [editor, question]);

  /**
   * One tap points at the card; two give up the nudge and hand the box back.
   *
   * The single tap is the whole "push toward answering, don't force it": the
   * most likely reason to be poking at the bottom of the screen with a question
   * open is that you have scrolled past the card and lost it, so the first tap
   * scrolls it back into view and flashes it.
   */
  const onStubTap = useCallback(() => {
    if (!question) return;
    const now = Date.now();
    const last = lastStubTapRef.current;
    if (last.id === question.id && isDoubleTap(now, last.at)) {
      lastStubTapRef.current = { id: "", at: 0 };
      reclaimComposer();
      return;
    }
    lastStubTapRef.current = { id: question.id, at: now };
    focusAttentionItem(question);
  }, [question, reclaimComposer]);

  return { deferred, deferBoxRef, deferHeight, reclaimHint, onStubTap };
}
