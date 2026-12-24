/**
 * The application log's invariants, each one an earlier diagnostic's lesson:
 * it writes nothing until configured (the test suite builds dozens of apps and
 * must not grow log files), it never throws or re-enters (crash-log's 106 MB
 * loop), it keeps ids and metadata and drops payloads (an execa error's message
 * IS the command line), it is bounded (rotation, the flood guard, `every`), and
 * its level moves at runtime without a restart.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOG_LEVEL_OVERRIDE_FILE, SERVER_LOG_FILE, type LogRecord } from "@dispatch/shared";
import {
  FLOOD_MAX,
  captureLogs,
  configureLogging,
  flushLogs,
  flushLogsSync,
  logCrash,
  logLevelState,
  logger,
  resetLoggingForTest,
  serializeError,
  setLogLevelOverride,
  traced,
} from "./log.js";

let dir: string;

beforeEach(async () => {
  resetLoggingForTest({});
  dir = await mkdtemp(join(tmpdir(), "cm-log-"));
});

afterEach(async () => {
  resetLoggingForTest({});
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function lines(): Promise<LogRecord[]> {
  await flushLogs();
  const text = await readFile(join(dir, SERVER_LOG_FILE), "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map((l) => JSON.parse(l) as LogRecord);
}

describe("the writer", () => {
  it("writes nothing anywhere until configured — the test suite's own guarantee", async () => {
    logger("x").error("boom", { chatId: "c1" });
    await flushLogs();
    expect(await readdir(dir)).toEqual([]);
  });

  it("appends one ASCII-only JSON object per line, schema first", async () => {
    configureLogging({ dataDir: dir, console: false, env: {} });
    logger("pr-watcher").warn("sweep failed", { chatId: "c1", projectId: "p1", ms: 42, note: "caf\u00e9 \u2014 ok" });
    const [r, ...rest] = await lines();
    expect(rest).toEqual([]);
    expect(r).toMatchObject({ level: "warn", scope: "pr-watcher", msg: "sweep failed", pid: process.pid,
      chatId: "c1", projectId: "p1", ms: 42 });
    expect(Date.parse(r!.time)).toBeGreaterThan(0);
    // Round-trips as JSON, and the raw bytes are ASCII (PowerShell's Get-Content is not UTF-8).
    expect(r!.note).toBe("caf\u00e9 \u2014 ok");
    const raw = await readFile(join(dir, SERVER_LOG_FILE), "utf8");
    expect(raw).not.toMatch(/[^\t\n\r\x20-\x7e]/);
    expect(raw.startsWith('{"time":"')).toBe(true);
  });

  it("drops records below the level; DISPATCH_LOG_LEVEL sets it, per scope", async () => {
    configureLogging({ dataDir: dir, console: false, env: { DISPATCH_LOG_LEVEL: "warn,exec=debug,pr=info" } });
    logger("services").info("quiet");
    logger("services").warn("loud");
    logger("exec").debug("spawn");
    logger("exec.git").debug("child scope covered");
    logger("pr").debug("below pr=info");
    logger("pr").info("at pr=info");
    expect((await lines()).map((r) => r.msg)).toEqual(["loud", "spawn", "child scope covered", "at pr=info"]);
  });

  it("does not let a call site overwrite the schema's own fields", async () => {
    configureLogging({ dataDir: dir, console: false, env: {} });
    logger("x").info("real", { level: "error", msg: "fake", scope: "other", time: "never" });
    const [r] = await lines();
    expect(r).toMatchObject({ level: "info", msg: "real", scope: "x", _level: "error", _msg: "fake" });
  });

  it("rotates past maxBytes, keeping the configured generations", async () => {
    configureLogging({ dataDir: dir, console: false, env: {}, maxBytes: 2_000, generations: 2 });
    const log = logger("x");
    for (let i = 0; i < 60; i++) {
      log.info(`line ${i}`, { pad: "x".repeat(100) });
      // One batch per turn: rotation is judged per append.
      await flushLogs();
    }
    const names = (await readdir(dir)).sort();
    expect(names).toEqual([SERVER_LOG_FILE, `${SERVER_LOG_FILE}.1`, `${SERVER_LOG_FILE}.2`]);
    // The live file is bounded, and the newest record is in it.
    const live = await readFile(join(dir, SERVER_LOG_FILE), "utf8");
    expect(live.length).toBeLessThanOrEqual(2_000 + 400);
    expect(live).toContain("line 59");
  });

  it("flushLogsSync writes what is buffered before returning — the exit path", async () => {
    configureLogging({ dataDir: dir, console: false, env: {} });
    logger("shutdown").info("last words");
    flushLogsSync();
    const raw = await readFile(join(dir, SERVER_LOG_FILE), "utf8");
    expect(raw).toContain("last words");
  });

  it("logCrash is written synchronously, at error, under scope crash", async () => {
    configureLogging({ dataDir: dir, console: false, env: {} });
    logCrash("uncaughtException", new Error("seed fault"));
    const raw = await readFile(join(dir, SERVER_LOG_FILE), "utf8");
    const r = JSON.parse(raw.trim()) as LogRecord;
    expect(r).toMatchObject({ level: "error", scope: "crash", msg: "uncaughtException" });
    expect(r.err?.message).toBe("seed fault");
  });
});

describe("never throws, never re-enters", () => {
  it("survives a field whose getter throws, a cyclic object and a BigInt", () => {
    const cap = captureLogs();
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    const hostile = Object.defineProperty({}, "boom", { enumerable: true, get: () => { throw new Error("getter"); } });
    expect(() => logger("x").warn("cyclic", { cyclic, n: 10n })).not.toThrow();
    expect(() => logger("x").warn("hostile", hostile)).not.toThrow();
    cap.restore();
    expect(cap.records.map((r) => r.msg)).toContain("cyclic");
  });

  it("drops a record logged FROM INSIDE a sink, and says so on the next one", () => {
    const outer = captureLogs();
    const nested = captureLogs();
    // A tap that logs is the shape of the 2026-08-08 loop: the recorder feeding itself.
    let fired = false;
    const evil = captureLogs();
    evil.records.push = ((r: LogRecord) => {
      if (!fired) {
        fired = true;
        logger("loop").error("from inside a sink");
      }
      return Array.prototype.push.call(evil.records, r);
    }) as typeof evil.records.push;
    logger("x").info("first");
    logger("x").info("second");
    evil.restore();
    nested.restore();
    outer.restore();
    expect(outer.records.map((r) => r.msg)).toEqual(["first", "second"]);
    expect(outer.records[1]!.reentered).toBe(1);
  });

  it("suppresses a flood of one message and counts it on the next window's first line", () => {
    const cap = captureLogs();
    for (let i = 0; i < FLOOD_MAX + 25; i++) logger("x").warn("same thing", { i });
    expect(cap.records).toHaveLength(FLOOD_MAX);
    cap.restore();
  });

  it("a `key` without `every` splits the flood guard per key", () => {
    // exec=debug: every healthy spawn is the template "spawn"; a busy minute of
    // two commands must not keep only the first 60 of all of them.
    const cap = captureLogs({ level: "debug" });
    const log = logger("exec");
    for (let i = 0; i < FLOOD_MAX; i++) {
      log.log("debug", "spawn", { i }, { key: "git status|/a" });
      log.log("debug", "spawn", { i }, { key: "gh pr view|/a" });
    }
    log.log("debug", "spawn", {}, { key: "git status|/a" });
    cap.restore();
    expect(cap.records).toHaveLength(2 * FLOOD_MAX);
  });

  it("`every` holds one key to one record per interval", () => {
    const cap = captureLogs();
    const log = logger("worktree-detector");
    for (let i = 0; i < 5; i++) {
      log.swallow("reconcile failed", { projectId: "p1" }, { every: 60_000 })(new Error("broken repo"));
    }
    // A different project is a different key.
    log.swallow("reconcile failed", { projectId: "p2" }, { every: 60_000 })(new Error("broken repo"));
    cap.restore();
    expect(cap.records.map((r) => r.projectId)).toEqual(["p1", "p2"]);
  });
});

describe("errors and privacy", () => {
  it("serialises name, message, code and the stack's FRAMES, with the cause", () => {
    const err = Object.assign(new Error("open failed", { cause: new TypeError("inner") }), { code: "EBUSY" });
    const s = serializeError(err);
    expect(s).toMatchObject({ name: "Error", message: "open failed", code: "EBUSY", cause: { name: "TypeError" } });
    expect(s.stack).toMatch(/^at /);
    // Frames only: the message line would repeat (and, for an execa error, leak) the message.
    expect(s.stack).not.toContain("open failed");
  });

  it("reduces an execa error to program + subcommand + exit + stderr's first line — never the argv", () => {
    const execa = Object.assign(new Error("Command failed with exit code 1: git commit -m \"my secret plan\""), {
      name: "ExecaError",
      command: "git -C C:/repo commit -m my secret plan",
      exitCode: 1,
      stderr: "\nerror: pathspec did not match\nmore detail",
      stdout: "the whole diff",
      shortMessage: "Command failed",
    });
    const s = serializeError(execa);
    expect(s.message).toBe("git commit failed: exit 1: error: pathspec did not match");
    expect(JSON.stringify(s)).not.toContain("secret plan");
    expect(JSON.stringify(s)).not.toContain("the whole diff");
    expect(s.exitCode).toBe(1);
  });

  it("labels an execa error whose binary path has a space in it", () => {
    // Seen on the first live boot: `C:\Program Files\Git\cmd\git.exe` split on
    // the space came out as the program "Program Files\Git\cmd\git.exe".
    const quoted = serializeError(Object.assign(new Error("x"), {
      escapedCommand: '"C:\\Program Files\\Git\\cmd\\git.exe" -C "C:\\my repo" rev-parse --show-toplevel',
      command: "C:\\Program Files\\Git\\cmd\\git.exe -C C:\\my repo rev-parse --show-toplevel",
      code: "ENOENT",
      isCanceled: false,
    }));
    expect(quoted.message).toBe("git rev-parse failed: could not start: ENOENT");
    const bare = serializeError(Object.assign(new Error("x"), {
      command: "C:\\Program Files\\GitHub CLI\\gh.exe pr view 12",
      exitCode: 1,
    }));
    expect(bare.message).toBe("gh pr failed: exit 1");
  });

  it("does not mistake prose for a credential", () => {
    const cap = captureLogs();
    logger("services").info("token backfill imported rows", { rows: 3 });
    // A low-entropy value on purpose: a realistic one trips the PR secret scan.
    logger("services").warn("refresh failed: token=xxxxxxxx rejected");
    cap.restore();
    expect(cap.records[0]!.msg).toBe("token backfill imported rows");
    expect(cap.records[1]!.msg).toBe("refresh failed: token=*** rejected");
  });

  it("scrubs credential shapes out of strings and blanks secret-named fields", () => {
    const cap = captureLogs();
    logger("x").warn("push failed", {
      remote: "https://user:ghp_abcdefghijklmnopqrstuvwxyz0123@github.com/o/r.git",
      header: "Bearer abcdefghijklmnop",
      apiKey: "plain-looking",
      token: "anything",
      tokenId: "tok_123",
      err: new Error("fetch https://x.example/?token=hunter2&page=2 failed"),
    });
    cap.restore();
    const text = JSON.stringify(cap.records[0]);
    expect(text).not.toContain("ghp_");
    expect(text).not.toContain("abcdefghijklmnop");
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("plain-looking");
    expect(cap.records[0]).toMatchObject({ apiKey: "[redacted]", token: "[redacted]", tokenId: "tok_123" });
    expect(text).toContain("page=2");
  });
});

describe("the swallow helpers", () => {
  it("swallow records the failure and resolves undefined; fallback resolves its value", async () => {
    const cap = captureLogs();
    const log = logger("services");
    await expect(Promise.reject(new Error("sync broke")).catch(log.swallow("trunk sync failed", { chatId: "c9" })))
      .resolves.toBeUndefined();
    await expect(Promise.reject(new Error("locked")).catch(log.fallback(null, "chat read failed", { chatId: "c9" })))
      .resolves.toBeNull();
    await Promise.reject(new Error("racing a close"))
      .catch(log.swallow("ack failed", undefined, { level: "debug" }));
    cap.restore();
    expect(cap.records.map((r) => [r.level, r.msg, r.chatId, r.err?.message])).toEqual([
      ["warn", "trunk sync failed", "c9", "sync broke"],
      ["warn", "chat read failed", "c9", "locked"],
      ["debug", "ack failed", undefined, "racing a close"],
    ]);
  });

  it("traced records start/finish at debug and failure at warn, and rethrows", async () => {
    const cap = captureLogs();
    const log = logger("schedules");
    await traced(log, "schedule sweep", async () => [1, 2, 3], (r) => ({ checked: r.length }));
    await expect(traced(log, "schedule sweep", async () => { throw new Error("db gone"); })).rejects.toThrow("db gone");
    cap.restore();
    expect(cap.records.map((r) => `${r.level} ${r.msg}`)).toEqual([
      "debug schedule sweep started",
      "debug schedule sweep finished",
      "debug schedule sweep started",
      "warn schedule sweep failed",
    ]);
    expect(cap.records[1]).toMatchObject({ checked: 3 });
    expect(typeof cap.records[1]!.ms).toBe("number");
  });
});

describe("runtime level", () => {
  it("an override applies at once, persists to the file, and lapses on its own", async () => {
    configureLogging({ dataDir: dir, console: false, env: {} });
    expect(logLevelState()).toMatchObject({ effective: "info", base: "info" });
    const state = await setLogLevelOverride(dir, "info,exec=debug", 60_000);
    expect(state.effective).toBe("info,exec=debug");
    expect(state.override?.spec).toBe("info,exec=debug");
    expect(existsSync(join(dir, LOG_LEVEL_OVERRIDE_FILE))).toBe(true);
    logger("exec").debug("now visible");
    expect((await lines()).some((r) => r.msg === "now visible")).toBe(true);

    await setLogLevelOverride(dir, "debug", 1_000);
    await new Promise((r) => setTimeout(r, 1_100));
    // Expiry is checked wherever the state is read.
    expect(logLevelState().override).toBeUndefined();
    expect(logLevelState().effective).toBe("info");
  });

  it("refuses a spec that does not parse", async () => {
    await expect(setLogLevelOverride(dir, "loud")).rejects.toThrow(/Invalid level/);
  });

  it("a server picks up an override FILE written by someone else (the CLI) — no restart", async () => {
    configureLogging({ dataDir: dir, console: false, env: {}, levelPollMs: 25 });
    const until = new Date(Date.now() + 60_000).toISOString();
    await writeFile(join(dir, LOG_LEVEL_OVERRIDE_FILE), JSON.stringify({ spec: "warn", until }));
    for (let i = 0; i < 80 && logLevelState().effective !== "warn"; i++) await new Promise((r) => setTimeout(r, 25));
    expect(logLevelState().effective).toBe("warn");
    // And deleting it (`dispatch logs level reset`) puts the default back.
    await rm(join(dir, LOG_LEVEL_OVERRIDE_FILE));
    for (let i = 0; i < 80 && logLevelState().effective !== "info"; i++) await new Promise((r) => setTimeout(r, 25));
    expect(logLevelState().effective).toBe("info");
  });

  it("an override left by the last run is in force from boot until it lapses", async () => {
    const until = new Date(Date.now() + 60_000).toISOString();
    await writeFile(join(dir, LOG_LEVEL_OVERRIDE_FILE), JSON.stringify({ spec: "debug", until }));
    configureLogging({ dataDir: dir, console: false, env: {} });
    expect(logLevelState().effective).toBe("debug");
  });
});
