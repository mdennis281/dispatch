/**
 * What a plugin adds to the app goes away, and somebody may be looking at it. They are sent
 * elsewhere, but not while the plugin is being replaced: the new version may bring the same
 * page or tab back in a moment.
 */
let waiting: Array<() => void> | undefined;

/** `leave` what is about to go: now, or after a replacement that did not bring it back. */
export function leaving(leave: () => void, isBack: () => boolean): void {
  if (!waiting) leave();
  else waiting.push(() => {
    if (!isBack()) leave();
  });
}

/** Begins a replacement. The returned function ends it. */
export function replacing(): () => void {
  const later: Array<() => void> = (waiting = []);
  return () => {
    waiting = undefined;
    for (const settle of later) settle();
  };
}
