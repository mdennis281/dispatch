/**
 * When the work on each of a chat's PRs began, read from its transcript.
 *
 * GitHub knows when a PR was committed, opened, reviewed and merged. Only the
 * transcript knows when somebody started on it and first changed a file — and
 * one chat often carries several PRs (a third of them do, up to ten and more),
 * some opened before the previous one merged. So nothing here is measured from
 * the start of the CHAT. Each PR is found by its own branch and worktree.
 */
import { readFile } from "node:fs/promises";

/** A transcript row this cares about: a message from the user, or a tool call. */
export interface FlowRow {
  ts: number;
  /** Tool name, or null for a user message. */
  tool: string | null;
  input: Record<string, unknown>;
  /** The input as JSON, for "does this call name the branch". */
  text: string;
}

/** The PR facts needed to find its work in the transcript. */
export interface FlowPr {
  key: string;
  branch: string;
  openedAt: number;
  /** Null while it is open, or when nobody knows. */
  mergedAt: number | null;
}

export interface WorkStart {
  startedAt: number | null;
  editedAt: number | null;
}

/**
 * A quiet stretch this long ends a piece of work. Walking back from a PR's first
 * touch, everything closer together than this is taken as the same effort (the
 * request, the reading, a question answered); past it, the chat was idle, and
 * a chat left overnight between two tasks would otherwise add the night to the
 * second one.
 */
export const WORK_GAP_MS = 30 * 60_000;

/** `create_pr` returns after GitHub has stamped the PR, and clocks differ. */
const CLOCK_SLACK_MS = 2 * 60_000;
/** How long before GitHub's stamp the `create_pr` call can have started. */
const CREATE_LEAD_MS = 15 * 60_000;

const EDIT_TOOLS = /^(Edit|MultiEdit|Write|NotebookEdit|apply_patch|fileChange|edit|write)$/;

/**
 * A shell command that writes files. One PR in six on the install this was built
 * against never used an edit tool at all: agents that may run anything often
 * edit with a heredoc or a script. Without these, all their exploring counted
 * as editing.
 */
const SHELL_EDIT =
  /<<-?\s*['"]?\w+|\bsed\s+(-\w+\s+)*-i|\bperl\s+-\w*i|\btee\s|\bapply_patch\b|\bgit\s+(apply|mv|rm|cherry-pick)\b|\b(Set|Add)-Content\b|\bOut-File\b|writeFileSync|write_text|\bpython3?\s+\S+\.py\b/;

const MARKERS = ['"kind":"tool_use"', '"kind":"user"'].map((m) => Buffer.from(m));

/**
 * Where each row that matters starts.
 *
 * Seeks to each marker in the raw bytes and parses only the lines holding one.
 * Transcripts are gigabytes in total and nearly all of it is tool RESULTS, so
 * decoding every line (as the older imports do) spends almost all its time on
 * text that is then thrown away.
 */
function rowStarts(buf: Buffer): number[] {
  const starts = new Set<number>();
  for (const marker of MARKERS) {
    let at = buf.indexOf(marker);
    while (at !== -1) {
      starts.add(buf.lastIndexOf(10, at) + 1);
      const end = buf.indexOf(10, at);
      if (end === -1) break;
      at = buf.indexOf(marker, end);
    }
  }
  return [...starts];
}

function parseRow(buf: Buffer, start: number): FlowRow | null {
  const end = buf.indexOf(10, start);
  let row: { kind?: string; ts?: unknown; name?: unknown; input?: unknown };
  try {
    row = JSON.parse(buf.toString("utf8", start, end === -1 ? buf.length : end)) as typeof row;
  } catch {
    return null; // a torn final append
  }
  // The marker can also be quoted inside another row's text.
  if (typeof row.ts !== "number" || row.ts <= 0) return null;
  if (row.kind === "user") return { ts: row.ts, tool: null, input: {}, text: "" };
  if (row.kind !== "tool_use" || typeof row.name !== "string") return null;
  const input = (row.input && typeof row.input === "object" ? row.input : {}) as Record<string, unknown>;
  return { ts: row.ts, tool: row.name, input, text: JSON.stringify(input) };
}

/**
 * Lets the server answer whoever is waiting. The largest transcripts took
 * 170 ms in one go, and every chat and terminal in the app shares this thread.
 */
function breather(): () => Promise<void> {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < 10) return;
    await new Promise((resolve) => setImmediate(resolve));
    since = performance.now();
  };
}

