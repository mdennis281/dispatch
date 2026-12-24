/**
 * TRANSCRIPT INSPECTION — a read-only query surface over chats, their images,
 * and project config, for an AGENT rather than the UI.
 *
 * The client reads one chat at a time, newest-first, because that's what a human
 * scrolling a transcript wants. An agent asking "which chat was Michael talking
 * about" or "what did that other session decide" needs the opposite: a filtered
 * sweep ACROSS ~300 transcripts totalling ~800 MB, returning a few hundred
 * characters. Pointing the existing reads at that job doesn't work —
 * `Store.readMessages` slurps a whole file into memory to window it, which is
 * correct for one 18 MB chat and ruinous for all of them.
 *
 * So the scan here:
 *   - filters on chat METADATA first (project/status/time), which is 278 tiny
 *     JSON reads, and only then opens the transcripts that survived;
 *   - streams each transcript line-by-line and tests the RAW line before
 *     JSON.parse — a matching line is rare, so parsing is paid per hit rather
 *     than per row (the same trick `readMessages` uses for cursor resolution);
 *   - stops at a byte budget and REPORTS having stopped. A silent cap on a
 *     search reads as "not found", which is worse than slow.
 *   - hands back a CURSOR where it stopped, so the caller can carry on from
 *     there. Reporting the stop was half of it: a connector told "2222 older
 *     chats were not searched" had no way to search them short of guessing
 *     `since`/`before` windows by hand.
 *
 * Rows are duck-typed, not zod-parsed. This reads production transcripts written
 * by months of older schema versions; a strict parse would drop historical rows
 * on the floor precisely when someone is digging through history to find them.
 *
 * Everything here is READ-ONLY by construction — no method writes, and the
 * manager-MCP binding exposes no path that could.
 */
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import { basename, isAbsolute, join, resolve } from "node:path";

import type { Chat, ChatPrStatus, ImageRef, PrRecord, Project, TextMatcher } from "@dispatch/shared";
import {
  ChatMessageSchema,
  ChatStatusSchema,
  chatPrStatuses,
  compileQuery,
  formatLocalTime,
  isUnmerged,
  realProjects,
  resolveWorkflow,
  withSentContextSummary,
} from "@dispatch/shared";
import type { Store } from "../store/index.js";
import { readFault } from "../store/read-fault.js";

/* ------------------------------------------------------------------ limits */

/** Total transcript bytes one `findChats` call may stream before giving up. */
const DEFAULT_SCAN_BUDGET_BYTES = 256 * 1024 * 1024;
/** Transcripts opened concurrently during a scan. */
const SCAN_CONCURRENCY = 8;
/** Characters of context kept on each side of a match in a snippet. */
const SNIPPET_PAD = 140;
/** Hard cap on a single rendered field, so one huge row can't fill the result. */
const FIELD_CLIP = 2_000;
/**
 * Least similarity a TITLE needs to count as a match. Two of a three-word query,
 * side by side, clears it (0.67); one shared word of two (0.5) does not — that
 * is what keeps "continue without reload" from listing every chat about "load".
 */
const TITLE_MIN_SCORE = 0.65;
/**
 * Least similarity a transcript ROW needs. Rows are scored `requireAll`, so
 * coverage is settled and this is purely a PROXIMITY cut: proximity owns 0.6
 * of the score, so every word present but scattered through a long turn
 * bottoms out at 0.4 and fails, while the same words within roughly a
 * paragraph of each other pass.
 */
const CONTENT_MIN_SCORE = 0.5;

/* ------------------------------------------------------------------- types */

/** Which instance's data to read. `self` is the running server's own store. */
export type InspectInstance = "self" | "stable";

/** A loosely-typed transcript row — see the file header on why this isn't zod. */
export interface RawRow {
  id?: string;
  ts?: number;
  turn?: number;
  kind?: string;
  text?: string;
  thinking?: string;
  name?: string;
  toolUseId?: string;
  input?: unknown;
  content?: unknown;
  ok?: boolean;
  isError?: boolean;
  durationMs?: number;
  images?: ImageRef[];
  model?: string;
  subtype?: string;
  result?: string;
  level?: string;
  summary?: string;
  status?: string;
  toolName?: string;
  decision?: string;
  subagentType?: string;
  usage?: unknown;
  contextTokens?: number;
  costUsd?: number;
  [key: string]: unknown;
}

export interface ChatHit {
  /** Row id, so the caller can page around it with `chat_read`. */
  id?: string;
  ts?: number;
  kind: string;
  /** Tool name / subtype, when the row has one. */
  label?: string;
  snippet: string;
  /** Similarity to the query in [0,1] — absent on an `exact` search. */
  score?: number;
}

export interface ChatSummary {
  id: string;
  title: string;
  projectId: string;
  projectName?: string;
  status?: string;
  archived?: boolean;
  harness?: string;
  model?: string;
  createdAt: number;
  updatedAt: number;
  /** `updatedAt` as text with its zone, e.g. `2026-10-29 14:03:12 CDT`. */
  updatedAtLocal?: string;
  /** Bytes of transcript on disk — a cheap stand-in for "how big is this chat". */
  transcriptBytes?: number;
  /**
   * A permission prompt or a question is waiting on the human (`awaiting-input`).
   * Only ever `true`; absent otherwise, so a listing is not padded with falses.
   */
  blockedOnHuman?: boolean;
  worktrees?: string[];
  prs?: number[];
  /** Each of `prs` with its open/merged/closed, CI and review state (see ChatPrStatus). */
  prStatus?: ChatPrStatus[];
  hits?: ChatHit[];
  /** Best similarity among this chat's hits and its title, when a query ran. */
  score?: number;
}

