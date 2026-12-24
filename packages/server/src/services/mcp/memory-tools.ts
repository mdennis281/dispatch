/**
 * The `dispatch-memory` tools — the write surface (`remember`, `recall`,
 * `forget`) and the exhaustive reads used to curate the store. The store is
 * services/memory.ts.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import { MemoryTypeSchema, type ProjectMemory } from "@dispatch/shared";
import { clampBody, type MemoryGrepMatch, type MemoryInventoryEntry } from "../memory.js";
import type { MemoryHistoryResult } from "../memory-history.js";
import { textResult } from "./tool-result.js";
import { tool } from "./tool-kit.js";
import type { ManagerMcpContext } from "./manager-mcp.js";

/**
 * The narrow project-memory surface the manager MCP needs — already bound to the
 * session's project by the broker, so the agent just names the fact. Omitted when
 * the session has no project (then the `remember` / `recall` / `forget` tools
 * aren't offered).
 */
export interface ManagerMcpMemory {
  remember(input: {
    name: string;
    description: string;
    type: "user" | "feedback" | "project" | "reference";
    body: string;
  }): Promise<ProjectMemory>;
  recall(
    query?: string,
    opts?: { type?: "user" | "feedback" | "project" | "reference" },
  ): Promise<{ index: string; matches: ProjectMemory[] }>;
  forget(name: string): Promise<boolean>;
  /**
   * Pre-existing memories that closely resemble a `remember` candidate — powers
   * the dedup nudge (consolidate instead of accumulating a second copy). Bound to
   * the session's project by the broker. Best-effort; may be omitted on older
   * wiring, so callers must treat it as optional.
   */
  findSimilar?(
    candidate: { name: string; description?: string; body?: string },
    /** Widen/narrow the sweep. Omitted → the dedup nudge's own defaults. */
    opts?: { threshold?: number; limit?: number },
  ): Promise<Array<{ name: string; description: string; similarity: number }>>;
  /**
   * The CURATION half of the memory surface, backing `memory_list` /
   * `memory_search` / `memory_history`. Separate from remember/recall/forget
   * because those answer "what should I know right now" (fuzzy, ranked, bounded)
   * while these answer "what is in this store and does it still belong"
   * (exhaustive, exact, with the age and usage signals attached).
   *
   * All optional so older wiring — and every existing test stub — keeps working;
   * a missing one reports itself unavailable rather than breaking the tool.
   */
  inventory?(opts: {
    type?: "user" | "feedback" | "project" | "reference";
    prefix?: string;
    names?: readonly string[];
  }): Promise<MemoryInventoryEntry[]>;
  grep?(opts: {
    pattern: string;
    regex?: boolean;
    caseSensitive?: boolean;
    field?: "name" | "description" | "body";
    limit?: number;
  }): Promise<{
    matches: MemoryGrepMatch[];
    truncated: boolean;
    timedOut?: boolean;
    scanned: number;
  }>;
  /** One memory by exact name — no ranking, no near-misses. */
  read?(name: string): Promise<ProjectMemory | null>;
  history?(opts: { name?: string; limit?: number }): Promise<MemoryHistoryResult>;
}

/* --------------------------------------------------- memory inventory rendering */

/**
 * The curation signals for one memory, on one line: what it costs, when it was
 * last written, whether anything has ever retrieved it, and who links to it.
 *
 * `never retrieved` is called out explicitly rather than shown as `0/0` because
 * it's the single most load-bearing signal in the whole row — and the one most
 * easily misread as "delete me". It isn't: the telemetry only counts accesses
 * since the stats file existed, so a never-retrieved memory is a CANDIDATE for
 * review, not a verdict.
 */
function inventoryLine(m: MemoryInventoryEntry): string {
  const bits = [`${m.type}`, `${m.chars} chars`];
  if (m.updatedAt) bits.push(new Date(m.updatedAt).toISOString().slice(0, 10));
  bits.push(
    m.surfaced === 0 && m.recalled === 0
      ? "never retrieved"
      : `${m.recalled} recalled / ${m.surfaced} surfaced`,
  );
  if (m.links.length) bits.push(`→ ${m.links.join(" ")}`);
  if (m.backlinks.length) bits.push(`← ${m.backlinks.join(" ")}`);
  return bits.join(" · ");
}

