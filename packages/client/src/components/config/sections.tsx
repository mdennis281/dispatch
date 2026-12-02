/**
 * The config section registry — one entry per thing a `.dispatch/` can hold.
 *
 * This file exists because the old config view showed COUNTS. "Modes: 2" tells
 * you nothing about what a mode is, whether you want one, or why yours is
 * empty. Every section here carries a one-line `blurb` (what it is) and a longer
 * `explainer` (when you'd reach for it, and how it differs from its neighbours) —
 * the questions people actually have when they open this page.
 *
 * A section that an agent can WRITE is one with an agent task behind it
 * (`configTaskId(section.id)`), and the launcher's copy — placeholder, default
 * effort, button verb — comes from that task's catalog entry rather than being
 * duplicated here. `purposeIcon` maps a spawned chat's `purpose.kind` (which IS
 * the task id) back to an icon, so a chat that's off writing skills is
 * recognizable in the sidebar.
 */
import {
  Archive,
  Blocks,
  BookMarked,
  Bot,
  Boxes,
  Brain,
  CalendarClock,
  CircleDot,
  Drama,
  FileCog,
  GitPullRequest,
  KeyRound,
  MessagesSquare,
  ScanEye,
  ScrollText,
  ShieldCheck,
  Wand2,
  type LucideIcon,
} from "lucide-react";
import {
  configTaskId,
  isAgentTaskId,
  AGENT_TASKS,
  SCHEDULE_RUN_PURPOSE,
  type ConfigSection,
} from "@dispatch/shared";
import { taskIconOrNull } from "../../lib/taskIcons.js";

export interface SectionDef {
  id: ConfigSection;
  icon: LucideIcon;
  label: string;
  /** One line, shown under the heading and in the rail tooltip. */
  blurb: string;
  /** The "should I want one of these?" paragraph, shown in the detail pane. */
  explainer: string;
  /** Noun for empty states and buttons ("agent", "skill"). */
  noun: string;
  /**
   * True when this section's items live INSIDE `project.yaml` rather than in
   * files of their own. It decides whether "add one by hand" has an honest
   * target: for these, opening the manifest is exactly right; for file-backed
   * sections it would drop you in the wrong file, so the option isn't offered.
   */
  manifestBacked?: boolean;
  /** False for sections whose contents aren't a countable list (workflow). */
  countable?: boolean;
  /** The rail heading this section sits under. SECTIONS is ordered by it. */
  group: SectionGroup;
}

/**
 * The rail's three headings. Sixteen sections in one undivided list read as a
 * wall of nouns; these sort them by the question you came with — how agents
 * behave here, what they're told, what they can use.
 */
export type SectionGroup = "Behaviour" | "Context" | "Capabilities";

