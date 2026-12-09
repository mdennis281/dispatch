/**
 * The user's keyboard shortcuts — overrides over `lib/keybinds`' defaults — and
 * the one window listener that turns a global chord into an action.
 *
 * PER BROWSER, like the theme (stores/theme), and for a sharper version of the
 * same reason: shortcuts belong to a keyboard. A Mac, a Windows desktop and a
 * phone are all reaching the same `config/`, and "send with ↵" chosen on a
 * desktop must not turn the phone's Return key into a Send button. It also keeps
 * this off the full-replace `PUT /api/settings`, where every field not routed
 * through the Settings draft needs a hand-written preserve line or a theme
 * change wipes it.
 *
 * Only OVERRIDES are stored, never the resolved map, so a default changed in a
 * later release reaches everyone who never touched that row.
 */
import { useEffect, useMemo, useRef } from "react";
import { create } from "zustand";
import {
  actionForChord,
  chordFromEvent,
  formatChord,
  hasCommandModifier,
  isKeybindId,
  resolveKeybinds,
  type KeybindId,
  type KeybindMap,
  type KeybindOverrides,
} from "../lib/keybinds.js";
import { isApple } from "../lib/submitHint.js";
import { localStore } from "../lib/localStore.js";

export const KEYBINDS_STORAGE_KEY = "dispatch:keybinds";

/** Tolerant read: anything malformed is dropped rather than failing boot over a shortcut. */
export function parseOverrides(raw: string | null): KeybindOverrides {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: KeybindOverrides = {};
    for (const [id, chord] of Object.entries(parsed)) {
      // An id a later release removed is dropped here, so it can't haunt the
      // conflict check as a chord nothing visible owns.
      if (!isKeybindId(id)) continue;
      if (chord === null || typeof chord === "string") out[id] = chord;
    }
    return out;
  } catch {
    return {};
  }
}

function readStored(): KeybindOverrides {
  try {
    return parseOverrides(localStore()?.getItem(KEYBINDS_STORAGE_KEY) ?? null);
  } catch {
    // Runs at import. Node 25's built-in `localStorage` is an object with no
    // methods unless started with --localstorage-file, so any test importing a
    // module that imports this store died here before reaching its first case.
    return {};
  }
}

function persist(overrides: KeybindOverrides): void {
  const store = localStore();
  if (!store) return;
  try {
    if (Object.keys(overrides).length) store.setItem(KEYBINDS_STORAGE_KEY, JSON.stringify(overrides));
    else store.removeItem(KEYBINDS_STORAGE_KEY);
  } catch {
    // Quota / blocked: the binding holds for this session, just not the next.
  }
}

interface KeybindsStore {
  overrides: KeybindOverrides;
  /** Bind `id` to `chord`; `null` UNBINDS it (distinct from resetting it). */
  setBinding: (id: KeybindId, chord: string | null) => void;
  /** Back to the shipped default. */
  resetBinding: (id: KeybindId) => void;
  resetAll: () => void;
}

export const useKeybinds = create<KeybindsStore>((set, get) => {
  const write = (overrides: KeybindOverrides) => {
    persist(overrides);
    set({ overrides });
  };
  return {
    overrides: readStored(),
    setBinding: (id, chord) => write({ ...get().overrides, [id]: chord }),
    resetBinding: (id) => {
      const { [id]: _gone, ...rest } = get().overrides;
      write(rest);
    },
    resetAll: () => write({}),
  };
});

// Another tab rebinding something should reach this one without a reload —
// otherwise two windows of the same app answer the same key differently.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key === KEYBINDS_STORAGE_KEY) useKeybinds.setState({ overrides: parseOverrides(e.newValue) });
  });
}

/** The chords in force right now, for code outside React (editor key handlers). */
export function currentKeybinds(): KeybindMap {
  return resolveKeybinds(useKeybinds.getState().overrides, isApple());
}

/** The chords in force, re-rendering when the user rebinds anything. */
export function useKeybindMap(): KeybindMap {
  const overrides = useKeybinds((s) => s.overrides);
  return useMemo(() => resolveKeybinds(overrides, isApple()), [overrides]);
}

/**
 * One action's chord as this machine spells it (`⌘K` / `Ctrl+K`), or `""` when
 * it is unbound — so a menu hint can drop out instead of naming a dead key.
 */
export function useKeybindLabel(id: KeybindId): string {
  return formatChord(useKeybindMap()[id], isApple());
}

/* -------------------------------------------------------------- dispatching */

/**
 * A handler returns `false` to say "not mine right now" — the event is then left
 * alone, so the browser's own behaviour (native ⌘F with no chat open) still
 * happens. Anything else counts as handled.
 */
type Handler = (event: KeyboardEvent) => boolean | void;

/** A stack per id: the most recently mounted owner wins, and unmounting hands it back. */
const handlers = new Map<KeybindId, Handler[]>();

export function onKeybind(id: KeybindId, handler: Handler): () => void {
  const stack = handlers.get(id) ?? [];
  stack.push(handler);
  handlers.set(id, stack);
  return () => {
    const i = stack.lastIndexOf(handler);
    if (i >= 0) stack.splice(i, 1);
  };
}

/**
 * Own a global action while this component is mounted. The handler is read
 * through a ref, so an inline closure doesn't re-register on every render.
 */
export function useKeybindHandler(id: KeybindId, handler: Handler, enabled = true): void {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    if (!enabled) return;
    return onKeybind(id, (e) => ref.current(e));
  }, [id, enabled]);
}

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName);
}

/**
 * The window listener. Bubble phase on purpose: anything that handled the key
 * first — Monaco's own ⌘F, a dialog's Escape, the key recorder in Settings —
 * has either stopped it or marked it `defaultPrevented`, and wins.
 */
export function handleGlobalKeydown(event: KeyboardEvent): void {
  if (event.defaultPrevented || event.repeat) return;
  const chord = chordFromEvent(event, isApple());
  if (!chord) return;
  // A bare-key global would type-steal from every text field in the app.
  if (!hasCommandModifier(chord) && isEditable(event.target)) return;
  const id = actionForChord(chord, "global", currentKeybinds());
  if (!id) return;
  const stack = handlers.get(id);
  const top = stack?.[stack.length - 1];
  if (!top) return;
  if (top(event) === false) return;
  event.preventDefault();
}

/** Install the window listener once, for the life of the shell. */
export function useGlobalKeybinds(): void {
  useEffect(() => {
    window.addEventListener("keydown", handleGlobalKeydown);
    return () => window.removeEventListener("keydown", handleGlobalKeydown);
  }, []);
}
