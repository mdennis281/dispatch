/**
 * The chat tools that exist mainly for a caller with no chat of its own (the
 * integration mount): summarize a chat, stop one, list the personas a new one can
 * start as, and poll the event feed. Each has its own binding, and the interface
 * says who gets it.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import {
  INTEGRATION_EVENT_PAGE_DEFAULT,
  INTEGRATION_EVENT_PAGE_MAX,
  INTEGRATION_EVENT_TYPES,
  type IntegrationEvent,
  type IntegrationEventPage,
  type IntegrationEventType,
} from "@dispatch/shared";
import { textResult } from "./tool-result.js";
import { tool } from "./tool-kit.js";
import type { ManagerMcpContext } from "./manager-mcp.js";

/** What `chat_summarize` hands back — see `ChatSummaryService`. */
export interface ManagerMcpSummaryResult {
  chatId: string;
  title: string;
  summary: string;
  upToRowId?: string;
  generatedAt: number;
  provider: string;
  cached: boolean;
}

/**
 * A model's summary of ANOTHER chat (omitted → no `chat_summarize`). Its own
 * binding rather than part of `inspect`, because unlike every read there it
 * SPENDS: a model call on the summarized chat's account, which the service
 * caches and rate-limits per caller.
 */
export interface ManagerMcpSummary {
  summarize(chatId: string, focus?: string): Promise<ManagerMcpSummaryResult>;
}

/** What `chat_stop` hands back — see `ChannelChatService.stop`. */
export interface ManagerMcpChatStopResult {
  chatId: string;
  title: string;
  interrupted: boolean;
  archived: boolean;
}

/**
 * Calling ANOTHER chat off (omitted → no `chat_stop`). Bound on the integration
 * mount only: a connector that spawned a duplicate had no way to stop it,
 * whereas a session can already interrupt a peer with `chat_send` and has a
 * human beside it for anything more. Throws with a sentence on refusal.
 */
export interface ManagerMcpChatControl {
  stop(chatId: string, opts: { archive: boolean }): Promise<ManagerMcpChatStopResult>;
}

/** One persona a chat can be started as, after precedence — see `listPersonas`. */
export interface ManagerMcpPersonaEntry {
  /** What `spawn_chat`'s `personaId` takes. */
  id: string;
  /** Display name: the definition's `# heading`, else the id title-cased. */
  name: string;
  /** Which scope's definition won: project > global > plugin > shipped. */
  scope: string;
}

/**
 * The personas available to a new chat in a project (omitted → no
 * `persona_list`). Its own binding rather than `authoring`: `config_list`
 * lists the raw FILES of every scope — duplicates included, no display name,
 * and on the integration mount no project scope at all — while this answers
 * the one question `spawn_chat` asks: which ids resolve, and as what.
 * Throws with a sentence (naming the projects it can see) on an unknown one.
 */
export interface ManagerMcpPersonas {
  list(project?: string): Promise<{
    project: { id: string; name: string } | null;
    personas: ManagerMcpPersonaEntry[];
  }>;
}

/** A page request to the integration event feed — see shared/integration-events.ts. */
export interface ManagerMcpEventsQuery {
  cursor?: string;
  since?: number;
  limit?: number;
  types?: IntegrationEventType[];
  project?: string;
  chatId?: string;
}

/**
 * The integration EVENT FEED (omitted → no `events_poll`). Integration-only: a
 * session already hears about its own children through completion notices and
 * `wait_for_chat`, and has no use for a cursor it would lose at compaction.
 * The binding applies the caller's scopes and project allowlist; throws with a
 * sentence on a bad cursor or an unknown project.
 */
export interface ManagerMcpEvents {
  poll(q: ManagerMcpEventsQuery): Promise<IntegrationEventPage>;
}

/** One feed event as a scannable line; the JSON after it carries everything. */
function renderFeedEvent(e: IntegrationEvent): string {
  const p = e.payload as Record<string, unknown>;
  const str = (v: unknown): string => (typeof v === "string" ? v : "");
  let what: string;
  if (e.type === "chat.settled") {
    what = `${str(p.title) || "(untitled)"} — ${str(p.status)}`;
  } else if (e.type.startsWith("pr.")) {
    what = `${str(p.repo)}#${String(p.number)} ${str(p.title)}${p.reopened ? " (reopened)" : ""}`;
  } else {
    what = `${str(p.kind)}: ${str(p.summary)}`;
  }
  return `  • ${e.id} ${e.tsLocal} ${e.type}${e.chatId ? ` chat=${e.chatId}` : ""} — ${what}`;
}

