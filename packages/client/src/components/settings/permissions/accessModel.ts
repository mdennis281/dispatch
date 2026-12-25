/**
 * What a mode can use, as switches. Pure.
 *
 * Two lists sit behind them: "blocked" and "only these". The switches write the
 * one the mode is using, and every edit keeps two promises: the tool or server
 * switched ends up as asked, and nothing else moves.
 */
import {
  BUILTIN_GROUP, BUILTIN_TOOLS, describeToolEntry, HELPER_GROUP, HELPER_TOOLS, isBlockPattern, isToolAllowed, isToolDenied, MANAGER_CATEGORIES, mcpSpelling,
  managerServerName, managerToolQualifiedName, managerToolsInCategory, onlyListEntryFault, partialRuleTool, PLUGIN_TOOL_SERVER_PREFIX,
  toolServerLabel, wholeServerEntry,
  type McpCatalog, type ModeConfig,
} from "@dispatch/shared";

export type Access = Pick<ModeConfig, "allowedTools" | "disallowedTools">;

export interface AccessGroup {
  title: string;
  /** The MCP server, when it can be switched as a whole. */
  server: string | null;
  kind: "builtin" | "mcp" | "dispatch" | "plugin";
  tools: { name: string; label: string }[];
}

const serverOf = (tool: string) => /^mcp__(.+?)__/.exec(tool)?.[1] ?? null;
const DISPATCH = new Set(MANAGER_CATEGORIES.map(managerServerName));

/**
 * Everything that can be switched: built-in tools, MCP servers, Dispatch's own,
 * plugins'.
 *
 * `servers` are names known without asking the servers themselves. `known` is
 * every entry already on some list, so a tool this machine can't see right now
 * still has a row to switch it back with.
 */
export function accessGroups(catalogs: readonly McpCatalog[], servers: readonly string[], known: readonly string[]): AccessGroup[] {
  // By Claude's spelling, which is what a permission card saves: `my.server` and
  // `my_server` are one row, under whichever name came first (the configured one).
  const found = new Map<string, { server: string; tools: Map<string, string> }>();
  const add = (server: string, tool?: string) => {
    const key = mcpSpelling(server);
    if (!found.has(key)) found.set(key, { server, tools: new Map() });
    const { tools } = found.get(key)!;
    if (tool && !tools.has(mcpSpelling(tool))) tools.set(mcpSpelling(tool), tool);
  };
  servers.forEach((s) => add(s));
  for (const c of catalogs) for (const s of c.servers) {
    if (s.kind === "custom") continue;
    add(s.name);
    for (const t of s.tools) add(s.name, `mcp__${s.name}__${t.name}`);
  }
  const loose = new Set<string>();
  for (const entry of known) {
    const server = wholeServerEntry(entry);
    if (server) add(server);
    else if (entry.includes("*") || partialRuleTool(entry)) continue;
    else if (serverOf(entry)) add(serverOf(entry)!, entry);
    else loose.add(entry);
  }
  const mcp = new Map([...found.values()].map((f) => [f.server, [...f.tools.values()]]));
  const named = (names: Iterable<string>) => [...names].map((name) => ({ name, label: describeToolEntry(name).label }));
  const served = (kind: "mcp" | "plugin") =>
    [...mcp].filter(([s]) => !DISPATCH.has(s) && s.startsWith(PLUGIN_TOOL_SERVER_PREFIX) === (kind === "plugin")).sort(([a], [b]) => a.localeCompare(b))
      .map(([server, tools]): AccessGroup => ({ title: toolServerLabel(server), server, kind, tools: named(tools) }));
  const builtin = new Set([...BUILTIN_TOOLS, ...HELPER_TOOLS].map((t) => t.name));
  return [
    { title: BUILTIN_GROUP, server: null, kind: "builtin", tools: named([...BUILTIN_TOOLS.map((t) => t.name), ...[...loose].filter((t) => !builtin.has(t))]) },
    { title: HELPER_GROUP, server: null, kind: "builtin", tools: named(HELPER_TOOLS.map((t) => t.name)) },
    ...served("mcp"),
    ...MANAGER_CATEGORIES.map((c): AccessGroup => {
      const server = managerServerName(c);
      const own = managerToolsInCategory(c).map(managerToolQualifiedName);
      return { title: toolServerLabel(server), server, kind: "dispatch", tools: named(new Set([...own, ...(mcp.get(server) ?? [])])) };
    }),
    ...served("plugin"),
  ];
}

const same = (a: string, b: string) => a === b || (a.startsWith("mcp__") && mcpSpelling(a) === mcpSpelling(b));
const isServer = (name: string | null, server: string) => name !== null && mcpSpelling(name) === mcpSpelling(server);
const names = (entry: string, server: string) => isServer(wholeServerEntry(entry), server);
const inServer = (tool: string, server: string) => isServer(serverOf(tool), server);
const without = (list: readonly string[] | undefined, drop: (e: string) => boolean) => (list ?? []).filter((e) => !drop(e));
/** An empty blocked list says nothing. An empty "only these" list says "no tools", and has to stay. */
const patch = (allowed: string[] | undefined, blocked: string[]): Access => ({
  allowedTools: allowed, disallowedTools: blocked.length ? blocked : undefined,
});

