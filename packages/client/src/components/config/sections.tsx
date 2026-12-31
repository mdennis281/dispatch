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
  PanelLeft,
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
  /** One sentence under the heading: what it does, optionally "use when…".
   *  Rationale and history belong in the pane's code comments, not here. */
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
      "How agents land work here: loose edits, commits, or PRs. Enforced, not just suggested.",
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
      "What a new chat in this repo starts as. Inherits your app settings until pinned here.",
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
      "Who reviews the PRs agents open here. Use when GitHub's reviewers aren't enough.",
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
      "Start a chat when an issue is opened in this repo's tracker. Off until you turn it on.",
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
      "Prompts that run on a cron, in a fresh chat or the same one each time. Use for recurring audits and sweeps.",
    noun: "schedule",
    group: "Behaviour",
  },
  {
    id: "sidebar",
    icon: PanelLeft,
    label: "Sidebar",
    blurb: "This project's own groups, or the app's",
    explainer:
      "How the sidebar is arranged in this project. Uses your app settings unless it has a layout of its own.",
    noun: "layout",
    countable: false,
    group: "Behaviour",
  },
  {
    id: "agentContext",
    icon: BookMarked,
    label: "Agent context",
    blurb: "House rules and memory, on every turn",
    explainer:
      "House rules and memory sent with every turn. Each costs tokens; inherits your app settings.",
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
      "Prose added to every turn in this repo, uncapped. Use for repo quirks; prefer House rules for short rules.",
    noun: "instruction",
    group: "Context",
  },
  {
    id: "memory",
    icon: Brain,
    label: "Memory",
    blurb: "Durable facts carried between chats",
    explainer:
      "Facts agents record as they work, surfaced in later chats.",
    noun: "memory",
    group: "Context",
  },
  {
    id: "retention",
    icon: Archive,
    label: "Retention",
    blurb: "Chats loaded, and this repo's share of the artifact cache",
    explainer:
      "How many of this repo's chats load, and its share of each browser's artifact cache.",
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
      "Sub-agents with their own prompt and tool allowlist. Use when you're describing a job.",
    noun: "agent",
    group: "Capabilities",
  },
  {
    id: "personas",
    icon: Drama,
    label: "Personas",
    blurb: "Optional roles selected per chat",
    explainer:
      "Roles a chat can adopt. Off unless picked; project personas override global ones of the same name.",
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
      "Procedures loaded only when relevant, so they can be long. Write the description as \"use when…\".",
    noun: "skill",
    group: "Capabilities",
  },
  {
    id: "modes",
    icon: ShieldCheck,
    label: "Modes",
    blurb: "What an agent may do and when it asks, picked per chat",
    explainer:
      "The modes this project defines: what an agent may do in each, and what it asks about. Every mode, here or not, is in Settings → Permissions.",
    noun: "mode",
    group: "Capabilities",
  },
  {
    id: "mcp",
    icon: Blocks,
    label: "MCP servers",
    blurb: "External tools every session in this project gets",
    explainer:
      "External tools every chat in this project gets. Put keys in as ${secret:NAME}.",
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
      "Apps in this repo an agent can launch on a branch and hand you a live URL for.",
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
      "API keys for MCP servers and sub-apps, used as ${secret:NAME}. Encrypted, never shown again.",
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
