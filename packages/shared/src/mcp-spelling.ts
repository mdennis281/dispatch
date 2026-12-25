/**
 * An MCP name as Claude spells it in a call: anything outside `[A-Za-z0-9_-]`
 * becomes `_`, so a tool of `my.server` arrives as `mcp__my_server__delete`.
 *
 * Lists are written with the CONFIGURED name. Matched literally, a block on that
 * tool matched nothing: the switch read "off" and the tool ran. So both sides of
 * every match go through this, whichever provider the name came from.
 *
 * `*` is a pattern's, and NUL is `isServerAllowed`'s tool that no server has.
 */
export const mcpSpelling = (name: string): string => name.replace(/[^A-Za-z0-9_*-]/g, (c) => (c === "\0" ? c : "_"));

/** A list entry for the runtime's own rules. Only an MCP name is respelled; `Bash(git push:*)` is its syntax. */
export const runtimeToolRule = (entry: string): string =>
  entry.startsWith("mcp__") && !entry.includes("(") ? mcpSpelling(entry) : entry;