export async function flowRows(buf: Buffer): Promise<FlowRow[]> {
  const pause = breather();
  const rows: FlowRow[] = [];
  for (const start of rowStarts(buf)) {
    const row = parseRow(buf, start);
    if (row) rows.push(row);
    await pause();
  }
  return rows.sort((a, b) => a.ts - b.ts);
}

export async function readFlowRows(path: string): Promise<FlowRow[]> {
  return flowRows(await readFile(path));
}

/**
 * The worktree directory a path is in, or null when it is not in one.
 *
 * Only a worktree's own name identifies a PR. `create_pr` may be given the
 * project root or a folder inside the worktree, and "client" or the repo's name
 * is in nearly every call of the chat, so it would match its earliest work.
 * The two layouts are `.worktrees/<repo>/<name>` and `.claude/worktrees/<name>`.
 */
function worktreeName(path: string): string | null {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  const at = parts.findIndex((p) => p === ".worktrees" || p === "worktrees");
  if (at === -1) return null;
  return parts[parts[at] === ".worktrees" ? at + 2 : at + 1] ?? null;
}

/** Whether `text` names `needle` as a whole — `fix-a` is not in `fix-a-2`. */
function names(text: string, needle: string): boolean {
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
    const after = text[at + needle.length];
    if (after === undefined || !/[\w-]/.test(after)) return true;
  }
  return false;
}

/** Whether this call changes files, through an edit tool or a shell. */
function edits(row: FlowRow): boolean {
  if (!row.tool) return false;
  if (EDIT_TOOLS.test(row.tool)) return true;
  const command = row.input.command;
  return typeof command === "string" && SHELL_EDIT.test(command);
}

interface Work {
  pr: FlowPr;
  /** The first sign of this PR in the chat, or null when there is none. */
  anchor: number | null;
  editedAt: number | null;
}

/**
 * Work start and first edit for every PR one chat opened.
 *
 * Pass ALL of the chat's PRs, not just the ones being measured: where one PR's
 * work begins depends on what the chat was doing just before.
 */
export async function workStarts(
  rows: readonly FlowRow[],
  prs: readonly FlowPr[],
): Promise<Map<string, WorkStart>> {
  const pause = breather();
  const identities = prs.map((pr) => identify(rows, pr));
  const works: Work[] = [];
  for (const identity of identities) {
    works.push(findWork(rows, identity, identities));
    await pause();
  }
  return new Map(
    works.map((w) => [w.pr.key, { startedAt: startOf(rows, w, works), editedAt: w.editedAt }]),
  );
}

/** What a PR's work is called in the transcript, and the call that opened it. */
interface Identity {
  pr: FlowPr;
  createdTs: number | null;
  /** Its worktree directory: an edit's path has to name one of these. */
  dirs: string[];
  /** Those and the branch: any call naming one is a sign of the PR. */
  needles: string[];
}

function identify(rows: readonly FlowRow[], pr: FlowPr): Identity {
  // The NEAREST `create_pr`, not the last: two opened a minute apart would both
  // take the second one's call, and its worktree with it.
  let createCall: FlowRow | null = null;
  for (const r of rows) {
    if (!r.tool?.endsWith("create_pr")) continue;
    if (r.ts < pr.openedAt - CREATE_LEAD_MS || r.ts > pr.openedAt + CLOCK_SLACK_MS) continue;
    if (!createCall || Math.abs(r.ts - pr.openedAt) < Math.abs(createCall.ts - pr.openedAt)) createCall = r;
  }
  // From that call when it named a worktree, and the name the worktree tool
  // derives from the branch.
  const cwd = typeof createCall?.input.cwd === "string" ? worktreeName(createCall.input.cwd) : null;
  // Names too short to be distinctive ("dev") would match half the transcript.
  const dirs = [...new Set([cwd ?? "", pr.branch.replace(/[\\/]+/g, "-")])].filter((d) => d.length > 3);
  const needles = pr.branch.length > 3 ? [...new Set([...dirs, pr.branch])] : dirs;
  return { pr, createdTs: createCall?.ts ?? null, dirs, needles };
}

