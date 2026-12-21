/**
 * The settings rail's search: which sections a query names.
 *
 * Every whitespace-separated term must appear as a SUBSTRING of the section's
 * label, blurb or keywords. Deliberately not the palette's subsequence fuzzy
 * match: run over a paragraph of keywords, a subsequence matcher finds "skill"
 * in "s…k…i…l…l" across half the sections, and a search that lights up
 * everything answers nothing.
 *
 * Results keep the rail's own order (and therefore its group headings) rather
 * than being re-ranked — except that a label hit is floated ahead of a
 * keyword-only one, so Enter opens the section you most plausibly meant.
 */
export interface Searchable {
  label: string;
  blurb: string;
  keywords?: string;
}

export function matchSections<T extends Searchable>(sections: T[], query: string): T[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return sections;
  const labelHits: T[] = [];
  const otherHits: T[] = [];
  for (const s of sections) {
    const label = s.label.toLowerCase();
    const hay = `${label} ${s.blurb} ${s.keywords ?? ""}`.toLowerCase();
    if (!terms.every((t) => hay.includes(t))) continue;
    (terms.some((t) => label.includes(t)) ? labelHits : otherHits).push(s);
  }
  return [...labelHits, ...otherHits];
}
