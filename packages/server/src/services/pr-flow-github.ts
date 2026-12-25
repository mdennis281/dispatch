/**
 * The GitHub half of a PR's milestones: commits, reviews and checks.
 *
 * Asked for in BATCHES — one GraphQL request per {@link PR_FLOW_BATCH} PRs of a
 * repo — because the first run measures an install's whole history, and a request
 * per PR would be thousands of `gh` spawns.
 */

export interface FlowAnswer {
  data?: Record<string, unknown> | null;
  errors?: { type?: string; path?: (string | number)[] }[];
}

/** Runs a GraphQL query. Null when no answer came back at all. */
export type FlowGraphql = (query: string) => Promise<FlowAnswer | null>;

export const PR_FLOW_BATCH = 40;

export interface GithubMilestones {
  openedAt: number;
  mergedAt: number;
  committedAt: number | null;
  reviewedAt: number | null;
  readyAt: number | null;
}

interface RawPr {
  createdAt?: string;
  mergedAt?: string | null;
  author?: { login?: string } | null;
  first?: { nodes?: { commit?: { authoredDate?: string } }[] };
  last?: {
    nodes?: {
      commit?: {
        committedDate?: string;
        statusCheckRollup?: { contexts?: { nodes?: { completedAt?: string | null; createdAt?: string }[] } } | null;
      };
    }[];
  };
  reviews?: { nodes?: { author?: { login?: string } | null; submittedAt?: string | null }[] };
}

const FIELDS =
  "createdAt mergedAt author{login} " +
  "first:commits(first:1){nodes{commit{authoredDate}}} " +
  "last:commits(last:1){nodes{commit{committedDate " +
  "statusCheckRollup{contexts(first:50){nodes{... on CheckRun{completedAt} ... on StatusContext{createdAt}}}}}}} " +
  "reviews(first:20){nodes{author{login} submittedAt}}";

/** Code scanning files its alerts as a "review". Nobody reviewed anything. */
const NOT_REVIEWERS = new Set(["github-advanced-security"]);

const at = (iso: string | null | undefined): number | null => {
  const ms = iso ? Date.parse(iso) : NaN;
  // GitHub writes year 1 for "never".
  return ms > 0 ? ms : null;
};

const least = (values: (number | null)[]): number | null => {
  const known = values.filter((v): v is number => v !== null);
  return known.length ? Math.min(...known) : null;
};

/** One raw PR → its milestones, or null when it never merged. */
export function githubMilestones(pr: RawPr): GithubMilestones | null {
  const openedAt = at(pr.createdAt);
  const mergedAt = at(pr.mergedAt);
  if (openedAt === null || mergedAt === null) return null;
  const author = pr.author?.login ?? "";
  const head = pr.last?.nodes?.[0]?.commit;
  const pushed = at(head?.committedDate);
  const checks = (head?.statusCheckRollup?.contexts?.nodes ?? [])
    // A commit status has no end, only when it was last reported.
    .map((c) => at(c.completedAt ?? c.createdAt))
    // A deploy or release job reports on the same commit AFTER the merge.
    .filter((t): t is number => t !== null && t <= mergedAt);
  return {
    openedAt,
    mergedAt,
    committedAt: at(pr.first?.nodes?.[0]?.commit?.authoredDate),
    reviewedAt: least(
      (pr.reviews?.nodes ?? [])
        // Replying to a thread posts a review by the PR's own author.
        .filter((r) => r.author?.login !== author && !NOT_REVIEWERS.has(r.author?.login ?? ""))
        .map((r) => at(r.submittedAt))
        // Nobody waited for a review that came after the merge.
        .filter((t) => t !== null && t <= mergedAt),
    ),
    readyAt: pushed === null && !checks.length ? null : Math.max(pushed ?? 0, ...checks),
  };
}

/**
 * Milestones for some of one repo's PRs. A number maps to null when GitHub
 * answered and the PR is not there or not merged; it is ABSENT when nothing was
 * learned, so the caller knows to ask again another time.
 */
export async function fetchMilestones(
  graphql: FlowGraphql,
  repo: string,
  numbers: readonly number[],
): Promise<Map<number, GithubMilestones | null>> {
  const [owner = "", name = ""] = repo.split("/");
  const out = new Map<number, GithubMilestones | null>();
  if (!numbers.length) return out;
  const aliases = numbers.map((n) => `p${n}:pullRequest(number:${n}){${FIELDS}}`).join(" ");
  const answer = await graphql(
    `{repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){${aliases}}}`,
  );
  const found = answer?.data?.repository as Record<string, RawPr | null> | null | undefined;
  if (!found) return out;
  // One PR's failure nulls just that PR. NOT_FOUND is an answer; anything else
  // (a timeout, a limit) must not be written down as "no such PR".
  const failed = new Set(
    (answer?.errors ?? []).filter((e) => e.type !== "NOT_FOUND").map((e) => String(e.path?.[1] ?? "")),
  );
  for (const n of numbers) {
    const pr = found[`p${n}`];
    if (!failed.has(`p${n}`)) out.set(n, pr ? githubMilestones(pr) : null);
  }
  return out;
}
