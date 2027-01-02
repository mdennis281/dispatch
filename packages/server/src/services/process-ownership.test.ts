import { describe, expect, it } from "vitest";
import type { McpCommand } from "@dispatch/shared";
import { attribute, isUpdater, type Attribution, type ProcessRoot } from "./process-ownership.js";
import type { ProcRow } from "./processes.js";

const SERVER = 1;
const row = (pid: number, ppid: number, over: Partial<ProcRow> = {}): ProcRow => ({
  pid,
  ppid,
  name: "node.exe",
  startedAt: pid * 1_000,
  ...over,
});
const mine = (chatId: string, origin?: string) => ({ chatId, instanceId: "me", origin });
const theirs = (chatId: string) => ({ chatId, instanceId: "someone-else" });

function run(
  rows: ProcRow[],
  opts: { roots?: ProcessRoot[]; infra?: number[]; before?: Record<number, Attribution>; mcp?: McpCommand[] } = {},
) {
  const out = attribute({
    rows,
    byPid: new Map(rows.map((r) => [r.pid, r])),
    roots: opts.roots ?? [],
    instanceId: "me",
    serverPid: SERVER,
    infraPids: opts.infra ?? [],
    ownsChat: (id) => id === "a",
    mcpCommands: (id) => (id === "a" ? (opts.mcp ?? []) : []),
    remembered: (r) => opts.before?.[r.pid],
  });
  return (pid: number) => out.get(pid)!;
}

const terminal: ProcessRoot = { pid: 20, chatId: "a", kind: "terminal", label: "web" };

