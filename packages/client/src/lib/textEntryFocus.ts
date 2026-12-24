/**
 * Whether the caret is in a text field, told late when it leaves.
 *
 * Callers lay the page out by this: the bottom nav hides while you type and comes back
 * when you stop. A press on a button moves the focus at its START, so a caller told right
 * then puts the nav back mid-press, the button moves out from under the pointer, the
 * release lands on something else, and the browser makes no click. That was a tap on Send
 * that did nothing.
 *
 * So "left" waits until no pointer is down, and then for the next task: a tap's mouse
 * events all arrive after the finger has lifted, in one task that ends with the click.
 */
export function watchTextEntry(
  doc: EventTarget,
  isTextEntry: (el: EventTarget | null) => boolean,
  onChange: (typing: boolean) => void,
): () => void {
  let pressed = false;
  let leaving = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const settle = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      leaving = false;
      onChange(false);
    });
  };
  const leave = () => {
    leaving = true;
    if (!pressed) settle();
  };
  const onIn = (e: Event) => {
    if (!isTextEntry(e.target)) return leave();
    leaving = false;
    clearTimeout(timer);
    onChange(true);
  };
  const onDown = () => {
    pressed = true;
    // A press landing during the wait has a click of its own to protect.
    clearTimeout(timer);
  };
  const onUp = () => {
    pressed = false;
    if (leaving) settle();
  };

  // Capture, so a control that stops the event still counts as a press.
  const listeners: [string, (e: Event) => void][] = [
    ["focusin", onIn],
    ["focusout", leave],
    ["pointerdown", onDown],
    ["pointerup", onUp],
    ["pointercancel", onUp],
  ];
  for (const [type, fn] of listeners) doc.addEventListener(type, fn, true);
  return () => {
    clearTimeout(timer);
    for (const [type, fn] of listeners) doc.removeEventListener(type, fn, true);
  };
}
