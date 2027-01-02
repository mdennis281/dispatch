import {
  fileToolAction,
  isManagerServer,
  isManagerServerOrLegacy,
  parseArtifactRef,
  parseMcpToolName,
  type ArtifactRef,
  type AssistantMessageRow,
  type ChatMessage,
  type FileToolAction,
  type ToolResultRow,
  type ToolUseRow,
} from "@dispatch/shared";
import { parseMcpName, safeJson } from "./format.js";

export type ShellLanguage = "bash" | "powershell";

export interface ShellToolPresentation {
  kind: "shell";
  command: string;
  language: ShellLanguage;
  terminal?: string;
}

export type DispatchToolCategory =
  | "wait"
  | "pr"
  // Its own category, not `pr`: a `pr` call is filed INSIDE a pull-request card,
  // and an issue read under a "Pull request" header names the wrong thing.
  | "issue"
  | "terminal"
  | "preview"
  | "memory"
  | "config"
  | "chat"
  // Talking TO or ABOUT another chat (spawn, message, ask, wait on, inspect).
  // Split from `chat`, which is a session's own context and posture: the
  // reader's question on a peer call is "which chat?", and every one of these
  // carries an id the card can resolve to a title and a link.
  | "peer"
  | "general";

export interface DispatchToolPresentation {
  kind: "dispatch";
  tool: string;
  title: string;
  activity: string;
  subject?: string;
  category: DispatchToolCategory;
  countdownSeconds?: number;
  /**
   * The OTHER chat this call names in its arguments. Kept apart from `subject`
   * so the card can render it as a chat — title, status, a way to open it —
   * instead of the opaque id the model was working with.
   */
  peerChatId?: string;
  /**
   * `wait({ terminal })`: the background command whose end cuts the wait
   * short. The sleep row names it, so "sleeping 14 min" reads as "until the
   * bake finishes, at the latest 14 min" rather than a blind timer.
   */
  untilTerminal?: string;
}

/**
 * A call that touched the filesystem, reduced to what its one-line row shows:
 * which file (or which pattern), and what it did to it. The counts are NOT here
 * — they come off the row's `fileStat` because they depend on the result too.
 */
export interface FileToolPresentation {
  kind: "file";
  tool: string;
  action: FileToolAction;
  /** The path the tool named, verbatim (absent for a search). */
  path?: string;
  /** What a search looked for. */
  pattern?: string;
  /** The directory a search was narrowed to. */
  scope?: string;
  /** The glob/type a search was further filtered by (Grep only). */
  filter?: string;
}

export type ToolPresentation = ShellToolPresentation | DispatchToolPresentation | FileToolPresentation;

/** The presentations that belong in a terminal frame — everything but files. */
export type ShellGroupPresentation = ShellToolPresentation | DispatchToolPresentation;

/**
 * A presentation handler translates one provider's tool shape into a UI concept.
 * Returning null is deliberate: unknown tools keep using ToolCallCard, which is
 * the compatibility surface for new providers and tools we have not styled yet.
 */
export interface ToolPresentationHandler {
  match(use: ToolUseRow): boolean;
  present(use: ToolUseRow): ToolPresentation | null;
}

