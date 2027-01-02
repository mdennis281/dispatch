/**
 * The tracked-PR catalog, client side.
 *
 * A STANDING store, unlike `stores/workspace`'s worktree and terminal lists
 * which are fetched when the Workspace page is shown. The difference is deliberate and is
 * the whole reason the registry exists: a PR's state changes while nobody is
 * looking — CI finishes, a reviewer starts, a thread lands — so the answer has
 * to already be here when you open the tab, and it has to keep changing while
 * the tab is open. It hydrates once on connect (see `hydrateFromServer`) and
 * follows `pr-record-update` from there.
 *
 * NOT EVERY PR IS HERE. A connect brings the open ones, those of the listed chats
 * and those with no chat, because the whole list only grows (3,650 rows and 3.6 MB
 * where this was measured). A row that is not here therefore says nothing about its
 * PR: whatever draws one asks for it with `usePrRow` or `usePrQuestions`, and shows
 * that it is waiting until the server has answered.
 *
 * Keyed by `owner/repo#number`, never by number alone: PR numbers restart at 1
 * per repository, and a store keyed on the bare number is what stopped the old
 * project overlay from folding live events in at all.
 */
import { useEffect, useState } from "react";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { PR_ROWS_MAX, prRecordKey, type PrRosterRow } from "@dispatch/shared";
import { api } from "../lib/api.js";

interface PrsStore {
  byKey: Record<string, PrRosterRow>;
  /** Every tracked PR is here, not only what a connect brings. */
  complete: boolean;
  /** What the server has answered since the last connect, so no row for one of these means it has none. */
  answered: ReadonlySet<string>;
  /** Counts `hydrate`. An answer asked for under an earlier one is from before the socket was gone. */
  connects: number;
  /** Replace the whole roster with what a connect brings. */
  hydrate: (records: PrRosterRow[]) => void;
  /** Apply one `pr-record-update`. */
  upsert: (record: PrRosterRow) => void;
}

export const usePrs = create<PrsStore>((set) => ({
  byKey: {},
  complete: false,
  answered: new Set(),
  connects: 0,
  hydrate: (records) =>
    set((s) => ({
      byKey: Object.fromEntries(records.map((r) => [r.key, r])),
      complete: false,
      answered: new Set(),
      connects: s.connects + 1,
    })),
  upsert: (record) =>
    set((s) => ({ byKey: { ...s.byKey, [record.key]: record } })),
}));

/**
 * Every tracked PR, most recently CHANGED first.
 *
 * Pure, and NOT for passing to `usePrs` directly — see `useAllPrs`. It stays
 * exported for `getState()` callers and for the tests, which is the only place a
 * one-shot answer is what's wanted.
 */
export function selectPrs(s: PrsStore): PrRosterRow[] {
  return Object.values(s.byKey).sort((a, b) => b.lastChangedAt - a.lastChangedAt);
}

/**
 * `selectPrs` as a hook — the only supported way to read the roster in React.
 *
 * `useShallow` is load-bearing, not an optimization. `selectPrs` builds a new
 * array on every call, zustand v5 has no equality argument, and its `getSnapshot`
 * is `selector(getState())` — so an uncached selector hands `useSyncExternalStore`
 * a different reference every time it checks. React reads that as "the store
 * changed during commit", re-renders synchronously, checks again, and never
 * converges: `Minified React error #185` (Maximum update depth exceeded) with the
 * whole app white, from a component that looks like it is only reading.
 *
 * That is why every other derived list in this directory is behind a hook rather
 * than an exported selector. This one wasn't, and `WorkspaceView` — which is
 * mounted at the app root and runs its hooks whether or not the overlay is open —
 * took the entire UI down with it.
 */
export function useAllPrs(): PrRosterRow[] {
  return usePrs(useShallow(selectPrs));
}

/** Fill in the checks the roster leaves out of a settled PR. Rejects when they cannot be read. */
export async function loadPrChecks(key: string): Promise<void> {
  const checks = await api.prs.checks(key);
  usePrs.setState((s) => {
    const row = s.byKey[key];
    // Gone, or a `pr-record-update` brought newer ones while this was on its way.
    if (!row || row.checks) return s;
    return { byKey: { ...s.byKey, [key]: { ...row, checks } } };
  });
}