export interface FindChatsQuery {
  instance?: InspectInstance;
  /** Free text matched against transcript content (and always against titles). */
  query?: string;
  /**
   * `similar` (default): token similarity, ranked by score — punctuation-blind,
   * word-order-blind, stem- and (on titles) typo-tolerant, and a superset of
   * `exact`. `exact`: the old case-insensitive substring, unranked.
   */
  match?: "similar" | "exact";
  /** Drop hits scoring below this (0–1). Defaults: titles 0.65, rows 0.5. */
  minScore?: number;
  /** Project id, or a case-insensitive substring of a project name. */
  project?: string;
  /** One of {@link CHAT_STATUSES}; anything else is a {@link FindFilterError}. */
  status?: string;
  /** true → only chats waiting on the human (`awaiting-input`); false → only the rest. */
  blockedOnHuman?: boolean;
  /** true → only chats with at least one PR not yet merged or closed. */
  unmerged?: boolean;
  /**
   * Only runs of this schedule (`Chat.scheduleId`). How a scheduled run finds
   * its predecessors — see `scheduleRunParts`. Schedule ids are per project, so
   * pair it with `project` when two projects might share one.
   */
  schedule?: string;
  /** Include archived chats (default false). */
  archived?: boolean;
  /** Only chats active at/after this time (epoch ms). */
  since?: number;
  /** Only chats active before this time (epoch ms). */
  before?: number;
  /** Restrict content matching to these row kinds. Default: user + assistant. */
  kinds?: string[];
  limit?: number;
  hitsPerChat?: number;
  scanBudgetBytes?: number;
  /** `nextCursor` from the previous page of the SAME search: carry on from there. */
  cursor?: string;
}

export interface FindChatsResult {
  chats: ChatSummary[];
  /** Chats that passed the metadata filter (the search space). */
  candidates: number;
  /** Transcripts actually opened. */
  scanned: number;
  bytesScanned: number;
  /** True when this page stopped before the search space did — `nextCursor` carries on. */
  truncated: boolean;
  /** Chats this page did not reach — named, never silent. */
  unscanned: number;
  /** Pass back as `cursor` to search the chats after this page. Absent on the last page. */
  nextCursor?: string;
}

/**
 * Where a page of `findChats` stopped. Opaque to callers (base64url JSON).
 *
 * It names the last chat the page COVERED by its sort key, not by position:
 * between two calls a chat can take a turn and jump to the top of the
 * newest-first order, and an index would then skip whichever chat slid into
 * its place. A key boundary only loses a chat that moved from the unsearched
 * tail to the head mid-paging — and that one is now the newest, where a fresh
 * search finds it first.
 */
interface FindCursor {
  v: 1;
  /** Sort key of the last chat covered: activity time, then id. */
  at: number;
  id: string;
  /** Fingerprint of the search it belongs to, so it cannot be replayed onto another. */
  f: string;
  /**
   * Every title match past the boundary was already reported — page one lists
   * title matches from the WHOLE search space (they are free), so later pages
   * must not list them again.
   */
  t: boolean;
}

/**
 * The parts of a query that decide WHICH chats match. `since`/`before` are
 * deliberately left out: the tool accepts relative ages ("7d") and resolves
 * them per call, so a cursor fingerprinting them would be refused on the very
 * next page for the seconds that elapsed in between.
 */
function findFingerprint(q: FindChatsQuery): string {
  const shape = JSON.stringify([
    q.instance ?? "self",
    q.query?.trim().toLowerCase() ?? "",
    q.project ?? "",
    q.status ?? "",
    q.blockedOnHuman ?? null,
    Boolean(q.unmerged),
    q.schedule ?? "",
    Boolean(q.archived),
    [...(q.kinds ?? [])].sort(),
    q.match ?? "similar",
    q.minScore ?? null,
  ]);
  return createHash("sha256").update(shape).digest("base64url").slice(0, 12);
}

function encodeCursor(c: FindCursor): string {
  return Buffer.from(JSON.stringify(c)).toString("base64url");
}

/**
 * A filter value the caller got wrong — an unknown status or row kind, an
 * empty time window. A 400 on REST, a tool error on MCP.
 *
 * Refused rather than ignored: `status: "finished"` used to match nothing and
 * read as "no chats", and a connector told nothing matched has no way to know
 * it asked a question with no answer.
 */
export class FindFilterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FindFilterError";
  }
}

/** Every status `status` may name, in lifecycle order. */
export const CHAT_STATUSES: readonly string[] = ChatStatusSchema.options;
/** Every transcript row kind `kinds` may name. */
const ROW_KINDS: readonly string[] = ChatMessageSchema.options.map((o) => o.shape.kind.value);

/** Throws {@link FindFilterError} on a value no chat could ever match. */
export function assertFindFilters(q: Pick<FindChatsQuery, "status" | "kinds" | "since" | "before">): void {
  if (q.status !== undefined && !CHAT_STATUSES.includes(q.status)) {
    throw new FindFilterError(`Unknown status "${q.status}". Valid statuses: ${CHAT_STATUSES.join(", ")}.`);
  }
  const badKinds = (q.kinds ?? []).filter((k) => !ROW_KINDS.includes(k));
  if (badKinds.length) {
    throw new FindFilterError(`Unknown row kind(s): ${badKinds.join(", ")}. Valid kinds: ${ROW_KINDS.join(", ")}.`);
  }
  if (q.since !== undefined && q.before !== undefined && q.before <= q.since) {
    throw new FindFilterError("`before` is not after `since`, so no chat can match — swap them or widen the window.");
  }
}

/** A cursor the caller got wrong — a 400 on REST, not a server fault. */
export class FindCursorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FindCursorError";
  }
}

function decodeCursor(raw: string, fingerprint: string): FindCursor {
  let c: Partial<FindCursor> | null = null;
  try {
    c = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<FindCursor>;
  } catch {
    // reported below
  }
  if (!c || c.v !== 1 || typeof c.at !== "number" || typeof c.id !== "string" || typeof c.f !== "string") {
    throw new FindCursorError("That cursor is not one chat_find handed out. Run the search again without it.");
  }
  if (c.f !== fingerprint) {
    throw new FindCursorError(
      "That cursor belongs to a different search — query, project, status, archived and kinds " +
        "must match the search that returned it. Run this search without a cursor to start it.",
    );
  }
  return { v: 1, at: c.at, id: c.id, f: c.f, t: c.t === true };
}

/** Activity time — the sort key, newest first. */
const activity = (c: Chat): number => c.updatedAt ?? c.createdAt;

