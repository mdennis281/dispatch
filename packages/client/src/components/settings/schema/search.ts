/**
 * The settings search: which SETTINGS a query names, grouped by the section
 * they live in.
 *
 * It used to match sections, by label and a keyword paragraph, and answer with
 * a filtered rail — so a hit told you which page to open and nothing about
 * where on it to look. It now matches each setting and the page renders the
 * matches themselves, from every section at once.
 *
 * Every whitespace-separated term must appear as a SUBSTRING of the setting's
 * label, description, keywords, its group's title or its section's label.
 * The section label is in there so "chat model" finds the Chat section's model
 * pickers and not the reviewer's, and so a query that is just a section's name
 * returns that whole section. Deliberately not the palette's subsequence fuzzy
 * match: over a paragraph of text, a subsequence matcher finds "skill" in
 * "s…k…i…l…l" across half the page, and a search that lights up everything
 * answers nothing.
 *
 * Sections keep the rail's order (and so its group headings), and settings
 * keep their page order inside a section — the result reads as the page with
 * the irrelevant rows taken out, not as a re-shuffled list. The one exception:
 * a section where some setting's OWN label carries a term floats ahead, so
 * Enter opens the setting you most plausibly meant.
 */
export interface SearchableSetting {
  id: string;
  label: string;
  description?: string;
  keywords?: string;
}

export interface SearchableGroup<S extends SearchableSetting> {
  title?: string;
  settings: S[];
}

export interface SearchableSection<Id extends string, S extends SearchableSetting> {
  id: Id;
  label: string;
  groups: SearchableGroup<S>[];
}

export interface SectionHit<Id extends string, S extends SearchableSetting> {
  id: Id;
  /** Only the groups with a matching setting, each holding only those settings. */
  groups: SearchableGroup<S>[];
  count: number;
  /** The first match, in page order — where opening this hit should land. */
  first: S;
}

export function searchTerms(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

export function searchSettings<Id extends string, S extends SearchableSetting>(
  sections: SearchableSection<Id, S>[],
  query: string,
): SectionHit<Id, S>[] {
  const terms = searchTerms(query);
  if (!terms.length) return [];
  const labelHits: SectionHit<Id, S>[] = [];
  const otherHits: SectionHit<Id, S>[] = [];
  for (const section of sections) {
    const sectionLabel = section.label.toLowerCase();
    let labelHit = false;
    const groups: SearchableGroup<S>[] = [];
    for (const g of section.groups) {
      const groupTitle = (g.title ?? "").toLowerCase();
      const settings = g.settings.filter((s) => {
        const label = s.label.toLowerCase();
        const hay = `${label} ${s.description ?? ""} ${s.keywords ?? ""} ${groupTitle} ${sectionLabel}`.toLowerCase();
        if (!terms.every((t) => hay.includes(t))) return false;
        if (terms.some((t) => label.includes(t))) labelHit = true;
        return true;
      });
      if (settings.length) groups.push({ ...g, settings });
    }
    if (!groups.length) continue;
    const hit: SectionHit<Id, S> = {
      id: section.id,
      groups,
      count: groups.reduce((n, g) => n + g.settings.length, 0),
      first: groups[0]!.settings[0]!,
    };
    (labelHit ? labelHits : otherHits).push(hit);
  }
  return [...labelHits, ...otherHits];
}