/** A tool no server has: on only if whatever the server adds tomorrow would be. */
const futureTool = (server: string) => `mcp__${server}__\0`;

/** The pattern that keeps a tool or a whole server off. No switch can answer it: turning on one tool can't edit `mcp__*`. */
export const patternOver = (a: Access, what: { tool: string } | { server: string }): string | undefined =>
  a.disallowedTools?.find((e) => isBlockPattern(e) && isToolDenied("tool" in what ? what.tool : futureTool(what.server), [e]));

export interface Rule {
  entry: string;
  list: "allowedTools" | "disallowedTools";
  does: string;
}

/**
 * The entries no switch stands for, from a file written by hand. Left out of the
 * page they'd be a block nobody could see, and each says what it really does.
 */
export function rulesWithoutSwitch(a: Access): Rule[] {
  const blocks = (a.disallowedTools ?? []).flatMap((entry): Rule[] => {
    const tool = partialRuleTool(entry);
    if (tool) return [{ entry, list: "disallowedTools", does: `Turns off some uses of “${describeToolEntry(tool).label}”, on Claude only.` }];
    return isBlockPattern(entry) ? [{ entry, list: "disallowedTools", does: "Turns off every tool that matches it." }] : [];
  });
  const dead = (a.allowedTools ?? []).filter((e) => onlyListEntryFault(e));
  return [...blocks, ...dead.map((entry): Rule => ({ entry, list: "allowedTools", does: "Allows nothing. Turn on single tools or a whole server instead." }))];
}

export const dropRule = (a: Access, rule: Rule): Access =>
  rule.list === "allowedTools" ? { ...a, allowedTools: without(a.allowedTools, (e) => e === rule.entry) } : patch(a.allowedTools, without(a.disallowedTools, (e) => e === rule.entry));

/**
 * Off by name, with everything else allowed: one of its tools can't be switched
 * on alone, because with every other tool allowed nothing can say "this one, not
 * the rest, nor what it adds later". An "only these" list can.
 */
export const isServerLocked = (a: Access, server: string) => !a.allowedTools && (a.disallowedTools ?? []).some((e) => names(e, server));

export function setTool(a: Access, tool: string, on: boolean): Access {
  const blocked = without(a.disallowedTools, (e) => same(e, tool));
  const server = serverOf(tool);
  if (on && server && a.allowedTools && blocked.some((e) => names(e, server))) {
    // The block goes, and with it whatever it was holding back.
    const others = without(a.allowedTools, (e) => names(e, server) || inServer(e, server));
    return patch([...others, tool], without(blocked, (e) => names(e, server)));
  }
  if (on) {
    const next = patch(a.allowedTools, blocked);
    return isToolAllowed(tool, next) || !a.allowedTools ? next : patch([...a.allowedTools, tool], blocked);
  }
  const allowed = a.allowedTools && without(a.allowedTools, (e) => same(e, tool));
  // Still on through its server, or simply not blocked yet.
  return isToolAllowed(tool, patch(allowed, blocked)) ? patch(allowed, [...blocked, tool]) : patch(allowed, blocked);
}

/** Tools blocked one by one stay blocked through this, so that off and on again undoes nothing. */
export function setServer(a: Access, server: string, on: boolean): Access {
  const blocked = without(a.disallowedTools, (e) => names(e, server));
  const entry = `mcp__${server}`;
  if (!a.allowedTools) return patch(undefined, on ? blocked : [...blocked, entry]);
  const allowed = without(a.allowedTools, (e) => names(e, server) || inServer(e, server));
  return patch(on ? [...allowed, entry] : allowed, blocked);
}

/** How much of a group is on, as its row says it. A server with no tools listed goes by its name. */
export function groupState(a: Access, g: AccessGroup): { on: boolean; text: string } {
  const total = g.tools.length;
  const count = g.tools.filter((t) => isToolAllowed(t.name, a)).length;
  const open = g.server ? isToolAllowed(futureTool(g.server), a) : false;
  if (count === 0 && !open) return { on: false, text: "off" };
  if (count === total) return { on: true, text: open || !g.server ? "on" : `${count} on` };
  return { on: true, text: `${count} of ${total} on` };
}

/** What "only these" starts from: looking around and talking to the person, all in view and switchable. */
export const ONLY_START: readonly string[] = ["Read", "Grep", "Glob", ...HELPER_TOOLS.map((t) => t.name)];

/** An allowed MCP server Claude can't load tools from. */
export const searchGap = (a: Access): boolean =>
  !!a.allowedTools?.some((e) => e.startsWith("mcp__")) && !isToolAllowed("ToolSearch", a);