/* ------------------------------------------------ the rows a connect leaves out */

/** Add rows read after the connect, and what else is known now. */
async function addRows(read: () => Promise<PrRosterRow[]>, known: { complete?: true; answers?: string[] } = {}): Promise<void> {
  for (;;) {
    const before = usePrs.getState();
    const rows = await read();
    // It may say "open" of a PR that merged while the socket was gone, and nothing would correct it.
    if (usePrs.getState().connects !== before.connects) continue;
    usePrs.setState((s) => {
      const byKey = { ...s.byKey };
      for (const row of rows) {
        // An event about this PR came while the answer was on its way, so the row here is newer.
        if (byKey[row.key] === before.byKey[row.key]) byKey[row.key] = row;
      }
      return {
        byKey,
        complete: s.complete || Boolean(known.complete),
        answered: new Set([...s.answered, ...(known.answers ?? [])]),
      };
    });
    return;
  }
}

const running = new Map<string, Promise<void>>();
/** One request at a time for each thing: forty cards can show one PR. */
function once(what: string, read: () => Promise<void>): Promise<void> {
  let request = running.get(what);
  if (!request) {
    request = read().finally(() => running.delete(what));
    running.set(what, request);
  }
  return request;
}

/** Every PR there is, for the screen that lists them all. */
export function loadAllPrs(): Promise<void> {
  return once("all", () => addRows(() => api.prs.list(), { complete: true }));
}

/** The PRs of every chat of a project, for when it is asked to show all of them. */
export async function loadPrsOfAllChats(projectId: string): Promise<void> {
  if (!usePrs.getState().complete) await addRows(() => api.prs.listed({ projectId, all: true }));
}

let batch: { keys: string[]; read: Promise<void> } | null = null;
/** The rows of one screen ask one by one, in the same moment. */
function readWithOthers(key: string): Promise<void> {
  if (!batch) {
    const keys: string[] = [];
    batch = {
      keys,
      read: Promise.resolve().then(async () => {
        batch = null;
        const parts = Array.from({ length: Math.ceil(keys.length / PR_ROWS_MAX) }, (_, i) => keys.slice(i * PR_ROWS_MAX, (i + 1) * PR_ROWS_MAX));
        await Promise.all(parts.map((part) => addRows(() => api.prs.rows(part), { answers: part })));
      }),
    };
  }
  batch.keys.push(key);
  return batch.read;
}

/** The question "which PRs of this project have this number", for {@link askForPrs}. A key has no space in it. */
export const numberedPrs = (projectId: string, number: number) => `${projectId} #${number}`;

/** Ask the server about a PR's key, or about {@link numberedPrs}. Rejects when it cannot be asked. */
export function askForPrs(question: string): Promise<void> {
  const [projectId, number] = question.split(" ");
  if (!number) return once(question, () => readWithOthers(question));
  // The search also finds #121 for #12. Those rows do no harm.
  return once(question, () => addRows(() => api.prs.list({ scope: "project", projectId, q: number }), { answers: [question] }));
}

export interface PrLoad {
  failed: boolean;
  retry: () => void;
}

/** Loads what is missing while it is missing, and again after a reconnect. */
function useLoad(missing: string | null, load: (missing: string) => Promise<unknown>): PrLoad {
  const connects = usePrs((s) => s.connects);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!missing) return;
    let left = false;
    setFailed(false);
    load(missing).catch(() => {
      if (!left) setFailed(true);
    });
    return () => {
      left = true;
    };
  }, [missing, load, connects, attempt]);
  return { failed, retry: () => setAttempt((n) => n + 1) };
}

/**
 * Reads a PR's checks while something shows them and they are not here. That can
 * be a second time: a reconnect replaces the roster, and its rows come without.
 */
export function usePrChecks(row: PrRosterRow | undefined, shown: boolean): PrLoad {
  return useLoad(shown && row && !row.checks ? row.key : null, loadPrChecks);
}

const askForEach = (questions: string) => Promise.all(questions.split(",").map(askForPrs));

