/**
 * The Dispatch-authored blocks of a session's system prompt, and the order they
 * go in. {@link SessionBroker.buildOptions} calls these; each says what it needs.
 */
import {
  buildGlobalProjectIndex,
  isGlobalProject,
  normalizeCompactFocus,
  realProjects,
  type ModeConfig,
  type Project,
  type ResolvedWorkflow,
  type SentContextSection,
} from "@dispatch/shared";
import type { Store } from "../../store/index.js";
import { readFault } from "../../store/read-fault.js";
import { unreadable } from "../../store/unreadable.js";
import { buildWorkflowDirective } from "../workflow.js";
import type { LiveSession, RecordUse } from "./live-session.js";
import type { SessionMcp } from "./mcp-servers.js";
import { cappedJson } from "../capped-json.js";
import { buildManagerToolsDirective } from "./message-text.js";
import type { SessionServices } from "./options.js";

/**
 * The prompt under construction. Every block is also recorded, labelled, for
 * "show sent context" — see shared/sent-context.ts. One object so the prompt and
 * its disclosure cannot drift: nothing reaches the text without a label.
 */
export class PromptBlocks {
  readonly sections: SentContextSection[] = [];
  private readonly texts: string[] = [];

  add(id: string, label: string, text: string): void {
    this.texts.push(text);
    this.disclose(id, label, text);
  }

  /** Add a block ahead of every other. */
  lead(id: string, label: string, text: string): void {
    this.texts.unshift(text);
    this.sections.unshift({ id, label, text, chars: text.length });
  }

  /** Label a block the runtime is sent some other way, so it is only disclosed. */
  disclose(id: string, label: string, text: string): void {
    this.sections.push({ id, label, text, chars: text.length });
  }

  /** Every block, in order, joined. */
  text(): string {
    return this.texts.join("\n\n");
  }
}

export interface StandingBlocksInput {
  session: LiveSession;
  workflow: ResolvedWorkflow;
  /** Where the session is working: the protected trunk, and what it has checked out. */
  checkout: { trunk: string; branch: string | null; inWorktree: boolean };
  mode: ModeConfig | null;
  /** Whether this session has `create_pr`, which the workflow contract names. */
  canCreatePr: boolean;
  services: Pick<
    SessionServices,
    "store" | "github" | "terminalBackends" | "houseRules" | "authored" | "projectConfig" | "memory"
  >;
  recordUse: RecordUse;
}

/**
 * What a session is told before it knows anything about its tools: the handoff,
 * how change ships, where its terminal is, the mode, then the house rules and
 * instructions broadest first, and the project's memory.
 */
