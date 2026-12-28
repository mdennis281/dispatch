/**
 * The trunk guard: refuses a commit, push or merge that goes to the protected
 * trunk, and a PR opened or merged by hand, on a project whose workflow is
 * `review`. The rules are `classifyWorkflowViolation` (shared); this decides
 * which tools are read, where each command runs, and what an exemption lifts.
 *
 * It exists to stop ACCIDENTS by agents that mean to follow the rules. It is not
 * a sandbox: a script file, an alias or an encoded command goes past it. And a
 * wrong refusal costs more than a miss, because it stops every chat at once, so
 * where it cannot tell it does what it did before rather than refuse something new.
 */
import {
  branchMove,
  classifyWorkflowViolation,
  exemptionCovers,
  ghRepoNamed,
  readGitCall,
  readShellCalls,
  type HarnessToolGuard,
  type HarnessToolGuardContext,
  type ResolvedWorkflow,
  type ShellDialect,
  type ShellMoves,
  type WorkflowExemption,
  type WorkflowViolation,
} from "@dispatch/shared";
import {
  checkoutTarget, commandFolder, folderAfter, originRepo, sameRepository, switchRefused, type CommandFolder,
} from "./command-folder.js";
import { COMMAND_TOOLS, TERMINAL_TOOL } from "./shell-guard.js";

/** Live guard context for one session, re-read at each tool call. */
export interface WorkflowGuardContext {
  workflow: ResolvedWorkflow;
  /** The protected trunk (project `defaultBranch`). */
  trunk: string;
  /** True when the session cwd is a linked worktree. */
  inWorktree: boolean;
  /**
   * The branch the session's cwd was on when last inspected. Only consulted
   * when nothing says where a call runs — a call's own cwd always
   * outranks it, because an agent that ran `git checkout` mid-turn has moved.
   */
  branch?: string | null;
  /** The folder the session started in: where a new terminal opens, and which repository is the project's. */
  folder?: string;
}

/** Where a named terminal is, and the shell it speaks. */
export interface TerminalPlace {
  /** Undefined for one not open yet, which starts in the session's folder. Null for one on another machine. */
  cwd?: string | null;
  /** It is open here, but its last command never said where it left the shell. */
  adrift?: boolean;
  flavour: ShellDialect;
}

export interface WorkflowGuardDeps {
  /** The session's current guard context, or null to skip guarding entirely. */
  context: () => WorkflowGuardContext | null;
  /** Where the terminal a `terminal` call names is right now. */
  terminalAt?: (input: Record<string, unknown>) => TerminalPlace | undefined;
  /** Called for every detected violation, including ones that are let through. */
  onViolation?: (violation: WorkflowViolation, blocked: boolean) => void;
  /**
   * This chat's live, human-approved exemptions (see
   * {@link WorkflowExemptionSchema}). Read fresh per call, not captured: a grant
   * can land mid-turn, which is the whole point — the agent asks the instant it
   * is blocked and retries in the same turn.
   */
  exemptions?: () => readonly WorkflowExemption[];
  /**
   * A grant just let a command through. The broker does the side effects (burn a
   * one-shot, publish the notice, push the new list to the UI) so this hook stays
   * a pure decision; matching lives here so it is testable without a broker.
   */
  onExempted?: (exemption: WorkflowExemption, violation: WorkflowViolation, command: string) => void;
}

/**
 * The guard itself.
 *
 * Deliberately NOT on `canUseTool`: that channel is skipped entirely under
 * `bypassPermissions`, which is exactly the posture a long autonomous run uses —
 * i.e. the guard would be absent precisely when it matters most. Claude runs it
 * as a PreToolUse hook, which fires in every permission mode.
 *
 * It reads EVERY tool that puts a command on a shell. It used to read only
 * Bash, so the same commit typed into PowerShell or the terminal tool was never
 * looked at, and the terminal tool was where agents had learned to commit.
 *
 * Exemptions are honoured HERE, for every provider. They used to live only in
 * the Claude hook; Codex and goose ran a second, hand-copied version of this
 * guard that never read `session.exemptions`, so a grant the human approved
 * mid-chat changed nothing for them and the agent stayed stuck.
 */