describe("who owns a process", () => {
  it("credits a tagged process whose parent has exited", () => {
    const of = run([row(SERVER, 0), row(50, 9999, { owner: mine("a", "terminal:web") })]);
    expect(of(50)).toMatchObject({ chatId: "a", match: "tag", role: "terminal", label: "web", heldBy: undefined });
  });

  it("credits what is under a session, a terminal and a sub-app, and says which", () => {
    const of = run(
      [row(SERVER, 0), row(10, SERVER), row(11, 10), row(20, SERVER), row(21, 20), row(30, SERVER), row(31, 30)],
      {
        roots: [
          { pid: 10, chatId: "a", kind: "session" },
          terminal,
          { pid: 30, chatId: "a", kind: "subapp", label: "api" },
        ],
      },
    );
    expect(of(10)).toMatchObject({ chatId: "a", match: "handle", heldBy: "session", role: "runtime" });
    expect(of(11)).toMatchObject({ chatId: "a", match: "ancestor", heldBy: "session", role: "other", bySession: true });
    expect(of(21)).toMatchObject({ heldBy: "terminal", role: "terminal", label: "web", bySession: false });
    expect(of(31)).toMatchObject({ heldBy: "subapp", role: "subapp", label: "api" });
  });

  it("lets a process's own tag beat its ancestor", () => {
    const of = run([row(SERVER, 0), row(20, SERVER), row(21, 20, { owner: mine("b") })], { roots: [terminal] });
    expect(of(21)).toMatchObject({ chatId: "b", match: "tag" });
  });

  it("walks past another instance's tag to the chat that started it", () => {
    // `pnpm dev` in a stable chat, and the chats that dev server then runs.
    const rows = [row(SERVER, 0), row(20, SERVER), row(21, 20), row(22, 21, { owner: theirs("dev-chat") })];
    expect(run(rows, { roots: [terminal] })(22)).toMatchObject({ chatId: "a", match: "ancestor" });
    expect(run([row(SERVER, 0), row(50, 9999, { owner: theirs("dev-chat") })])(50).chatId).toBeUndefined();
  });

  it("credits what a Dispatch run inside a chat left behind, while that Dispatch runs", () => {
    const server = [row(SERVER, 0), row(20, SERVER), row(21, 20)];
    const inner = [row(22, 21, { owner: theirs("dev-chat") }), row(23, 22, { owner: theirs("dev-chat") })];
    const leftover = row(50, 9999, { owner: theirs("dev-chat") });
    const older = row(19, 9999, { owner: theirs("dev-chat") });
    const of = run([...server, ...inner, leftover, row(51, 50), older], { roots: [terminal] });
    expect(of(50)).toMatchObject({ chatId: "a", match: "tag", role: "terminal", label: "web" });
    // Detached, so only a person's Kill reaches it.
    expect(of(50).heldBy).toBeUndefined();
    expect(of(51)).toMatchObject({ chatId: "a", match: "ancestor" });
    // From before that server started: an earlier run, which may have been anybody's.
    expect(of(19).chatId).toBeUndefined();
    // Started detached: the server's own parent is gone, and its tag says whose it is.
    const detached = [row(SERVER, 0), row(21, 9998, { owner: mine("a", "terminal:web") }), ...inner, leftover];
    expect(run(detached)(50)).toMatchObject({ chatId: "a", match: "tag" });
    // A leftover from a server that is gone does not vouch for the next one.
    const before = { 22: { chatId: "a", match: "ancestor", role: "terminal" } } as const;
    expect(run([row(SERVER, 0), row(22, 9997, { owner: theirs("dev-chat") }), inner[1]!, leftover], { before })(50).chatId).toBeUndefined();
    // Started by hand, outside every chat.
    expect(run([...inner, leftover])(50).chatId).toBeUndefined();
  });

  it("names an MCP server the runtime loaded by itself, and what that started", () => {
    const rows = [
      row(SERVER, 0),
      row(10, SERVER, { name: "claude.exe" }),
      row(11, 10, { owner: mine("a"), commandLine: "node /srv/notes.mjs --token s3cret" }),
      row(12, 11, { name: "conhost.exe", owner: mine("a") }),
      row(13, 10, { owner: mine("a"), commandLine: "npx -y ssh-mcp --password=hunter2" }),
      row(14, 10, { name: "bash.exe", owner: mine("a"), commandLine: 'bash -c "pnpm test"' }),
      row(15, 14, { owner: mine("a"), commandLine: "node x-mcp.js" }),
      row(16, 10, { name: "conhost.exe", owner: mine("a"), commandLine: "conhost.exe 0x4" }),
    ];
    const mcp = [{ name: "team-notes", command: "node", args: ["/srv/notes.mjs", "--token", "s3cret"] }];
    const of = run(rows, { roots: [{ pid: 10, chatId: "a", kind: "session" }], mcp });
    const server = { role: "mcp-server", chatId: "a", heldBy: "session", bySession: true };
    expect(of(11)).toMatchObject({ ...server, label: "team-notes" });
    expect(of(12)).toMatchObject({ ...server, label: "team-notes" });
    expect(of(13)).toMatchObject({ ...server, label: "ssh-mcp" });
    // A command the agent ran, and what it ran: never guessed at.
    for (const pid of [14, 15, 16]) expect(of(pid)).toMatchObject({ role: "other" });
  });

  it("does not take a younger process for a parent", () => {
    const rows = [row(SERVER, 0), row(20, SERVER, { startedAt: 90_000 }), row(21, 20, { startedAt: 5_000 })];
    expect(run(rows, { roots: [terminal] })(21).chatId).toBeUndefined();
  });

  it("remembers a process after everything that led to it has gone", () => {
    const before = { 50: { chatId: "a", match: "ancestor", heldBy: "terminal", role: "terminal", label: "web" } } as const;
    const of = run([row(SERVER, 0), row(50, 9999), row(51, 50)], { before });
    expect(of(50)).toMatchObject({ chatId: "a", match: "remembered", role: "terminal", label: "web", heldBy: undefined });
    expect(of(51)).toMatchObject({ chatId: "a", match: "ancestor" });
  });

  it("falls back to the browser marker, for this instance's chats only", () => {
    const shim = (chat: string) => ({ commandLine: `node shim.mjs --out C:\\Temp\\dispatch-browser-mcp\\${chat}` });
    const of = run([row(SERVER, 0), row(50, 9999, shim("a")), row(51, 9999, shim("stable-chat"))]);
    expect(of(50)).toMatchObject({ chatId: "a", match: "browser-marker", heldBy: "session" });
    expect(of(51).chatId).toBeUndefined();
  });

  it("names an MCP server, and the browser it started", () => {
    const rows = [
      row(SERVER, 0),
      row(10, SERVER),
      row(11, 10, { owner: mine("a", "mcp:playwright") }),
      row(12, 11, { name: "chrome.exe", owner: mine("a", "mcp:playwright") }),
    ];
    const of = run(rows, { roots: [{ pid: 10, chatId: "a", kind: "session" }] });
    expect(of(11)).toMatchObject({ role: "mcp-server", label: "playwright", bySession: true, heldBy: "session" });
    expect(of(12)).toMatchObject({ role: "browser", label: "playwright" });
  });

  it("ends on a parent cycle", () => {
    const of = run([row(SERVER, 0), row(5, 6, { startedAt: 1 }), row(6, 5, { startedAt: 1 })]);
    expect(of(5).chatId).toBeUndefined();
  });
});