/** Order an inventory by the axis the caller is curating along. */
function sortInventory(
  rows: readonly MemoryInventoryEntry[],
  sort: "name" | "recent" | "oldest" | "size" | "unused",
): MemoryInventoryEntry[] {
  const byName = (a: MemoryInventoryEntry, b: MemoryInventoryEntry) =>
    a.name.localeCompare(b.name);
  const out = [...rows];
  switch (sort) {
    case "recent":
      return out.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || byName(a, b));
    case "oldest":
      // Undated files are the OLDEST thing in the store — they predate the
      // `updatedAt` frontmatter entirely — so they sort first, not last.
      return out.sort(
        (a, b) => (a.updatedAt ?? 0) - (b.updatedAt ?? 0) || byName(a, b),
      );
    case "size":
      return out.sort((a, b) => b.chars - a.chars || byName(a, b));
    case "unused": {
      // Same weighting as the ranking tie-break: an explicit recall is worth
      // more than a proactive surface, so least-useful-first means least of both.
      const score = (m: MemoryInventoryEntry) => m.recalled * 2 + m.surfaced;
      return out.sort((a, b) => score(a) - score(b) || (a.updatedAt ?? 0) - (b.updatedAt ?? 0) || byName(a, b));
    }
    default:
      return out.sort(byName);
  }
}

