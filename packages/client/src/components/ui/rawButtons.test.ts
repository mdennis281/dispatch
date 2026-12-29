/**
 * The no-raw-`<button>` rule, as a ratchet.
 *
 * P5 asked for an ESLint rule banning `<button>` outside `components/ui/`. This
 * repo has no ESLint at all, and CI runs `vitest`, not a linter — so adding the
 * rule "properly" would mean a whole toolchain (eslint + typescript-eslint +
 * the react plugins), a config, a CI step, and a flag day fixing 100+ existing
 * call sites before anything could go green. A test does the same job here with
 * no new dependency and no new CI wiring.
 *
 * It is a RATCHET, not a ban: the count may fall, never rise. A green suite on
 * day one is the point — a rule that starts red is a rule everyone learns to
 * skip. When you reach for a raw `<button>`, use `Button` or `IconButton`
 * instead (they now carry `link` and `toggle` variants precisely because those
 * were the two shapes people kept hand-rolling). If you genuinely need a bare
 * element — a whole row that happens to be clickable, a custom trigger a
 * Popover renders — lower BASELINE by hand in the same commit and say why.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/** `packages/client/src`. */
const SRC = fileURLToPath(new URL("../..", import.meta.url));

/** Where raw `<button>` is the primitive rather than a bypass of it. */
const ALLOWED_DIR = join(SRC, "components", "ui");