export function createWorkflowGuard(deps: WorkflowGuardDeps): HarnessToolGuard {
  return async (toolName, input, call) => {
    if (!COMMAND_TOOLS.has(toolName)) return null;

    const ctx = deps.context();
    if (!ctx || ctx.workflow.guard === "off") return null;

    const command = input.command;
    // Every command of every chat comes through here, and nearly all of them name neither program.
    if (typeof command !== "string" || !/\b(?:git|gh)\b/i.test(command)) return null;

    const terminal = toolName === TERMINAL_TOOL ? deps.terminalAt?.(input) : undefined;
    const found = await findViolations(command, new CallSites(toolName, call, ctx, terminal));
    if (!found.length) return null;

    const blocked = ctx.workflow.guard === "deny";

    // A human-approved exemption for THIS chat stands the refusal down. Only
    // consulted on the `deny` rung: under `warn` nothing was going to be blocked
    // anyway, so consulting it there would burn a one-shot grant on a command
    // that never needed it.
    const grants = blocked ? (deps.exemptions?.() ?? []) : [];
    const lifted = new Map<WorkflowExemption, WorkflowViolation>();
    // EVERY violation needs its own grant. Only the first used to be looked at,
    // so a grant to commit also carried the `&& git push origin main` after it.
    const violation = found.find((v) => {
      const grant = grants.find((e) => exemptionCovers(e, v.kind));
      if (grant && !lifted.has(grant)) lifted.set(grant, v);
      return !grant;
    });
    if (!violation) {
      // Deliberately NOT also reported as a violation: `onViolation` publishes
      // "Blocked: …", and an exempted command was not blocked. The broker's
      // own notice says what the grant just bought instead.
      for (const [grant, v] of lifted) deps.onExempted?.(grant, v, command);
      return null;
    }

    deps.onViolation?.(violation, blocked);
    if (!blocked) return null;

    return (
      `${violation.reason} (blocked by the \`${ctx.workflow.profile}\` workflow profile)` +
          // Discoverability where it actually matters. The 2026-08-17 incident's
          // agent was stuck between a broken sanctioned tool and this refusal
          // with no third option it knew about — and this sentence is the only
          // text it is guaranteed to read at that moment. Naming `violation.kind`
          // means it can ask for exactly the guard it just tripped rather than
          // guessing, or reaching for `all`.
      (deps.exemptions
        ? `\n\nIf the sanctioned path is genuinely BROKEN — not merely inconvenient — you ` +
          `can ask the human to lift this one guard for THIS CHAT: ` +
          `mcp__dispatch-confirm__request_exemption({ guard: "${violation.kind}", command: "…", ` +
          `reason: "…" }). They decide, not you, and a denial is final.`
        : "")
    );
  };
}

/* ------------------------------------------------- where each command runs */

/** What the rules are asked about one command: the checkout it acts on, as far as that is known. */
interface Site {
  branch: string | null;
  linked: boolean;
  /** For the refusal to name. Null when the command names a folder that could not be read. */
  folder?: string | null;
  /** Left out when `branch` is the chat's, standing in for a folder that is not the chat's. */
  checkout?: CommandFolder;
}

/** A command whose folder is not known, so that only what it says itself can be judged. */
const NOWHERE: Site = { branch: null, linked: false };

/** The git subcommands whose folder is worth a look at the disk. */
const JUDGED = new Set(["commit", "push", "merge", "checkout", "switch"]);

/** The ones that can make a branch the disk does not show yet. */
const MAKES_REFS = new Set(["branch", "fetch", "pull", "remote", "tag"]);

/** The ones that can delete a branch, or the worktree that holds it. */
const FREES_BRANCHES = new Set(["branch", "worktree"]);

/** Every violation in `command`, in the order they would run. */
async function findViolations(command: string, sites: CallSites): Promise<WorkflowViolation[]> {
  const { ctx, bash } = sites;
  const found: WorkflowViolation[] = [];
  /** Branches this command has switched to by now, per checkout. Null is one it does not name. */
  const switched = new Map<string, string | null>();
  let newRefs = false;
  let freed = false;

  for (const call of readShellCalls(command, sites.dialect)) {
    const git = readGitCall(call);
    if (git && MAKES_REFS.has(git.sub)) newRefs = true;
    if (git && FREES_BRANCHES.has(git.sub)) freed = true;
    if (git ? !JUDGED.has(git.sub) : call.exe !== "gh") continue;
    // A PR in another repository is not this project's to guard, and agents do open and
    // land them from the terminal. One that names THIS repository is judged like any other.
    const named = git ? null : ghRepoNamed(call.args);
    if (named && !bash && named !== (await sites.origin())) continue;

    // Catching up with origin puts nothing on the trunk that is not there already, and
    // is how agents refresh the primary checkout from a terminal. Bash refused it before.
    if (!bash && git?.sub === "merge" && git.args.filter((a) => !a.startsWith("-")).join(" ") === `origin/${ctx.trunk}`) continue;

    const site = named ? NOWHERE : await sites.at((git ?? call).moves);
    if (!site) continue;

    const { checkout } = site;
    const ghCheckout = call.exe === "gh" && call.args[0] === "pr" && call.args[1] === "checkout";
    const move = git ? branchMove(git, ctx.trunk) : ghCheckout ? { to: null } : null;
    if (move) {
      if (!checkout) {
        freed = true; // some worktree, it may be, that had the branch the next switch is for
        continue;
      }
      // `git checkout notes.md` restores a file. Taken for a move, it switched the
      // guard off for the commit after it. A name found nowhere is a deleted file,
      // unless this command may have made the branch.
      const target = move.maybeFile ? await checkoutTarget(checkout, move.to ?? "") : "ref";
      if (target === null && newRefs) switched.set(checkout.gitDir, null);
      if (target !== "ref") continue;
      // Git turns some switches down, and after a `;` the commit still runs, on the branch
      // that was to be left. Not so sure once this command may have freed the wanted one.
      const unsure = freed || git?.args.includes("--ignore-worktrees") || [...switched.keys()].some((dir) => dir !== checkout.gitDir);
      if (!unsure && move.to !== null && (await switchRefused(checkout, move.to, move.makes))) continue;
      switched.set(checkout.gitDir, move.to);
      continue;
    }
    const now = checkout && switched.get(checkout.gitDir);
    const violation = classifyWorkflowViolation(call, {
      defaultBranch: ctx.trunk,
      currentBranch: now === undefined ? site.branch : (now ?? (bash ? site.branch : null)),
      inWorktree: site.linked,
      folder: site.folder,
      // A session that CAN land its PR still can't do it with `gh pr merge` —
      // this only redirects the refusal to `approve_pr` instead of "wait".
      autoMerge: ctx.workflow.autoMerge === "on-green",
      // …and the symmetric case: where change ships through a PR, OPENING one
      // goes through `create_pr`. A raw `gh pr create` opens a PR with no
      // reviewer requested, no link to the chat and no watcher — the failure
      // this guard was extended to catch.
      requirePr: ctx.workflow.requirePr,
    });
    if (violation) found.push(violation);
  }
  return found;
}

