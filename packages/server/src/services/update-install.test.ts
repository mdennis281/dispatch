import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtemp, mkdir, readdir, readFile, utimes, writeFile } from "node:fs/promises";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { launchUpdate } from "./update-install.js";
import { removeTemp } from "../temp.testkit.js";

/**
 * Real temp dirs, never literal absolute paths: a hardcoded "C:/root" is not
 * absolute on the Linux CI runner and `path.resolve` would prefix it with cwd.
 */
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((r) => removeTemp(r)));
});

/** A payload directory with the installer bundled inside it, as a release ships. */
async function payload(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "dispatch-install-test-"));
  roots.push(root);
  const appDir = join(root, "app");
  await mkdir(join(appDir, "tools"), { recursive: true });
  await writeFile(join(appDir, "tools", "install.mjs"), "// bundled desktopRoot installer\n", "utf8");
  return appDir;
}

/** A spawn stand-in that records its call and hands back an unref-able child. */
function fakeSpawn() {
  const unref = vi.fn();
  const child = Object.assign(new EventEmitter(), { pid: 4321, unref });
  const impl = vi.fn(() => {
    process.nextTick(() => child.emit("spawn"));
    return child;
  }) as unknown as typeof spawn;
  return { impl, unref, child, calls: () => (impl as unknown as ReturnType<typeof vi.fn>).mock.calls };
}

const OK_INSTALLER = "export function desktopRoot() {}\n";

function textResponse(body: string, status = 200): Response {
  return { ok: status < 400, status, text: async () => body } as unknown as Response;
}