/** Asks what nothing here can answer (see {@link askForPrs}). `open` is what has no answer yet. */
export function usePrQuestions(questions: readonly string[]): PrLoad & { open: string[] } {
  // Joined, because a selector has to return the same thing twice. No key has a comma in it.
  const open = usePrs((s) =>
    s.complete ? "" : questions.filter((q) => !s.byKey[q] && !s.answered.has(q)).join());
  return { ...useLoad(open || null, askForEach), open: open ? open.split(",") : [] };
}

/** One PR's row by its key, asked for when it is not here. */
export function usePrRow(key: string | null): PrRosterRow | undefined {
  usePrQuestions(key ? [key] : []);
  return usePrs((s) => (key ? s.byKey[key] : undefined));
}

/**
 * Find the registry row for a PR named by number and maybe repo.
 *
 * `watch_pr` usually omits `repo` (it defaults to the chat's checkout), and the
 * store is keyed `owner/repo#number` because numbers restart per repository. So
 * a bare number resolves to the row THIS chat opened first, then to the one row
 * with that number in the watching chat's PROJECT — the server resolves it
 * against that project's checkout. Never across the whole catalog: low numbers
 * collide between projects, and a card confidently drawing another repo's #12
 * as `live` is worse than drawing nothing. For the same reason not before every
 * #12 of the project is here: the only one here need not be the only one there is.
 * `PrRecord.chatId` is the chat that OPENED the PR, so a parent watching its
 * child's PR only matches by project.
 * Returns the stored object, so it is safe to select directly.
 */
export function findPr(
  s: Pick<PrsStore, "byKey" | "complete" | "answered">,
  target: { number: number; repo?: string },
  chatId: string,
  projectId: string | undefined,
): PrRosterRow | undefined {
  if (target.repo) return s.byKey[prRecordKey(target.repo, target.number)];
  const rows = Object.values(s.byKey).filter((r) => r.number === target.number);
  const owned = rows.find((r) => r.chatId === chatId);
  if (owned || !projectId) return owned;
  if (!s.complete && !s.answered.has(numberedPrs(projectId, target.number))) return undefined;
  const inProject = rows.filter((r) => r.projectId === projectId);
  return inProject.length === 1 ? inProject[0] : undefined;
}

/**
 * {@link findPr} as a hook, which also asks for a row that is not here. `waiting` is
 * set until the server has answered: no row before then does not mean there is none.
 */
export function useFoundPr(
  target: { number: number; repo?: string } | null,
  chatId: string,
  projectId: string | undefined,
): { record?: PrRosterRow; waiting?: PrLoad } {
  const record = usePrs((s) => (target ? findPr(s, target, chatId, projectId) : undefined));
  const question =
    !target || record
      ? null
      : target.repo
        ? prRecordKey(target.repo, target.number)
        : projectId && numberedPrs(projectId, target.number);
  const { open, ...load } = usePrQuestions(question ? [question] : []);
  return { record, waiting: open.length > 0 ? load : undefined };
}

/**
 * The reviewer state for ONE pull request, from the registry row behind it.
 *
 * Exists because the per-chat PRs panel renders `PRInfo` — a live `gh` read that
 * knows nothing about Dispatch's own reviewer, which is registry bookkeeping and
 * lives only on `PrRecord`. Rather than widening that endpoint, the panel joins
 * to the standing catalog it is already subscribed to.
 *
 * Keyed by `owner/repo#number` where the repo is known. The `chatId` fallback is
 * for the rows that predate `repo` being recorded on a PR ref: a bare number is
 * ambiguous across repositories (see this module's docblock), but a bare number
 * scoped to ONE chat is not, because a chat has one checkout.
 *
 * Returns the stored object by reference, so it is safe to select directly —
 * unlike `selectPrs`, this builds nothing.
 */
export function usePrReviewAgent(
  chatId: string,
  prNumber: number,
  repo?: string,
): PrRosterRow["reviewAgent"] {
  const row = usePrRow(repo ? prRecordKey(repo, prNumber) : null);
  const own = usePrs((s) =>
    repo ? undefined : Object.values(s.byKey).find((r) => r.chatId === chatId && r.number === prNumber));
  return (row ?? own)?.reviewAgent;
}