export function createConnectorTools(ctx: ManagerMcpContext) {
  const chatSummarize = tool(
    "chat_summarize",
    "A model's summary of ANOTHER chat: what was asked, where it stands (done, in " +
      "progress, blocked and on what), the decisions made and what is left open. Use it " +
      "instead of paging through chat_read when you need the gist of a long chat. It " +
      "spends a model call on that chat's own account, so answers are cached until the " +
      "chat changes (a repeat costs nothing) and calls are rate-limited per caller. Pass " +
      "focus to steer it at one question ('did the migration land?').",
    {
      chatId: z.string().describe("The chat to summarize, as reported by chat_find."),
      focus: z.string().optional().describe("What the reader specifically wants to know."),
    },
    async (args): Promise<CallToolResult> => {
      if (!ctx.summary) {
        return textResult("The chat_summarize tool is not available in this session.", true);
      }
      const chatId = typeof args.chatId === "string" ? args.chatId.trim() : "";
      if (!chatId) return textResult("chat_summarize requires a non-empty chatId.", true);
      const focus = typeof args.focus === "string" ? args.focus.trim() || undefined : undefined;
      try {
        const s = await ctx.summary.summarize(chatId, focus);
        return textResult(
          `${s.title} — ${s.chatId}${s.cached ? " (cached: the chat has not changed since)" : ""}\n\n${s.summary}\n` +
            JSON.stringify({ chatId: s.chatId, cached: s.cached, generatedAt: s.generatedAt, upToRowId: s.upToRowId, provider: s.provider }),
        );
      } catch (err) {
        return textResult(`Could not summarize ${chatId}: ${err instanceof Error ? err.message : String(err)}`, true);
      }
    },
  );

  const chatStop = tool(
    "chat_stop",
    "Call ANOTHER chat off: interrupt its running turn, exactly as the human's Stop " +
      "button does — the chat keeps its transcript and picks up again on the next " +
      "message. Use it on a chat you spawned by mistake or twice, or one heading the " +
      "wrong way (to redirect it instead, chat_send with delivery 'interrupt'). Pass " +
      "archive: true to also archive it — hidden from the sidebar, with its session, " +
      "shells and leftover processes killed — allowed only for a chat YOU started with " +
      "spawn_chat, never one the owner opened.",
    {
      chatId: z.string().describe("The chat to stop, as reported by chat_find or spawn_chat."),
      archive: z
        .boolean()
        .optional()
        .describe("Also archive it (only a chat you started). Default false: just interrupt."),
    },
    async (args): Promise<CallToolResult> => {
      if (!ctx.control) {
        return textResult("The chat_stop tool is not available in this session.", true);
      }
      const chatId = typeof args.chatId === "string" ? args.chatId.trim() : "";
      if (!chatId) return textResult("chat_stop requires a non-empty chatId.", true);
      try {
        const r = await ctx.control.stop(chatId, { archive: args.archive === true });
        const did = [
          r.interrupted ? "interrupted its running turn" : "it had no running turn to interrupt",
          ...(r.archived ? ["it is archived"] : []),
        ].join("; ");
        return textResult(`${r.title} — ${r.chatId}: ${did}.
${JSON.stringify(r)}`);
      } catch (err) {
        return textResult(`Could not stop ${chatId}: ${err instanceof Error ? err.message : String(err)}`, true);
      }
    },
  );

  const personaList = tool(
    "persona_list",
    "The PERSONAS a new chat can be started as — each one's id (what spawn_chat's " +
      "personaId takes) and its display name. A persona is an opt-in role (the product " +
      "owner, the sceptical reviewer) layered on a chat's instructions; it never changes " +
      "the model or permissions. Pass the project you will spawn into: a project can " +
      "define its own personas and override the shared ones, so the list differs by project.",
    {
      project: z
        .string()
        .optional()
        .describe("Project id or exact name. Omit for the personas every project shares."),
    },
    async (args): Promise<CallToolResult> => {
      if (!ctx.personas) {
        return textResult("The persona_list tool is not available in this session.", true);
      }
      const project = typeof args.project === "string" ? args.project.trim() || undefined : undefined;
      try {
        const { project: target, personas } = await ctx.personas.list(project);
        const where = target ? `in ${target.name} (${target.id})` : "shared by every project";
        const lines = personas.map((p) => `  • ${p.id} — ${p.name} (${p.scope})`);
        return textResult(
          `Personas ${where} (${personas.length}):\n` +
            (lines.length ? lines.join("\n") : "  (none)") +
            (personas.length ? "\nPass the id as spawn_chat's personaId." : "") +
            (target ? "" : "\nA project can add its own — pass `project` to include them.") +
            `\n${JSON.stringify({ project: target, personas })}`,
        );
      } catch (err) {
        return textResult(`Could not list personas: ${err instanceof Error ? err.message : String(err)}`, true);
      }
    },
  );

  const eventsPoll = tool(
    "events_poll",
    "Poll Dispatch's EVENT FEED — what happened since you last looked, oldest first: " +
      "chat.settled (a chat finished its turn and stayed at rest), pr.opened / pr.merged / " +
      "pr.closed, attention.raised / attention.resolved (the human-needed queue). Pass the " +
      "`nextCursor` from the previous call as `cursor` and you never miss or repeat an event, " +
      "even across a server restart. With no cursor you get the newest page and a cursor to " +
      "continue from. Needs no chat of your own.",
    {
      cursor: z.string().optional().describe("nextCursor from your previous poll (an event id)."),
      since: z
        .string()
        .optional()
        .describe("Only events at/after this time: epoch ms, or ISO 8601 with an offset. Ignored when `cursor` is given."),
      limit: z.number().int().min(1).max(INTEGRATION_EVENT_PAGE_MAX).optional().describe(
        `Page size (default ${INTEGRATION_EVENT_PAGE_DEFAULT}, max ${INTEGRATION_EVENT_PAGE_MAX}).`,
      ),
      types: z.array(z.enum(INTEGRATION_EVENT_TYPES)).optional().describe("Only these event types."),
      project: z.string().optional().describe("Only events in this project (id)."),
      chatId: z.string().optional().describe("Only events about this chat."),
    },
    async (args): Promise<CallToolResult> => {
      if (!ctx.events) return textResult("The events_poll tool is not available in this session.", true);
      let since: number | undefined;
      if (typeof args.since === "string" && args.since.trim()) {
        const raw = args.since.trim();
        since = /^\d+$/.test(raw) ? Number(raw) : Date.parse(raw);
        if (!Number.isFinite(since)) {
          return textResult(`"${raw}" is not a time — pass epoch ms or ISO 8601, e.g. 2026-10-29T14:00:00-05:00.`, true);
        }
      }
      try {
        const page = await ctx.events.poll({
          ...(args.cursor?.trim() ? { cursor: args.cursor.trim() } : {}),
          ...(since !== undefined ? { since } : {}),
          ...(args.limit ? { limit: args.limit } : {}),
          ...(args.types?.length ? { types: args.types } : {}),
          ...(args.project?.trim() ? { project: args.project.trim() } : {}),
          ...(args.chatId?.trim() ? { chatId: args.chatId.trim() } : {}),
        });
        const lines = page.events.map(renderFeedEvent);
        return textResult(
          `${page.events.length} event${page.events.length === 1 ? "" : "s"}` +
            (page.hasMore ? " (more waiting — poll again with nextCursor)" : "") +
            (page.gap ? "\nSome events before this page were pruned (older than the retention window)." : "") +
            (lines.length ? `\n${lines.join("\n")}` : "") +
            `\nnextCursor: ${page.nextCursor}\n${JSON.stringify(page)}`,
        );
      } catch (err) {
        return textResult(`Could not poll events: ${err instanceof Error ? err.message : String(err)}`, true);
      }
    },
  );

  return { chatSummarize, chatStop, personaList, eventsPoll };
}