export const SECTIONS: SectionDef[] = [
  {
    id: "workflow",
    icon: GitPullRequest,
    label: "Workflow",
    blurb: "How change ships in this repo",
    explainer:
      "The one setting here that changes what agents DO. It decides whether work lands as " +
      "loose edits, as commits on the trunk, or as a reviewed PR from its own worktree — and " +
      "it's enforced, not just suggested: the same profile drives the injected rules and the " +
      "guard that refuses a push to the trunk.",
    noun: "workflow",
    countable: false,
    group: "Behaviour",
  },
  {
    id: "chat",
    icon: MessagesSquare,
    label: "Chat defaults",
    blurb: "What a new chat here starts as",
    explainer:
      "The project layer of the chat settings: provider, model, effort, mode, whether sent " +
      "context is shown, which tool exchanges stay in the transcript, and whether spawned chats " +
      "need your approval. Each one is inherited from your app settings until this repo pins it, " +
      "and every chat can still override it for itself. Saved in this project's config, which " +
      "stays out of the repo unless you move it in to share with the team.",
    noun: "default",
    countable: false,
    group: "Behaviour",
  },
  {
    id: "reviewer",
    icon: ScanEye,
    label: "Reviewer",
    blurb: "Who reviews the PRs agents open here",
    explainer:
      "The review loop only turns because something reviews. When the configured reviewer " +
      "stops answering — a quota runs out, a bot is uninstalled, a repo never had one — every " +
      "chat stalls in the same place, waiting for a review that will never arrive. This is " +
      "where you point that job at a Dispatch agent instead, and decide whose name the review " +
      "goes out under: yours, or a machine account with its own.",
    noun: "reviewer",
    manifestBacked: true,
    countable: false,
    group: "Behaviour",
  },
  {
    id: "issues",
    icon: CircleDot,
    label: "Issues",
    blurb: "Start a chat when an issue is opened",
    explainer:
      "Polls this project's tracker on a schedule and starts one chat per batch of newly " +
      "opened issues — to triage them, or to implement the clear ones. Off until you turn it " +
      "on, and only issues opened after that are ever taken. Because an issue's text becomes " +
      "the agent's brief, the default filter admits only people the repo already trusts.",
    noun: "issue",
    manifestBacked: true,
    countable: false,
    group: "Behaviour",
  },
  {
    id: "schedules",
    icon: CalendarClock,
    label: "Scheduled chats",
    blurb: "Start a chat on a schedule",
    explainer:
      "A prompt Dispatch starts as a fresh chat on a cron — a morning dependency audit, a " +
      "weekly flaky-test sweep — with its own persona, model and effort. Each run is told " +
      "where the previous runs are, so it can build on what they found. Only the installed " +
      "app fires them; Run now works anywhere.",
    noun: "schedule",
    group: "Behaviour",
  },
  {
    id: "agentContext",
    icon: BookMarked,
    label: "Agent context",
    blurb: "House rules and memory, on every turn",
    explainer:
      "This repo's always-on guidance, and how much durable memory surfaces per turn. " +
      "Each setting inherits your app settings until this project pins it. Unlike Instructions below, it is capped and shown to you as a cost — because it " +
      "is paid on every turn of every chat.",
    noun: "setting",
    countable: false,
    group: "Context",
  },
  {
    id: "instructions",
    icon: ScrollText,
    label: "Instructions",
    // Deliberately no longer "house rules appended to every session": that is
    // what the section ABOVE is, and calling both by the same name is how a
    // 5811-char instruction file ended up doing the always-on job uncapped.
    blurb: "Long-form prose appended to every session",
    explainer:
      "Prose that rides on every turn of every chat in this project. Use it for the things " +
      "an agent keeps getting wrong here — the test command that isn't the obvious one, the " +
      "directory that's generated, the convention a newcomer would violate. Reach for House " +
      "rules (above) first for anything short and absolute: this section is uncapped, which " +
      "means nothing here is protecting you from a file long enough to get skimmed.",
    noun: "instruction",
    group: "Context",
  },
  {
    id: "memory",
    icon: Brain,
    label: "Memory",
    blurb: "Durable facts carried between chats",
    explainer:
      "What agents have learned about this project and recorded for the next session — the " +
      "kind of fact you'd otherwise re-explain every chat. Agents write it themselves through " +
      "the remember/recall tools as they work; it's project-scoped, lives in the primary " +
      "checkout, and (on the commit and review profiles) gets committed for you.",
    noun: "memory",
    group: "Context",
  },
  {
    id: "retention",
    icon: Archive,
    label: "Retention",
    blurb: "Chats loaded, and this repo's share of the artifact cache",
    explainer:
      "How many of this repo's chats load at once, and how much of each browser's artifact " +
      "cache its artifacts may take. Each inherits your app settings until this project pins it. " +
      "None of it deletes anything on the server.",
    noun: "setting",
    countable: false,
    group: "Context",
  },
  {
    id: "agents",
    icon: Bot,
    label: "Agents",
    blurb: "Named sub-agents with their own prompt and tools",
    explainer:
      "A job description plus a tool allowlist. Chats spawn them for scoped work — a reviewer " +
      "that can only read, a migrator that only touches one directory. An agent is a WHO " +
      "(this is your task, these are your tools); a mode is a how-much-freedom. If you're " +
      "describing work, you want an agent.",
    noun: "agent",
    group: "Capabilities",
  },
  {
    id: "personas",
    icon: Drama,
    label: "Personas",
    blurb: "Optional roles selected per chat",
    explainer: "Personas describe how a chat approaches its work. They start off and work with either provider. Project definitions override global definitions of the same name.",
    noun: "persona",
    countable: false,
    group: "Capabilities",
  },
  {
    id: "skills",
    icon: Wand2,
    label: "Skills",
    blurb: "Procedures loaded on demand, when they're relevant",
    explainer:
      "A skill is a procedure the model pulls in only when it applies — the deploy steps, the " +
      "release checklist, how to regenerate the API client. Unlike instructions (always " +
      "loaded, so they must stay short) a skill can be long, because it costs nothing until " +
      "it fires. Its description is the trigger, so write it as \"use when…\".",
    noun: "skill",
    group: "Capabilities",
  },
  {
    id: "modes",
    icon: ShieldCheck,
    label: "Modes",
    blurb: "Permission postures you pick per chat",
    explainer:
      "How much the agent may do without asking — ask every time, accept edits, or full " +
      "bypass — optionally with an instruction overlay. You choose one when you start a chat. " +
      "Most projects never need a custom mode; reach for one when a recurring KIND of session " +
      "wants a different leash than the default.",
    noun: "mode",
    group: "Capabilities",
  },
  {
    id: "mcp",
    icon: Blocks,
    label: "MCP servers",
    blurb: "External tools every session in this project gets",
    explainer:
      "Model Context Protocol servers hand agents tools this app doesn't ship — your issue " +
      "tracker, a database, a browser. Declared here, they're passed to every session in the " +
      "project and committed with the repo, so a teammate gets the same tools without any " +
      "setup. Keys belong in as ${secret:NAME} (see Secrets) or ${VAR} placeholders, never literals.",
    noun: "MCP server",
    manifestBacked: true,
    group: "Capabilities",
  },
  {
    id: "subApps",
    icon: Boxes,
    label: "Sub-apps",
    blurb: "Runnable apps in this repo, with ports",
    explainer:
      "The things in this repo you can actually launch. Declaring one lets an agent start it " +
      "on a worktree branch and hand you a live localhost URL — so a change gets SEEN " +
      "running, not just described. Ports are allocated per worktree, so several branches can " +
      "run side by side.",
    noun: "sub-app",
    manifestBacked: true,
    group: "Capabilities",
  },
  {
    id: "secrets",
    icon: KeyRound,
    label: "Secrets",
    blurb: "API keys and tokens, referenced as ${secret:NAME}",
    explainer:
      "Credentials MCP servers and sub-apps need, kept out of the repo and out of every " +
      "transcript. Write ${secret:NAME} in an MCP server's env or headers, or a sub-app's env, " +
      "and Dispatch fills it in. Values are encrypted on this machine and never shown again — " +
      "not here, not to agents. Saving one reloads whatever uses it: MCP servers reconnect in " +
      "live chats and running sub-apps restart.",
    noun: "secret",
    countable: false,
    group: "Capabilities",
  },
];