/**
 * Raw `<button>` elements outside `components/ui/` at the time the ratchet was
 * introduced. Lower this as call sites migrate; never raise it.
 *
 * 85 → 84: the settings modals became pages. Two hand-rolled controls went with
 * them — the project-config section rail and a private on/off switch, now
 * `ui/Switch` — against one bare element added back, the settings rail row,
 * which is a whole row that happens to be clickable.
 *
 * 84 → 83: `chat/FilePathPicker` was deleted. The composer's "Insert file path"
 * now opens the file explorer's picker modal, whose result rows are `role=option`
 * inside a listbox rather than a stack of buttons.
 *
 * 83 → 82: the media work added two in-prose chips and a viewer nav control, and
 * paid for all three. `codeRefs`' pointer chip and the new media chip are now one
 * `ui/InlineChip` — a chip that sits in a line of prose genuinely can't be
 * `Button`, which starts at h-6 and would open the line box. The viewer's
 * prev/next is `Button circle`.
 *
 * 82 → 83: the session detail work. An Active-sessions row is a two-line
 * disclosure target — device label above, last-seen and network below, with the
 * Revoke `Button` beside it — so the clickable thing is the row itself, not a
 * control inside it. `Button` cannot be that without dropping its own padding,
 * height floor and single-line layout, which is the whole component.
 *
 * 83 → 84: the sidebar's nested `ReviewRow`, for the same reason and in the same
 * file as the `ChatRow` directly above it, which has always been a bare element.
 * It's a full-width row of a glyph, a fixed `#139`, a summary that truncates and
 * an age pinned right — and `Button` is `h-6 justify-center whitespace-nowrap`
 * with padding of its own, every one of which this row would have to override.
 *
 * 84 → 87: the Mission board preview (`preview/mission/`). It arrived with 27
 * bare elements and pays for 24 of them: the icon-only and text actions became
 * `IconButton` and `Button` (`danger`, `subtle`, `link`, `default`), and the
 * fifteen navigation rows — sidebar tree entries, dependency rows, hire rows —
 * collapsed onto ONE wrapper, `chrome.tsx`'s `RowButton`, which is the same
 * argument as `ReviewRow` above made once instead of fifteen times.
 *
 * The three that remain are all in `chrome.tsx` and are each a shape the kit
 * does not have: `RowButton` itself; `Tunable`, an editable value that sits
 * inline in a line of prose, where `Button`'s `h-6` would open the line box
 * (the same reason `InlineChip` exists); and `Section`'s header toggle, which
 * is a disclosure heading rather than an action.
 *
 * 87 → 88: the composer's `/` command menu (`chat/SlashMenu.tsx`). One row, and
 * it cannot be `MenuItem`: the rows are `role="option"` in a listbox the EDITOR
 * drives with the arrow keys, so they must never take focus, and selection has
 * to happen on `onMouseDown` with `preventDefault` — a click would blur the
 * contenteditable first and put the caret back at 0, dropping the inserted
 * command behind the text it replaced. `MenuItem` is an `onClick` control with
 * no way to express either.
 *
 * 88 → 89: the sidebar's `SpawnRow`, the folded row for a chat another chat
 * spawned. Same argument as `ReviewRow` two entries up and in the same file — a
 * full-width row of a glyph, a title that truncates, a status word and an age
 * pinned right, where `Button` is `h-6 justify-center whitespace-nowrap` with
 * its own padding. It is a second row rather than `ReviewRow` with the PR bits
 * blanked because the two have different things to say: a reviewer's identity is
 * the `#140` it read and the verdict it left, and a spawned chat has neither.
 *
 * 89 → 90: the header's `ResourceMeter` trigger, the CPU/memory pill. It is a
 * compound readout rather than a control with a label — an icon, a percentage,
 * a progress bar and a second percentage on one baseline — and `Button` is
 * `justify-center whitespace-nowrap` with its own padding and no slot that can
 * hold a bar. It is deliberately the same bare shape as the `UsageMeter`
 * trigger it sits directly beside, because the two are read as a pair and any
 * difference in height or padding between them shows. The rest of that feature
 * pays its own way: the Resources page's expand and reap controls are
 * `IconButton`, its absolute/relative switch is `Button link`, and this
 * dropdown's own footer action is `Button ghost`.
 *
 * 90 → 91: the sidebar's `ChildDisclosure`, the fold chevron on a nested chat
 * row. It has to be a SIBLING of the row element (a button inside a button is
 * invalid and swallows its own clicks) laid over the row's left padding, so it
 * is `absolute inset-y-0 w-5`: full row height for a touch target, 20px wide to
 * sit centred on the thread rail without reaching the row's glyph.
 * `IconButton` is a `size-6` box with a rounded hover fill — it cannot take
 * `inset-y-0` without fighting its own height, and its fill would draw a chip on
 * the rail the chevron is meant to be a node on.
 *
 * 91 → 89: the header's two meters lost their hand-rolled hover triggers. Both
 * were a bare `<button>` wrapped in the same open-on-hover, portal-a-panel,
 * re-place-on-scroll dance; that is now `ui/HoverCard`, which owns the button,
 * so the connection dot got the same behaviour without adding a third.
 *
 * 89 → 88: the top bar's 380px faux search field became an `IconButton`. It was
 * a raw `<button>` styled as a text input, and its only behaviour was opening
 * the palette modal, which has its own.
 *
 * 88 → 87: the assistant row's hand-rolled "Thought for a moment" toggle went
 * with the thinking it folded — reasoning is its own stacked block now
 * (`chat/rows/ThinkingGroup.tsx`), built on `Button` and `IconButton`.
 *
 * 87 → 88: the append/replace picker in `config/AgentContextPane`. It is a
 * two-line selectable CARD — a label with an icon above, a sentence explaining
 * what the choice does below — and `Button` is `h-6 justify-center
 * whitespace-nowrap`, every part of which this would have to override. It is
 * deliberately the same bare shape as `config/WorkflowProfilePicker`'s cards,
 * which are the same control answering the same kind of question two sections
 * up the same settings page; a difference in height or padding between the two
 * would show. The rest of the feature pays its own way — both Saves and the
 * Revert are `Button`, and the house-rules editor it sits under adds none.
 *
 * 88 → 90: the homepage. Two bare elements, and the feature pays for everything
 * else it added (`IconButton` for reload, `Tabs` for the window picker,
 * `MenuItem` for the sidebar's Overview row).
 *
 * The first is `home/HomeView`'s `ProjectCard` — the same argument as
 * `ReviewRow` and `SpawnRow` above: a whole TILE that happens to be clickable,
 * with a name, a path, two status markers, a sparkline and four figures stacked
 * inside it, where `Button` is `h-6 justify-center whitespace-nowrap` with its
 * own padding. The alternative is a card with a small "open" control in it,
 * which is a worse target than the card.
 *
 * The second is `layout/BrandLockup`'s `HomeToggle`. It IS an icon-only control
 * with a tooltip, which is `IconButton`'s whole job — except the icon is the
 * 48px brand mark in the installed title bar and 32px elsewhere, and
 * `IconButton` is a `size-6`/`size-8` box that also forces `[&_svg]:size-3.5`
 * onto its child. `cn` is plain `clsx` with no tailwind-merge, so overriding
 * either from `className` leaves both declarations in the class list and lets
 * stylesheet order decide which mark size you get. A bare button with the
 * tooltip wrapped around it says what it is instead of fighting a box.
 *
 * 90 → 88: the homepage rework, which added four cross-project lists — chats
 * (nested), worktrees, pull requests, projects — and pays for all of them plus
 * two that were already here.
 *
 * `RowButton` moved out of `preview/mission/chrome.tsx` and into `components/ui`.
 * That entry three paragraphs up already made the argument — "a whole row that
 * happens to be clickable" is not an action and cannot be `Button` without
 * overriding its height, padding and `justify-center` — and the only thing wrong
 * with it was WHERE it lived: a row primitive sitting outside the kit is itself a
 * counted bypass, so every surface that wanted one wrote its own. It is in the
 * kit now, the mission board re-exports it from there, and the homepage's four
 * lists (plus its project row, which was the `ProjectCard` entry above) are built
 * out of it. Thirty-odd rows, one bare element, counted nowhere.
 *
 * 88 → 89: the header's `PausePopover` trigger. The same shape as the
 * `AttentionPopover` trigger beside it, which has always been a bare element and
 * for the same reason: it morphs between a glyph-only `size-8` box with a count
 * pinned to its corner and a labelled warn-toned "Paused" pill, and neither
 * `IconButton` (fixed box, forced `[&_svg]:size-3.5`) nor `Button` (`h-6
 * justify-center` plus variant padding) can be both without overriding itself
 * through a clsx that has no tailwind-merge. Its rows use `RowButton`.
 *
 * 89 → 88: a turn's injected-context line (`ComposedParts`' old `InjectedRow`)
 * stopped expanding inline and became `SentContext.tsx`'s `ContextLine`, a
 * `RowButton` that opens the context modal.
 *
 * 88 → 87: `config/AgentContextPane`'s append/replace cards (the 87 → 88 entry
 * above) became a `Select` inside a `LayeredField` row, like every other
 * override on that pane — the cards were the one field on it with no
 * "inheriting …" line and no way back.
 *
 * 87 → 86: `sidebar/ReviewRow` and `sidebar/SpawnRow` were the same full-bleed
 * row button twice; both now fill in `ChildRowShell`.
 */
