/**
 * Every keyboard shortcut in the app, in one table — and the chord grammar that
 * table is written in.
 *
 * Before this, each shortcut was a private `keydown` listener in whichever
 * component happened to own it (⌘K in the palette, ⌘F in ChatView, the three
 * send chords hard-coded in `sendMode`). That made the most-requested change —
 * "let me send with plain Enter" — a code edit, and made "what is bound to what"
 * a grep. Now a shortcut is a row here, the user's overrides are a map over these
 * ids (`stores/keybinds`), and the components only say what an id DOES.
 *
 * This file is pure: no React, no storage, no DOM listeners. It can be tested
 * against plain objects, which is the point of keeping the matching logic out of
 * the components that call it.
 *
 * ## The chord grammar
 *
 * A chord is a lowercase `+`-joined string, modifiers first in a fixed order:
 * `mod+alt+shift+k`. `mod` is ⌘ on a Mac and Ctrl everywhere else — the same
 * split the old send hints made — so ONE stored chord means the right key on
 * both. `ctrl` exists only for the Mac, where ⌃ is a different key from ⌘; on
 * any other machine it is folded into `mod` (see {@link canonicalChord}), so a
 * chord written on a Mac still means something on Windows.
 */

/** Modifier tokens, in the order a canonical chord spells them. */
const MOD_ORDER = ["mod", "ctrl", "alt", "shift"] as const;
type Modifier = (typeof MOD_ORDER)[number];

/**
 * The physical-key FALLBACK for when a modifier has rewritten `event.key`:
 * Shift+, is `<` on a US layout and Option+N is a dead key on a Mac. Only a
 * fallback — see {@link keyName} for why `key` comes first.
 */
const CODE_KEYS: Record<string, string> = {
  Comma: ",",
  Period: ".",
  Slash: "/",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  BracketLeft: "[",
  BracketRight: "]",
  Minus: "-",
  Equal: "=",
  Backquote: "`",
  Space: "space",
};

function keyFromCode(code: string): string | null {
  const letter = /^Key([A-Z])$/.exec(code);
  if (letter) return letter[1]!.toLowerCase();
  const digit = /^Digit(\d)$/.exec(code);
  if (digit) return digit[1]!;
  return CODE_KEYS[code] ?? null;
}

/** Pressing one of these alone is a chord in progress, not a chord. */
const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "AltGraph", "OS", "Hyper", "Super"]);

/** The subset of a KeyboardEvent the matcher reads — so tests can pass plain objects. */
export interface KeyLike {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey?: boolean;
  shiftKey: boolean;
  /** True while an IME is composing — that Enter picks a candidate, it does not send. */
  isComposing?: boolean;
}

/**
 * The key part of a chord, read off an event.
 *
 * `key` FIRST, because a chord means the key with that LABEL: `code` is the
 * QWERTY position, so on Dvorak Ctrl+K reads as `KeyV` and on AZERTY Ctrl+,
 * as `KeyM` — every default would be bound to a different key than the one
 * Settings names. `code` is the fallback only where `key` no longer names the
 * key itself: a dead key, a non-ASCII character (what Option makes on a Mac),
 * or a symbol that Shift produced (`<` for `,`). The last means `/` typed as
 * Shift+7 on QWERTZ reads `shift+7` — honest, if not the default, and
 * rebindable — rather than every QWERTY Shift chord reading as its symbol.
 */
function keyName(event: KeyLike, apple: boolean): string | null {
  const { key } = event;
  if (!key || MODIFIER_KEYS.has(key)) return null;
  // Named rather than literal, because `+` is the chord separator: numpad + as
  // a raw key would spell `mod++`, which no parser can split back apart.
  if (key === "+" && !event.shiftKey) return "plus";
  if (key === " ") return "space";
  if (key.length > 1 && key !== "Dead") return key.toLowerCase(); // Enter, ArrowUp, F2…
  const optionRewritten = apple && !!event.altKey;
  if (key.length === 1 && !optionRewritten) {
    if (/^[a-z0-9]$/i.test(key)) return key.toLowerCase();
    if (/^[!-~]$/.test(key) && !event.shiftKey) return key; // printable ASCII
  }
  const physical = keyFromCode(event.code ?? "");
  if (physical) return physical;
  if (key === "Dead") return null;
  return key === "+" ? "plus" : key.toLowerCase();
}

/**
 * The chord a keydown spells, or `null` for "not a chord" (a bare modifier, an
 * IME composition, or the Windows key, which the OS owns).
 */
export function chordFromEvent(event: KeyLike, apple: boolean): string | null {
  if (event.isComposing) return null;
  if (!apple && event.metaKey) return null;
  const key = keyName(event, apple);
  if (!key) return null;
  const mods: Modifier[] = [];
  if (apple ? event.metaKey : event.ctrlKey) mods.push("mod");
  if (apple && event.ctrlKey) mods.push("ctrl");
  if (event.altKey) mods.push("alt");
  if (event.shiftKey) mods.push("shift");
  return [...mods, key].join("+");
}