describe("launchUpdate", () => {
  it("runs the release's own installer, detached, from outside app/", async () => {
    const appDir = await payload();
    const spawnImpl = fakeSpawn();
    const fetchImpl = vi.fn(async () => textResponse(OK_INSTALLER));

    const result = await launchUpdate({
      tag: "v2026.08.14.85068",
      appDir,
      tempDir: dirname(appDir),
      env: {},
      fetchImpl: fetchImpl as unknown as typeof fetch,
      spawnImpl: spawnImpl.impl,
    });

    expect(result.installerSource).toBe("release");
    expect(result.pid).toBe(4321);

    const [file, args, options] = spawnImpl.calls()[0] as [string, string[], Record<string, unknown>];
    expect(file).toBe(process.execPath);
    expect(args).toEqual([
      expect.stringContaining("install.mjs"),
      "--version",
      "v2026.08.14.85068",
      "--target",
      dirname(appDir),
      "--no-shortcut",
    ]);
    expect(options.detached).toBe(true);
    expect(options.windowsHide).toBe(true);

    // The load-bearing one: Windows will not rename a directory that is any
    // process's cwd, so an installer started inside app/ blocks its own swap.
    const cwd = options.cwd as string;
    expect(cwd.startsWith(appDir)).toBe(false);
    expect((options.env as Record<string, string>).DISPATCH_INSTALL_CWD).toBe(cwd);

    // Detaching without unref would still tie the installer's lifetime to ours.
    expect(spawnImpl.unref).toHaveBeenCalledOnce();
  });

  it("tells the installer not to open a browser, by env rather than by flag", async () => {
    const appDir = await payload();
    const spawnImpl = fakeSpawn();
    await launchUpdate({
      tag: "v2026.08.14.85068",
      appDir,
      tempDir: dirname(appDir),
      env: {},
      fetchImpl: vi.fn(async () => textResponse(OK_INSTALLER)) as unknown as typeof fetch,
      spawnImpl: spawnImpl.impl,
    });

    const [, args, options] = spawnImpl.calls()[0] as [string, string[], Record<string, unknown>];
    expect((options.env as Record<string, string>).DISPATCH_INSTALL_NO_OPEN).toBe("1");
    // A flag would be fatal when the target release predates it: the installer
    // is fetched from that release, and its parseArgs throws on the unknown
    // argument. An unknown env var is ignored.
    expect(args).not.toContain("--no-open");
  });

  it("hands the installer its channel so it can re-check the head before it starts", async () => {
    const appDir = await payload();
    const spawnImpl = fakeSpawn();
    await launchUpdate({
      tag: "v2026.08.14.85068",
      appDir,
      tempDir: dirname(appDir),
      channel: "unstable",
      env: {},
      fetchImpl: vi.fn(async () => textResponse(OK_INSTALLER)) as unknown as typeof fetch,
      spawnImpl: spawnImpl.impl,
    });

    const [, args, options] = spawnImpl.calls()[0] as [string, string[], Record<string, unknown>];
    const env = options.env as Record<string, string>;
    expect(env.DISPATCH_INSTALL_PREFER_HEAD).toBe("1");
    expect(env.DISPATCH_INSTALL_CHANNEL).toBe("unstable");
    // Env, not `--prefer-head`, for the same reason as `--no-open` above.
    expect(args).not.toContain("--prefer-head");
  });

  it("does not let an inherited prefer-head outlive the call that meant it", async () => {
    const appDir = await payload();
    const spawnImpl = fakeSpawn();
    // The installer starts the server it installs, so the server's own env is
    // the last installer's — including whatever that update was told.
    await launchUpdate({
      tag: "v2026.08.14.85068",
      appDir,
      tempDir: dirname(appDir),
      env: { DISPATCH_INSTALL_PREFER_HEAD: "1", DISPATCH_INSTALL_CHANNEL: "unstable" },
      fetchImpl: vi.fn(async () => textResponse(OK_INSTALLER)) as unknown as typeof fetch,
      spawnImpl: spawnImpl.impl,
    });

    const [, , options] = spawnImpl.calls()[0] as [string, string[], Record<string, unknown>];
    expect((options.env as Record<string, string>).DISPATCH_INSTALL_PREFER_HEAD).toBe("");
  });

  it("captures installer output to update.log, not to a console that is about to die", async () => {
    const appDir = await payload();
    const spawnImpl = fakeSpawn();
    const result = await launchUpdate({
      tag: "v2026.08.14.85068",
      appDir,
      tempDir: dirname(appDir),
      env: {},
      fetchImpl: vi.fn(async () => textResponse(OK_INSTALLER)) as unknown as typeof fetch,
      spawnImpl: spawnImpl.impl,
    });

    expect(result.logFile).toBe(join(dirname(appDir), "update.log"));
    const [, , options] = spawnImpl.calls()[0] as [string, string[], Record<string, unknown>];
    const stdio = options.stdio as unknown[];
    expect(stdio[0]).toBe("ignore");
    expect(typeof stdio[1]).toBe("number");
    expect(stdio[2]).toBe(stdio[1]);
  });

  it("records the attempt in update.json before spawning anything", async () => {
    const appDir = await payload();
    const spawnImpl = fakeSpawn();
    await launchUpdate({
      tag: "v2026.08.14.85068",
      appDir,
      tempDir: dirname(appDir),
      env: {},
      fetchImpl: vi.fn(async () => textResponse(OK_INSTALLER)) as unknown as typeof fetch,
      spawnImpl: spawnImpl.impl,
    });

    const state = JSON.parse(await readFile(join(dirname(appDir), "update.json"), "utf8")) as {
      phase: string;
      tag: string;
    };
    expect(state).toMatchObject({ phase: "launched", tag: "v2026.08.14.85068" });
  });

  it("falls back to the payload's bundled installer when the download fails", async () => {
    const appDir = await payload();
    const spawnImpl = fakeSpawn();
    const result = await launchUpdate({
      tag: "v2026.08.14.85068",
      appDir,
      tempDir: dirname(appDir),
      env: {},
      fetchImpl: vi.fn(async () => {
        throw new Error("offline");
      }) as unknown as typeof fetch,
      spawnImpl: spawnImpl.impl,
    });

    expect(result.installerSource).toBe("payload");
    const staged = (spawnImpl.calls()[0] as [string, string[]])[1][0]!;
    expect(await readFile(staged, "utf8")).toContain("bundled desktopRoot installer");
  });

  it("rejects a 200 that is not the installer rather than handing node an HTML page", async () => {
    const appDir = await payload();
    const spawnImpl = fakeSpawn();
    const result = await launchUpdate({
      tag: "v2026.08.14.85068",
      appDir,
      tempDir: dirname(appDir),
      env: {},
      fetchImpl: vi.fn(async () =>
        textResponse("<!doctype html><title>Sign in to GitHub</title>"),
      ) as unknown as typeof fetch,
      spawnImpl: spawnImpl.impl,
    });

    expect(result.installerSource).toBe("payload");
  });

  it("copies the bundled installer out of app/ instead of running it in place", async () => {
    const appDir = await payload();
    const spawnImpl = fakeSpawn();
    await launchUpdate({
      tag: "v2026.08.14.85068",
      appDir,
      tempDir: dirname(appDir),
      env: {},
      fetchImpl: vi.fn(async () => {
        throw new Error("offline");
      }) as unknown as typeof fetch,
      spawnImpl: spawnImpl.impl,
    });

    // An open handle inside app/ is another way to block the rename.
    const staged = (spawnImpl.calls()[0] as [string, string[]])[1][0]!;
    expect(staged.startsWith(appDir)).toBe(false);
  });

  it("sends the token to GitHub when one is in the environment", async () => {
    const appDir = await payload();
    const spawnImpl = fakeSpawn();
    const fetchImpl = vi.fn(async () => textResponse(OK_INSTALLER));
    await launchUpdate({
      tag: "v2026.08.14.85068",
      appDir,
      tempDir: dirname(appDir),
      env: { GITHUB_TOKEN: "ghp_secret" },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      spawnImpl: spawnImpl.impl,
    });

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain("/releases/download/v2026.08.14.85068/install.mjs");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer ghp_secret");
  });
});

