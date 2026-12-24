/**
 * The read-only look at what other chats did and how other projects are set up:
 * `chat_find`, `chat_read`, `project_info` and `project_list`. The reads live
 * in services/inspect.ts and their rendering in services/inspect-render.ts.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import { renderFind, renderProject, renderProjectList, renderRead } from "../inspect-render.js";
import type {
  FindChatsQuery,
  FindChatsResult,
  InspectInstance,
  ProjectInfoQuery,
  ProjectInfoResult,
  ProjectListEntry,
  ReadChatQuery,
  ReadChatResult,
} from "../inspect.js";
import { textResult } from "./tool-result.js";
import { tool } from "./tool-kit.js";
import type { ManagerMcpContext } from "./manager-mcp.js";

/**
 * Read-only inspection of OTHER chats, their images, and project config.
 *
 * Every method is a pure read — there is deliberately no write path on this
 * binding, so `chat_find`/`chat_read`/`project_info` cannot disturb a chat the
 * human is watching no matter how they're called.
 */
export interface ManagerMcpInspect {
  findChats(q: FindChatsQuery): Promise<FindChatsResult>;
  readChat(q: ReadChatQuery): Promise<ReadChatResult>;
  /** Project resolution falls back to the CALLER's project when none is named. */
  projectInfo(q: ProjectInfoQuery): Promise<ProjectInfoResult>;
  /** Every real project at a glance — see `InspectService.projectList`. */
  projectList(instance?: InspectInstance): Promise<ProjectListEntry[]>;
}

/**
 * Parse a time bound as either a relative age (`30m`, `6h`, `7d`, `2w`) or an
 * absolute date the `Date` constructor understands. Relative comes first because
 * "what happened since yesterday" is the question that actually gets asked, and
 * making the agent compute an epoch for it invites off-by-a-timezone answers.
 * Returns undefined for anything unparseable — the filter is then simply not
 * applied, which is the safe direction for a search.
 */
export function parseTimeBound(value: string | undefined, now: number): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  const rel = /^(\d+(?:\.\d+)?)\s*(m|h|d|w)$/i.exec(trimmed);
  if (rel) {
    const n = Number(rel[1]);
    const unit = rel[2]!.toLowerCase();
    const ms = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[unit]!;
    return now - n * ms;
  }
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? undefined : parsed;
}

