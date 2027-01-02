/**
 * What to call an MCP server Dispatch did not start: one the runtime loaded from
 * the user's own settings, which carries the chat's tag but not its own name.
 *
 * ONLY A NAME LEAVES HERE. Command lines and configured args hold tokens, so
 * they are compared and dropped.
 */
import type { McpCommand } from "@dispatch/shared";

/** The configured server this command line is, or undefined. */
export function configuredMcpName(commandLine: string | undefined, servers: readonly McpCommand[]): string | undefined {
  const line = commandLine ? parse(commandLine) : undefined;
  if (!line) return undefined;
  let best: { name: string; score: number } | undefined;
  for (const server of servers) {
    const score = matchScore(line, server);
    // Two servers can run one script with different flags. The closer one wins.
    if (score > (best?.score ?? 0)) best = { name: server.name, score };
  }
  return best?.name;
}

/** What a command line runs, and with what. */
interface Line {
  program: string;
  args: string[];
}

/**
 * The program has to be the one being RUN. An agent's shell is a child of the
 * runtime too, with the agent's whole command in its arguments, and a `grep` for
 * a server's package is not that server.
 */
function parse(commandLine: string): Line | undefined {
  const inner = insideCmd(commandLine);
  const shape =
    inner === undefined
      ? /^\s*(?:"([^"]*)"|(\S+))\s*([^]*)$/
      : // Its quotes are not to be trusted any more, so a path with spaces ends at its extension.
        /^(?:([a-z]:[^"]*?\.(?:cmd|bat|exe))|([^\s"]+))"?\s*([^]*)$/i;
  const [, path, word, rest = ""] = shape.exec(inner ?? commandLine) ?? [];
  const program = programOf(path ?? word);
  return program ? { program, args: words(rest) } : undefined;
}

/** How Windows starts `npx`, which is a .cmd file: `cmd.exe /d /s /c "npx.cmd ^"-y^" ..."`. */
function insideCmd(commandLine: string): string | undefined {
  const inner = /^\s*(?:"[^"]*[\\/]cmd\.exe"|(?:\S*[\\/])?cmd(?:\.exe)?)\s+(?:\/[a-z]\s+)*?\/c\s+([^]*)$/i.exec(commandLine)?.[1];
  return inner?.replace(/\^/g, "").replace(/^["\s]+/, "");
}

/** What runs a script whose own name is the configured command, by its `#!` line. */
const INTERPRETERS = /^(?:node|bun|deno|python[\d.]*|sh|bash)$/;

/**
 * 0 when this is not that server, more for every word that agrees. Words that
 * are not flags must all be there in order. Flags only add to the score, because
 * npm drops them when it retitles `npx -y <package>` to `npm exec <package>`.
 */
function matchScore(line: Line, server: McpCommand): number {
  const program = programOf(server.command);
  let args = line.args;
  if (program === "npx" && line.program === "npm" && args[0] === "exec") args = args.slice(1);
  else if (program !== line.program) {
    if (!INTERPRETERS.test(line.program) || programOf(args[0]) !== program) return 0;
    args = args.slice(1);
  }
  const wanted = words(server.args.join(" ")).filter((w) => !w.includes("${"));
  // Nothing but a program to go by, so it must be all there is.
  if (wanted.length === 0) return args.length === 0 ? 1 : 0;
  const telling = wanted.some((w) => !w.startsWith("-"));
  let score = 1;
  let from = 0;
  for (const word of wanted) {
    const at = args.indexOf(word, from);
    if (at >= 0) {
      score += 1;
      from = at + 1;
    } else if (!telling || !word.startsWith("-")) return 0;
  }
  return score;
}

/** Lower-cased words without shell quoting, paths with forward slashes. */
function words(text: string): string[] {
  return text.replace(/[\^"']/g, "").replace(/\\/g, "/").toLowerCase().split(/\s+/).filter(Boolean);
}

const programOf = (path: string | undefined): string | undefined =>
  path?.replace(/^.*[\\/]/, "").toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, "");

/** Run something else, which is the part worth naming. */
const LAUNCHERS = new Set(
  ["node", "npx", "npm", "pnpm", "pnpx", "bun", "bunx", "deno", "uv", "uvx", "python", "python3", "pythonw", "cmd", "exec", "dlx", "run", "tool", "x"],
);
/** File and folder names that say nothing about which server it is. */
const GENERIC = /^(?:index|main|server|cli|start|app|run|bin|build|dist|lib|out|src|stdio|__main__)$/i;

/**
 * A name read off the command line, for a runtime that cannot list its servers.
 * Only a package, script or program with the word "mcp" in its name counts: a
 * runtime's other children are commands an agent ran.
 */
export function guessedMcpName(commandLine: string | undefined): string | undefined {
  const inner = insideCmd(commandLine ?? "")?.replace(/"/g, " ").replace(/^[a-z]:.*?\.(?:cmd|bat|exe)(?=\s|$)/i, '"$&"');
  const parts = [...(inner ?? commandLine ?? "").matchAll(/"([^"]*)"|(\S+)/g)].map((m) => (m[1] ?? m[2] ?? "").replace(/\\/g, "/"));
  const subject = parts.find((p) => p && !/^[-/][\w-]*$/.test(p) && !LAUNCHERS.has(programOf(p) ?? ""));
  if (!subject) return undefined;
  const name = subjectName(subject);
  return name && /(?:^|[^a-z])mcp(?:[^a-z]|$)/i.test(name) && /^(?:@[\w.-]+\/)?[\w.-]{1,60}$/.test(name) ? name : undefined;
}

/** `C:/x/node_modules/@scope/foo-mcp/dist/index.js` and `@scope/foo-mcp@1.2` are both `@scope/foo-mcp`. */
function subjectName(subject: string): string | undefined {
  const pkg = /^(@[^/@]+\/[^/@]+|[^/@]+)(?:@[^/]*)?$/.exec(subject)?.[1] ?? /.*\/node_modules\/(@[^/]+\/[^/]+|[^/@.][^/]*)/.exec(subject)?.[1];
  if (pkg) return pkg.replace(/\.(?:exe|cmd|bat|[cm]?[jt]s|py)$/i, "");
  const steps = subject.split("/").map((s) => s.replace(/\.(?:exe|cmd|bat|[cm]?[jt]s|py)$/i, ""));
  return steps.slice(-4).findLast((s) => s && !GENERIC.test(s));
}
