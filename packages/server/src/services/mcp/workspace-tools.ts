/**
 * The `dispatch-workspace` tools — named terminals, worktrees and the project's
 * sub-apps. The services behind them are terminal.ts, worktree.ts and runner.ts;
 * this is only the tool surface.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import { LOCAL_TERMINAL_BACKEND, terminalHostText, type RegistryScope, type TerminalInfo, type WorktreeInfo } from "@dispatch/shared";
import type { BackgroundEnd } from "../terminal.js";
import { textResult } from "./tool-result.js";
import { tool, extraSignal } from "./tool-kit.js";
import type { ManagerMcpContext } from "./manager-mcp.js";

/** A remote port a terminal backend made reachable on this machine. */
interface ForwardedPort {
  remotePort: number;
  url: string;
  /** The same listener as a browser on the backend's machine reaches it (E23). */
  remoteUrl?: string;
  label?: string;
  /**
   * The backend forwarding it. Named in the result because one chat can hold
   * shells on two backends now, each with its own :3000.
   */
  backend?: string;
}

/**
 * Tool-result lines for the chat's forwarded ports — empty when there are none,
 * which is always on an install with no terminal backend.
 */
function portsNote(ports: ForwardedPort[] | undefined): string {
  if (!ports?.length) return "";
  const rows = ports.map((p) => {
    const tags = [p.label, p.backend ? `on ${p.backend}` : undefined].filter(Boolean).join(", ");
    // BOTH URLs, labelled by where they work. Only the forward used to be
    // listed, with "open these" — right for Bash and a local browser, and
    // wrong for a browser MCP placed on the machine itself (E7), which would
    // dial a port on the Dispatch host that does not exist over there.
    const there = p.remoteUrl && p.remoteUrl !== p.url ? ` · there: ${p.remoteUrl}` : "";
    return `  :${p.remotePort}${tags ? ` (${tags})` : ""} → here: ${p.url}${there}`;
  });
  return (
    `\nForwarded ports. "here" is for the Dispatch host (Bash, curl, a browser running here); ` +
    `"there" is for a browser running on that machine. Never guess localhost:<port>:\n${rows.join("\n")}`
  );
}

/**
 * The narrow terminal surface the manager MCP needs — a single `run` that
 * executes a command in a named PERSISTENT shell (cwd/env survive across calls),
 * already bound to this session's chat + default cwd by the broker.
 */
export interface ManagerMcpTerminals {
  /**
   * The locations this session's agent may name per terminal, as CONFIGURED at
   * session start — up or not — and present only when that is two or more.
   * Decides whether the tool offers `location` at all, so a chat with no choice
   * sees the same tool it always did. Whether a location can take a shell is
   * `run`'s question, asked per call against the live registry.
   */
  locations?: { id: string; label: string; isDefault: boolean }[];
  run(args: {
    name: string;
    command: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    background?: boolean;
    /** For a background command: announce its end to this chat (default true). */
    notifyOnExit?: boolean;
    /** Where a NEW terminal runs (validated by the binding; refused there with the allowed list). */
    location?: string;
  }): Promise<{
    output: string;
    exitCode: number | null;
    cwd: string;
    error?: string;
    timedOut?: boolean;
    backgrounded?: boolean;
    /** Once per shell: where it runs, or why it fell back to local (see TerminalService). */
    notice?: string;
    /** Where this run happened. Absent on an install with no terminal backend in play. */
    ranOn?: { id: string; label: string; fallbackFrom?: string };
    /** The terminal backend refused to run it (its `beforeRun`); `error` says why. */
    refused?: boolean;
    /** What the terminal backend had to say before and after this command. */
    notices?: string[];
    /** Remote listeners a terminal backend forwards for this chat. Absent with no backend. */
    ports?: ForwardedPort[];
  }>;
  /** Recent output of a named shell — how a backgrounded command is read back. */
  tail(args: {
    name: string;
    lines?: number;
    /** Substring filter; a watcher's tail is mostly noise without one. */
    q?: string;
    /** Only lines at/after this epoch-ms — "what's new since I last looked". */
    since?: number;
    stream?: "stdout" | "stderr";
  }): Promise<{ output: string; found: boolean; ports?: ForwardedPort[] }>;
  /** The shell roster, filtered — how an agent finds a terminal it has lost. */
  list(args: { scope?: RegistryScope; q?: string }): TerminalInfo[];
  /**
   * Resolve when this chat's terminal `name`'s background command ends; `null`
   * at once when it holds none, or on abort. Backs `wait({ terminal })`.
   */
  waitForBackground?(name: string, signal?: AbortSignal): Promise<BackgroundEnd | null>;
  /** The background command this chat's terminal `name` holds right now, if any. */
  backgroundOf?(name: string): { command: string; since: number } | undefined;
}

