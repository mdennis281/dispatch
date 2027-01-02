/**
 * What to call an MCP server Dispatch did not start: one the runtime loaded from
 * the user's own settings, which carries the chat's tag but not its own name.
 *
 * ONLY A NAME LEAVES HERE. Command lines and configured args hold tokens, so
 * they are compared and dropped.
 */
import type { McpCommand } from "@dispatch/shared";

/** The configured server this command line is, or undefined. */
export function configuredMcpName(
  commandLine: string | undefined,
  servers: readonly McpCommand[],
  /** Is this process the runtime's own child, and so almost certainly one of its servers? */
  direct: boolean,
): string | undefined {
  if (!commandLine) return undefined;
  const line = words(commandLine);
  let best: { name: string; score: number } | undefined;
  for (const server of servers) {
    const score = matchScore(line, server, direct);
    // Two servers can run one script with different flags. The closer one wins.
    if (score > (best?.score ?? 0)) best = { name: server.name, score };
  }
  return best?.name;
}

/**
 * 0 when this is not that server, more for every word that agrees.
 *
 * The configured command is not the command line. Windows runs `npx` as
 * `cmd.exe /d /s /c "npx.cmd ^"-y^" ..."`, and on POSIX npm retitles itself to
 * `npm exec <package>` without the flags. So the words that are not flags must
 * all be there in order, and flags only add to the score.
 */
function matchScore(line: readonly string[], server: McpCommand, direct: boolean): number {
  const wanted = words(server.args.join(" ")).filter((w) => !w.includes("${"));
  const program = programOf(words(server.command).at(-1));
  const start = line.findIndex((w) => programOf(w) === program);
  const telling = wanted.some((w) => !w.startsWith("-"));
  if (start < 0 && !(direct && telling)) return 0;
  // Nothing but a program to go by, so it must be all there is.
  if (wanted.length === 0) return start === line.length - 1 ? 1 : 0;
  let score = start < 0 ? 0 : 1;
  let from = start + 1;
  for (const word of wanted) {
    const at = line.indexOf(word, from);
    if (at >= 0) {
      score += 1;
      from = at + 1;
    } else if (!word.startsWith("-")) return 0;
  }
  return score;
}

/** Lower-cased words without shell quoting, paths with forward slashes. */
function words(text: string): string[] {
  return text.replace(/[\^"']/g, "").replace(/\\/g, "/").toLowerCase().split(/\s+/).filter(Boolean);
}

const programOf = (word: string | undefined): string | undefined =>
  word?.replace(/^.*\//, "").replace(/\.(?:exe|cmd|bat|ps1)$/, "");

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
  const parts = [...(commandLine ?? "").matchAll(/"([^"]*)"|(\S+)/g)].map((m) => (m[1] ?? m[2] ?? "").replace(/\\/g, "/"));
  const subject = parts.find((p) => p && !/^[-/][\w-]*$/.test(p) && !LAUNCHERS.has(programOf(p.toLowerCase()) ?? ""));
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
