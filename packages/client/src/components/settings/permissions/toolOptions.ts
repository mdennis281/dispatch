/** The tools a person can pick from, and how a list of them reads. Pure. */
import {
  autoAllowEntryMatches, BUILTIN_TOOLS, describeToolEntry, MANAGER_CATEGORIES, managerServerName, managerToolQualifiedName,
  managerToolsInCategory, mcpSpelling, parseMcpToolName, wholeServerEntry, type McpCatalog,
} from "@dispatch/shared";

export interface ToolOption {
  /** What goes on the list. */
  entry: string;
  label: string;
  group: string;
}

const option = (entry: string): ToolOption => ({ entry, ...describeToolEntry(entry) });

/**
 * Built-in tools, Dispatch's own by purpose, then the project's MCP servers.
 * `known` is every entry already on some list: a tool allowed from a card may
 * belong to a server this project doesn't have.
 *
 * `patterns` adds "every tool under X". Not when one tool is being asked about.
 * `pluginTools` are full names, of tools no project's catalog lists.
 */
export function toolOptions(catalog: McpCatalog | undefined, known: readonly string[], patterns: boolean, pluginTools: readonly string[] = []): ToolOption[] {
  const out = BUILTIN_TOOLS.map((t) => option(t.name));
  const server = (name: string, tools: string[]) => {
    if (patterns && tools.length > 1) out.push(option(`mcp__${name}`));
    out.push(...tools.map(option));
  };
  for (const c of MANAGER_CATEGORIES) server(managerServerName(c), managerToolsInCategory(c).map(managerToolQualifiedName));
  for (const s of catalog?.servers ?? []) {
    if (s.kind !== "custom") server(s.name, s.tools.map((t) => `mcp__${s.name}__${t.name}`));
  }
  const plugins = new Set(pluginTools.flatMap((t) => parseMcpToolName(t)?.server ?? []));
  for (const name of plugins) server(name, pluginTools.filter((t) => parseMcpToolName(t)?.server === name));
  const seen = new Set(out.map((o) => mcpSpelling(o.entry)));
  for (const entry of new Set(known)) {
    if (seen.has(mcpSpelling(entry)) || entry.includes("*") || (!patterns && wholeServerEntry(entry))) continue;
    out.push(option(entry));
  }
  return out;
}

/**
 * Every word typed has to appear in the label, the raw name or the heading.
 *
 * Not the built-in tools' heading, which names three kinds of tool at once:
 * "command" matched all of them, and "Add all" then blocked reading files too.
 */
export function matchTools(options: ToolOption[], query: string): ToolOption[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  return options.filter((o) => {
    const hay = `${o.label} ${o.entry} ${o.entry.startsWith("mcp__") ? o.group : ""}`.toLowerCase();
    return terms.every((t) => hay.includes(t));
  });
}

/** In first-seen group order, so a list doesn't reshuffle when one entry goes. */
export function groupTools(options: ToolOption[]): { group: string; items: ToolOption[] }[] {
  const groups = new Map<string, ToolOption[]>();
  for (const o of options) groups.set(o.group, [...(groups.get(o.group) ?? []), o]);
  return [...groups].map(([group, items]) => ({ group, items }));
}

/** Another entry that already covers this one, e.g. the whole server. */
export const coveredBy = (entry: string, list: readonly string[]): string | undefined =>
  list.find((other) => other !== entry && autoAllowEntryMatches(other, entry));