const BASELINE = 86;

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (entry.endsWith(".tsx")) out.push(full);
  }
  return out;
}

function countRawButtons(): { total: number; byFile: [string, number][] } {
  const byFile: [string, number][] = [];
  let total = 0;
  for (const file of walk(SRC)) {
    if (file.startsWith(ALLOWED_DIR)) continue;
    const n = (readFileSync(file, "utf8").match(/<button[\s>]/g) ?? []).length;
    if (n > 0) {
      byFile.push([relative(SRC, file).replace(/\\/g, "/"), n]);
      total += n;
    }
  }
  byFile.sort((a, b) => b[1] - a[1]);
  return { total, byFile };
}

describe("primitive kit", () => {
  it("does not grow the number of raw <button> elements outside components/ui", () => {
    const { total, byFile } = countRawButtons();
    expect(
      total,
      total > BASELINE
        ? `Raw <button> count rose ${BASELINE} → ${total}. Use Button/IconButton ` +
            `(variants: default, primary, subtle, ghost, danger, link, toggle) — or, if a ` +
            `bare element is genuinely right here, lower BASELINE in this file and say why.\n` +
            `Worst offenders: ${byFile
              .slice(0, 5)
              .map(([f, n]) => `${f} (${n})`)
              .join(", ")}`
        : `Raw <button> count fell to ${total}. Lower BASELINE in this file to lock the win in.`,
    ).toBe(BASELINE);
  });
});
