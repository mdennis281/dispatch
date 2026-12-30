/**
 * SettingsShell — the page layout both settings surfaces are built out of.
 *
 * Both of these used to be `Modal`s, and both had outgrown one. Project config
 * was an 880px box with a fixed 168px rail and no `sm` fallback, so on a phone
 * the rail and the detail pane fought over ~340px and neither won. App settings
 * was a 480px single column that had grown to seven unrelated concerns stacked
 * end to end — theme, auth, model defaults, token limits, webhooks, updates,
 * and a button that stops the server — with no way to jump to one.
 *
 * So: a page with a section rail, and one behaviour that changes with width.
 *
 *   - `md`/`lg` — rail and detail side by side, the way the modal wanted to be.
 *   - `sm` — a DRILL-DOWN. You land on the rail as a full-width index, tap a
 *     section, and the detail replaces it with a back button. This is the
 *     native settings idiom on a phone, and it's the only one that gives each
 *     subpage the whole screen. A rail squeezed beside a detail pane at 390px
 *     gives you two things you can't read instead of one you can.
 *
 * The shell owns the drill-down state (unless a page passes `drill`, because
 * something outside it has to read it) and the search box, and NOTHING else.
 * Which section is selected lives in the view store (see stores/view), so the
 * command palette can address a subpage directly and the choice survives a
 * trip to a chat and back.
 *
 * Search comes in two strengths. With no `search` prop the box filters the
 * rail by section label, blurb and keywords (`matchSections`) — enough for a
 * page whose sections are its settings. With one, the page owns the matching
 * and the box searches individual SETTINGS: the rail narrows to the sections
 * with hits, each with a count, and the detail pane is replaced by the matching
 * settings themselves, live, from every section at once.
 */
import { Fragment, useEffect, useMemo, useState, type ComponentType, type ReactNode } from "react";
import { ArrowLeft, ChevronLeft, Search, X } from "lucide-react";
import { Button } from "../ui/Button.js";
import { Chip } from "../ui/Chip.js";
import { IconButton } from "../ui/IconButton.js";
import { ScrollArea } from "../ui/ScrollArea.js";
import { useLayoutMode } from "../../stores/layout.js";
import { cn } from "../../lib/cn.js";
import { matchSections } from "./sectionSearch.js";

export interface ShellSection<Id extends string> {
  id: Id;
  /** A lucide icon, or any component taking `className` — a plugin section's icon is the latter. */
  icon: ComponentType<{ className?: string }>;
  label: string;
  /** One line, under the label on the index and in the rail tooltip. */
  blurb: string;
  /** Right-aligned tally. `null`/omitted for sections that aren't a list. */
  count?: number | null;
  /** Shows the unsaved-changes dot on this section's rail row. */
  dirty?: boolean;
  /**
   * A heading the rail prints above the first section of each run sharing
   * it. Optional: a page with a dozen-plus sections reads as a wall of nouns
   * without them, one with a handful doesn't need them.
   */
  group?: string;
  /**
   * Extra words the rail's search box matches, beyond label and blurb — the
   * names of the settings INSIDE the section. "Where is the update channel"
   * is answered by typing "channel", not by knowing it lives under Updates.
   */
  keywords?: string;
}

/** What a page supplies to search its settings rather than its section names. */
export interface ShellSearch<Id extends string> {
  /** The sections the query reaches, best first, with how many settings matched and the first of them. */
  hits: (query: string) => { id: Id; count: number; first: string }[];
  /** The detail pane while a query is live. `open` jumps to a section, landing on one setting. */
  render: (query: string, open: (id: Id, focus?: string) => void) => ReactNode;
}

