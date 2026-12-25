/**
 * Test-only: the tripwire that fails a test which reaches a real provider.
 *
 * Suites that built the app used to load the shipped Claude and Codex plugins for
 * real. On a developer's machine 43 of them ran `claude auth status`, started
 * every `codex` they could find and read Anthropic's usage API with the
 * developer's own token, and one had its chats named by a real model. Nothing
 * failed, because the host shrugs off a probe that goes wrong. So the failure has
 * to come from here.
 *
 * `real-providers.setup.ts` installs it for every test file.
 */
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

const CLI = /^(claude|codex|goose)(\.(exe|cmd|ps1))?$/i;
const SHELL = /^(cmd|sh|bash|zsh|pwsh|powershell)(\.exe)?$/i;
const MODEL_API = /(^|\.)(anthropic|openai|chatgpt)\.com$/;

/**
 * Where the plugins are told their CLIs live: nowhere. A scripted adapter asks
 * for the version of its CLI too, and without this it asked the installed one.
 */
const NOWHERE = join(tmpdir(), "no-real-providers-in-tests");
const PATH_VARS = { DISPATCH_CLAUDE_PATH: "claude", DISPATCH_CODEX_PATH: "codex", DISPATCH_GOOSE_PATH: "goose" };

let allowed = false;
let reached: Error[] = [];

/** What was reached since the last call. The stack of each says from where. */
export function takeReached(): Error[] {
  const found = reached;
  reached = [];
  return found;
}

/**
 * For a suite that is ABOUT the real thing. Call it at the top of the file and
 * say why there; an app also needs `serviceOverrides: { harnesses: new HarnessRegistry() }`.
 */
export function allowRealProviders(): void {
  allowed = true;
  for (const name of Object.keys(PATH_VARS)) delete process.env[name];
}

/**
 * What is really being started: the program and the words after it. `exec()`,
 * `shell: true` and, on Windows, execa for an npm shim or a name it cannot find
 * all start a shell and hand it the command as one string.
 */
function commandOf(file: string, args: string[]): { program: string; rest: string } {
  const at = SHELL.test(basename(file)) ? args.findIndex((a) => /^[/-]c$/i.test(a)) : -1;
  if (at === -1) return { program: file, rest: args.join(" ") };
  // `cmd /s` drops the outer pair of quotes; `^` is its escape character.
  const line = (args[at + 1] ?? "").replace(/^"(.*)"$/s, "$1");
  const [word = "", quoted, bare] = /^\s*(?:"([^"]+)"|((?:\^.|[^\s"^])+))/.exec(line) ?? [];
  const plain = (text: string) => text.replace(/\^(.)/g, "$1");
  return { program: plain(quoted ?? bare ?? ""), rest: plain(line.slice(word.length)).replaceAll('"', "").trim() };
}

/** The file to start in place of `file`: itself, or nothing that exists. */
function checked(file: unknown, args: unknown): unknown {
  if (allowed || typeof file !== "string") return file;
  const { program, rest } = commandOf(file, Array.isArray(args) ? args.map(String) : []);
  const name = basename(program);
  if (!CLI.test(name)) return file;
  // Asking NOWHERE for a version starts nothing and is how an adapter begins.
  if (dirname(program) !== NOWHERE || !rest.includes("--version")) {
    reached.push(new Error(`started ${name.replace(/\.\w+$/, "")} ${rest}`.trim().slice(0, 120)));
  }
  return join(NOWHERE, name);
}

export function installTripwire(): void {
  for (const [name, cli] of Object.entries(PATH_VARS)) process.env[name] = join(NOWHERE, cli);

  // Every asynchronous start, whoever makes it, ends in this one method. Node does
  // not document it, so a Node without it must fail here and not go unwatched.
  const proto = childProcess.ChildProcess.prototype as unknown as {
    spawn(o: { file: string; args?: string[] }): unknown;
  };
  const spawn = proto.spawn;
  if (typeof spawn !== "function") throw new Error("ChildProcess.prototype.spawn is gone: the provider tripwire needs a new hook");
  proto.spawn = function (o) {
    // `args` begins with the program's own name.
    return spawn.call(this, { ...o, file: checked(o.file, o.args?.slice(1)) as string });
  };

  const sync = childProcess as unknown as Record<string, (file: unknown, ...rest: unknown[]) => unknown>;
  for (const name of ["spawnSync", "execFileSync"]) {
    const real = sync[name]!;
    sync[name] = (file, ...rest) => real(checked(file, rest[0]), ...rest);
  }
  syncBuiltinESMExports();

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const { host, pathname } = new URL(input instanceof Request ? input.url : input);
    if (allowed || !MODEL_API.test(host)) return realFetch(input, init);
    reached.push(new Error(`called ${host}${pathname}`));
    throw new TypeError("fetch failed");
  };
}