export function createInspectTools(ctx: ManagerMcpContext) {
  /* ------------------------------------------------------------ inspection
   * Acquiring context on work that happened in ANOTHER chat used to mean asking
   * the human to paste it. These three read the store directly: find the chat,
   * read what it decided, and pull the project's config — all read-only, so
   * they're safe to reach for without checking first. */

  const inspectInstance = z
    .enum(["self", "stable"])
    .optional()
    .describe(
      "Which instance's data to read. Omit for this server's own store (the " +
        "normal case). 'stable' reads the INSTALLED app's store — use it only " +
        "from a dev server that needs to see production chats.",
    );

  const chatFind = tool(
    "chat_find",
    "Search ACROSS every chat in the store and get back the few that matter, best " +
      "match first — the fast way to answer \"which chat was that\" or \"has anyone hit this " +
      "error before\". `query` is matched against transcript CONTENT (and titles), so " +
      "a file path, an error string or a PR number all work. Matching is by WORDS, not " +
      "exact text: punctuation, word order and inflections don't matter, and titles " +
      "forgive a typo. Returns each hit as a one-line snippet with a 0–1 score, the " +
      "chat id and row id, which feed straight into " +
      "`chat_read`. Filter with `project`/`since` to keep a broad query fast. A search " +
      "too big for one call stops at a scan budget and returns a `cursor`: call again " +
      "with the same arguments plus that cursor to search the older chats. This is a " +
      "read — it never touches a running chat.",
    {
      query: z
        .string()
        .optional()
        .describe(
          "Text to look for inside transcripts. A transcript row matches when it has " +
            "every significant word (any order, any punctuation between); a title " +
            "matches on most of them. Not regex. Omit to just list chats matching the filters.",
        ),
      match: z
        .enum(["similar", "exact"])
        .optional()
        .describe(
          "'similar' (default): word-based, ranked by score. 'exact': case-insensitive " +
            "substring only, newest first — for an exact error string where near-misses are noise.",
        ),
      minScore: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe("Drop hits scoring below this (0–1). Default 0.65 for titles, 0.5 for transcript rows."),
      project: z
        .string()
        .optional()
        .describe("Project id, or part of its name (case-insensitive)."),
      since: z
        .string()
        .optional()
        .describe(
          "Only chats active since then: a relative age like '6h', '7d', '2w', or a date.",
        ),
      before: z.string().optional().describe("Only chats active BEFORE then (same formats)."),
      status: z
        .string()
        .optional()
        .describe(
          "Only chats in this status: idle, queued, running, waiting, awaiting-input, done, failed, error.",
        ),
      blockedOnHuman: z
        .boolean()
        .optional()
        .describe(
          "true: only chats blocked on the human — a permission prompt or a question is waiting " +
            "(see attention_list for what). false: only chats that are not.",
        ),
      unmerged: z
        .boolean()
        .optional()
        .describe(
          "true: only chats with at least one PR not seen to merge or close (state open, or unknown before the " +
            "registry has polled it). Each hit lists its PRs' state and CI.",
        ),
      schedule: z
        .string()
        .optional()
        .describe(
          "Only runs of this scheduled chat (its id — the file stem under `.dispatch/schedules/`). " +
            "A scheduled run uses this to find what its earlier runs did; pair with `project`.",
        ),
      archived: z.boolean().optional().describe("Include archived chats (default false)."),
      kinds: z
        .array(z.string())
        .optional()
        .describe(
          "Row kinds to search. Default ['user','assistant'] — the conversation. Add " +
            "'tool_use'/'tool_result' to search what tools actually did (file paths, " +
            "commands, output), which is much slower but finds things the prose never names.",
        ),
      limit: z.number().optional().describe("Max chats to return (default 20)."),
      hitsPerChat: z.number().optional().describe("Max snippets per chat (default 3)."),
      cursor: z
        .string()
        .optional()
        .describe(
          "Continue a search: the cursor the previous call returned. Pass the same query " +
            "and filters with it.",
        ),
      instance: inspectInstance,
    },
    async (args): Promise<CallToolResult> => {
      if (!ctx.inspect) {
        return textResult("Chat inspection is not available in this session.", true);
      }
      const now = ctx.now?.() ?? Date.now();
      // A bound that does not parse is an error, not "no bound": silently
      // dropping `since: "yesterday"` searched ALL history and looked like an answer.
      const since = parseTimeBound(args.since, now);
      const before = parseTimeBound(args.before, now);
      for (const [name, raw, parsed] of [["since", args.since, since], ["before", args.before, before]] as const) {
        if (raw?.trim() && parsed === undefined) {
          return textResult(
            `chat_find: ${name} "${raw}" is not a time. Use a relative age ('30m', '6h', '7d', '2w') ` +
              "or a date ('2026-10-29', '2026-10-29T14:00:00-05:00').",
            true,
          );
        }
      }
      try {
        const result = await ctx.inspect.findChats({
          query: args.query,
          match: args.match,
          minScore: args.minScore,
          project: args.project,
          status: args.status?.trim() || undefined,
          blockedOnHuman: args.blockedOnHuman,
          unmerged: args.unmerged,
          schedule: args.schedule?.trim() || undefined,
          archived: args.archived,
          since,
          before,
          kinds: args.kinds,
          limit: args.limit,
          hitsPerChat: args.hitsPerChat,
          cursor: args.cursor?.trim() || undefined,
          instance: args.instance,
        });
        return textResult(renderFind(result, args.query));
      } catch (err) {
        return textResult(
          `Could not search chats: ${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
    },
  );

  const chatRead = tool(
    "chat_read",
    "Read ONE chat's transcript. Three views: 'digest' (default) is the catch-up — " +
      "what the human asked in their own words, the errors, the latest activity, and " +
      "every image; 'grep' finds `query` inside just this chat; 'messages' pages the " +
      "raw rows. Images come back as ABSOLUTE PATHS — read them with the file tools to " +
      "actually see a screenshot the other chat took. Page long transcripts with " +
      "`beforeId` (the oldest row id shown) rather than raising `limit`.",
    {
      chatId: z.string().describe("The chat's id, as reported by `chat_find`."),
      view: z
        .enum(["digest", "messages", "grep"])
        .optional()
        .describe("digest = catch up (default); grep = search inside; messages = raw rows."),
      query: z.string().optional().describe("Required for view 'grep': text to find."),
      kinds: z
        .array(z.string())
        .optional()
        .describe(
          "Restrict rows to these kinds: user, assistant, tool_use, tool_result, " +
            "result, system, permission, task_status, notice.",
        ),
      limit: z.number().optional().describe("Max rows (default 30 digest / 60 otherwise)."),
      beforeId: z.string().optional().describe("Page backwards: rows before this row id."),
      afterId: z.string().optional().describe("Page forwards: rows after this row id."),
      full: z
        .boolean()
        .optional()
        .describe("Keep tool payloads verbatim instead of clipping them. Expensive."),
      fullText: z
        .boolean()
        .optional()
        .describe(
          "Print user and assistant messages WHOLE instead of a 600-character preview — what was " +
            "actually said. Tool payloads stay clipped, so this is far cheaper than `full`.",
        ),
      instance: inspectInstance,
    },
    async (args): Promise<CallToolResult> => {
      if (!ctx.inspect) {
        return textResult("Chat inspection is not available in this session.", true);
      }
      if (args.view === "grep" && !args.query?.trim()) {
        return textResult("view: 'grep' needs a `query` to search for.", true);
      }
      try {
        const result = await ctx.inspect.readChat({
          chatId: args.chatId,
          view: args.view,
          query: args.query,
          kinds: args.kinds,
          limit: args.limit,
          beforeId: args.beforeId,
          afterId: args.afterId,
          full: args.full,
          fullText: args.fullText,
          instance: args.instance,
        });
        return textResult(renderRead(result, { fullText: Boolean(args.fullText || args.full) }));
      } catch (err) {
        return textResult(
          `Could not read that chat: ${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
    },
  );

  const projectInfo = tool(
    "project_info",
    "Everything Dispatch knows about a project in one call: its repo path, workflow " +
      "profile and default branch, the committable `.dispatch/` config (instructions, " +
      "agents, modes, skills, MCP servers) with any config ERRORS, its subApps and " +
      "ports, optionally its durable memory index, and its most recent chats. Use it " +
      "before working in an unfamiliar project instead of reading its config files one " +
      "at a time. Omit `project` to describe this chat's own.",
    {
      project: z
        .string()
        .optional()
        .describe("Project id or part of its name. Omit for this chat's own project."),
      memory: z
        .boolean()
        .optional()
        .describe("Include the project's memory index (one line per recorded fact)."),
      chats: z.number().optional().describe("How many recent chats to list (default 5)."),
      instance: inspectInstance,
    },
    async (args): Promise<CallToolResult> => {
      if (!ctx.inspect) {
        return textResult("Chat inspection is not available in this session.", true);
      }
      try {
        const result = await ctx.inspect.projectInfo({
          project: args.project,
          memory: args.memory,
          chats: args.chats,
          instance: args.instance,
        });
        return textResult(renderProject(result));
      } catch (err) {
        return textResult(
          `Could not describe that project: ${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
    },
  );

  const projectList = tool(
    "project_list",
    "Every project on this install at a glance — repo path, workflow profile, trunk, " +
      "its sub-apps and MCP servers BY NAME, how much config it carries and how " +
      "recently it was worked in. One call instead of project_info per project: use it " +
      "to find WHICH project has the thing you are after (a Playwright MCP, a dev " +
      "server, a skill), then project_info that one for the detail.",
    { instance: inspectInstance },
    async (args): Promise<CallToolResult> => {
      if (!ctx.inspect) {
        return textResult("Chat inspection is not available in this session.", true);
      }
      try {
        return textResult(renderProjectList(await ctx.inspect.projectList(args.instance)));
      } catch (err) {
        return textResult(
          `Could not list projects: ${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
    },
  );

  return { chatFind, chatRead, projectInfo, projectList };
}