export function SettingsShell<Id extends string>({
  icon,
  title,
  subtitle,
  sections,
  active,
  onSelect,
  leave,
  drill,
  search,
  searchLabel = `Search ${title.toLowerCase()}`,
  landing,
  actions,
  indexFooter,
  footer,
  children,
}: {
  icon: ReactNode;
  title: string;
  subtitle?: string;
  sections: ShellSection<Id>[];
  active: Id;
  /** `focus` is the setting a search hit was opened on — see `ShellSearch`. */
  onSelect: (id: Id, focus?: string) => void;
  /**
   * The way out, for a page with no sidebar beside it to leave by. Its subtitle
   * is then shown at every width: with nothing around the page to say what it
   * is about, the header has to.
   */
  leave?: () => void;
  /** Whether `sm` is on a section rather than the index, when the page's owner keeps it. */
  drill?: { detail: boolean; setDetail: (detail: boolean) => void };
  search?: ShellSearch<Id>;
  /** What the search box says and is called. */
  searchLabel?: string;
  /** Set while something outside the page is opening `active` itself: at `sm` it skips the index. */
  landing?: boolean;
  /** Header-right controls, shown on every subpage. */
  actions?: ReactNode;
  /** Page-level actions, parked under the rail rather than in the header — at
   *  `sm` the rail IS the index page, which is exactly where they belong. */
  indexFooter?: ReactNode;
  /** Sticky bottom bar. Render nothing here when there's nothing to say. */
  footer?: ReactNode;
  children: ReactNode;
}) {
  const compact = useLayoutMode() === "sm";
  // Only consulted at `sm`. You arrive on the index, because arriving on
  // whichever subpage you last opened hides the fact that there are others.
  const [ownDetail, setOwnDetail] = useState(false);
  const showIndex = !(drill?.detail ?? ownDetail);
  const setDetail = drill?.setDetail ?? setOwnDetail;
  // Coming back from a wide layout, the index is the honest starting point
  // again — the detail you were on was reached from a rail that no longer exists.
  useEffect(() => {
    if (compact) setDetail(false);
  }, [compact, setDetail]);
  const [query, setQuery] = useState("");
  // After the effect above, which also runs on arrival and would put the index back.
  // A live search goes too: it shows its matches in place of the page being opened.
  useEffect(() => {
    if (!landing) return;
    setDetail(true);
    setQuery("");
  }, [landing, setDetail]);

  const searching = !!search && query.trim() !== "";
  const hits = useMemo(() => (search && query.trim() ? search.hits(query) : null), [search, query]);
  const shown = useMemo(() => {
    if (!hits) return matchSections(sections, query).map((s) => ({ ...s, hit: undefined }));
    const byId = new Map(sections.map((s) => [s.id, s]));
    return hits.flatMap((h) => {
      const s = byId.get(h.id);
      return s ? [{ ...s, hit: h }] : [];
    });
  }, [hits, sections, query]);
  // Opening a section from a search drops the query: the detail pane is the
  // results while one is live, so keeping it would open nothing you could see.
  const pick = (id: Id, focus?: string) => {
    onSelect(id, focus);
    setDetail(true);
    if (searching) setQuery("");
  };

  const activeSection = sections.find((s) => s.id === active) ?? sections[0];
  const showRail = !compact || showIndex;
  const showDetail = !compact || !showIndex;

  const rail = (
    <nav
      className={cn(
        "flex shrink-0 flex-col",
        compact ? "w-full" : "w-[212px] border-r border-line bg-surface",
      )}
      aria-label={`${title} sections`}
    >
      <div className="shrink-0 px-2 pt-2">
        {/* Its own form, so a password manager can't take this box for the
            username of a password field in the open section: loose inputs are
            grouped page-wide, and a saved login filled in here became a search
            that replaced the Authentication section with its results. */}
        <form role="search" className="relative" onSubmit={(e) => e.preventDefault()}>
          <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-faint" />
          <input
            type="search"
            autoComplete="off"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              // Enter opens the best match, so "type, Enter" is the whole trip.
              if (e.key === "Enter" && shown[0]) {
                e.preventDefault();
                pick(shown[0].id, shown[0].hit?.first);
              } else if (e.key === "Escape" && query) {
                e.stopPropagation();
                setQuery("");
              }
            }}
            placeholder={`${searchLabel}…`}
            aria-label={searchLabel}
            className={cn(
              "w-full rounded-md border border-line bg-inset py-1.5 pl-7 pr-7 text-sm text-primary",
              "placeholder:text-faint outline-none transition-colors hover:border-line-strong focus:border-accent-line",
              "[&::-webkit-search-cancel-button]:hidden",
            )}
          />
          {query && (
            <IconButton
              type="button"
              size="sm"
              tip="Clear search"
              className="absolute right-0.5 top-1/2 -translate-y-1/2"
              onClick={() => setQuery("")}
            >
              <X />
            </IconButton>
          )}
        </form>
      </div>
      {compact && searching ? (
        // At `sm` the rail IS the page, so the results replace the index
        // rather than waiting behind a tap on a section.
        <ScrollArea className="min-h-0 flex-1">
          <div className="p-3">{search!.render(query, pick)}</div>
        </ScrollArea>
      ) : (
      <ScrollArea className="min-h-0 flex-1 p-2">
        <div className="space-y-0.5">
          {shown.length === 0 && (
            <p className="px-2.5 py-3 text-xs text-faint">Nothing matches “{query.trim()}”.</p>
          )}
          {shown.map((s, i) => {
            const Icon = s.icon;
            // While a settings search is live the detail pane is the results,
            // not the active section — so nothing in the rail is "current".
            const selected = !compact && !searching && s.id === active;
            const heading = s.group && s.group !== shown[i - 1]?.group ? s.group : null;
            return (
              <Fragment key={s.id}>
                {heading && (
                  <div
                    className={cn(
                      "px-2.5 pb-1 text-2xs font-semibold uppercase tracking-wide text-faint",
                      i === 0 ? "pt-1" : "pt-3",
                    )}
                  >
                    {heading}
                  </div>
                )}
                <button
                  type="button"
                  title={s.blurb}
                  // The rail is navigation, so "which one am I on" has to be
                  // available as more than a background colour. At `sm` nothing
                  // is current — the rail IS the index, and the detail it would
                  // point at isn't on screen.
                  aria-current={selected ? "page" : undefined}
                  onClick={() => pick(s.id, s.hit?.first)}
                  className={cn(
                    // 44px minimum on the index, where these are thumb targets.
                    "flex w-full items-center gap-2.5 rounded-md px-2.5 text-left transition-colors [&_svg]:size-4",
                    compact ? "min-h-11 py-2" : "py-1.5",
                    selected
                      ? "bg-accent-ghost text-accent"
                      : "text-secondary hover:bg-panel-2 hover:text-primary",
                  )}
                >
                  <Icon className={cn("shrink-0", selected ? "text-accent" : "text-muted")} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">{s.label}</span>
                    {/* The blurb only earns its line on the index, where the row
                        is the whole screen wide and there's nothing beside it to
                        explain what the label means. */}
                    {(compact || query.trim()) && (
                      <span className="block truncate text-2xs text-faint">{s.blurb}</span>
                    )}
                  </span>
                  {s.hit ? (
                    <Chip tone="accent" mono>
                      {s.hit.count}
                    </Chip>
                  ) : (
                    s.count != null && (
                      <Chip tone={s.count ? "accent" : "muted"} mono>
                        {s.count}
                      </Chip>
                    )
                  )}
                  {s.dirty && <span className="size-1.5 shrink-0 rounded-full bg-warn" />}
                </button>
              </Fragment>
            );
          })}
        </div>
        {indexFooter && (
          <div className="mt-3 border-t border-line-soft pt-3">{indexFooter}</div>
        )}
      </ScrollArea>
      )}
    </nav>
  );

  return (
    <div className="flex min-w-0 flex-1 flex-col bg-app">
      {/* toolbar — same 48px band as the Git and Memory views */}
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-line bg-surface px-3">
        {compact && !showIndex ? (
          <>
            <IconButton size="sm" tip="All sections" onClick={() => setDetail(false)}>
              <ChevronLeft />
            </IconButton>
            <span className="min-w-0 flex-1 truncate text-base font-semibold text-primary">
              {activeSection?.label ?? title}
            </span>
          </>
        ) : (
          <>
            {leave && (
              <>
                <Button variant="ghost" leftIcon={<ArrowLeft />} onClick={leave} title="Back to where you were (Esc)">
                  Back
                </Button>
                <span aria-hidden className="h-5 w-px shrink-0 bg-line" />
              </>
            )}
            <span className="shrink-0 text-muted [&_svg]:size-4">{icon}</span>
            <div className={cn("flex min-w-0", leave && compact ? "flex-col" : "items-center gap-2")}>
              <span className="min-w-0 truncate text-base font-semibold leading-tight text-primary">
                {title}
              </span>
              {subtitle && (
                <span className={cn("min-w-0 truncate text-xs text-faint", !leave && "hidden md:block")}>
                  {subtitle}
                </span>
              )}
            </div>
          </>
        )}
        {actions && <div className="ml-auto flex shrink-0 items-center gap-1.5">{actions}</div>}
      </div>

      <div className="flex min-h-0 flex-1">
        {showRail && rail}
        {showDetail && (
          <ScrollArea className="min-h-0 min-w-0 flex-1">
            <div className="mx-auto max-w-3xl p-4">{searching ? search!.render(query, pick) : children}</div>
          </ScrollArea>
        )}
      </div>

      {/* Sticky, not floating: it is the app column's last row, so the space it
          takes and the space it's given are the same measurement. */}
      {footer && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-line bg-surface px-3 py-2">
          {footer}
        </div>
      )}
    </div>
  );
}