export const SECTION_BY_ID = new Map(SECTIONS.map((s) => [s.id, s]));

/** A section's def by id — every id is in SECTIONS, so this never misses. */
export function sectionDef(id: ConfigSection): SectionDef {
  return SECTION_BY_ID.get(id)!;
}

/**
 * The icon for a spawned chat's `purpose.kind` — which is the agent-task id that
 * spawned it — or null when the kind is one this build doesn't know. Unknown
 * kinds fall back to the normal status dot rather than rendering a placeholder,
 * so a future spawner can ship before its icon does.
 *
 * The catalog entry is the source of truth (a task declares its own icon by
 * name), which is what keeps the launcher's header icon and this row icon the
 * same picture. The SECTIONS lookup below is the fallback for a kind that no
 * longer has a catalog entry — a purpose persisted by an older build.
 */
export function purposeIcon(kind: string | undefined): LucideIcon | null {
  if (!kind) return null;
  // Not an agent task (there is no launcher for it — a schedule's run is
  // started by the runner), so it has no catalog entry to take an icon from.
  if (kind === SCHEDULE_RUN_PURPOSE) return CalendarClock;
  if (isAgentTaskId(kind)) {
    const fromCatalog = taskIconOrNull(AGENT_TASKS[kind].icon);
    if (fromCatalog) return fromCatalog;
  }
  for (const s of SECTIONS) {
    if (configTaskId(s.id) === kind) return s.icon;
  }
  return kind.startsWith("config:") ? FileCog : null;
}