/**
 * The narrow worktree surface, bound to this session's chat + project.
 *
 * This exists so an agent NEVER has to run `git worktree add` — which the shell
 * guard now refuses. Going through here is what puts a row in the catalog with
 * this chat's id on it at the moment of creation, instead of leaving the
 * detector to work out afterwards whose tree it was.
 */
export interface ManagerMcpWorktrees {
  create(args: { branch: string; base?: string; label?: string }): Promise<WorktreeInfo>;
  /** Defaults to this chat's worktrees; widen with `scope`. */
  list(args: { scope?: RegistryScope; q?: string }): Promise<WorktreeInfo[]>;
  remove(args: { path: string; force?: boolean }): Promise<void>;
  /**
   * The other machine this chat's new terminals start on, and the worktree they
   * start in there (`path` when that is this one). Undefined when they run here.
   */
  terminalsElsewhere?(path: string): Promise<{ label: string; startsIn?: string } | undefined>;
}

/**
 * How to run something in a worktree that was just cut. On another machine the
 * path is the Dispatch host's: `cd` to it failed there, and took every command
 * chained after it along.
 */
function howToRunIn(path: string, away: { label: string; startsIn?: string } | undefined, canPickLocal: boolean): string {
  // On its own, not `cd … && …`: Windows PowerShell 5.1 has no `&&` and runs none of such a line.
  const cdFirst = (more = ""): string =>
    `terminal({ name: "…", ${more}command: "cd '${path}'" }), then run the rest in that same terminal.`;
  if (!away) return `To run commands there, first ${cdFirst()}`;
  const lead = `This chat's terminals run on ${away.label}, which has its own copy of the files, so do not \`cd\` to that path in one. `;
  if (away.startsIn !== path) {
    return (
      lead +
      `A new terminal there starts in ${away.startsIn ? `the copy of ${away.startsIn}` : "the project's own checkout"}, NOT in this worktree` +
      (canPickLocal ? `. To run commands in this one, use a new terminal on this machine: first ${cdFirst(`location: "local", `)}` : ".")
    );
  }
  return (
    lead +
    `Use a terminal name you have not used yet: terminal({ name: "…", command: "…" }) starts in the copy of this worktree. ` +
    `One that is already open stays in the folder it is in. The result's \`cwd=\` says where it ran.`
  );
}

/** A launched subApp runner, as surfaced to the agent. */
export interface ManagerMcpRunnerState {
  subAppId: string;
  status: string;
  url?: string;
  branch?: string;
  port?: number;
}

/** SubApp launcher for this session's project (omitted → no `run_subapp` tool). */
export interface ManagerMcpRunner {
  /** SubApps, live runners, and branches for this session's project. */
  overview(chatId: string): Promise<{
    subApps: { id: string; name: string; ports?: number[] }[];
    running: ManagerMcpRunnerState[];
    branches: { name: string; current: boolean; hasWorktree: boolean }[];
  }>;
  /** Launch a subApp on a branch (default: the project's current branch). */
  launch(input: {
    chatId: string;
    subAppId: string;
    branch?: string;
  }): Promise<ManagerMcpRunnerState>;
  /** Stop a subApp's running instance (optionally scoped to a branch). */
  stop(input: { chatId: string; subAppId: string; branch?: string }): Promise<boolean>;
}