describe("what is never a chat's", () => {
  it("leaves out the server and everything above it, whatever their tags say", () => {
    // A server an upgrade started from inside a chat, before it dropped the tag.
    const rows = [row(2, 0, { owner: mine("a") }), row(3, 2, { owner: mine("a") }), row(4, 3), row(5, 4)];
    const of = attribute({
      rows,
      byPid: new Map(rows.map((r) => [r.pid, r])),
      roots: [],
      instanceId: "me",
      serverPid: 4,
      infraPids: [5],
      ownsChat: () => true,
      remembered: () => ({ chatId: "a", role: "other" }),
    });
    for (const pid of [2, 3, 4, 5]) expect(of.get(pid)).toEqual({ role: "dispatch" });
  });

  it("leaves out the shared Codex app-server but not one run in a terminal", () => {
    const codex = { name: "codex.exe", commandLine: "C:\\bin\\codex.exe app-server -c x=1", owner: mine("a") };
    const of = run([row(SERVER, 0), row(20, SERVER), row(21, 20, codex), row(30, SERVER, codex)], { roots: [terminal] });
    expect(of(30)).toEqual({ role: "runtime" });
    expect(of(21).chatId).toBe("a");
  });

  it("credits a Codex chat's MCP server under the shared app-server", () => {
    const of = run([
      row(SERVER, 0),
      row(30, SERVER, { name: "codex.exe", commandLine: "codex.exe app-server" }),
      row(31, 30, { owner: mine("a", "mcp:ssh") }),
      row(32, 30),
      row(33, 31),
    ]);
    const held = { chatId: "a", role: "mcp-server", label: "ssh", heldBy: "session", bySession: true };
    expect(of(31)).toMatchObject({ ...held, match: "tag" });
    expect(of(33)).toMatchObject({ ...held, match: "ancestor" });
    expect(of(32).chatId).toBeUndefined();
  });

  it("follows an npm-installed Codex down to the binary that starts the servers", () => {
    const of = run([
      row(SERVER, 0),
      row(30, SERVER, { name: "node", commandLine: "node /usr/lib/node_modules/@openai/codex/bin/codex.js app-server" }),
      // A tag here must not hand one chat the process every chat depends on.
      row(31, 30, { name: "codex", commandLine: "/usr/lib/node_modules/@openai/codex/vendor/codex app-server", owner: mine("a") }),
      row(32, 31, { owner: mine("a", "mcp:ssh") }),
      row(33, 31),
      row(34, 33, { owner: mine("b", "mcp:ssh") }),
    ]);
    expect(of(31)).toEqual({ role: "runtime" });
    expect(of(32)).toMatchObject({ chatId: "a", heldBy: "session" });
    expect(of(33).chatId).toBeUndefined();
    expect(of(34)).toMatchObject({ chatId: "b", heldBy: "session" });
  });

  it("stops at an installed Dispatch that an update started from a chat", () => {
    const of = run(
      [
        row(SERVER, 0),
        row(20, SERVER),
        row(21, 20, { commandLine: "node tools/app/upgrade.mjs --swap" }),
        row(22, 21, { name: "pythonw.exe", commandLine: "pythonw C:\\d\\app\\tools\\app\\launch.py --supervise" }),
        row(23, 22),
      ],
      { roots: [terminal] },
    );
    expect(of(21).chatId).toBe("a");
    expect(of(22).chatId).toBeUndefined();
    expect(of(23).chatId).toBeUndefined();
  });

  it("shows an unclaimed child of the server as a leak, and its helpers' children as its own", () => {
    const of = run([row(SERVER, 0), row(40, SERVER), row(41, 40), row(50, SERVER)], { infra: [40] });
    expect(of(41)).toEqual({ role: "dispatch" });
    expect(of(50)).toEqual({ role: "other" });
  });
});

describe("isUpdater", () => {
  it.each([
    ["node.exe", "node tools\\app\\upgrade.mjs", true],
    ["node", "/usr/bin/node /home/a/repo/tools/app/upgrade.mjs --swap --parent-pid 4", true],
    ["node.exe", 'node "C:\\Temp\\dispatch-update-a1B2c3\\install.mjs" --version v1', true],
    ["node.exe", "node C:\\Temp\\dispatch-installer-0f8fad5b-d9cb-469f-a165-70867728950e.mjs", true],
    ["node", "node /tmp/dispatch-installer.k3Jd9a.mjs --unstable", true],
    ["node", "node tools/install.mjs", true],
    ["node", "node scripts/install.mjs", false],
    ["node", "node install.mjs", false],
    ["node.exe", "node tools/app/upgrade.mjs.bak", false],
    ["node.exe", "node scripts/reinstall.mjs", false],
    ["rg.exe", "rg foo tools/app/upgrade.mjs", false],
  ])("%s: %s → %s", (name, commandLine, want) => {
    expect(isUpdater({ pid: 1, ppid: 0, name, commandLine })).toBe(want);
  });
});