/**
 * A chord as this machine reads it: modifiers in canonical order, and `ctrl`
 * folded into `mod` off a Mac (where they are the same key). Returns `null` for
 * something that isn't a chord at all.
 */
export function canonicalChord(chord: string, apple: boolean): string | null {
  const parts = chord.trim().toLowerCase().split("+");
  const key = parts.pop();
  if (!key) return null;
  const mods = new Set<Modifier>();
  for (const p of parts) {
    if (p === "cmd" || p === "meta" || p === "mod") mods.add("mod");
    else if (p === "ctrl" || p === "control") mods.add(apple ? "ctrl" : "mod");
    else if (p === "alt" || p === "option") mods.add("alt");
    else if (p === "shift") mods.add("shift");
    else return null;
  }
  return [...MOD_ORDER.filter((m) => mods.has(m)), key].join("+");
}

/** True when the chord holds ⌘/Ctrl/⌥ — something a text field never types on its own. */
export function hasCommandModifier(chord: string): boolean {
  const parts = chord.split("+");
  return parts.includes("mod") || parts.includes("ctrl") || parts.includes("alt");
}

const KEY_GLYPH: Record<string, string> = {
  enter: "↵",
  escape: "Esc",
  tab: "⇥",
  space: "Space",
  backspace: "⌫",
  delete: "Del",
  arrowup: "↑",
  arrowdown: "↓",
  arrowleft: "←",
  arrowright: "→",
  pageup: "PgUp",
  pagedown: "PgDn",
  home: "Home",
  end: "End",
  plus: "+",
};

function keyGlyph(key: string): string {
  return KEY_GLYPH[key] ?? (key.length === 1 ? key.toUpperCase() : key[0]!.toUpperCase() + key.slice(1));
}

/**
 * The chord, spelled for THIS machine.
 *
 * A Mac gets its own glyph run in Apple's order (⌃⌥⇧⌘K); everything else gets
 * `Ctrl+Shift+K`. Only ever one platform's spelling: naming ⌘ to a Windows user
 * is noise at best and wrong at worst — the reasoning `submitHint` started.
 */
export function formatChord(chord: string | null, apple: boolean): string {
  if (!chord) return "";
  const canon = canonicalChord(chord, apple);
  if (!canon) return chord;
  const parts = canon.split("+");
  const key = parts.pop()!;
  const has = (m: Modifier) => parts.includes(m);
  if (apple) {
    return `${has("ctrl") ? "⌃" : ""}${has("alt") ? "⌥" : ""}${has("shift") ? "⇧" : ""}${
      has("mod") ? "⌘" : ""
    }${keyGlyph(key)}`;
  }
  const words = [
    ...(has("mod") ? ["Ctrl"] : []),
    ...(has("alt") ? ["Alt"] : []),
    ...(has("shift") ? ["Shift"] : []),
    keyGlyph(key),
  ];
  return words.join("+");
}

/* ------------------------------------------------------------------ actions */

/**
 * Where an action listens.
 *
 * - `global`   the window: fires from anywhere, including while typing, PROVIDED
 *              the chord carries ⌘/Ctrl/⌥ (a bare-key global would eat letters
 *              out of every text field).
 * - `composer` only while the message composer has focus — its own editor
 *              handler asks, nobody else does.
 */
export type KeybindScope = "global" | "composer";

export interface KeybindAction {
  id: string;
  label: string;
  /** One line: what it does, and any condition on it doing anything. */
  description: string;
  group: string;
  scope: KeybindScope;
  /** The out-of-the-box chord, `null` for "ships unbound". */
  defaultChord: string | null;
}

/**
 * The registry. Order is the Settings order, and — for two actions somehow on
 * the same chord — the precedence order too.
 *
 * Global defaults avoid the handful of chords a browser tab never sees (⌘W,
 * ⌘T, ⌘N): a default that silently can't fire reads as the feature being
 * broken.
 */