export function createWorkspaceTools(ctx: ManagerMcpContext) {
  // `location` is offered only when this session's config gives a choice — a
  // chat with one place to run sees the tool exactly as it always was. The list
  // is what may be NAMED, not what is up: availability is checked per call.
  const locationChoices = ctx.terminals?.locations && ctx.terminals.locations.length > 1
    ? ctx.terminals.locations
    : undefined;
  const locationParam: Record<string, z.ZodOptional<z.ZodString>> = locationChoices
    ? {
        location: z
          .string()
          .optional()
          .describe(
            "Where a NEW terminal runs, fixed for its life: " +
              locationChoices
                .map((o) => `\`${o.id}\` (${o.label}${o.isDefault ? ", the default" : ""})`)
                .join(", ") +
              ". Omit for the default. Availability is checked when you call: a location that is offline or " +
              "switched off right now is refused with the reason, and may be back later. " +
              "A different location for an existing terminal is refused — use a new name.",
          ),
      }
    : {};

  const terminal = tool(
    "terminal",
    "Run a shell command in a NAMED, PERSISTENT terminal whose working directory " +
      "and environment SURVIVE between calls (unlike Bash, which resets each time). " +
      "Reuse the same `name` to keep a cwd (e.g. `cd` once, then run builds from " +
      "there) or an env var across commands. Returns what the command printed (stdout and stderr together), its exit " +
      "code, and the terminal's current working directory. " +
      "Stdin is closed: a command that prompts reads EOF, so pass answers as flags or pipe them in. " +
      "For anything long-running pass `background: true` and give it its own `name`: " +
      "the call returns immediately, the process is tracked against this chat (visible " +
      "and killable in Ports & processes, reaped with the chat), and you read its output " +
      "with terminal_output. That covers a dev server or watcher that never exits AND a " +
      "long FINITE job (a build, a bake, a test grid): when a background command ends, " +
      "Dispatch sends you a message with its exit code and last lines. So start the job, " +
      "do other work or END YOUR TURN, and you will be woken. Do not poll it and do not " +
      "sleep on a guess of how long it takes; if the very next step needs the result, " +
      "`wait({ seconds, terminal })` returns the moment it ends. " +
      "This is the ONLY sanctioned way to start a long-running process: a " +
      "Bash/PowerShell `run_in_background` is invisible to Dispatch and orphans onto " +
      "its port when the session ends.",
    {
      name: z
        .string()
        .describe("Terminal name to run in (created on first use, e.g. 'build')."),
      command: z.string().describe("The shell command to execute."),
      timeoutMs: z
        .number()
        .optional()
        .describe("Give up waiting after this long (the command keeps running)."),
      background: z
        .boolean()
        .optional()
        .describe(
          "Start it and return immediately — for a server/watcher, or a long job you " +
            "will be told has ended. Use a dedicated terminal name; this one stays busy " +
            "until it stops.",
        ),
      notifyOnExit: z
        .boolean()
        .optional()
        .describe(
          "With `background`: message you when the command ends (default true). " +
            "Pass false only for something whose end you will never act on.",
        ),
      ...locationParam,
    },
    async (args, extra): Promise<CallToolResult> => {
      if (!ctx.terminals) {
        return textResult("The terminal tool is not available in this session.", true);
      }
      const name = typeof args.name === "string" ? args.name.trim() : "";
      const command = typeof args.command === "string" ? args.command : "";
      if (!name) return textResult("terminal requires a non-empty name.", true);
      if (!command.trim()) return textResult("terminal requires a command.", true);

      const rawLocation = (args as { location?: unknown }).location;
      const location =
        locationChoices && typeof rawLocation === "string" && rawLocation.trim() ? rawLocation.trim() : undefined;
      const res = await ctx.terminals.run({
        name,
        command,
        timeoutMs: typeof args.timeoutMs === "number" ? args.timeoutMs : undefined,
        signal: extraSignal(extra) ?? ctx.signal,
        background: args.background === true,
        ...(args.notifyOnExit === false ? { notifyOnExit: false } : {}),
        ...(location ? { location } : {}),
      });
      const where = res.ranOn ? terminalHostText(res.ranOn) : "";

      // Where the shell runs — or why it is not where the chat asked — leads
      // the result: it changes how everything after it should be read.
      const notice = res.notice ? `${res.notice}\n\n` : "";
      // The backend's own lines (a sync it did, changes it brought back) follow
      // the output they are about.
      const notes = res.notices?.length ? `\n${res.notices.join("\n")}` : "";
      if (res.backgrounded) {
        return textResult(
          `${notice}[${name}] started in the background${where} (cwd=${res.cwd}). ` +
            `Read its output with terminal_output({ name: "${name}" }). ` +
            `It is tracked against this chat and stops when the chat is torn down.` +
            (args.notifyOnExit === false
              ? ""
              : ` You will get a message when it ends — no need to poll or sleep on it.`) +
            notes +
            portsNote(res.ports),
        );
      }
      // Said as NOT RUN, not as `exit=n/a`: an agent reading a missing exit
      // code assumes the command may have done something.
      if (res.refused) {
        return textResult(
          `${notice}[${name}]${where} cwd=${res.cwd} NOT RUN: ${res.error ?? "refused by the terminal backend"}` +
            `${notes}${portsNote(res.ports)}`,
          true,
        );
      }

      const header = `[${name}]${where} cwd=${res.cwd} exit=${res.exitCode ?? "n/a"}`;
      const body = res.output ? `\n${res.output}` : "";
      const note = res.error ? `\n(${res.error})` : "";
      return textResult(
        `${notice}${header}${body}${note}${notes}${portsNote(res.ports)}`,
        !!res.error && !res.timedOut,
      );
    },
  );

  const terminalOutput = tool(
    "terminal_output",
    "Read the recent output of a named terminal — how you check on a command you " +
      "started with `terminal({ background: true })` (did the dev server come up? " +
      "what did the watcher print?). Returns the tail of that shell's output.\n" +
      "Narrow it rather than reading 50 lines and hoping: `grep` for a substring, " +
      "`since` for an epoch-ms watermark ('what's new since I last looked'), " +
      "`stream: \"stderr\"` for errors only. Omit `name` to list this chat's " +
      "terminals instead — including ones whose shell has exited, whose output is " +
      "still readable.",
    {
      name: z
        .string()
        .optional()
        .describe("The terminal name to read. Omit to list terminals instead."),
      lines: z
        .number()
        .optional()
        .describe("How many trailing lines to return (default 50)."),
      grep: z.string().optional().describe("Only lines containing this substring."),
      since: z
        .number()
        .optional()
        .describe("Only lines at or after this epoch-ms timestamp."),
      stream: z
        .enum(["stdout", "stderr"])
        .optional()
        .describe("Restrict to one stream — 'stderr' to see just the errors."),
      scope: z
        .enum(["chat", "project", "all"])
        .optional()
        .describe("When listing: how wide. Default 'chat'."),
    },
    async (args): Promise<CallToolResult> => {
      if (!ctx.terminals) {
        return textResult("The terminal tool is not available in this session.", true);
      }
      const name = typeof args.name === "string" ? args.name.trim() : "";
      if (!name) {
        const rows = ctx.terminals.list({ scope: args.scope, q: args.grep });
        if (rows.length === 0) {
          return textResult(`No terminals for scope '${args.scope ?? "chat"}'.`);
        }
        return textResult(
          `${rows.length} terminal(s):\n${JSON.stringify(
            rows.map((t) => ({
              name: t.name,
              chatId: t.chatId,
              cwd: t.cwd,
              status: t.status,
              archived: t.archived,
              busy: t.busy,
              background: t.background?.command,
              lastCommand: t.lastCommand,
              lastExitCode: t.lastExitCode,
              lines: t.lines,
            })),
            null,
            2,
          )}`,
        );
      }
      const res = await ctx.terminals.tail({
        name,
        lines: typeof args.lines === "number" ? args.lines : undefined,
        q: args.grep,
        since: typeof args.since === "number" ? args.since : undefined,
        stream: args.stream,
      });
      if (!res.found) {
        return textResult(`No terminal named '${name}' in this chat.`, true);
      }
      return textResult(
        (res.output ? `[${name}]\n${res.output}` : `[${name}] (no output matched)`) + portsNote(res.ports),
      );
    },
  );

  const worktree = tool(
    "worktree",
    "Create, list or remove a git worktree — the ONLY way to do so in Dispatch " +
      "(`git worktree add` in a shell is refused). A worktree created here is " +
      "recorded against THIS chat the moment it exists, so it shows up correlated " +
      "in the Workspace view instead of as somebody's anonymous directory.\n" +
      "  action='create' — cuts <branch> off the project's default base and " +
      "returns its path. Work there; it is not this session's cwd.\n" +
      "  action='list'   — this chat's worktrees by default; scope='project' or " +
      "'all' to see everyone's, with `q` as a substring filter over path/branch/label.\n" +
      "  action='remove' — removes the worktree at `path` (use force for a dirty tree).",
    {
      action: z
        .enum(["create", "list", "remove"])
        .describe("What to do. Defaults to 'list'.")
        .optional(),
      branch: z.string().optional().describe("Branch to cut (action='create')."),
      base: z
        .string()
        .optional()
        .describe("Base ref to branch from. Default: the project's default branch on origin."),
      label: z
        .string()
        .optional()
        .describe("Short human label for what this worktree is for."),
      path: z.string().optional().describe("Worktree path (action='remove')."),
      force: z
        .boolean()
        .optional()
        .describe("Remove even with uncommitted changes (action='remove')."),
      scope: z
        .enum(["chat", "project", "all"])
        .optional()
        .describe("How wide to list. Default 'chat'."),
      q: z.string().optional().describe("Substring filter over path, branch and label."),
    },
    async (args): Promise<CallToolResult> => {
      if (!ctx.worktrees) {
        return textResult("The worktree tool is not available in this session.", true);
      }
      const action = args.action ?? "list";
      try {
        if (action === "create") {
          const branch = typeof args.branch === "string" ? args.branch.trim() : "";
          if (!branch) return textResult("worktree create requires a branch.", true);
          const info = await ctx.worktrees.create({
            branch,
            base: args.base,
            label: args.label,
          });
          const away = await ctx.worktrees.terminalsElsewhere?.(info.path);
          return textResult(
            `Created worktree for ${info.branch} at ${info.path} (base ${info.base ?? "default"}). ` +
              `It is recorded against this chat. ` +
              howToRunIn(info.path, away, Boolean(locationChoices?.some((l) => l.id === LOCAL_TERMINAL_BACKEND))),
          );
        }
        if (action === "remove") {
          const path = typeof args.path === "string" ? args.path.trim() : "";
          if (!path) return textResult("worktree remove requires a path.", true);
          await ctx.worktrees.remove({ path, force: args.force === true });
          return textResult(`Removed worktree ${path}.`);
        }
        const list = await ctx.worktrees.list({ scope: args.scope, q: args.q });
        if (list.length === 0) {
          return textResult(
            `No worktrees for scope '${args.scope ?? "chat"}'${args.q ? ` matching '${args.q}'` : ""}.`,
          );
        }
        const rows = list.map((w) => ({
          path: w.path,
          branch: w.branch,
          chatId: w.chatId,
          origin: w.origin,
          label: w.label,
          mine: w.chatId === ctx.chatId || undefined,
          primary: w.isPrimary,
        }));
        return textResult(
          `${rows.length} worktree(s):\n${JSON.stringify(rows, null, 2)}`,
        );
      } catch (err) {
        return textResult(
          `worktree ${action} failed: ${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
    },
  );

  const runSubapp = tool(
    "run_subapp",
    "Launch one of THIS project's apps and get back a live localhost URL so you can " +
      "actually SEE your change running — preview a UI tweak, verify a fix end-to-end, " +
      "or hand the user a working link. STRONGLY prefer this over telling the user to " +
      "start the app themselves; running the real thing is the fastest way to confirm " +
      "your work. Call with NO args to list the apps, their run state, and the branches " +
      "available. Pass `subApp` (and optionally `branch`) to start it — each branch runs " +
      "isolated in its own worktree, created automatically if needed. Pass `stop: true` " +
      "to stop it.",
    {
      subApp: z
        .string()
        .optional()
        .describe("SubApp id to start/stop (e.g. 'game'). Omit to just list."),
      branch: z
        .string()
        .optional()
        .describe("Branch to run on. Defaults to the project's current branch."),
      stop: z.boolean().optional().describe("Stop the running instance instead of starting."),
    },
    async (args): Promise<CallToolResult> => {
      if (!ctx.runner) {
        return textResult("The run_subapp tool is not available in this session.", true);
      }
      const subApp = typeof args.subApp === "string" ? args.subApp.trim() : "";
      const branch = typeof args.branch === "string" ? args.branch.trim() : undefined;

      // No subApp → list what's available + what's running.
      if (!subApp) {
        try {
          const ov = await ctx.runner.overview(ctx.chatId);
          const apps = ov.subApps.length
            ? ov.subApps.map((a) => `  • ${a.id} (${a.name})`).join("\n")
            : "  (none configured)";
          const running = ov.running.length
            ? ov.running
                .map(
                  (r) =>
                    `  • ${r.subAppId} — ${r.status}${r.branch ? ` on ${r.branch}` : ""}${
                      r.url ? ` → ${r.url}` : ""
                    }`,
                )
                .join("\n")
            : "  (nothing running)";
          const branches = ov.branches
            .slice(0, 12)
            .map(
              (b) =>
                `  • ${b.name}${b.current ? " (current)" : ""}${b.hasWorktree ? " [worktree]" : ""}`,
            )
            .join("\n");
          return textResult(
            `Apps:\n${apps}\n\nRunning:\n${running}\n\nBranches:\n${branches}\n\n` +
              `Start one with run_subapp({ subApp: "<id>", branch?: "<branch>" }).`,
          );
        } catch (err) {
          return textResult(
            `Could not read subApps: ${err instanceof Error ? err.message : String(err)}`,
            true,
          );
        }
      }

      try {
        if (args.stop) {
          const stopped = await ctx.runner.stop({ chatId: ctx.chatId, subAppId: subApp, branch });
          return stopped
            ? textResult(`Stopped ${subApp}${branch ? ` on ${branch}` : ""}.`)
            : textResult(`No running ${subApp}${branch ? ` on ${branch}` : ""} to stop.`, true);
        }
        const r = await ctx.runner.launch({ chatId: ctx.chatId, subAppId: subApp, branch });
        const where = r.branch ? ` on ${r.branch}` : "";
        // Point at the eyes, not just the address. See `browserServers`.
        const look = r.url && ctx.browserServers?.length
          ? ctx.browserServers.includes("playwright")
            ? `Look at it before calling this done: mcp__playwright__browser_navigate to that URL, ` +
              `then mcp__playwright__browser_snapshot (cheap, tells you what is on the page) or ` +
              `mcp__playwright__browser_take_screenshot (when the question is visual).`
            : `Look at it before calling this done: mcp__chrome-devtools__navigate_page to that URL, ` +
              `then mcp__chrome-devtools__take_screenshot.`
          : "";
        // The URL ends its line with NO trailing punctuation: a period directly
        // after it gets swallowed into the link by most auto-linkers, so the
        // thing the agent is being told to open is the thing it can copy.
        return textResult(
          r.url
            ? `Started ${r.subAppId}${where} — ${r.status}. Open it at ${r.url}` +
              (look ? `

${look}` : "")
            : `Started ${r.subAppId}${where} — ${r.status} (no URL yet; give it a moment and list again).`,
        );
      } catch (err) {
        return textResult(
          `Could not launch ${subApp}: ${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
    },
  );

  return { terminal, terminalOutput, worktree, runSubapp };
}
