/**
 * The lazy shim, driven as a real subprocess over real stdio.
 *
 * NOT unit-tested against an injected transport, deliberately: everything that
 * can go wrong here is framing and process lifecycle — a response written before
 * the handshake, an id collision between our replay and the client's own
 * requests, a server spawned when the whole point was that it wasn't. A fake
 * transport would assert the parts that were never in doubt.
 *
 * The fixture server touches a MARKER FILE when it starts, so "did not spawn"
 * is checkable rather than inferred.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, mkdir, rm, readFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { once } from "node:events";
import { removeTemp } from "../../temp.testkit.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHIM = join(HERE, "lazy-browser-shim.mjs");
const FAKE = join(HERE, "fixtures", "fake-mcp-server.mjs");

/** A client for the shim: writes JSON-RPC lines, resolves responses by id. */
class Client {
  private buffer = "";
  private readonly waiting = new Map<string | number, (msg: Record<string, unknown>) => void>();
  private resolveRootsApplied!: () => void;
  readonly rootsApplied = new Promise<void>((resolve) => {
    this.resolveRootsApplied = resolve;
  });

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly workspaceRoot?: string,
  ) {
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      for (;;) {
        const nl = this.buffer.indexOf("\n");
        if (nl === -1) break;
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as { id?: string | number };
        if ((msg as { method?: string }).method === "roots/list") {
          this.child.stdin.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { roots: [{ uri: pathToFileURL(this.workspaceRoot ?? process.cwd()).href }] },
          }) + "\n");
          continue;
        }
        if ((msg as { method?: string }).method === "notifications/fixture-roots-applied") {
          this.resolveRootsApplied();
          continue;
        }
        if (msg.id === undefined) continue;
        this.waiting.get(msg.id)?.(msg as Record<string, unknown>);
        this.waiting.delete(msg.id);
      }
    });
  }

  request(id: number, method: string, params?: unknown): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out: ${method}`)), 10_000);
      this.waiting.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  notify(method: string): void {
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n");
  }
}

let dir: string;
let manifest: string;
let marker: string;
let owner: string;
let workspace: string;
let argvLog: string;
const running: ChildProcessWithoutNullStreams[] = [];

function startShim(opts: { preview?: string } = {}): Client {
  const child = spawn(
    process.execPath,
    [
      SHIM,
      "--owner-dir",
      owner,
      "--manifest",
      manifest,
      ...(opts.preview ? ["--preview", opts.preview] : []),
      "--",
      process.execPath,
      FAKE,
      "--marker",
      marker,
      "--argv-log",
      argvLog,
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  ) as ChildProcessWithoutNullStreams;
  running.push(child);
  return new Client(child, workspace);
}

/** Whether the fixture server ever started. */
async function spawned(): Promise<boolean> {
  return access(marker).then(
    () => true,
    () => false,
  );
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lazy-shim-"));
  manifest = join(dir, "manifest.json");
  marker = join(dir, "started.log");
  owner = join(dir, "owner");
  workspace = join(dir, "workspace");
  argvLog = join(dir, "argv.json");
  await mkdir(workspace);
});

afterEach(async () => {
  for (const child of running.splice(0)) {
    if (child.exitCode !== null) continue;
    child.stdin.end();
    await once(child, "exit");
  }
  await removeTemp(dir);
});

describe("lazy-browser-shim", () => {
  it("proxies transparently on a COLD start, and records the manifest on the way", async () => {
    const client = startShim();

    const init = await client.request(1, "initialize", { protocolVersion: "2024-11-05" });
    expect((init.result as { serverInfo: { name: string } }).serverInfo.name).toBe("fake");
    client.notify("notifications/initialized");

    const tools = await client.request(2, "tools/list");
    expect((tools.result as { tools: { name: string }[] }).tools[0]!.name).toBe("look");

    // Nothing was cached, so the only way to answer was to run it.
    expect(await spawned()).toBe(true);

    const cached = JSON.parse(await readFile(manifest, "utf8")) as Record<string, unknown>;
    expect(cached.initialize).toBeTruthy();
    expect(cached.tools).toBeTruthy();
  });

  it("answers a WARM initialize and tools/list without starting the server at all", async () => {
    // Warm the manifest, then throw that shim away.
    const cold = startShim();
    await cold.request(1, "initialize", { protocolVersion: "2024-11-05" });
    cold.notify("notifications/initialized");
    await cold.request(2, "tools/list");
    for (const child of running.splice(0)) child.kill();
    await rm(marker, { force: true });

    const warm = startShim();
    const init = await warm.request(1, "initialize", { protocolVersion: "2024-11-05" });
    expect((init.result as { serverInfo: { name: string } }).serverInfo.name).toBe("fake");
    warm.notify("notifications/initialized");
    const tools = await warm.request(2, "tools/list");
    expect((tools.result as { tools: { name: string }[] }).tools[0]!.name).toBe("look");

    // THE ASSERTION THIS FILE EXISTS FOR: the tools are listed and the process
    // behind them has never run.
    expect(await spawned()).toBe(false);
  });

  it("starts the server on the first tools/call, and answers it", async () => {
    const cold = startShim();
    await cold.request(1, "initialize", { protocolVersion: "2024-11-05" });
    cold.notify("notifications/initialized");
    await cold.request(2, "tools/list");
    for (const child of running.splice(0)) child.kill();
    await rm(marker, { force: true });

    const warm = startShim();
    await warm.request(1, "initialize", { protocolVersion: "2024-11-05" });
    warm.notify("notifications/initialized");
    expect(await spawned()).toBe(false);

    const called = await warm.request(3, "tools/call", { name: "look" });
    expect((called.result as { content: { text: string }[] }).content[0]!.text).toBe("called look");
    // …and only NOW is there a process.
    expect(await spawned()).toBe(true);
  });

  it("turns Playwright's Markdown screenshot into a previewable resource_link", async () => {
    const filename = "lazy-shim-preview-test.png";
    const client = startShim();
    await client.request(1, "initialize", { protocolVersion: "2024-11-05" });
    client.notify("notifications/initialized");
    // The old ready-path forwarded the original JSON instead of the frame
    // rewritten by prepareToolCall. Waiting for roots to settle makes that bug
    // deterministic: the unprepared relative path lands in `workspace`.
    await client.rootsApplied;

    const called = await client.request(2, "tools/call", {
      name: "browser_take_screenshot",
      arguments: { filename },
    });
    const content = (called.result as { content: Record<string, unknown>[] }).content;
    expect(content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "resource_link",
          name: filename,
          mimeType: "image/png",
          uri: pathToFileURL(join(owner, filename)).href,
        }),
      ]),
    );
    // Playwright normally resolves this against the advertised workspace root,
    // ignoring --output-dir and the child cwd. The shim makes the call's path
    // absolute so the per-chat owner still wins.
    expect(await readFile(join(owner, filename))).toEqual(Buffer.from("89504e470d0a1a0a", "hex"));
    await expect(access(join(workspace, filename))).rejects.toThrow();
    await expect(access(join(process.cwd(), filename))).rejects.toThrow();
  });

  it("uses Playwright's requested screenshot type when it overrides the filename extension", async () => {
    const filename = "lazy-shim-mismatched-extension.png";
    const client = startShim();
    await client.request(1, "initialize", { protocolVersion: "2024-11-05" });
    client.notify("notifications/initialized");
    await client.rootsApplied;

    const called = await client.request(2, "tools/call", {
      name: "browser_take_screenshot",
      arguments: { filename, type: "webp" },
    });
    const content = (called.result as { content: Record<string, unknown>[] }).content;
    expect(content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "resource_link",
          name: filename,
          mimeType: "image/webp",
        }),
      ]),
    );
  });

  it("shuts the real server down by CLOSING ITS STDIN, not by killing it", async () => {
    // Why it matters: `kill()` is `TerminateProcess` on Windows — no handler
    // runs — and Windows does not cascade a kill to children. `@playwright/mcp`
    // runs Chrome as a child, so a kill here strands the browser holding its
    // `--isolated` profile dir and its debugging port. Stdin EOF is the shutdown
    // an MCP stdio server is built around, and the fixture records which one it
    // got.
    const graceful = join(dir, "graceful.log");
    const child = spawn(
      process.execPath,
      [SHIM, "--manifest", manifest, "--", process.execPath, FAKE, "--marker", marker, "--graceful", graceful],
      { stdio: ["pipe", "pipe", "pipe"] },
    ) as ChildProcessWithoutNullStreams;
    running.push(child);
    const client = new Client(child);

    await client.request(1, "initialize", { protocolVersion: "2024-11-05" });
    client.notify("notifications/initialized");
    await client.request(2, "tools/call", { name: "look" }); // forces the spawn

    // The client goes away, exactly as the SDK's teardown does it.
    child.stdin.end();
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));

    expect(await readFile(graceful, "utf8")).toContain("stdin-eof");
  });

  it("does not leak its own handshake reply to the client", async () => {
    const cold = startShim();
    await cold.request(1, "initialize", { protocolVersion: "2024-11-05" });
    cold.notify("notifications/initialized");
    await cold.request(2, "tools/list");
    for (const child of running.splice(0)) child.kill();
    await rm(marker, { force: true });

    const warm = startShim();
    await warm.request(1, "initialize", { protocolVersion: "2024-11-05" });
    warm.notify("notifications/initialized");

    // The spawn replays `initialize` against the real server using a string id.
    // If that reply reached the client it would arrive as a second answer to
    // request 1 — so ask for something else and check the answer is that, not a
    // stale handshake result that happens to be waiting in the pipe.
    const called = await warm.request(4, "tools/call", { name: "look" });
    expect(called.id).toBe(4);
    expect(called.result).toBeTruthy();
    expect((called.result as Record<string, unknown>).serverInfo).toBeUndefined();
  });

  it("refuses an unknown method sent BEFORE initialize instead of deadlocking on it", async () => {
    // Regression, and the whole reason this block exists. goose opens an ACP
    // session with a `server/discover` probe from a newer MCP draft, roughly
    // ten seconds ahead of its `initialize`. That frame used to fall through to
    // "something needs the real server", which handshook the real server with
    // `params: null` — never answered — so `ready` stayed false and EVERY later
    // frame queued behind it forever. Three goose chats sat at "running" with
    // an empty transcript, no error and no timeout.
    const client = startShim();

    const probe = await client.request(0, "server/discover", {});
    expect((probe.error as { code: number }).code).toBe(-32601);
    // The refusal has to be free: spawning to say "no" is the bug wearing a
    // different hat, and on a warm manifest it also costs a browser process.
    expect(await spawned()).toBe(false);

    // THE ASSERTION THAT WAS FAILING: the session still works afterwards. This
    // is what hung — not the probe itself, which goose ignores, but everything
    // that came after it.
    const init = await client.request(1, "initialize", { protocolVersion: "2024-11-05" });
    expect((init.result as { serverInfo: { name: string } }).serverInfo.name).toBe("fake");
    client.notify("notifications/initialized");

    const tools = await client.request(2, "tools/list");
    expect((tools.result as { tools: { name: string }[] }).tools[0]!.name).toBe("look");

    const called = await client.request(3, "tools/call", { name: "look" });
    expect((called.result as { content: { text: string }[] }).content[0]!.text).toBe("called look");
  });

  it("answers a pre-initialize ping, which the spec does allow at any time", async () => {
    const client = startShim();
    const pong = await client.request(0, "ping", {});
    expect(pong.result).toEqual({});
    expect(pong.error).toBeUndefined();
    expect(await spawned()).toBe(false);
  });

  describe("live preview side port", () => {
    /** What the real server was actually launched with. */
    async function realArgv(): Promise<{ pid: number; argv: string[] }> {
      return JSON.parse(await readFile(argvLog, "utf8")) as { pid: number; argv: string[] };
    }
    const descriptorAt = (server: string) => join(owner, `preview-${server}.json`);

    async function callOnce(client: Client): Promise<void> {
      await client.request(1, "initialize", { protocolVersion: "2024-11-05" });
      client.notify("notifications/initialized");
      const called = await client.request(3, "tools/call", { name: "look" });
      expect((called.result as { content: { text: string }[] }).content[0]!.text).toBe("called look");
    }

    it("chrome-devtools: injects --chromeArg with a free port and publishes it", async () => {
      const client = startShim({ preview: "chrome-devtools" });
      await callOnce(client);

      const { pid, argv } = await realArgv();
      const arg = argv.find((a) => a.startsWith("--chromeArg=--remote-debugging-port="));
      expect(arg).toBeDefined();
      const port = Number(arg!.split("=").pop());
      expect(port).toBeGreaterThan(0);

      const descriptor = JSON.parse(await readFile(descriptorAt("chrome-devtools"), "utf8")) as Record<string, unknown>;
      expect(descriptor).toMatchObject({ v: 1, server: "chrome-devtools", port, pid });
      expect(typeof descriptor.shimPid).toBe("number");
    });

    it("playwright: writes a --config file carrying the port, since it has no Chrome-args flag", async () => {
      const client = startShim({ preview: "playwright" });
      await callOnce(client);

      const { argv } = await realArgv();
      const at = argv.indexOf("--config");
      expect(at).toBeGreaterThan(-1);
      const config = JSON.parse(await readFile(argv[at + 1]!, "utf8")) as {
        browser: { launchOptions: { args: string[] } };
      };
      const descriptor = JSON.parse(await readFile(descriptorAt("playwright"), "utf8")) as { port: number };
      expect(config.browser.launchOptions.args).toEqual([`--remote-debugging-port=${descriptor.port}`]);
    });

    it("removes its descriptor when it exits", async () => {
      const client = startShim({ preview: "chrome-devtools" });
      await callOnce(client);
      await access(descriptorAt("chrome-devtools"));

      const child = running.splice(0)[0]!;
      child.stdin.end();
      await once(child, "exit");
      await expect(access(descriptorAt("chrome-devtools"))).rejects.toThrow();
    });

    it("adds nothing at all without --preview", async () => {
      const client = startShim();
      await callOnce(client);
      const { argv } = await realArgv();
      expect(argv.some((a) => a.includes("remote-debugging-port") || a === "--config")).toBe(false);
      await expect(access(descriptorAt("chrome-devtools"))).rejects.toThrow();
      await expect(access(descriptorAt("playwright"))).rejects.toThrow();
    });

    it("a preview that fails to prepare still spawns the server, exactly as before", async () => {
      // A DIRECTORY where the Playwright config file goes, so writing it throws.
      await mkdir(join(owner, "preview-playwright.config.json"), { recursive: true });
      const client = startShim({ preview: "playwright" });
      await callOnce(client);

      const { argv } = await realArgv();
      expect(argv.includes("--config")).toBe(false);
      await expect(access(descriptorAt("playwright"))).rejects.toThrow();
    });

    it("keeps frame order while the port is being picked (cold start, burst of frames)", async () => {
      // Everything is written back to back, before the asynchronous port pick
      // can finish — the window in which a second spawn, or a frame answered
      // ahead of the handshake, would happen.
      const client = startShim({ preview: "chrome-devtools" });
      const init = client.request(1, "initialize", { protocolVersion: "2024-11-05" });
      client.notify("notifications/initialized");
      const tools = client.request(2, "tools/list");
      const call = client.request(3, "tools/call", { name: "look" });
      const call2 = client.request(4, "tools/call", { name: "look" });

      expect(((await init).result as { serverInfo: { name: string } }).serverInfo.name).toBe("fake");
      expect(((await tools).result as { tools: { name: string }[] }).tools[0]!.name).toBe("look");
      expect(((await call).result as { content: { text: string }[] }).content[0]!.text).toBe("called look");
      expect((await call2).id).toBe(4);
      // One server, not two.
      expect((await readFile(marker, "utf8")).trim().split(/\r?\n/)).toHaveLength(1);
    });
  });
});