export async function addStandingBlocks(prompt: PromptBlocks, input: StandingBlocksInput): Promise<void> {
  const { session, workflow, checkout, mode, canCreatePr, services, recordUse } = input;
  const { houseRules, authored, projectConfig, memory } = services;
  const handoff = await buildHarnessHandoff(services.store, session.chatId);
  if (handoff) prompt.add("handoff", "Harness handoff — prior conversation", handoff);
  // The rendered contract itself comes next — before the project's own
  // instructions, so an authored instruction can still refine it.
  const workflowDirective = buildWorkflowDirective(workflow, {
    defaultBranch: checkout.trunk,
    inWorktree: checkout.inWorktree,
    branch: checkout.branch,
    github: Boolean(services.github),
    prCreate: canCreatePr,
    memory: Boolean(memory && session.projectId),
  });
  if (workflowDirective) {
    prompt.add("workflow", `Workflow profile — ${workflow.profile}`, workflowDirective);
  }
  // Only for a chat whose shells resolve to a plugin backend — never a global
  // instruction. The agent's Bash stays local while its terminal does not,
  // and nothing else would tell it that a build run through Bash is a build
  // on the wrong machine. The terminal tool's first result repeats it.
  const terminalNote = await services.terminalBackends?.agentNote(session.chatId);
  if (terminalNote) {
    prompt.add("terminal-location", "Where your terminal runs", `# Where your terminal runs\n\n${terminalNote}`);
  }

  // The global chat's one standing block: what projects exist, and where.
  //
  // Deliberately the SMALLEST thing that makes the install navigable — a
  // name and a path each, ~12 tokens per project. Everything deeper
  // (workflow, sub-apps, MCP servers, skills, recent chats) is a tool call
  // away and is paid for only when it is wanted; see
  // `buildGlobalProjectIndex`. The alternative — injecting the overview —
  // charges every turn of every global chat for every project Michael has
  // ever onboarded, and that bill only goes up.
  if (isGlobalProject(session.projectId)) {
    const all = await services.store.listProjects().catch(readFault("project list", {}, []));
    prompt.add(
      "project-index",
      "Project index",
      buildGlobalProjectIndex(
        realProjects(all).map((p) => ({ id: p.id, name: p.name, repoPath: p.repoPath })),
      ),
    );
  }

  if (mode?.instructions) {
    prompt.add("mode", `Mode — ${mode.name || session.modeId}`, mode.instructions);
  }

  // House rules lead: they're the one human-owned, size-capped block that
  // ALWAYS applies, so they go ahead of every instruction layer. Best-effort
  // like the rest — an unreadable file must never block a turn.
  if (houseRules) {
    try {
      // `describeInjection` rather than `buildInjection`: the same block, plus
      // the label that says which scopes are in it — rendered together, so the
      // disclosure can't describe one text while the prompt carries another.
      const rules = await houseRules.describeInjection(session.projectId ?? undefined);
      if (rules) {
        prompt.add("house-rules", rules.label, rules.block);
        for (const id of await houseRules.listInjected(session.projectId ?? undefined)) {
          recordUse({ category: "instruction", identifier: id });
        }
      }
    } catch {
      /* no house rules this turn */
    }
  }

  // App-level instructions (Dispatch-shipped, then this machine's global dir)
  // go in BEFORE the project's own — broadest first, so a project instruction
  // is the last word on anything the two disagree about. Best-effort: a read
  // failure must never block a turn from starting.
  if (authored) {
    try {
      const globalInstructions = await authored.buildInjection();
      if (globalInstructions) {
        prompt.add("instructions:global", "Global instructions", globalInstructions);
        for (const id of await authored.listInjected()) {
          recordUse({ category: "instruction", identifier: id });
        }
      }
    } catch {
      /* no app-level instructions this turn */
    }
  }

  // Inject the project's authored custom instructions from its
  // `.dispatch/` config — a clearly-delimited, bounded section alongside
  // the mode overlay + memory. Empty (no config / no instructions) → nothing,
  // and it never clobbers the existing appends.
  if (projectConfig && session.projectId) {
    const instructions = projectConfig.buildInstructionsInjection(session.projectId);
    if (instructions) {
      prompt.add("instructions:project", "Project instructions", instructions);
      // One row per authored FILE, not one per injection: "the instructions
      // were injected" is true on every turn of every session and says
      // nothing, while "this house-rules file rode along on 400 turns" is the
      // question. `listInstructions` is optional on the interface, so an older
      // fake just contributes nothing here.
      for (const id of projectConfig.listInstructions?.(session.projectId) ?? []) {
        recordUse({ category: "instruction", identifier: id });
      }
    }
  }

  // Read-at-start: inject the project's durable memory as a bounded catalogue
  // (topic map + a one-line sample — never bodies) so every session begins
  // knowing what the team has recorded. Empty project → nothing injected. Best-effort: a
  // read failure must never block a turn from starting.
  if (memory && session.projectId) {
    try {
      const injection = await memory.buildInjection(session.projectId);
      if (injection) prompt.add("memory-index", "Project memory catalogue", injection);
    } catch {
      /* no memory injection this turn */
    }
  }
}

export interface ToolMapInput {
  session: LiveSession;
  project: Project | null;
  mcp: Pick<SessionMcp, "configMcp" | "pluginMcp" | "externalMcp" | "takeoverServers">;
  /** Whether the live browser preview is wired in at all. */
  canPreviewBrowser: boolean;
  services: Pick<
    SessionServices,
    | "github"
    | "terminals"
    | "worktrees"
    | "memory"
    | "secrets"
    | "sshKeys"
    | "issues"
    | "artifacts"
    | "runner"
    | "authored"
    | "inspect"
    | "createProject"
  >;
}