export const KEYBIND_ACTIONS = [
  {
    id: "composer.send",
    label: "Send message",
    description:
      "Sends. Mid-turn it does what the Send button does — your pinned Steer, Queue or Interrupt.",
    group: "Composer",
    scope: "composer",
    defaultChord: "mod+enter",
  },
  {
    id: "composer.queue",
    label: "Queue behind the turn",
    description: "Mid-turn only: hold the message until the running turn finishes.",
    group: "Composer",
    scope: "composer",
    defaultChord: "shift+enter",
  },
  {
    id: "composer.interrupt",
    label: "Interrupt and send",
    description: "Mid-turn: stop the running turn and send this instead. Idle, it just sends.",
    group: "Composer",
    scope: "composer",
    defaultChord: "mod+shift+enter",
  },
  {
    id: "palette.toggle",
    label: "Search and commands",
    description: "Open the command palette — chats, files, settings, every action.",
    group: "Navigation",
    scope: "global",
    defaultChord: "mod+k",
  },
  {
    id: "chat.new",
    label: "New chat",
    description: "Start a chat in the current project.",
    group: "Navigation",
    scope: "global",
    defaultChord: "mod+shift+o",
  },
  {
    id: "chat.find",
    label: "Find in chat",
    description: "Search the open chat's whole transcript, including what isn't loaded yet.",
    group: "Navigation",
    scope: "global",
    defaultChord: "mod+f",
  },
  {
    id: "settings.app",
    label: "App settings",
    description: "Open Settings where you last left it.",
    group: "Settings",
    scope: "global",
    defaultChord: "mod+,",
  },
  {
    id: "settings.project",
    label: "Project settings",
    description: "Open the current project's config.",
    group: "Settings",
    scope: "global",
    defaultChord: "mod+shift+,",
  },
  {
    id: "settings.keybinds",
    label: "Keyboard shortcuts",
    description: "This page.",
    group: "Settings",
    scope: "global",
    defaultChord: "mod+/",
  },
] as const satisfies readonly KeybindAction[];

export type KeybindId = (typeof KEYBIND_ACTIONS)[number]["id"];

export const KEYBIND_BY_ID: ReadonlyMap<KeybindId, KeybindAction> = new Map(
  KEYBIND_ACTIONS.map((a) => [a.id, a]),
);

export function isKeybindId(id: string): id is KeybindId {
  return KEYBIND_BY_ID.has(id as KeybindId);
}

/** What the user changed: an id → chord, or `null` for "I unbound this". Absent = default. */
export type KeybindOverrides = Partial<Record<KeybindId, string | null>>;

/** Every action's effective chord, canonical for this machine; `null` = unbound. */
export type KeybindMap = Record<KeybindId, string | null>;

/**
 * The chords in force, overrides over defaults.
 *
 * One default is not fixed: Queue's. It ships as ⇧↵, which only claims the key
 * mid-turn so that idle it stays the newline. But once Send is bare ↵, ⇧↵ is the
 * ONLY newline the composer has — and a Queue still sitting on it would make it
 * impossible to type a second line while an agent is working. So while Send is
 * ↵ and Queue hasn't been set by hand, Queue's default moves to ⌥↵. A Queue the
 * user bound themselves is never moved; Settings flags the clash instead.
 */
export function resolveKeybinds(overrides: KeybindOverrides, apple: boolean): KeybindMap {
  const out = {} as KeybindMap;
  for (const action of KEYBIND_ACTIONS) {
    const raw = action.id in overrides ? overrides[action.id] : action.defaultChord;
    out[action.id] = raw ? canonicalChord(raw, apple) : null;
  }
  if (
    out["composer.send"] === "enter" &&
    !("composer.queue" in overrides) &&
    out["composer.queue"] === "shift+enter"
  ) {
    out["composer.queue"] = "alt+enter";
  }
  return out;
}

/** The action of `scope` bound to `chord`, first in registry order — or `null`. */
export function actionForChord(
  chord: string,
  scope: KeybindScope,
  bindings: KeybindMap,
): KeybindId | null {
  for (const action of KEYBIND_ACTIONS) {
    if (action.scope === scope && bindings[action.id] === chord) return action.id;
  }
  return null;
}

/**
 * Chords bound to more than one action, keyed by chord.
 *
 * Scope is deliberately ignored: the composer is inside the window, so a global
 * and a composer action on the same chord both fire from the composer, and
 * which one wins depends on event order nobody should have to know.
 */
export function keybindConflicts(bindings: KeybindMap): Map<string, KeybindId[]> {
  const byChord = new Map<string, KeybindId[]>();
  for (const action of KEYBIND_ACTIONS) {
    const chord = bindings[action.id];
    if (!chord) continue;
    byChord.set(chord, [...(byChord.get(chord) ?? []), action.id]);
  }
  for (const [chord, ids] of byChord) if (ids.length < 2) byChord.delete(chord);
  return byChord;
}

/**
 * The composer's newline keys under these bindings.
 *
 * ProseMirror inserts a paragraph on ↵ and a hard break on ⇧↵. Whatever Send is
 * bound to stops being a newline, so with Send on ↵ the only one left is ⇧↵ —
 * which is what Settings shows, and why Queue moves off it (see
 * {@link resolveKeybinds}).
 */
export function newlineChords(bindings: KeybindMap): string[] {
  return ["enter", "shift+enter"].filter((c) => bindings["composer.send"] !== c);
}

/**
 * Chords a browser tab never receives, or that close/replace the tab before a
 * page can say no. Binding one isn't refused — an installed PWA window gets more
 * of them — but Settings warns, because in a tab it will just do nothing.
 */
const BROWSER_OWNED = new Set(["mod+w", "mod+t", "mod+n", "mod+shift+n", "mod+shift+t", "mod+tab", "mod+q"]);

export function isBrowserOwned(chord: string): boolean {
  return BROWSER_OWNED.has(chord);
}
