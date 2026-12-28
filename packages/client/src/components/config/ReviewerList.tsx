import { useState } from "react";
import {
  Bot,
  Plus,
  TriangleAlert,
  UserRound,
  Users,
  X,
} from "lucide-react";
import { COPILOT_LOGIN, withDedicatedReviewer, type ReviewerRosterEntry } from "@dispatch/shared";
import { Button } from "../ui/Button.js";
import { IconButton } from "../ui/IconButton.js";
import { Switch } from "../ui/Switch.js";
import { cn } from "../../lib/cn.js";

/**
 * `workflow.pr.reviewers` — the logins `create_pr` and `request_review` ask.
 *
 * Editable here because this is the page you are already on when you ask "who
 * reviews my PRs", and until now the answer was only editable by hand in the
 * YAML. Entries are GitHub logins or `org/team` slugs; a `/` is what routes one
 * to `team_reviewers[]` (see `GitHubService.requestReviewers`), so the slash is
 * load-bearing rather than cosmetic and the row says which one it made.
 *
 * An EMPTY list is a decision, not an unset field — `resolveWorkflow` reads it
 * with `?? base` precisely so `reviewers: []` means "ask nobody" instead of
 * falling back to the profile's Copilot default. So the empty state says what
 * that choice costs rather than looking like a form you forgot to fill in.
 *
 * Each row has a SWITCH as well as a delete, because who reviews here is
 * something people alternate — Copilot on the noisy weeks, a named account on
 * the careful ones — and a list that only supported add and remove made every
 * switch a retype of a login that has to be exactly right (`[bot]` suffix and
 * all) to work at all. Getting it wrong is silent: GitHub takes the request and
 * queues nobody, and the PR waits for a review that is never coming.
 */
export function ReviewerList({
  value,
  onChange,
  requireReview,
  dedicatedLogin,
  disabled,
}: {
  value: ReviewerRosterEntry[];
  onChange: (next: ReviewerRosterEntry[]) => void;
  /** Drives the empty-state warning: with this off, an empty list blocks nothing. */
  requireReview: boolean;
  /** The account Dispatch reviews as here, which is asked without being listed. */
  dedicatedLogin?: string;
  disabled?: boolean;
}) {
  const [entry, setEntry] = useState("");
  const listed = value.filter((r) => r.enabled).map((r) => r.login);
  const asked = dedicatedLogin ? withDedicatedReviewer(value, dedicatedLogin) : listed;
  const unlisted = asked.length > listed.length;

  const add = () => {
    // A pasted `@octocat` is the same reviewer as `octocat`, and GitHub would
    // reject the `@`. Same for a case-different duplicate: logins are
    // case-insensitive, so two rows would ask one person twice.
    const login = entry.trim().replace(/^@/, "");
    if (!login) return;
    const at = value.findIndex((v) => v.login.toLowerCase() === login.toLowerCase());
    // Typing the login of a row that is switched off SWITCHES IT ON. The
    // alternative is a button that visibly does nothing, on the one input where
    // "nothing happened" and "I typed it wrong" look identical.
    if (at >= 0) onChange(value.map((v, i) => (i === at ? { ...v, enabled: true } : v)));
    else onChange([...value, { login, enabled: true }]);
    setEntry("");
  };

  const setEnabled = (login: string, enabled: boolean) =>
    onChange(value.map((v) => (v.login === login ? { ...v, enabled } : v)));

  return (
    <div className="rounded-md border border-line bg-panel-2/40">
      <div className="flex items-center gap-2 px-3 py-2 [&_svg]:size-3.5">
        <Users className="shrink-0 text-muted" />
        <span className="text-sm font-semibold text-primary">Request review from</span>
        <span className="ml-auto truncate text-2xs text-faint">
          asked on every <span className="cm-mono">create_pr</span> and{" "}
          <span className="cm-mono">request_review</span>
        </span>
      </div>

      {value.length > 0 && (
        <ul className="border-t border-line-soft">
          {value.map(({ login, enabled }) => {
            const team = login.includes("/");
            const Icon = team ? Users : login.endsWith("]") ? Bot : UserRound;
            return (
              // Keyed by login, which `normalizeReviewerRoster` guarantees is
              // unique (case-insensitively) — the same guarantee the handlers
              // below lean on when they match a row by its login.
              <li
                key={login}
                className="flex items-center gap-2 border-b border-line-soft px-3 py-1.5 last:border-b-0"
              >
                <Icon className={cn("size-3.5 shrink-0", enabled ? "text-muted" : "text-faint")} />
                <span
                  className={cn(
                    "cm-mono truncate text-xs",
                    enabled ? "text-secondary" : "text-faint line-through decoration-faint",
                  )}
                >
                  {login}
                </span>
                <span className="ml-auto shrink-0 text-2xs text-faint">
                  {enabled ? (team ? "team" : "user") : "off"}
                </span>
                <Switch
                  checked={enabled}
                  onChange={(v) => setEnabled(login, v)}
                  label=""
                  ariaLabel={enabled ? `Stop asking ${login}` : `Ask ${login} again`}
                  disabled={disabled}
                />
                <IconButton
                  size="sm"
                  tip={`Remove ${login} from the list`}
                  disabled={disabled}
                  onClick={() => onChange(value.filter((v) => v.login !== login))}
                >
                  <X />
                </IconButton>
              </li>
            );
          })}
        </ul>
      )}

      {unlisted && (
        <p className="border-t border-line-soft px-3 py-2 text-2xs leading-snug text-faint">
          <span className="cm-mono">{dedicatedLogin}</span> is asked too, as this project&rsquo;s
          dedicated account.
        </p>
      )}

      {asked.length === 0 && (
        <div className="flex items-start gap-2 border-t border-line-soft px-3 py-2">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-warn" />
          <p className="text-2xs leading-snug text-secondary">
            {value.length > 0
              ? "Every reviewer here is switched off, so GitHub is asked for no review when a PR opens"
              : "Nobody. GitHub is asked for no review when a PR opens here"}
            {requireReview ? (
              <>
                {" "}
                — and because this project requires a review,{" "}
                <span className="cm-mono">approve_pr</span> will refuse to land one for{" "}
                <span className="cm-mono">no-review</span> with nobody it can suggest asking.
              </>
            ) : (
              "."
            )}
          </p>
        </div>
      )}

      <div className="flex items-center gap-2 border-t border-line-soft px-3 py-2">
        <input
          value={entry}
          onChange={(e) => setEntry(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              add();
            }
          }}
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          placeholder="octocat, or my-org/reviewers for a team"
          className={cn(
            "min-w-0 flex-1 rounded-md border border-line bg-inset px-2.5 py-1.5",
            "cm-mono text-xs text-secondary placeholder:font-sans placeholder:text-faint",
            "focus:border-accent-line focus:outline-none disabled:opacity-60",
          )}
        />
        <Button size="sm" leftIcon={<Plus />} disabled={disabled || !entry.trim()} onClick={add}>
          Add
        </Button>
        {/* Gone once Copilot is IN the list, on or off — a muted row already has
            its own switch two lines up, and a button that re-adds what you can
            see would either duplicate the row or silently do nothing. */}
        {!value.some((v) => v.login.toLowerCase() === COPILOT_LOGIN) && (
          <Button
            size="sm"
            variant="ghost"
            disabled={disabled}
            onClick={() => onChange([...value, { login: COPILOT_LOGIN, enabled: true }])}
          >
            Add Copilot
          </Button>
        )}
      </div>
    </div>
  );
}