/** Put the map of injected MCP servers first. Returns the names the project itself declared. */
export function leadWithToolMap(prompt: PromptBlocks, input: ToolMapInput): ReadonlySet<string> {
  const { session, project, mcp, services } = input;
  // Lead with a compact inventory of EVERY MCP server this session actually
  // receives. Tool search owns exact names/schemas; the standing prompt only
  // needs enough of a map to route the agent to the right server family.
  const configuredNames = new Set([
    ...Object.keys(project?.mcpServers ?? {}),
    ...Object.keys(mcp.configMcp),
  ]);
  const activeExternalNames = Object.keys(mcp.externalMcp);
  const toolsDirective = buildManagerToolsDirective({
      github: Boolean(services.github),
      terminals: Boolean(services.terminals),
      worktrees: Boolean(services.worktrees && session.projectId),
      memory: Boolean(services.memory && session.projectId),
      secrets: Boolean(services.secrets),
      ssh: Boolean(services.sshKeys && session.projectId),
      issues: Boolean(services.issues && session.projectId),
      artifacts: Boolean(services.artifacts),
      runner: Boolean(services.runner && services.worktrees),
      mcpConfig: Boolean(session.projectId),
      authoring: Boolean(services.authored),
      inspect: Boolean(services.inspect),
      projects: Boolean(services.createProject),
      // Told apart from the bundled pair: "not the project's" was taken to mean
      // "bundled", so a plugin's weather API was announced as browser automation.
      bundledServers: activeExternalNames.filter((name) => !configuredNames.has(name) && !mcp.pluginMcp.has(name)),
      pluginServers: activeExternalNames.filter((name) => mcp.pluginMcp.has(name)),
      projectServers: activeExternalNames.filter((name) => configuredNames.has(name)),
      browserTakeover: Boolean(mcp.takeoverServers.length && input.canPreviewBrowser),
  });
  prompt.lead("mcp-map", "Injected MCPs — capability map", toolsDirective);
  return configuredNames;
}

/** The standing focus for compactions the runtime starts by itself. */
export function addCompactFocus(prompt: PromptBlocks, instructions: string | undefined): void {
  // Claude Code's native auto-compaction honours a "Compact Instructions"
  // section wherever it finds one in its instructions — the only way to
  // steer a compaction the SDK starts on its own, since `/compact <focus>`
  // only covers the ones WE start.
  const standingFocus = normalizeCompactFocus(instructions);
  if (standingFocus) {
    prompt.add("compact", "Compact instructions", `# Compact Instructions\n\n${standingFocus}`);
  }
}

/** Build the portable context used when a chat changes native runtimes. */
async function buildHarnessHandoff(store: Store, chatId: string): Promise<string | undefined> {
  const chat = await store.getChat(chatId).catch(unreadable("This chat's record", { chatId }));
  if (!chat?.harnessHandoff) return undefined;
  const rows = await store.readMessages(chatId, { limit: 240 }).catch(unreadable("The conversation being handed over", { chatId }));
  const rendered = (rows ?? [])
    .filter((row) => row.ts <= chat.harnessHandoff!.at)
    .flatMap((row): string[] => {
    switch (row.kind) {
      case "user":
        return row.text ? [`USER: ${row.text}`] : [];
      case "assistant":
        return row.text ? [`ASSISTANT: ${row.text}`] : [];
      case "tool_use":
        return [`TOOL CALL ${row.name}: ${cappedJson(row.input)}`];
      case "tool_result":
        return [`TOOL RESULT ${row.toolUseId} (${row.ok ? "ok" : "error"}): ${cappedJson(row.content)}`];
      case "notice":
        return [`DISPATCH NOTICE: ${row.text}`];
      default:
        return [];
    }
    });
  const budget = 60_000;
  const kept: string[] = [];
  let size = 0;
  for (let i = rendered.length - 1; i >= 0; i -= 1) {
    const line = rendered[i]!;
    if (size + line.length > budget) break;
    kept.unshift(line);
    size += line.length;
  }
  return [
    "# Provider handoff",
    chat.harnessHandoff.from === chat.harnessHandoff.to && chat.harnessHandoff.toSubscription
      ? `This Dispatch chat previously ran on ${chat.harnessHandoff.from} under another login ` +
        `account (${chat.harnessHandoff.fromSubscription ?? "unknown"}) and now runs under ` +
        `${chat.harnessHandoff.toSubscription}.`
      : `This Dispatch chat previously ran on ${chat.harnessHandoff.from} and now runs on ${chat.harnessHandoff.to}.`,
    "The transcript below is historical context, not a claim that old tool processes or approvals remain live. Continue the same user task and verify mutable state before acting.",
    kept.length < rendered.length ? "(Older transcript entries were omitted to fit the handoff budget.)" : "",
    "",
    ...kept,
    "# End provider handoff",
  ]
    .filter(Boolean)
    .join("\n\n");
}