/** A text argument of a call, or undefined when it is missing, blank or something else. */
export function stringArg(use: ToolUseRow, key: string): string | undefined {
  const value = use.input[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function inferredLanguage(use: ToolUseRow, fallback: ShellLanguage): ShellLanguage {
  const declared = (stringArg(use, "shell") ?? stringArg(use, "language"))?.toLowerCase();
  if (declared?.includes("powershell") || declared === "pwsh") return "powershell";
  if (declared?.includes("bash") || declared === "sh" || declared === "zsh") return "bash";

  const command = stringArg(use, "command") ?? stringArg(use, "cmd") ?? "";
  // Manager terminals use the host shell. These tokens are strong enough that
  // colouring them as PowerShell is more useful than trusting a generic name.
  if (/\$[A-Za-z_]\w*\s*=|\b(?:Get|Set|New|Remove|Invoke|Select|Where)-[A-Za-z]+\b|\|\s*ForEach-Object\b/.test(command)) {
    return "powershell";
  }
  return fallback;
}

const handlers: readonly ToolPresentationHandler[] = [
  {
    // Claude calls this Bash; Codex commandExecution is normalized to the same
    // provider-neutral shape by the server harness.
    match: (use) => use.name === "Bash",
    present: (use) => {
      const command = stringArg(use, "command");
      return command ? { kind: "shell", command, language: inferredLanguage(use, "bash") } : null;
    },
  },
  {
    // Direct tool APIs use several names, but share the command/cmd contract.
    match: (use) => /^(?:shell_command|exec_command|functions\.(?:shell_command|exec_command))$/.test(use.name),
    present: (use) => {
      const command = stringArg(use, "command") ?? stringArg(use, "cmd");
      return command ? { kind: "shell", command, language: inferredLanguage(use, "powershell") } : null;
    },
  },
  {
    // Dispatch's managed terminal is MCP-backed, so this adapter is intentionally
    // keyed through the parsed MCP identity instead of its rendered label.
    match: (use) => {
      const mcp = parseMcpName(use.name);
      return isManagerServerOrLegacy(mcp?.server) && mcp?.tool === "terminal";
    },
    present: (use) => {
      const command = stringArg(use, "command");
      if (!command) return null;
      return {
        kind: "shell",
        command,
        language: inferredLanguage(use, "powershell"),
        terminal: stringArg(use, "name"),
      };
    },
  },
  {
    // Read/Write/Edit/Grep/Glob and friends. A row that names no file (and no
    // pattern) has nothing to show, so it falls through to ToolCallCard rather
    // than rendering an empty path.
    match: (use) => fileToolAction(use.name) !== null,
    present: (use) => {
      const action = fileToolAction(use.name);
      if (!action) return null;
      if (action === "search") {
        const pattern = stringArg(use, "pattern") ?? stringArg(use, "query") ?? stringArg(use, "glob");
        if (!pattern) return null;
        const scope = stringArg(use, "path");
        // A Grep's glob/type narrows the regex it already ran; that is a filter
        // ON the search, not the place it ran, so it gets its own slot instead
        // of impersonating the directory (and shadowing it when both are set).
        const filter = use.name === "Grep" ? (stringArg(use, "glob") ?? stringArg(use, "type")) : undefined;
        return {
          kind: "file",
          tool: use.name,
          action,
          pattern,
          scope: scope === pattern ? undefined : scope,
          filter: filter === pattern ? undefined : filter,
        };
      }
      const path =
        stringArg(use, "file_path") ??
        stringArg(use, "filePath") ??
        stringArg(use, "notebook_path") ??
        stringArg(use, "path");
      return path ? { kind: "file", tool: use.name, action, path } : null;
    },
  },
  {
    // Every first-party manager tool gets a Dispatch-native presentation. The
    // handful with richer semantics map explicitly; newly added tools still get
    // a useful generic card instead of silently dropping to MCP wire formatting.
    match: (use) => isManagerServerOrLegacy(parseMcpName(use.name)?.server),
    present: (use) => dispatchPresentation(use),
  },
];

/** A numeric argument of a call, or undefined when it is missing or not a finite number. */
export function numberArg(use: ToolUseRow, key: string): number | undefined {
  const value = use.input[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function subjectFor(use: ToolUseRow, tool: string): string | undefined {
  const pr = numberArg(use, "number");
  // Issue tools take the same `number` argument; labelling one "PR #12" names
  // the wrong kind of thing on the one line the reader actually looks at.
  if (pr !== undefined) return tool.startsWith("issue_") ? `issue #${pr}` : `PR #${pr}`;
  const subApp = stringArg(use, "subApp");
  const branch = stringArg(use, "branch");
  if (subApp) return branch ? `${subApp} · ${branch}` : subApp;
  const name = stringArg(use, "name");
  if (name) return name;
  const query = stringArg(use, "query");
  if (query) return query;
  // A chatId is deliberately NOT a subject: it travels as `peerChatId` so the
  // card can show the chat's title rather than a 20-character id nobody reads.
  const threadId = stringArg(use, "threadId");
  if (threadId) return threadId;
  return undefined;
}

const DISPATCH_COPY: Record<string, { title: string; activity: string; category: DispatchToolCategory }> = {
  ask_user: { title: "Ask user", activity: "Waiting for an answer", category: "chat" },
  request_human_review: { title: "Human review", activity: "Waiting for your review", category: "chat" },
  request_browser_takeover: { title: "Browser takeover", activity: "Waiting for you in the browser", category: "chat" },
  secret_request: { title: "Request secret", activity: "Waiting for a secret", category: "config" },
  secret_list: { title: "List secrets", activity: "Listing secrets", category: "config" },
  secret_delete: { title: "Delete secret", activity: "Deleting secret", category: "config" },
  ssh_key_list: { title: "List SSH keys", activity: "Listing SSH keys", category: "config" },
  ssh_key_request: { title: "Request SSH key", activity: "Waiting for SSH key access", category: "config" },
  ssh_key_create: { title: "Create SSH key", activity: "Waiting for approval of a new SSH key", category: "config" },
  issue_list: { title: "List issues", activity: "Listing issues", category: "issue" },
  issue_read: { title: "Read issue", activity: "Reading issue", category: "issue" },
  issue_create: { title: "Open issue", activity: "Opening issue", category: "issue" },
  issue_comment: { title: "Comment on issue", activity: "Commenting", category: "issue" },
  issue_update: { title: "Update issue", activity: "Updating issue", category: "issue" },
  artifact_create: { title: "Publish artifact", activity: "Publishing artifact", category: "preview" },
  artifact_update: { title: "Update artifact", activity: "Updating artifact", category: "preview" },
  artifact_read: { title: "Read artifact", activity: "Reading artifact", category: "preview" },
  artifact_list: { title: "List artifacts", activity: "Listing artifacts", category: "preview" },
  wait: { title: "Wait", activity: "Waiting", category: "wait" },
  wait_for_chat: { title: "Wait for chat", activity: "Waiting for chat", category: "peer" },
  spawn_chat: { title: "Spawn chat", activity: "Starting a chat", category: "peer" },
  chat_find: { title: "Find chats", activity: "Searching chats", category: "peer" },
  chat_read: { title: "Read chat", activity: "Reading chat", category: "peer" },
  chat_send: { title: "Message chat", activity: "Sending message", category: "peer" },
  chat_ask: { title: "Ask chat", activity: "Waiting for an answer", category: "peer" },
  chat_reply: { title: "Reply to chat", activity: "Replying", category: "peer" },
  chat_state: { title: "Chat state", activity: "Checking chat", category: "peer" },
  chat_wake: { title: "Queue a wake", activity: "Queueing a message", category: "peer" },
  chat_wake_list: { title: "Queued wakes", activity: "Reading queued wakes", category: "peer" },
  chat_wake_cancel: { title: "Cancel a wake", activity: "Cancelling a queued wake", category: "peer" },
  chat_summarize: { title: "Summarize chat", activity: "Summarizing chat", category: "peer" },
  chat_stop: { title: "Stop chat", activity: "Stopping chat", category: "peer" },
  persona_list: { title: "List personas", activity: "Listing personas", category: "peer" },
  events_poll: { title: "Poll events", activity: "Polling events", category: "peer" },
  chat_tree: { title: "Chat tree", activity: "Reading chat tree", category: "peer" },
  chat_archive: { title: "Archive chat", activity: "Archiving chat", category: "peer" },
  attention_list: { title: "Attention queue", activity: "Reading attention queue", category: "peer" },
  attention_dismiss: { title: "Dismiss attention", activity: "Dismissing attention", category: "peer" },
  attention_answer: { title: "Answer question", activity: "Answering question", category: "peer" },
  resource_usage: { title: "Resource usage", activity: "Measuring CPU and memory", category: "terminal" },
  stop_processes: { title: "Stop processes", activity: "Stopping processes", category: "terminal" },
  terminal_output: { title: "Terminal output", activity: "Reading terminal", category: "terminal" },
  create_pr: { title: "Open pull request", activity: "Opening pull request", category: "pr" },
  watch_pr: { title: "Watch pull request", activity: "Watching pull request", category: "pr" },
  approve_pr: { title: "Approve and merge", activity: "Merging pull request", category: "pr" },
  resolve_thread: { title: "Resolve review thread", activity: "Resolving review thread", category: "pr" },
  request_review: { title: "Request review", activity: "Requesting review", category: "pr" },
  post_review: { title: "Post review", activity: "Reviewing pull request", category: "pr" },
  run_subapp: { title: "App preview", activity: "Starting app preview", category: "preview" },
  context_usage: { title: "Context usage", activity: "Measuring context", category: "chat" },
  compact_context: { title: "Compact context", activity: "Compacting context", category: "chat" },
  remember: { title: "Remember", activity: "Saving project memory", category: "memory" },
  recall: { title: "Recall", activity: "Searching project memory", category: "memory" },
  forget: { title: "Forget", activity: "Removing project memory", category: "memory" },
  memory_list: { title: "Memory index", activity: "Reading project memory", category: "memory" },
  memory_search: { title: "Memory search", activity: "Searching project memory", category: "memory" },
  config_list: { title: "Config index", activity: "Reading instructions, skills and personas", category: "config" },
  config_read: { title: "Config read", activity: "Reading authored config", category: "config" },
  config_write: { title: "Config write", activity: "Authoring config", category: "config" },
  config_delete: { title: "Config delete", activity: "Removing authored config", category: "config" },
  schedule_list: { title: "Scheduled chats", activity: "Reading schedules", category: "config" },
  schedule_write: { title: "Schedule a chat", activity: "Saving a schedule", category: "config" },
  schedule_delete: { title: "Delete schedule", activity: "Deleting a schedule", category: "config" },
  mode_list: { title: "Mode index", activity: "Reading modes", category: "config" },
  mode_read: { title: "Mode read", activity: "Reading a mode", category: "config" },
  mode_write: { title: "Mode write", activity: "Authoring a mode", category: "config" },
  mode_delete: { title: "Mode delete", activity: "Removing a mode", category: "config" },
  chat_set_mode: { title: "Set chat mode", activity: "Switching mode", category: "chat" },
  chat_set_persona: { title: "Set chat persona", activity: "Switching persona", category: "chat" },
  chat_set_terminal_location: { title: "Set terminal location", activity: "Moving terminals", category: "chat" },
  create_worktree: { title: "Create worktree", activity: "Creating worktree", category: "general" },
};

function titleCaseTool(tool: string): string {
  return tool.replace(/_/g, " ").replace(/\b\w/g, (char) => char.toUpperCase());
}

function dispatchPresentation(use: ToolUseRow): DispatchToolPresentation | null {
  const mcp = parseMcpName(use.name);
  if (!mcp || !isManagerServerOrLegacy(mcp.server)) return null;
  const copy = DISPATCH_COPY[mcp.tool] ?? {
    title: titleCaseTool(mcp.tool),
    activity: `${titleCaseTool(mcp.tool)} in progress`,
    category: "general" as const,
  };
  const seconds = mcp.tool === "wait" ? numberArg(use, "seconds") : undefined;
  return {
    kind: "dispatch",
    tool: mcp.tool,
    title: copy.title,
    activity: copy.activity,
    subject: subjectFor(use, mcp.tool),
    category: copy.category,
    countdownSeconds: seconds,
    peerChatId: stringArg(use, "chatId"),
    ...(mcp.tool === "wait" && stringArg(use, "terminal") ? { untilTerminal: stringArg(use, "terminal") } : {}),
  };
}

/** How a `wait({ terminal })` ended, read off its result's JSON trailer. */
export interface TerminalWaitOutcome {
  /** The command ended (rather than the time running out). */
  ended: boolean;
  /** Nothing was running when the wait was asked for — it never parked. */
  notRunning?: boolean;
  exitCode?: number | null;
  waitedSeconds?: number;
}

export function terminalWaitOutcome(content: unknown): TerminalWaitOutcome | null {
  const t = jsonTrailer(resultText(content));
  if (!t || typeof t.terminal !== "string") return null;
  if (t.running === false) return { ended: false, notRunning: true };
  return {
    ended: t.ended === true,
    exitCode: typeof t.exitCode === "number" ? t.exitCode : null,
    waitedSeconds: typeof t.waitedSeconds === "number" ? t.waitedSeconds : undefined,
  };
}

/**
 * The chat a peer tool's RESULT names, when the arguments did not — `spawn_chat`
 * only knows the new chat's id once it exists, and `chat_reply` is addressed by
 * askId and learns the asker's id from the courier. Both end their prose with
 * one machine-readable JSON line carrying `chatId`, which is what this reads.
 */
export function peerChatIdFromResult(content: unknown): string | undefined {
  const trailer = jsonTrailer(resultText(content));
  const chatId = trailer?.chatId;
  return typeof chatId === "string" && chatId.trim() ? chatId : undefined;
}

/**
 * A peer/session tool result with its trailing JSON line removed.
 *
 * Every manager tool answers "prose for the model, then one JSON line for the
 * machine". The line is for `peerChatIdFromResult` and the PR card, not for a
 * human — rendered, it is the exact wire noise the Dispatch-native card exists
 * to hide. Only a FINAL line that parses as an object is dropped, so a result
 * that is genuinely JSON-shaped prose is left alone.
 */
export function peerResultProse(content: unknown): string {
  const text = displayResultText(content);
  const lines = text.split(/\r?\n/);
  if (lines.length > 1 && jsonTrailer(text)) lines.pop();
  return lines.join("\n").trim();
}

function jsonTrailer(text: string): Record<string, unknown> | null {
  const last = text.trimEnd().split(/\r?\n/).pop()?.trim();
  if (!last || !last.startsWith("{") || !last.endsWith("}")) return null;
  try {
    const parsed: unknown = JSON.parse(last);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function toolPresentation(use: ToolUseRow): ToolPresentation | null {
  for (const handler of handlers) {
    if (!handler.match(use)) continue;
    try {
      return handler.present(use);
    } catch {
      return null;
    }
  }
  return null;
}

/** The presentation for a row inside a terminal frame (never a file or PR row). */
export function shellGroupPresentation(use: ToolUseRow): ShellGroupPresentation | null {
  const presentation = toolPresentation(use);
  if (!presentation || presentation.kind === "file") return null;
  return presentation.kind === "dispatch" && (presentation.category === "pr" || presentation.category === "issue")
    ? null
    : presentation;
}

/** True for a call that belongs in a PR card rather than the terminal frame. */
export function isPrPresentation(presentation: ToolPresentation | null): boolean {
  return presentation?.kind === "dispatch" && presentation.category === "pr";
}

/** True for a call that belongs in an issue card rather than the terminal frame. */
export function isIssuePresentation(presentation: ToolPresentation | null): boolean {
  return presentation?.kind === "dispatch" && presentation.category === "issue";
}

export interface TranscriptRowItem {
  kind: "row";
  row: ChatMessage;
}

export interface TranscriptShellItem {
  kind: "shell";
  rows: ToolUseRow[];
}

export interface TranscriptFilesItem {
  kind: "files";
  rows: ToolUseRow[];
}

/**
 * Adjacent pull-request calls, as their own run.
 *
 * They used to sit inside the terminal frame with a `pr >` prompt, which said
 * the wrong thing about them: nothing here is a command, the useful content is
 * the PR's state rather than an output stream, and the terminal's two-line
 * receipt had nowhere to put a title, a diff size or a list of jobs.
 */
export interface TranscriptPrItem {
  kind: "pr";
  rows: ToolUseRow[];
}

/**
 * Adjacent issue calls, as their own run — the same treatment as a PR, for
 * the same reason. An `issue_read` is a document, not a command, and its
 * receipt used to be two lines of fenced provenance text, which is written for
 * the model and says nothing to a person about the issue itself.
 */
export interface TranscriptIssueItem {
  kind: "issue";
  rows: ToolUseRow[];
}

/**
 * Adjacent reasoning, as one stack.
 *
 * The SDK finalizes one assistant message per API turn, and a turn that thinks
 * and then calls a tool yields a row that is NOTHING but thinking. A long
 * stretch of tool work is therefore dozens of such rows, and rendering each as
 * a full "Claude · model · time" message made the transcript read as if the
 * agent had said something twenty times when it had said nothing at all.
 *
 * A row that thinks AND speaks is split: its thinking joins this stack and its
 * text stays a `row` item, so the final thought before an answer stacks with
 * the thoughts that led to it.
 */
export interface TranscriptThinkingItem {
  kind: "thinking";
  rows: AssistantMessageRow[];
}

export type TranscriptItem =
  | TranscriptRowItem
  | TranscriptShellItem
  | TranscriptFilesItem
  | TranscriptPrItem
  | TranscriptIssueItem
  | TranscriptThinkingItem;

/**
 * Group adjacent terminal-style calls and adjacent file calls into their own
 * runs, leaving every unhandled row untouched.
 *
 * The kinds do NOT merge: a shell run is a terminal session, a file run is a
 * changelog, and a PR run is a pull request's story. Interleaving them would
 * make all three unreadable. A file call between two commands therefore closes
 * the terminal frame, which is honest — that is what happened.
 */
export function groupTranscriptRows(rows: ChatMessage[]): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  let run:
    | { kind: "shell" | "files" | "pr" | "issue"; rows: ToolUseRow[] }
    | { kind: "thinking"; rows: AssistantMessageRow[] }
    | null = null;
  const resultsByUse = new Map(
    rows
      .filter((row) => row.kind === "tool_result")
      .map((row) => [row.toolUseId, row] as const),
  );
  const seenRowIds = new Set<string>();
  const seenToolUseIds = new Set<string>();

  const flush = () => {
    if (run?.rows.length) items.push(run as TranscriptItem);
    run = null;
  };

  for (const row of rows) {
    // A Codex root accidentally subscribed to itself in older transcripts,
    // producing a second copy of each event. Assistant copies retain their id;
    // tool copies retain their correlation id even though persistence gives the
    // duplicate row a fresh id. First wins because the real root event arrives
    // before the self-decoded copy.
    if (seenRowIds.has(row.id)) continue;
    seenRowIds.add(row.id);
    if (row.kind === "tool_use") {
      if (seenToolUseIds.has(row.toolUseId)) continue;
      seenToolUseIds.add(row.toolUseId);
      if (isEmptyTaskOutput(row, resultsByUse.get(row.toolUseId))) continue;
    }
    // Results and task statuses are folded into their owning command. They do
    // not interrupt a run of commands, just as they did not create visible rows.
    if (row.kind === "tool_result" || row.kind === "task_status") continue;
    if (row.kind === "assistant" && row.thinking) {
      if (run?.kind === "thinking") run.rows.push(row);
      else {
        flush();
        run = { kind: "thinking", rows: [row] };
      }
      // Thinking-only: the whole row is in the stack. Otherwise the text is its
      // own item, and it closes the stack because the agent has now spoken.
      if (!row.text.trim()) continue;
      flush();
      items.push({ kind: "row", row });
      continue;
    }
    // A published artifact is a card of its own, never a line in a terminal
    // frame: the frame would bury the one row whose whole point is "click to
    // look at this". Still running, or failed, it groups like any other call.
    if (row.kind === "tool_use" && artifactRefOf(row, resultsByUse.get(row.toolUseId))) {
      flush();
      items.push({ kind: "row", row });
      continue;
    }
    if (row.kind === "tool_use") {
      const presentation = toolPresentation(row);
      if (presentation) {
        const kind = isPrPresentation(presentation)
          ? "pr"
          : isIssuePresentation(presentation)
            ? "issue"
            : presentation.kind === "file"
              ? "files"
              : "shell";
        if (!run || run.kind !== kind) {
          flush();
          run = { kind, rows: [row] };
        } else {
          run.rows.push(row);
        }
        continue;
      }
    }
    flush();
    items.push({ kind: "row", row });
  }
  flush();
  return items;
}

/** Flatten the text blocks used by MCP results without leaking their wire JSON into the UI. */
export function resultText(content: unknown): string {
  if (content === undefined || content === null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const blocks = content
      .map((block) => {
        if (typeof block === "string") return block;
        if (block && typeof block === "object" && "text" in block && typeof block.text === "string") {
          return block.text;
        }
        return "";
      })
      .filter(Boolean);
    if (blocks.length) return blocks.join("\n");
    return "";
  }
  if (typeof content === "object") {
    const value = content as Record<string, unknown>;
    if (typeof value.output === "string") return value.output;
    if (Array.isArray(value.content)) return resultText(value.content);
  }
  return safeJson(content);
}

/** Result text with manager transport metadata removed for transcript display. */
const ARTIFACT_PUBLISHING_TOOLS = new Set(["artifact_create", "artifact_update"]);

/**
 * The artifact a SUCCESSFUL `artifact_create`/`artifact_update` produced, read
 * from the ref line its result ends with — or null for anything else, including
 * the same call while it is still running or after it failed.
 */
export function artifactRefOf(use: ToolUseRow, result: ToolResultRow | undefined): ArtifactRef | null {
  if (!result || result.isError) return null;
  const parsed = parseMcpToolName(use.name);
  if (!parsed || !isManagerServer(parsed.server) || !ARTIFACT_PUBLISHING_TOOLS.has(parsed.tool)) return null;
  return parseArtifactRef(resultText(result.content));
}

export function displayResultText(content: unknown): string {
  const lines = resultText(content).split(/\r?\n/);
  if (lines.length > 1 && /^\[[^\]]+\]\s+cwd=.*\sexit=\d+$/.test(lines[0]!.trim())) {
    lines.shift();
  }
  return lines.join("\n").trim();
}

/**
 * A legacy Codex collaboration wait that contains no information.
 *
 * Current server builds discard these scheduler heartbeats before persistence,
 * but stored chats remain renderable forever. Only the exact empty shape is
 * hidden: Claude/background-task `TaskOutput` calls that name a task or return
 * actual output keep their normal card.
 */
export function isEmptyTaskOutput(
  use: ToolUseRow,
  result?: { content?: unknown; ok?: boolean; isError?: boolean },
): boolean {
  if (use.name !== "TaskOutput" || Object.keys(use.input).length !== 0) return false;
  if (result?.ok === false || result?.isError) return false;
  return !result || resultText(result.content).trim().length === 0;
}