/**
 * Where the commands of one tool call run.
 *
 * The branch is read fresh from the disk rather than trusted from turn start,
 * because an agent that ran `git checkout` mid-turn has moved since. The same
 * goes for whether that directory is a worktree: a Codex agent that `cd`s into
 * the primary checkout to merge is not "in a worktree" because its chat started
 * in one.
 */
class CallSites {
  readonly bash: boolean;
  readonly dialect: ShellDialect;
  private readonly cwd: string | undefined;
  /**
   * Where the shell starts. Undefined when nothing says, and then only a folder written out
   * in full is known; null when it is on another machine, where not even that is.
   */
  private readonly start: string | null | undefined;
  private readonly seen = new Map<string, Promise<CommandFolder | null>>();

  constructor(
    toolName: string,
    call: HarnessToolGuardContext,
    readonly ctx: WorkflowGuardContext,
    private readonly terminal: TerminalPlace | undefined,
  ) {
    this.bash = toolName === "Bash";
    this.cwd = call.cwd;
    this.dialect = this.bash ? (call.shell ?? "posix") : (terminal?.flavour ?? "powershell");
    if (terminal?.adrift) this.start = undefined;
    else if (toolName !== TERMINAL_TOOL) this.start = call.cwd ?? ctx.folder;
    else this.start = terminal?.cwd === undefined ? (ctx.folder ?? call.cwd) : terminal.cwd;
  }

  /** The checkout a command acts on after `moves`, or null when it is no business of this project's. */
  async at(moves: ShellMoves): Promise<Site | null> {
    if (this.start === null) return NOWHERE;
    const folder = folderAfter(moves, this.start);
    const here = folder === null ? null : await this.look(folder);

    if (!here) {
      if (moves?.length === 0 && !this.terminal?.cwd && !this.terminal?.adrift) return this.chat();
      // Bash has always been judged by the chat's own folder. The other tools were
      // not read at all, and a guess is no ground for a refusal they never had.
      return this.bash ? { ...(await this.chat()), folder: null, checkout: undefined } : NOWHERE;
    }

    const home = await this.home();
    if (home && !(await sameRepository(here, home))) {
      // Another repository's `main` is not this project's trunk, and may be where
      // that one is meant to be committed. Bash refused it by accident, from the
      // chat's folder; it still does, but no other tool starts to.
      if (!this.bash) return null;
      const own = await this.chat();
      if (own.branch !== this.ctx.trunk || here.branch === this.ctx.trunk) {
        return { ...own, folder: undefined, checkout: undefined };
      }
    }
    return siteOf(here);
  }

  /** The project's repository on GitHub, as `owner/repo`, or null when that cannot be read. */
  async origin(): Promise<string | null> {
    const home = await this.home();
    return home && originRepo(home);
  }

  private async home(): Promise<CommandFolder | null> {
    const folder = this.ctx.folder ?? this.cwd;
    return folder === undefined ? null : this.look(folder);
  }

  /**
   * The chat's own checkout. An unreadable or non-repo cwd is not evidence of
   * anything: fall back to what the session knew, rather than to "no branch"
   * (which reads as safe).
   */
  private async chat(): Promise<Site> {
    const own = this.cwd ? await this.look(this.cwd) : null;
    return own ? siteOf(own) : { branch: this.ctx.branch ?? null, linked: this.ctx.inWorktree };
  }

  private look(folder: string): Promise<CommandFolder | null> {
    const known = this.seen.get(folder) ?? commandFolder(folder);
    this.seen.set(folder, known);
    return known;
  }
}

function siteOf(at: CommandFolder): Site {
  return { branch: at.branch, linked: at.linked, folder: at.folder, checkout: at };
}