export function createMemoryTools(ctx: ManagerMcpContext) {
  const remember = tool(
    "remember",
    "Record a DURABLE fact about THIS project that should survive across chats — a " +
      "user preference, a correction/lesson, an architecture decision, or a pointer " +
      "to reference material. Reach for this WHENEVER you learn something you'd want " +
      "a future session to know without being re-told: it's saved to the project's " +
      "shared memory, listed in its index, and the relevant ones are auto-surfaced " +
      "in later turns. Keep each memory ONE focused fact. Reuse the same `name` to " +
      "UPDATE (it overwrites). Keep `description` to one line; put detail in `body`.",
    {
      name: z
        .string()
        .describe("Short kebab-case identity, e.g. 'deploy-runbook'. Reusing it overwrites."),
      description: z
        .string()
        .describe(
          "One-line summary — this is the retrieval signal shown in the index and " +
            "matched against future turns, so make it specific and searchable.",
        ),
      type: MemoryTypeSchema.describe(
        "user = a durable preference; feedback = a correction/lesson; project = a " +
          "codebase/architecture fact; reference = a pointer to docs/material.",
      ),
      body: z
        .string()
        .describe(
          "The full fact, in markdown. For feedback/project, follow it with a **Why:** " +
            "line so the rationale survives. Link related memories with [[their-name]].",
        ),
    },
    async (args): Promise<CallToolResult> => {
      if (!ctx.memory) {
        return textResult("Project memory is not available in this session.", true);
      }
      const name = typeof args.name === "string" ? args.name.trim() : "";
      if (!name) return textResult("remember requires a non-empty name.", true);
      try {
        const description = typeof args.description === "string" ? args.description : "";
        const body = typeof args.body === "string" ? args.body : "";
        const memory = await ctx.memory.remember({ name, description, type: args.type, body });

        // Dedup nudge: if this closely resembles an existing (differently-named)
        // memory, the fact was likely already recorded — steer toward consolidating
        // rather than accumulating a near-duplicate. Best-effort; never blocks the
        // save that already succeeded.
        let nudge = "";
        try {
          const similar =
            (await ctx.memory.findSimilar?.({ name: memory.name, description, body })) ?? [];
          if (similar.length) {
            const list = similar
              .map((s) => `\`${s.name}\` (${Math.round(s.similarity * 100)}% similar)`)
              .join(", ");
            nudge =
              `\n\n⚠️ This looks like it may duplicate existing memory: ${list}. ` +
              "If it's the SAME fact, consolidate to keep memory lean — fold the detail " +
              `into one and \`forget\` the other (reuse a name to overwrite). If "${memory.name}" ` +
              "is genuinely distinct, ignore this.";
          }
        } catch {
          /* dedup hint is best-effort — a lookup failure never fails the remember */
        }

        return textResult(
          `Remembered "${memory.name}" (${memory.type}). It's saved to project memory ` +
            "and will be injected into future sessions. Use recall to read it back." +
            nudge,
        );
      } catch (err) {
        return textResult(
          `Could not record that memory: ${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
    },
  );

  const recall = tool(
    "recall",
    "Look up this project's durable memory. With no query you get the index (one " +
      "line per memory); with a query you get the FULL body of the most RELEVANT " +
      "memories, ranked (plus any they `[[link]]` to) — use it to pull a fact on " +
      "demand. Confidently-relevant memories are already surfaced in full as you " +
      "work, but weaker matches are offered as just a name + one-line description: " +
      "pass such a name as the query to read the whole thing. Also call this to dig " +
      "deeper, or when you need a fact that wasn't surfaced at all.",
    {
      query: z
        .string()
        .optional()
        .describe("Optional search term; omit to just list the memory index."),
      type: MemoryTypeSchema.optional().describe(
        "Optionally restrict to one kind: user | feedback | project | reference.",
      ),
    },
    async (args): Promise<CallToolResult> => {
      if (!ctx.memory) {
        return textResult("Project memory is not available in this session.", true);
      }
      const query = typeof args.query === "string" ? args.query.trim() : "";
      const type = args.type;
      try {
        const { index, matches } = await ctx.memory.recall(query || undefined, { type });
        if (!query) return textResult(index);
        if (!matches.length) {
          return textResult(`No memories matched "${query}".\n\n${index}`);
        }
        // Render within a total char budget so a broad query over a large memory
        // store can never exceed the MCP tool-result token cap. Bodies are clamped
        // individually; once the budget runs out the rest are listed by name only.
        const MAX_TOTAL = 24000;
        const MAX_BODY = 5000;
        const sections: string[] = [];
        const omitted: string[] = [];
        let budget = MAX_TOTAL;
        for (const m of matches) {
          const linked = (m as { linked?: boolean }).linked ? " — linked" : "";
          const head = `### ${m.name} (${m.type})${linked}\n${m.description}`;
          const section = `${head}\n\n${clampBody(m.body, MAX_BODY)}`;
          if (section.length <= budget) {
            sections.push(section);
            budget -= section.length;
          } else {
            omitted.push(m.name);
          }
        }
        const tail = omitted.length
          ? `\n\n---\n\n_${omitted.length} more match(es) omitted to stay within the size limit: ` +
            `${omitted.join(", ")}. Narrow your query or recall by name/type._`
          : "";
        return textResult(
          `${matches.length} match(es) for "${query}":\n\n${sections.join("\n\n---\n\n")}${tail}`,
        );
      } catch (err) {
        return textResult(
          `Could not recall memory: ${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
    },
  );

  const forget = tool(
    "forget",
    "Delete a durable project memory by name. Use when a recorded fact is wrong or " +
      "no longer relevant so it stops being injected into future sessions.",
    {
      name: z.string().describe("The memory's name (as shown by recall)."),
    },
    async (args): Promise<CallToolResult> => {
      if (!ctx.memory) {
        return textResult("Project memory is not available in this session.", true);
      }
      const name = typeof args.name === "string" ? args.name.trim() : "";
      if (!name) return textResult("forget requires a non-empty name.", true);
      try {
        const removed = await ctx.memory.forget(name);
        return removed
          ? textResult(`Forgot memory "${name}".`)
          : textResult(`No memory named "${name}" to forget.`, true);
      } catch (err) {
        return textResult(
          `Could not forget that memory: ${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
    },
  );

  /* ------------------------------------------------------- memory curation
   * `recall` is built for an agent mid-task: fuzzy, ranked, and deliberately
   * bounded to the few facts most relevant right now. That is exactly wrong for
   * curating the store, where the questions are exhaustive rather than
   * best-effort — "show me all 141 with their age and usage", "which ones still
   * mention `taskkill`", "when was this written and what else was retired". Each
   * of those has ONE correct answer, and a relevance ranking that returns the
   * best six actively hides it. Hence a separate read surface. */

  const memoryList = tool(
    "memory_list",
    "Inventory this project's durable memories with the signals that decide whether " +
      "each still belongs: size, last write, how often it's actually been retrieved, " +
      "and its `[[link]]` neighbours in both directions. Unlike `recall` this is " +
      "EXHAUSTIVE and unranked — use it to audit or curate the store, not to look up " +
      "a fact. `sort: 'unused'` surfaces prune candidates; `sort: 'oldest'` surfaces " +
      "what may have gone stale.",
    {
      type: MemoryTypeSchema.optional().describe(
        "Restrict to one kind: user | feedback | project | reference.",
      ),
      prefix: z
        .string()
        .optional()
        .describe("Only names starting with this, e.g. 'steam' for the steam-* area."),
      names: z
        .array(z.string())
        .optional()
        .describe("Only these exact memories — the way to read a known set in one call."),
      sort: z
        .enum(["name", "recent", "oldest", "size", "unused"])
        .optional()
        .describe(
          "name (default) | recent (newest first) | oldest | size (biggest first) | " +
            "unused (never-recalled and least-used first).",
        ),
      includeBody: z
        .boolean()
        .optional()
        .describe("Include each full body. Costly over a whole store — pair with names/prefix."),
      limit: z.number().int().positive().optional().describe("Max rows (default 200)."),
    },
    async (args): Promise<CallToolResult> => {
      if (!ctx.memory?.inventory) {
        return textResult("Memory inventory is not available in this session.", true);
      }
      try {
        const rows = await ctx.memory.inventory({
          ...(args.type ? { type: args.type } : {}),
          ...(args.prefix ? { prefix: args.prefix } : {}),
          ...(args.names?.length ? { names: args.names } : {}),
        });
        if (!rows.length) return textResult("No memories match that filter.");

        const sorted = sortInventory(rows, args.sort ?? "name");
        const limit = Math.max(1, Math.min(500, args.limit ?? 200));
        const shown = sorted.slice(0, limit);
        const header =
          `${rows.length} memor${rows.length === 1 ? "y" : "ies"}` +
          (shown.length < sorted.length ? ` (showing ${shown.length})` : "") +
          `, sorted by ${args.sort ?? "name"}:`;

        if (args.includeBody) {
          // Budgeted the same way `recall` is — a whole store with bodies would
          // blow the tool-result cap, and a silent clip reads as "that's all".
          const MAX_TOTAL = 24000;
          const sections: string[] = [];
          const omitted: string[] = [];
          let budget = MAX_TOTAL;
          for (const m of shown) {
            const section = `### ${m.name} (${m.type})\n${inventoryLine(m)}\n${
              m.description
            }\n\n${clampBody(m.body, 4000)}`;
            if (section.length <= budget) {
              sections.push(section);
              budget -= section.length;
            } else omitted.push(m.name);
          }
          const tail = omitted.length
            ? `\n\n---\n\n_${omitted.length} body/bodies omitted to stay within the size ` +
              `limit: ${omitted.join(", ")}. Narrow with names/prefix._`
            : "";
          return textResult(`${header}\n\n${sections.join("\n\n---\n\n")}${tail}`);
        }

        // Even one line per memory adds up: a 300-fact store with long
        // descriptions and dense link lists clears the tool-result cap on its
        // own, and a listing that silently stops reads as "that's the store".
        const MAX_TOTAL = 24000;
        const lines: string[] = [];
        let budget = MAX_TOTAL;
        let dropped = 0;
        for (const m of shown) {
          const line = `- \`${m.name}\` — ${inventoryLine(m)}\n  ${m.description}`;
          if (line.length > budget) {
            dropped = shown.length - lines.length;
            break;
          }
          lines.push(line);
          budget -= line.length;
        }
        const tail = dropped
          ? `\n\n_${dropped} more row(s) omitted to stay within the size limit. ` +
            "Narrow with `type`/`prefix`, or page with `limit`._"
          : "";
        return textResult(`${header}\n\n${lines.join("\n")}${tail}`);
      } catch (err) {
        return textResult(
          `Could not list memory: ${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
    },
  );

  const memorySearch = tool(
    "memory_search",
    "Find EVERY memory containing a literal string (or regex) — the exact-match " +
      "counterpart to `recall`'s fuzzy ranking. Returns one hit per matching line " +
      "with its location, so you get evidence rather than whole bodies. Use it when " +
      "the question is 'which memories still mention X' and a partial answer would " +
      "be wrong: auditing a renamed API, a retired tool, a path that moved.",
    {
      pattern: z.string().describe("Literal substring by default; a JS regex with regex: true."),
      regex: z.boolean().optional().describe("Treat the pattern as a regular expression."),
      caseSensitive: z.boolean().optional().describe("Default false — matching ignores case."),
      field: z
        .enum(["name", "description", "body"])
        .optional()
        .describe("Restrict to one field; default searches all three."),
      limit: z.number().int().positive().optional().describe("Max hits (default 100)."),
    },
    async (args): Promise<CallToolResult> => {
      if (!ctx.memory?.grep) {
        return textResult("Memory search is not available in this session.", true);
      }
      try {
        const { matches, truncated, timedOut, scanned } = await ctx.memory.grep({
          pattern: args.pattern,
          ...(args.regex === undefined ? {} : { regex: args.regex }),
          ...(args.caseSensitive === undefined ? {} : { caseSensitive: args.caseSensitive }),
          ...(args.field ? { field: args.field } : {}),
          ...(args.limit === undefined ? {} : { limit: args.limit }),
        });
        if (!matches.length) {
          return textResult(`No memory matches ${JSON.stringify(args.pattern)} (${scanned} scanned).`);
        }
        // Grouped by memory: the useful reading is "these 4 facts mention it",
        // not a flat list where one memory's six lines look like six memories.
        const byName = new Map<string, MemoryGrepMatch[]>();
        for (const m of matches) {
          const list = byName.get(m.name);
          if (list) list.push(m);
          else byName.set(m.name, [m]);
        }
        const blocks = [...byName.entries()].map(([name, hits]) => {
          const type = hits[0]?.type ?? "project";
          const lines = hits.map(
            (h) => `  ${h.field}${h.line ? `:${h.line}` : ""} — ${h.text}`,
          );
          return `\`${name}\` (${type})\n${lines.join("\n")}`;
        });
        // A timed-out scan is NOT a complete answer, and this tool's whole
        // value is that its answer is exhaustive — so say which kind of
        // incomplete it is rather than letting it read as "that's all of them".
        const tail = timedOut
          ? "\n\n_⚠ The scan hit its time budget and stopped early — this is a PARTIAL " +
            "result. A `regex: true` pattern that backtracks is the usual cause; a literal " +
            "search over this store should be instant._"
          : truncated
            ? "\n\n_Result truncated — raise `limit` or narrow the pattern._"
            : "";
        return textResult(
          `${matches.length} hit(s) in ${byName.size} memor${byName.size === 1 ? "y" : "ies"} ` +
            `(${scanned} scanned):\n\n${blocks.join("\n\n")}${tail}`,
        );
      } catch (err) {
        return textResult(
          `Could not search memory: ${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
    },
  );

  const memoryHistory = tool(
    "memory_history",
    "Read the git history of this project's memory: when a fact was first written, " +
      "how often it's been rewritten since, and — with no `name` — which memories " +
      "were DELETED and when. Check this before retiring a fact (was it just " +
      "written?) and before adding one (was it deliberately retired already?). A " +
      "memory's `updatedAt` only tells you the last write; this tells you the shape " +
      "of the argument behind it.",
    {
      name: z
        .string()
        .optional()
        .describe("One memory's history (follows renames). Omit for the whole memory dir."),
      limit: z.number().int().positive().optional().describe("Max commits (default 20)."),
    },
    async (args): Promise<CallToolResult> => {
      if (!ctx.memory?.history) {
        return textResult("Memory history is not available in this session.", true);
      }
      try {
        const res: MemoryHistoryResult = await ctx.memory.history({
          ...(args.name ? { name: args.name } : {}),
          ...(args.limit === undefined ? {} : { limit: args.limit }),
        });
        if (!res.available) {
          return textResult(`No memory history available: ${res.reason ?? "unknown reason"}`);
        }
        if (!res.commits.length) {
          return textResult(res.reason ?? "No commits touch this memory yet.");
        }
        const lines = res.commits.map((c) => {
          const when = c.date.slice(0, 10) || c.date;
          const head = `${when}  ${c.sha.slice(0, 8)}  ${c.subject}`;
          if (!c.files.length) return head;
          const files = c.files
            .filter((f) => f.name !== "MEMORY") // the generated index churns every commit
            .map((f) => (f.from ? `${f.kind} ${f.from}→${f.name}` : `${f.kind} ${f.name}`));
          return files.length ? `${head}\n    ${files.join(", ")}` : head;
        });
        const scope = args.name ? `\`${args.name}\`` : "the memory dir";
        return textResult(`${res.commits.length} commit(s) touching ${scope}:\n\n${lines.join("\n")}`);
      } catch (err) {
        return textResult(
          `Could not read memory history: ${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
    },
  );

  const memorySimilar = tool(
    "memory_similar",
    "Find memories that look like the SAME FACT as a given one (or as a passage of " +
      "text) — the duplicate detector behind the `remember` nudge, callable " +
      "directly. Scores blended name/description/body overlap. Use it to confirm a " +
      "suspected duplicate before merging, and to sweep for near-duplicates a " +
      "keyword search would miss because the two copies share no vocabulary in " +
      "their names.",
    {
      name: z.string().optional().describe("Compare against this existing memory."),
      text: z
        .string()
        .optional()
        .describe("Compare against arbitrary text instead (e.g. a draft you're about to save)."),
      threshold: z
        .number()
        .optional()
        .describe("Minimum similarity 0–1. Default 0.35; drop to ~0.25 to sweep wider."),
      limit: z.number().int().positive().optional().describe("Max matches (default 5)."),
    },
    async (args): Promise<CallToolResult> => {
      if (!ctx.memory?.findSimilar) {
        return textResult("Memory similarity is not available in this session.", true);
      }
      const name = typeof args.name === "string" ? args.name.trim() : "";
      const text = typeof args.text === "string" ? args.text.trim() : "";
      if (!name && !text) {
        return textResult("memory_similar needs either a `name` or some `text`.", true);
      }
      try {
        let candidate: { name: string; description?: string; body?: string };
        if (name) {
          const existing = await ctx.memory.read?.(name);
          if (!existing) return textResult(`No memory named "${name}".`, true);
          candidate = {
            name: existing.name,
            description: existing.description,
            body: existing.body,
          };
        } else {
          // A free-text probe has no name/description of its own, and the blend
          // weights name at 0.45 — leaving those empty would cap every score at
          // 0.55 and hide real duplicates under any sane threshold. Comparing the
          // text against all three fields is the honest reading of "how much does
          // this passage overlap with that memory".
          candidate = { name: text, description: text, body: text };
        }
        const threshold = typeof args.threshold === "number" ? args.threshold : 0.35;
        const limit = Math.max(1, args.limit ?? 5);
        const matches = await ctx.memory.findSimilar(candidate, { threshold, limit });
        // Belt and braces: an implementation that ignores the opts (the interface
        // allows it) must not silently return the 3 defaults as if they were the
        // answer to a wider sweep.
        const kept = matches.filter((m) => m.similarity >= threshold).slice(0, limit);
        if (!kept.length) {
          return textResult(
            `Nothing resembles ${name ? `"${name}"` : "that text"} at or above ${threshold}.`,
          );
        }
        const lines = kept.map(
          (m) => `- \`${m.name}\` (${Math.round(m.similarity * 100)}% similar) — ${m.description}`,
        );
        return textResult(
          `${kept.length} possible duplicate(s) of ${name ? `\`${name}\`` : "that text"}:\n\n` +
            `${lines.join("\n")}\n\n_Similarity is a lexical signal, not a verdict — read both ` +
            "bodies before merging._",
        );
      } catch (err) {
        return textResult(
          `Could not compare memory: ${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
    },
  );

  return { remember, recall, forget, memoryList, memorySearch, memoryHistory, memorySimilar };
}