/** Find one PR's work by its branch and worktree. */
function findWork(rows: readonly FlowRow[], me: Identity, all: readonly Identity[]): Work {
  const { pr, createdTs, dirs, needles } = me;
  const calls = rows.filter((r) => r.tool && r.ts <= pr.openedAt + CLOCK_SLACK_MS);

  // A branch or worktree used again names the EARLIER PR until that one is done.
  const usableFrom = new Map(needles.map((n) => [n, 0]));
  for (const other of all) {
    const { openedAt, mergedAt } = other.pr;
    if (other === me || openedAt >= pr.openedAt) continue;
    const done = mergedAt !== null && mergedAt < pr.openedAt ? mergedAt : openedAt;
    for (const n of other.needles) {
      const from = usableFrom.get(n);
      if (from !== undefined) usableFrom.set(n, Math.max(from, done));
    }
  }
  const signOf = (r: FlowRow, n: string) => r.ts >= usableFrom.get(n)! && names(r.text, n);

  const touch = calls.find((r) => needles.some((n) => signOf(r, n)));
  const named = calls.find((r) => edits(r) && dirs.some((d) => signOf(r, d)));
  // Failing an edit that names the worktree, the first one after the branch
  // appeared: a persistent shell names its directory once and never again. Also
  // when the worktree was an earlier PR's, whose merge would otherwise hide
  // every edit made for this one before it.
  const shared = dirs.some((d) => usableFrom.get(d)! > 0);
  const after = touch && (!named || shared) ? calls.find((r) => edits(r) && r.ts >= touch.ts) : undefined;
  const edit = named && after ? (after.ts < named.ts ? after : named) : (named ?? after);

  // No trace of the PR: it was attributed to this chat, not made in it.
  if (!touch && createdTs === null) return { pr, anchor: null, editedAt: null };
  // Not the first commit: a cherry-picked or stacked one keeps the date it was
  // first written, which can be days before this chat existed.
  const instants = [touch?.ts, edit?.ts, createdTs].filter((t): t is number => typeof t === "number");
  return { pr, anchor: Math.min(...instants), editedAt: edit?.ts ?? null };
}

/** Calls that look after a PR already open. */
const TENDING = /(watch_pr|approve_pr|resolve_thread|request_review)$/;

/**
 * Walk back from a PR's first sign to where that stretch of work began.
 *
 * Not into the chat's previous PR, and that one is not over when it OPENS: the
 * chat goes on answering its reviews. Stopping at the open charged two in five
 * follow-up PRs with the review loop of the one before.
 */
function startOf(rows: readonly FlowRow[], work: Work, all: readonly Work[]): number | null {
  const { anchor } = work;
  if (anchor === null) return null;
  let floor = 0;
  for (const other of all) {
    if (other === work || other.anchor === null || other.anchor > anchor) continue;
    // Another PR was still being written, so what came before belongs to it.
    if (other.pr.openedAt > anchor) return anchor;
    const { openedAt, mergedAt } = other.pr;
    floor = Math.max(floor, mergedAt !== null && mergedAt <= anchor ? mergedAt : openedAt);
  }
  if (floor > 0) {
    const tended = rows.findLast((r) => r.tool && r.ts <= anchor && TENDING.test(r.tool));
    floor = Math.max(floor, tended?.ts ?? 0);
  }
  let startedAt = anchor;
  for (let i = rows.length - 1; i >= 0; i--) {
    const { ts } = rows[i]!;
    if (ts >= startedAt) continue;
    // Something the chat DID, never the floor itself: a merge nobody here made
    // is not the start of anything.
    if (ts < floor || startedAt - ts > WORK_GAP_MS) break;
    startedAt = ts;
  }
  return startedAt;
}