// It was never deleted: one was left in the temp folder by every update, and by every test above.
describe("the folder launchUpdate runs the installer from", () => {
  async function launch(over: Partial<Parameters<typeof launchUpdate>[0]> = {}) {
    const appDir = await payload();
    const tempDir = join(dirname(appDir), "temp");
    await mkdir(tempDir);
    const { impl: spawnImpl, child } = fakeSpawn();
    const fetchImpl = vi.fn(async () => textResponse(OK_INSTALLER)) as unknown as typeof fetch;
    const run = () => launchUpdate({ tag: "v1", appDir, tempDir, env: {}, fetchImpl, spawnImpl, ...over });
    return { tempDir, child, run, left: () => readdir(tempDir) };
  }

  it("stays while the installer runs, and goes when it ends with this server still up", async () => {
    const { run, child, left } = await launch();
    await run();
    expect(await left()).toEqual([expect.stringMatching(/^dispatch-update-/)]);
    child.emit("exit", 1, null);
    await vi.waitFor(async () => expect(await left()).toEqual([]));
  });

  it("goes at once when the installer never started", async () => {
    const spawnImpl = (() => {
      throw new Error("spawn EPERM");
    }) as unknown as typeof spawn;
    const { run, left } = await launch({ spawnImpl });
    await expect(run()).rejects.toThrow("spawn EPERM");
    expect(await left()).toEqual([]);
  });

  // The real spawn, of nothing: Node returns a child as usual and only then reports the failure. That
  // was uncaught, and the update counted as launched, so Settings went on waiting for it.
  it("goes, and the launch fails, when Node finds nothing to start", async () => {
    const missing = join(tmpdir(), "no-such-folder", "node");
    const spawnImpl = ((_file: string, args: string[], options: object) => spawn(missing, args, options)) as unknown as typeof spawn;
    const { run, left } = await launch({ spawnImpl });
    await expect(run()).rejects.toThrow(/ENOENT/);
    expect(await left()).toEqual([]);
  });

  it("is removed by a later update, when this server was stopped before the installer ended", async () => {
    const { run, tempDir, left } = await launch();
    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60_000);
    for (const name of ["dispatch-update-old", "dispatch-update-running", "dispatch-other"]) {
      await mkdir(join(tempDir, name));
      await writeFile(join(tempDir, name, "install.mjs"), OK_INSTALLER);
      if (name !== "dispatch-update-running") await utimes(join(tempDir, name), twoDaysAgo, twoDaysAgo);
    }
    await run();
    const names = await left();
    expect(names).not.toContain("dispatch-update-old");
    // Another install may still be working in the recent one.
    expect(names).toEqual(expect.arrayContaining(["dispatch-update-running", "dispatch-other"]));
    expect(names).toHaveLength(3);
  });
});
