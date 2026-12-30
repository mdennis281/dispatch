/**
 * Subsequence fuzzy matching, shared by the command palette and the sidebar's
 * project switcher.
 *
 * Lifted out of `CommandPalette` when the switcher grew a search box: two
 * scorers that disagree about what "wor" matches would mean the same query finds
 * a project in one box and not the other.
 */

export interface FuzzyMatch {
  score: number;
  /** Indices into `text` of the characters that matched, ascending. */
  indices: number[];
}

/**
 * null when `query` isn't a subsequence of `text`, else a score that rewards
 * contiguous runs and word-boundary hits. Empty query → score 0 with no indices
 * (keep everything in its natural order via a stable sort).
 */
export function fuzzyMatch(query: string, text: string): FuzzyMatch | null {
  if (!query) return { score: 0, indices: [] };
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  let qi = 0;
  let score = 0;
  let streak = 0;
  let last = -2;
  const indices: number[] = [];
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      streak = last === ti - 1 ? streak + 1 : 0;
      const prev = ti > 0 ? t[ti - 1] : undefined;
      const boundary = prev === undefined || /[\s\-_/.]/.test(prev);
      score += 1 + streak * 2 + (boundary ? 3 : 0);
      last = ti;
      indices.push(ti);
      qi++;
    }
  }
  return qi === q.length ? { score, indices } : null;
}

/** {@link fuzzyMatch}'s score alone. */
export function fuzzyScore(query: string, text: string): number | null {
  return fuzzyMatch(query, text)?.score ?? null;
}

/**
 * A palette command's score: its whole text, or its keywords by themselves if
 * they do better.
 *
 * The match is greedy from the left, so a query that IS one of the keywords can
 * be spent on scattered letters of the title first. "pr" took the p and the r of
 * "Workspace worktrees" and never reached the "pr" that was put there for it.
 *
 * On top of the letters, it counts when a word starts with the query (or "pr"
 * would sooner find the initials of "pipeline" and "rerun"), more when a word IS
 * the query (or every "Project settings" page would come before the one listed
 * under "pr"), and when the title starts with it: "memory" is asking for Memory,
 * not for a page about it.
 */
export function commandScore(query: string, shown: string, keywords = ""): number | null {
  const text = `${shown} ${keywords}`;
  const whole = fuzzyScore(query, text);
  if (whole === null || !query) return whole;
  const best = Math.max(whole, fuzzyScore(query, keywords) ?? 0);
  const q = query.toLowerCase();
  const words = ` ${text.toLowerCase()} `;
  const bonus =
    (words.includes(` ${q}`) ? 1 : 0) + (words.includes(` ${q} `) ? 2 : 0) + (words.startsWith(` ${q}`) ? 1 : 0);
  return best + bonus * 2 * query.length;
}