/** Newest first, then by id so equal times still have ONE order a cursor can name. */
function newestFirst(a: Chat, b: Chat): number {
  return activity(b) - activity(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Does `c` sort strictly after the cursor's boundary? */
function pastBoundary(c: Chat, cur: FindCursor): boolean {
  const at = activity(c);
  return at < cur.at || (at === cur.at && c.id > cur.id);
}

export type ChatView = "digest" | "messages" | "grep";

export interface ReadChatQuery {
  instance?: InspectInstance;
  chatId: string;
  view?: ChatView;
  /** Required for `grep`; ignored otherwise. */
  query?: string;
  kinds?: string[];
  limit?: number;
  /** Page backwards from this row id (exclusive). */
  beforeId?: string;
  /** Page forwards from this row id (exclusive). */
  afterId?: string;
  /** Keep verbatim payloads instead of clipping them. */
  full?: boolean;
  /**
   * Keep user and assistant TEXT verbatim, everything else clipped — what a
   * reader asking "what did it actually say?" needs, without paying for every
   * tool payload the way `full` does.
   */
  fullText?: boolean;
}

export interface ChatImage {
  /** Absolute path on disk — read it directly with the file tools. */
  path: string;
  mimeType?: string;
  alt?: string;
  /** The row it was attached to. */
  rowId?: string;
  ts?: number;
}

export interface ReadChatResult {
  chat: ChatSummary;
  view: ChatView;
  /** Row counts by kind across the WHOLE transcript, not just the window. */
  kindCounts: Record<string, number>;
  totalRows: number;
  /** The rows this view selected. */
  rows: RawRow[];
  /** Every image in the transcript, with paths resolved for direct reading. */
  images: ChatImage[];
  /** Digest only: the human's messages, which carry the intent of the chat. */
  userMessages?: RawRow[];
  /** Digest only: errors + notices worth surfacing. */
  problems?: RawRow[];
  truncated: boolean;
}

export interface ProjectInfoQuery {
  instance?: InspectInstance;
  /** Project id or case-insensitive name substring. Defaults to the caller's. */
  project?: string;
  /** Include the project's durable memory index. */
  memory?: boolean;
  /** Include the N most recent chats. */
  chats?: number;
}

export interface ProjectInfoResult {
  project: Project;
  /** Resolved workflow profile name — how change ships there. */
  workflow: string;
  /**
   * Set when `project` matched no id or name exactly and a substring match was
   * used instead: what was asked for, and any other projects it also matched.
   */
  fuzzyMatch?: { query: string; others: string[] };
  /** Where the committable `.dispatch/` config was found, if any. */
  configSourceDir: string | null;
  configErrors: { file?: string; message: string }[];
  instructions?: string;
  agents: string[];
  modes: string[];
  skills: string[];
  subApps: { id: string; name: string; ports?: number[]; url?: string }[];
  mcpServers: string[];
  memoryIndex?: string;
  recentChats: ChatSummary[];
}

/** One project's line in {@link InspectService.projectList}. */
export interface ProjectListEntry {
  id: string;
  name: string;
  repoPath: string;
  /** Resolved workflow profile — how change ships there. */
  workflow: string;
  defaultBranch: string;
  subApps: string[];
  mcpServers: string[];
  agents: number;
  modes: number;
  skills: number;
  /** Open (non-archived) chats, and when the most recent one last moved. */
  chats: number;
  lastActiveAt?: number;
}

/* -------------------------------------------------------------- collaborators */

/** The `.dispatch/` config reader, narrowed to what inspection needs. */
export interface InspectProjectConfig {
  get(projectId: string):
    | {
        sourceDir: string | null;
        config: unknown;
        errors: { file?: string; message: string }[];
      }
    | undefined;
}

/** The project-memory reader, narrowed to the index render. */
export interface InspectMemory {
  index(projectId: string): Promise<string>;
}

export interface InspectServiceOptions {
  store: Store;
  projectConfig?: InspectProjectConfig;
  memory?: InspectMemory;
  /**
   * Roots of the INSTALLED instance, for a dev server inspecting production.
   * Null/absent → `instance: "stable"` reports that it isn't available rather
   * than silently reading the dev store and returning a confidently wrong answer.
   */
  stableRoots?: () => { dataDir: string; configDir: string } | null;
  /** Build a Store over foreign roots (injected so tests don't touch disk). */
  makeStore?: (dataDir: string, configDir: string) => Store;
}

/* -------------------------------------------------------- installed roots */

/**
 * Where the INSTALLED deployment keeps its two roots.
 *
 * MIRROR of `desktopPaths()` in `tools/app/paths.mjs` (itself mirrored by
 * `tools/app/launch.py`). Duplicated rather than imported because that file is
 * build tooling outside the server's TS project — but it is three lines and the
 * layout is frozen by every existing installation, so the drift risk is small
 * and the failure is loud (a wrong root simply has no `chats/` dir).
 *
 * Returns null when the process IS the installed instance, since `self` already
 * reads that store and a second Store over the same files would be waste.
 */
export function installedRoots(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): { dataDir: string; configDir: string } | null {
  const roots = installedRootPaths(env, home);
  // Already pointed at it → `self` is the same store.
  if (env.DISPATCH_DATA_DIR && resolve(env.DISPATCH_DATA_DIR) === resolve(roots.dataDir)) return null;
  return roots;
}

/** The installed deployment's two roots, whoever is asking. See {@link installedRoots}. */
export function installedRootPaths(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): { dataDir: string; configDir: string } {
  const local =
    env.LOCALAPPDATA ??
    env.XDG_DATA_HOME ??
    join(home, process.platform === "darwin" ? "Library/Application Support" : ".local/share");
  const root = env.DISPATCH_HOME ? resolve(env.DISPATCH_HOME) : join(local, "dispatch");
  return { dataDir: join(root, "data"), configDir: join(root, "config") };
}

/* ----------------------------------------------------------------- helpers */

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

/** Flatten any row payload to searchable/renderable text. */
/** A row's `data` minus its sent context (search text only — see `rowText`). */
function withoutSentContext(data: unknown): unknown {
  if (!data || typeof data !== "object" || !("sentContext" in data)) return data;
  const { sentContext: _sent, ...rest } = data as Record<string, unknown>;
  return rest;
}

function stringify(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

/**
 * The searchable text of a row. Deliberately includes tool payloads: an agent
 * looking for "which chat touched session-broker.ts" is looking for a file path
 * that only ever appears inside a tool input.
 */
export function rowText(row: RawRow): string {
  switch (row.kind) {
    case "user":
      return [row.text, stringify(row.parts)].filter(Boolean).join(" ");
    case "assistant":
      return [row.text, row.thinking].filter(Boolean).join(" ");
    case "tool_use":
      return [row.name, stringify(row.input)].filter(Boolean).join(" ");
    case "tool_result":
      return [row.name, stringify(row.content)].filter(Boolean).join(" ");
    case "result":
      return row.result ?? "";
    case "system":
      // Without the sent context: it is the system prompt, so every word of the
      // instructions would make every session-start row a search hit.
      return [row.subtype, row.text, stringify(withoutSentContext(row.data))]
        .filter(Boolean)
        .join(" ");
    case "permission":
      return [row.toolName, row.text, stringify(row.input)].filter(Boolean).join(" ");
    case "task_status":
      return [row.status, row.summary].filter(Boolean).join(" ");
    case "notice":
      return row.text ?? "";
    default:
      return stringify(row.text) || stringify(row);
  }
}

/** A short label for a row — the tool name, subtype, or level. */
export function rowLabel(row: RawRow): string | undefined {
  switch (row.kind) {
    case "tool_use":
    case "tool_result":
      return row.name;
    case "result":
    case "system":
      return row.subtype;
    case "permission":
      return row.toolName;
    case "notice":
      return row.level;
    case "task_status":
      return row.status;
    case "assistant":
      return row.subagentType ? `subagent:${row.subagentType}` : undefined;
    default:
      return undefined;
  }
}

/**
 * Extract a padded snippet around the first of `needles` that occurs, tried in
 * order — the verbatim query first, then single query words, because a
 * similarity hit need never contain the query contiguously and centring on
 * nothing returned the row's first 280 chars, usually a system-reminder.
 */
function snippet(text: string, needles: readonly string[]): string {
  const lower = text.toLowerCase();
  let idx = -1;
  let len = 0;
  for (const n of needles) {
    idx = n ? lower.indexOf(n.toLowerCase()) : -1;
    if (idx >= 0) {
      len = n.length;
      break;
    }
  }
  if (idx < 0) return clip(text, SNIPPET_PAD * 2);
  const start = Math.max(0, idx - SNIPPET_PAD);
  const end = Math.min(text.length, idx + len + SNIPPET_PAD);
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

/**
 * Turn an `ImageRef.path` into something the caller can actually open.
 *
 * Only the PORTABLE `assets/<name>` form is resolved against the chat's asset
 * dir, and only via `basename` — mirroring `Store.safeAssetPath`. A stored path
 * is not automatically trustworthy input: `assets/../../secrets.png` would
 * otherwise resolve outside the chat entirely, and this function's whole output
 * is a path an agent is invited to read.
 *
 * Everything else is returned UNTOUCHED, because `ImageRef.path` is also allowed
 * to be a `data:` payload or a remote URL — running those through `resolve()`
 * produced a corrupted path that pointed at nothing.
 */
export function resolveImagePath(path: string, assetsDir: string): string {
  if (!path) return path;
  if (/^[a-z][a-z0-9+.-]*:/i.test(path)) return path; // data:, http(s):, file:
  if (isAbsolute(path)) return path;
  const match = /^assets[/\\](.+)$/.exec(path);
  if (!match) return path; // harness-relative or unknown shape — leave it alone
  const name = basename(match[1]!);
  if (!name || name === "." || name === "..") return path;
  return resolve(assetsDir, name);
}

/** Parse a JSONL line, tolerating anything that isn't a JSON object. */
function parseRow(line: string): RawRow | null {
  try {
    const value = JSON.parse(line) as unknown;
    return value && typeof value === "object" ? (value as RawRow) : null;
  } catch {
    return null;
  }
}

/** Run `work` over `items` with bounded concurrency, preserving input order. */
async function mapLimit<T, R>(
  items: T[],
  limit: number,
  work: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await work(items[i]!, i);
    }
  });
  await Promise.all(runners);
  return out;
}

/* ------------------------------------------------------------ InspectService */

export class InspectService {
  private readonly store: Store;
  private readonly projectConfig?: InspectProjectConfig;
  private readonly memory?: InspectMemory;
  private readonly stableRoots?: () => { dataDir: string; configDir: string } | null;
  private readonly makeStore?: (dataDir: string, configDir: string) => Store;
  /** Lazily-built store for a foreign instance root. */
  private foreign?: Store;

  constructor(opts: InspectServiceOptions) {
    this.store = opts.store;
    this.projectConfig = opts.projectConfig;
    this.memory = opts.memory;
    this.stableRoots = opts.stableRoots;
    this.makeStore = opts.makeStore;
  }

  /**
   * The store for an instance. `stable` is only meaningful from a DEV server: it
   * opens a SECOND Store over the installed deployment's roots.
   *
   * Two distinct not-a-foreign-store cases, deliberately handled differently:
   *   - `stableRoots()` returns null → this process ALREADY IS the installed
   *     instance, so `self` is the very store being asked for. Return it. Making
   *     `instance: "stable"` fail on the stable instance would be absurd.
   *   - no resolver/factory wired at all → we genuinely cannot reach it. THROW,
   *     rather than quietly answering from the dev store, which would return a
   *     confidently wrong answer to a question explicitly about production.
   */
  private storeFor(instance: InspectInstance | undefined): Store {
    if (instance !== "stable") return this.store;
    if (this.foreign) return this.foreign;
    if (!this.stableRoots || !this.makeStore) {
      throw new Error(
        "instance: 'stable' is unavailable — no installed-instance root resolver " +
          "is wired in. Omit `instance` to read this server's own store.",
      );
    }
    const roots = this.stableRoots();
    if (!roots) return this.store; // this process is the installed instance
    this.foreign = this.makeStore(roots.dataDir, roots.configDir);
    return this.foreign;
  }

  /** Absolute path to a chat's transcript in the given store. */
  private transcriptPath(store: Store, chatId: string): string {
    return store.chatTranscriptPath(chatId);
  }

  /** Resolve a project id-or-name to the project record. */
  private async resolveProject(
    store: Store,
    needle: string | undefined,
    fallbackId?: string,
  ): Promise<Project | null> {
    return (await this.matchProject(store, needle, fallbackId))?.project ?? null;
  }

  /**
   * {@link resolveProject}, plus whether the match was exact. The substring
   * fallback is deliberate — these names arrive through speech-to-text, so a
   * near miss is common — but it used to be silent: `project_info "noxia"`
   * described "anoxia" with nothing saying so, and the model reported one
   * project as the other. `fuzzy` lets the caller say what it actually showed.
   */
  private async matchProject(
    store: Store,
    needle: string | undefined,
    fallbackId?: string,
  ): Promise<{ project: Project; fuzzy?: { query: string; others: string[] } } | null> {
    const projects = await store.listProjects();
    if (!needle) {
      const own = fallbackId ? projects.find((p) => p.id === fallbackId) : undefined;
      return own ? { project: own } : null;
    }
    const lower = needle.toLowerCase();
    const exact =
      projects.find((p) => p.id === needle) ?? projects.find((p) => p.name.toLowerCase() === lower);
    if (exact) return { project: exact };
    const loose = projects.filter((p) => p.name.toLowerCase().includes(lower));
    const [first, ...rest] = loose;
    return first
      ? { project: first, fuzzy: { query: needle, others: rest.map((p) => p.name) } }
      : null;
  }

  private toSummary(chat: Chat, projectName?: string, prs?: ReadonlyMap<string, PrRecord>): ChatSummary {
    const prStatus = chat.prs?.length && prs ? chatPrStatuses(chat.prs, (key) => prs.get(key)) : undefined;
    return {
      id: chat.id,
      title: chat.title,
      projectId: chat.projectId,
      projectName,
      status: chat.status,
      archived: chat.archived,
      harness: chat.harness,
      model: chat.model,
      createdAt: chat.createdAt,
      updatedAt: chat.updatedAt ?? chat.createdAt,
      updatedAtLocal: formatLocalTime(chat.updatedAt ?? chat.createdAt),
      ...(chat.status === "awaiting-input" ? { blockedOnHuman: true } : {}),
      worktrees: chat.worktrees,
      prs: chat.prs?.map((p) => p.number),
      ...(prStatus?.length ? { prStatus } : {}),
    };
  }

  /* --------------------------------------------------------- findChats */

  async findChats(q: FindChatsQuery = {}): Promise<FindChatsResult> {
    assertFindFilters(q);
    const store = this.storeFor(q.instance);
    const projects = await store.listProjects();
    const nameById = new Map(projects.map((p) => [p.id, p.name]));
    // One read of the registry per search: every summary's PR states, and the
    // `unmerged` filter, come from it. A bad row costs that PR its CI line,
    // never the search.
    //
    // OUR store only. The installed instance's registry lives in ITS state.db,
    // and opening that from here would hold the file for this process's
    // lifetime — the handle that stops the upgrader moving `data/` aside on
    // Windows. A foreign read falls back to the refs' own `state`.
    const foreign = store !== this.store;
    // Without the registry a ref's state is only what that chat's own watcher
    // stamped — a PR merged by a human or another chat stays unset and reads
    // `unknown`, which `isUnmerged` counts as open. Filtering on that would
    // report merged PRs as unmerged, so the filter refuses rather than guesses.
    if (q.unmerged && foreign) {
      throw new FindFilterError(
        "unmerged needs the PR registry of the instance being searched, which is not readable for instance: 'stable' " +
          "from here. Search without `instance`, or drop `unmerged` and read each chat's prStatus.",
      );
    }
    const prRecords = new Map((foreign ? [] : await store.listPrRecords().catch(readFault("PR record list", {}, []))).map((r) => [r.key, r]));
    const summarize = (c: Chat): ChatSummary => this.toSummary(c, nameById.get(c.projectId), prRecords);

    let projectId: string | undefined;
    if (q.project) {
      const project = await this.resolveProject(store, q.project);
      if (!project) {
        return {
          chats: [],
          candidates: 0,
          scanned: 0,
          bytesScanned: 0,
          truncated: false,
          unscanned: 0,
        };
      }
      projectId = project.id;
    }

    const all = await store.listChats(projectId);
    const query = q.query?.trim();
    const limit = Math.max(1, q.limit ?? 20);
    const hitsPerChat = Math.max(1, q.hitsPerChat ?? 3);
    const kinds = q.kinds?.length ? new Set(q.kinds) : new Set(["user", "assistant"]);
    const fingerprint = findFingerprint(q);
    const cursor = q.cursor ? decodeCursor(q.cursor, fingerprint) : null;

    // Metadata filter first — cheap, and it decides which transcripts get opened.
    const candidates = all
      .filter((c) => (q.archived ? true : !c.archived))
      .filter((c) => (q.status ? c.status === q.status : true))
      .filter((c) => (q.schedule ? c.scheduleId === q.schedule : true))
      .filter((c) => (q.blockedOnHuman === undefined ? true : (c.status === "awaiting-input") === q.blockedOnHuman))
      .filter((c) => !q.unmerged || chatPrStatuses(c.prs, (key) => prRecords.get(key)).some(isUnmerged))
      .filter((c) => {
        const at = activity(c);
        if (q.since !== undefined && at < q.since) return false;
        if (q.before !== undefined && at >= q.before) return false;
        return true;
      })
      .sort(newestFirst);
    // What this page may still cover: everything after the previous page's boundary.
    const remaining = cursor ? candidates.filter((c) => pastBoundary(c, cursor)) : candidates;
    const cursorAfter = (last: Chat, titlesDone: boolean): string =>
      encodeCursor({ v: 1, at: activity(last), id: last.id, f: fingerprint, t: titlesDone });

    if (!query) {
      const page = remaining.slice(0, limit);
      const more = remaining.length > page.length;
      return {
        chats: page.map((c) => summarize(c)),
        candidates: candidates.length,
        scanned: 0,
        bytesScanned: 0,
        truncated: more,
        unscanned: remaining.length - page.length,
        ...(more ? { nextCursor: cursorAfter(page[page.length - 1]!, false) } : {}),
      };
    }

    const lower = query.toLowerCase();
    const budget = q.scanBudgetBytes ?? DEFAULT_SCAN_BUDGET_BYTES;
    const matcher = q.match === "exact" ? null : compileQuery(query, { requireAll: true });
    const titleMatcher = q.match === "exact" ? null : compileQuery(query, { typos: true });
    const titleMin = q.minScore ?? TITLE_MIN_SCORE;
    const contentMin = q.minScore ?? CONTENT_MIN_SCORE;

    // PLAN the page before scanning it: the newest-first run of chats whose
    // transcripts fit the budget. Deciding it up front is what makes the stop
    // a clean boundary a cursor can name — when the budget was checked inside
    // the concurrent scan, which chats got skipped depended on which `stat`
    // came back first, so "where it stopped" was not a place.
    //
    // The first transcript is taken even when it alone exceeds the budget:
    // otherwise one oversized chat would be a page that covers nothing, and a
    // cursor that never moves.
    const window: { chat: Chat; size: number | null }[] = [];
    let planned = 0;
    let anyTranscript = false;
    plan: for (let i = 0; i < remaining.length; i += SCAN_CONCURRENCY) {
      const chunk = remaining.slice(i, i + SCAN_CONCURRENCY);
      const sizes = await Promise.all(
        chunk.map((c) =>
          stat(this.transcriptPath(store, c.id)).then(
            (st) => st.size,
            () => null, // no transcript yet — costs nothing, nothing to miss
          ),
        ),
      );
      for (let j = 0; j < chunk.length; j++) {
        const size = sizes[j]!;
        if (size !== null) {
          if (anyTranscript && planned + size > budget) break plan;
          anyTranscript = true;
          planned += size;
        }
        window.push({ chat: chunk[j]!, size });
      }
    }

    const results = await mapLimit(window, SCAN_CONCURRENCY, async ({ chat, size }) => {
      if (size === null) return null;
      const hits = await this.scanTranscript(
        this.transcriptPath(store, chat.id),
        query,
        kinds,
        hitsPerChat,
        matcher,
        contentMin,
      );
      return hits.length ? hits : null;
    });

    // Matches in page order — a content hit or a title hit, newest first. Past
    // `limit`, the page ENDS at the last chat listed rather than dropping the
    // rest: the cursor resumes right after it, so the next page lists them
    // instead of nobody ever seeing them. (Capping title matches separately
    // let one fall between "covered" and "listed" and vanish from every page.)
    //
    // A title match is free and is usually the strongest signal there is, so
    // page one may also list title matches from PAST its window — never
    // dependent on the budget reaching the chat. It does so only when every one
    // of them fits; the cursor's `t` then tells later pages that every titled
    // chat past the boundary is already listed, and they skip it even when its
    // transcript matches too. All or nothing, so each chat is listed once.
    //
    // Title scores are computed once per chat: `titled` is asked of the same
    // chat up to three times below, and with typo matching on it is the one
    // place in this method that does real work per candidate.
    const titleScores = new Map<string, number | null>();
    const titleScore = (c: Chat): number | null => {
      if (titleScores.has(c.id)) return titleScores.get(c.id)!;
      let s: number | null = null;
      if (c.title) {
        if (!titleMatcher) s = c.title.toLowerCase().includes(lower) ? 1 : null;
        else {
          const m = titleMatcher.score(c.title);
          s = m && m.score >= titleMin ? m.score : null;
        }
      }
      titleScores.set(c.id, s);
      return s;
    };
    const titled = (c: Chat): boolean => titleScore(c) !== null;
    const titleHit = (c: Chat): ChatHit[] => [
      { kind: "title", snippet: c.title, ...(matcher ? { score: titleScore(c)! } : {}) },
    ];
    const summary = (c: Chat, hits: ChatHit[]): ChatSummary => ({
      ...summarize(c),
      hits,
      ...(matcher ? { score: Math.max(titleScore(c) ?? 0, ...hits.map((h) => h.score ?? 0)) } : {}),
    });
    let covered = window.length;
    const listed: ChatSummary[] = [];
    for (let i = 0; i < window.length; i++) {
      const chat = window[i]!.chat;
      if (cursor?.t && titled(chat)) continue; // listed on page one
      const hits = results[i] ?? (titled(chat) ? titleHit(chat) : null);
      if (!hits) continue;
      if (listed.length === limit) {
        covered = i;
        break;
      }
      listed.push(summary(chat, hits));
    }
    const coveredChats = window.slice(0, covered).map((w) => w.chat);
    const scanned = window.filter((w) => w.size !== null);

    let titlesDone = cursor?.t ?? false;
    if (!cursor && covered === window.length) {
      const ahead = remaining.slice(window.length).filter(titled);
      if (listed.length + ahead.length <= limit) {
        for (const c of ahead) listed.push(summary(c, titleHit(c)));
        titlesDone = true;
      }
    }

    // Best match first WITHIN the page. The page boundary itself stays a
    // recency cut: the scan budget walks newest-first, so a global ranking
    // would mean reading every transcript before answering — the very cost
    // the budget exists to cap.
    //
    // Ties go to the TITLE: a chat that quotes another's title verbatim scores
    // the same 1.0 as the chat that bears it, and on the live store three such
    // quoters were all newer than the chat being searched for. A title is the
    // chat's own name for itself; a quote is a mention. `sort` is stable, so
    // what is still tied keeps its newest-first order.
    if (matcher) {
      const title = (s: ChatSummary): number => titleScores.get(s.id) ?? 0;
      listed.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || title(b) - title(a));
    }

    const unscanned = remaining.length - covered;
    const last = coveredChats[coveredChats.length - 1];
    return {
      chats: listed,
      candidates: candidates.length,
      scanned: scanned.length,
      bytesScanned: scanned.reduce((n, w) => n + (w.size ?? 0), 0),
      truncated: unscanned > 0,
      unscanned,
      ...(unscanned > 0 && last ? { nextCursor: cursorAfter(last, titlesDone) } : {}),
    };
  }

  /**
   * Stream one transcript, testing the RAW line before parsing. The raw test is a
   * superset of the real one (JSON escaping can hide a match, and a match can
   * land in a field the kind filter excludes), so every raw hit is re-checked
   * against the parsed row — cheap, because raw hits are rare.
   *
   * With a `matcher` the raw test is {@link TextMatcher.prefilter} — still one
   * `includes` per query word, so the scan stays linear in bytes — and the
   * re-check is a similarity score held to `minScore`. Typo matching is never
   * on here: an edit-distance pass over every word of an 800 MB store is the
   * pairwise cost this design exists to avoid.
   */
  private async scanTranscript(
    path: string,
    query: string,
    kinds: Set<string>,
    maxHits: number,
    matcher: TextMatcher | null,
    minScore: number,
  ): Promise<ChatHit[]> {
    const needle = query.toLowerCase();
    const hits: ChatHit[] = [];
    const stream = createReadStream(path, { encoding: "utf8" });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        if (hits.length >= maxHits) break;
        if (!line) continue;
        if (matcher ? !matcher.prefilter(line) : !line.toLowerCase().includes(needle)) continue;
        const row = parseRow(line);
        if (!row?.kind || !kinds.has(row.kind)) continue;
        const text = rowText(row);
        let score: number | undefined;
        if (matcher) {
          const m = matcher.score(text);
          if (!m || m.score < minScore) continue;
          score = m.score;
        } else if (!text.toLowerCase().includes(needle)) continue;
        hits.push({
          id: row.id,
          ts: row.ts,
          kind: row.kind,
          label: rowLabel(row),
          snippet: snippet(text, matcher?.focus ?? [query]),
          ...(score !== undefined ? { score } : {}),
        });
      }
    } finally {
      lines.close();
      stream.destroy();
    }
    return hits;
  }

  /* ---------------------------------------------------------- readChat */

  async readChat(q: ReadChatQuery): Promise<ReadChatResult> {
    const store = this.storeFor(q.instance);
    const chat = await store.getChat(q.chatId);
    if (!chat) throw new Error(`No chat with id "${q.chatId}".`);
    const project = await store.projectOrNull(chat.projectId);

    const view: ChatView = q.view ?? "digest";
    const limit = Math.max(1, q.limit ?? (view === "digest" ? 30 : 60));
    const path = this.transcriptPath(store, q.chatId);

    // One pass: histogram + image inventory + the rows this view wants. A second
    // pass to count kinds would double the I/O on an 18 MB transcript.
    const kindCounts: Record<string, number> = {};
    const images: ChatImage[] = [];
    const userMessages: RawRow[] = [];
    const problems: RawRow[] = [];
    const kept: RawRow[] = [];
    let totalRows = 0;
    let afterSeen = !q.afterId;
    let doneKeeping = false;

    const wanted = q.kinds?.length ? new Set(q.kinds) : null;
    const needle = q.query?.trim().toLowerCase();
    const assetsDir = store.chatAssetsDir(q.chatId);

    // A chat can legitimately have no transcript yet — created but never spoken
    // to, which is 22 of the ~280 chats in the live store. Streaming a file that
    // isn't there throws ENOENT and would fail the whole tool over a chat that
    // is simply empty, so report the empty transcript it actually is (what
    // Store.readMessages / lastActivityAt already do).
    const stream = existsSync(path) ? createReadStream(path, { encoding: "utf8" }) : null;
    const lines = stream ? createInterface({ input: stream, crlfDelay: Infinity }) : null;
    try {
      for await (const line of lines ?? []) {
        if (!line) continue;
        const row = parseRow(line);
        if (!row) continue;
        totalRows++;
        const kind = row.kind ?? "unknown";
        kindCounts[kind] = (kindCounts[kind] ?? 0) + 1;

        for (const img of row.images ?? []) {
          images.push({
            path: resolveImagePath(img.path, assetsDir),
            mimeType: img.mimeType,
            alt: img.alt,
            rowId: row.id,
            ts: row.ts,
          });
        }

        if (view === "digest") {
          if (kind === "user") userMessages.push(row);
          if (kind === "notice" || (kind === "tool_result" && row.isError) || (kind === "result" && row.isError)) {
            problems.push(row);
          }
        }

        // Cursor handling mirrors Store.readMessages: afterId is exclusive and
        // opens the window, beforeId is exclusive and closes it. `doneKeeping`
        // stops COLLECTING rows, never scanning — kindCounts and the image
        // inventory describe the whole transcript however small the window is.
        if (doneKeeping) continue;
        if (!afterSeen) {
          if (row.id === q.afterId) afterSeen = true;
          continue;
        }
        if (q.beforeId && row.id === q.beforeId) {
          doneKeeping = true;
          continue;
        }
        if (wanted && !wanted.has(kind)) continue;
        if (needle && !rowText(row).toLowerCase().includes(needle)) continue;
        if (view === "grep") {
          // Grep returns the FIRST `limit` matches, so the cap is checked BEFORE
          // pushing — testing it afterwards let the (limit+1)th match ride along.
          if (kept.length >= limit) {
            doneKeeping = true;
            continue;
          }
          kept.push(row);
        } else {
          kept.push(row);
          // Keep the NEWEST `limit`: drop from the front rather than growing a
          // whole 18 MB transcript in memory just to slice its tail.
          if (kept.length > limit) kept.shift();
        }
      }
    } finally {
      lines?.close();
      stream?.destroy();
    }

    let transcriptBytes: number | undefined;
    try {
      transcriptBytes = (await stat(path)).size;
    } catch {
      transcriptBytes = 0;
    }

    const prose = { keepProse: Boolean(q.fullText) };
    const rows = q.full ? kept : kept.map((r) => clipRow(r, prose));
    return {
      chat: { ...this.toSummary(chat, project?.name), transcriptBytes },
      view,
      kindCounts,
      totalRows,
      rows,
      images,
      userMessages: view === "digest" ? userMessages.map((r) => clipRow(r, prose)) : undefined,
      problems: view === "digest" ? problems.slice(-10).map((r) => clipRow(r)) : undefined,
      truncated: totalRows > rows.length,
    };
  }

  /* ------------------------------------------------------- projectInfo */

  /**
   * Every real project at a glance — the tier between the global chat's
   * always-on index (names and paths only) and `projectInfo` (one project in
   * full).
   *
   * It exists because the question a cross-project chat actually asks is
   * "which of these has the thing I'm after" — a Playwright MCP, a sub-app on
   * a port, a skill — and answering that by calling `projectInfo` once per
   * project costs a dozen round trips and most of a context window. One line
   * per project with the NAMES of what it has is enough to pick, and picking
   * is what the detailed call is for.
   *
   * The reserved pseudo-project is not listed: it is where the caller already
   * is, and it has no repo to describe.
   */
  async projectList(instance?: InspectInstance): Promise<ProjectListEntry[]> {
    const store = this.storeFor(instance);
    const projects = realProjects(await store.listProjects());
    // ONE listing for every project, not one per project. `listChats(id)`
    // reads the whole chats directory and filters afterwards, so the per-
    // project form makes this overview O(projects × chats) — and this is the
    // call a cross-project chat reaches for first, on a cold cache.
    const allChats = (await store.listChats().catch(readFault("chat list", {}, []))).filter((c) => !c.archived);
    const chatsByProject = new Map<string, number>();
    const lastActiveByProject = new Map<string, number>();
    for (const c of allChats) {
      chatsByProject.set(c.projectId, (chatsByProject.get(c.projectId) ?? 0) + 1);
      const at = c.updatedAt ?? c.createdAt;
      if (at > (lastActiveByProject.get(c.projectId) ?? 0)) {
        lastActiveByProject.set(c.projectId, at);
      }
    }
    return Promise.all(
      projects.map(async (project): Promise<ProjectListEntry> => {
        const cfg = instance === "stable" ? undefined : this.projectConfig?.get(project.id);
        const config = (cfg?.config ?? null) as {
          agents?: unknown[];
          modes?: unknown[];
          skills?: unknown[];
          mcpServers?: Record<string, unknown>;
        } | null;
        const lastActiveAt = lastActiveByProject.get(project.id) ?? 0;
        return {
          id: project.id,
          name: project.name,
          repoPath: project.repoPath,
          workflow: resolveWorkflow(project).profile,
          defaultBranch: project.defaultBranch ?? "main",
          subApps: (project.subApps ?? []).map((a) => a.name),
          mcpServers: Object.keys(config?.mcpServers ?? {}),
          agents: config?.agents?.length ?? 0,
          modes: config?.modes?.length ?? 0,
          skills: config?.skills?.length ?? 0,
          chats: chatsByProject.get(project.id) ?? 0,
          ...(lastActiveAt ? { lastActiveAt } : {}),
        };
      }),
    );
  }

  async projectInfo(q: ProjectInfoQuery, callerProjectId?: string): Promise<ProjectInfoResult> {
    const store = this.storeFor(q.instance);
    const match = await this.matchProject(store, q.project, callerProjectId);
    const project = match?.project;
    if (!project) {
      throw new Error(
        q.project
          ? `No project matching "${q.project}".`
          : "No project to describe — pass `project` with an id or name.",
      );
    }

    // `.dispatch/` config is only cached for the RUNNING instance's projects;
    // a foreign instance's config isn't loaded here (the repo on disk is the
    // same, but its watcher/cache belongs to that server).
    const cfg = q.instance === "stable" ? undefined : this.projectConfig?.get(project.id);
    const config = (cfg?.config ?? null) as {
      instructionsText?: string;
      agents?: { id?: string; name?: string }[];
      modes?: { id?: string; name?: string }[];
      skills?: { name?: string }[];
      // A RECORD keyed by server name (`z.record` in ProjectConfigSchema), not
      // a list like the others — `named()` on it threw `.map is not a function`
      // and took every project_info call down with it.
      mcpServers?: Record<string, unknown>;
    } | null;

    const named = (items: { id?: string; name?: string }[] | undefined): string[] =>
      (items ?? []).map((i) => i.name ?? i.id ?? "?").filter(Boolean);

    const recentCount = Math.max(0, q.chats ?? 5);
    let recentChats: ChatSummary[] = [];
    if (recentCount > 0) {
      const chats = await store.listChats(project.id);
      recentChats = chats
        .filter((c) => !c.archived)
        .sort((a, b) => (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt))
        .slice(0, recentCount)
        .map((c) => this.toSummary(c, project.name));
    }

    let memoryIndex: string | undefined;
    if (q.memory && this.memory && q.instance !== "stable") {
      memoryIndex = await this.memory.index(project.id).catch(() => undefined);
    }

    return {
      project,
      // The resolved profile NAME, as project_list reports it. `project.workflow`
      // is the whole config object, and rendering that printed
      // `workflow: [object Object]`.
      workflow: resolveWorkflow(project).profile,
      ...(match.fuzzy ? { fuzzyMatch: match.fuzzy } : {}),
      configSourceDir: cfg?.sourceDir ?? null,
      configErrors: cfg?.errors ?? [],
      instructions: config?.instructionsText ? clip(config.instructionsText, 4_000) : undefined,
      agents: named(config?.agents),
      modes: named(config?.modes),
      skills: named(config?.skills as { id?: string; name?: string }[] | undefined),
      subApps: (project.subApps ?? []).map((s) => ({
        id: s.id,
        name: s.name,
        ports: s.ports,
        url: s.url,
      })),
      mcpServers: Object.keys(config?.mcpServers ?? {}),
      memoryIndex,
      recentChats,
    };
  }
}

/** Clip the bulky payloads on a row so one result can't blow the token cap. */
function clipRow(row: RawRow, opts: { keepProse?: boolean } = {}): RawRow {
  const out: RawRow = { ...row };
  const prose = opts.keepProse && (out.kind === "user" || out.kind === "assistant");
  if (typeof out.text === "string" && !prose) out.text = clip(out.text, FIELD_CLIP);
  if (typeof out.thinking === "string") out.thinking = clip(out.thinking, FIELD_CLIP);
  if (typeof out.result === "string") out.result = clip(out.result, FIELD_CLIP);
  if (out.input !== undefined) out.input = clip(stringify(out.input), FIELD_CLIP);
  if (out.content !== undefined) out.content = clip(stringify(out.content), FIELD_CLIP);
  // An init row's sent context is the whole system prompt — the memory
  // catalogue, machine-wide instructions, every repo path. This clipped view is
  // what the integration API serves on `chats:read` alone, so it gets labels and
  // sizes; `full` (a local agent's own `chat_read`) still sees everything.
  if (out.kind === "system" && out.data !== undefined) out.data = withSentContextSummary(out.data, 0);
  return out;
}
