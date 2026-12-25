/**
 * The server-log reader — the half that must work with the server DOWN. It is
 * shared by `dispatch logs` and the server's `/api/logs`, so these cases are
 * what both promise: newest-first with a limit, filters that agree with the
 * shared predicate, a torn final line left for the next read, a follow that
 * survives rotation, and the override file the server polls.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendFile, mkdir, mkdtemp, readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOG_LEVEL_OVERRIDE_FILE, SERVER_LOG_FILE, type LogRecord } from "@dispatch/shared";
import {
  clearLevelOverride,
  endCursor,
  readLevelOverride,
  readLogRecords,
  readLogSince,
  resolveLogDataDir,
  stableRoot,
  writeLevelOverride,
} from "./logs.js";
import { removeTemp } from "../../../server/src/temp.testkit.js";

let dir: string;
const T0 = Date.parse("2026-12-23T10:00:00.000Z");

function rec(i: number, over: Partial<LogRecord> = {}): LogRecord {
  return { time: new Date(T0 + i * 1_000).toISOString(), level: "info", scope: "x", msg: `m${i}`, pid: 1, ...over };
}
const line = (r: LogRecord): string => `${JSON.stringify(r)}\n`;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cm-logread-"));
});
afterEach(async () => {
  await removeTemp(dir);
});

describe("readLogRecords", () => {
  it("returns the NEWEST matches across the rotation set, oldest first", async () => {
    await writeFile(join(dir, `${SERVER_LOG_FILE}.2`), [0, 1].map((i) => line(rec(i))).join(""));
    await writeFile(join(dir, `${SERVER_LOG_FILE}.1`), [2, 3].map((i) => line(rec(i))).join(""));
    await writeFile(join(dir, SERVER_LOG_FILE), [4, 5].map((i) => line(rec(i))).join(""));
    const all = await readLogRecords(dir);
    expect(all.records.map((r) => r.msg)).toEqual(["m0", "m1", "m2", "m3", "m4", "m5"]);
    expect(all.truncated).toBe(false);
    const last3 = await readLogRecords(dir, { limit: 3 });
    expect(last3.records.map((r) => r.msg)).toEqual(["m3", "m4", "m5"]);
    expect(last3.truncated).toBe(true);
  });

  it("filters by level, scope (with dotted children), chat, project, time and text", async () => {
    await writeFile(join(dir, SERVER_LOG_FILE), [
      rec(0, { level: "debug", scope: "exec" }),
      rec(1, { level: "warn", scope: "exec.git", chatId: "c1" }),
      rec(2, { level: "error", scope: "pr-watcher", projectId: "p1", msg: "PR poll failed" }),
      rec(3, { level: "info", scope: "executor" }),
    ].map(line).join(""));
    const msgs = async (f: Parameters<typeof readLogRecords>[1]) => (await readLogRecords(dir, f)).records.map((r) => r.msg);
    expect(await msgs({ level: "warn" })).toEqual(["m1", "PR poll failed"]);
    // `exec` covers `exec.git` but not `executor`.
    expect(await msgs({ scopes: ["exec"] })).toEqual(["m0", "m1"]);
    expect(await msgs({ chatId: "c1" })).toEqual(["m1"]);
    expect(await msgs({ projectId: "p1" })).toEqual(["PR poll failed"]);
    expect(await msgs({ since: T0 + 2_000 })).toEqual(["PR poll failed", "m3"]);
    expect(await msgs({ until: T0 + 1_000 })).toEqual(["m0"]);
    expect(await msgs({ text: "poll FAILED" })).toEqual(["PR poll failed"]);
  });

  it("skips a torn final line and anything that is not a record", async () => {
    await writeFile(join(dir, SERVER_LOG_FILE),
      line(rec(0)) + "not json\n" + `${JSON.stringify({ hello: 1 })}\n` + line(rec(1)) + '{"time":"2026-12-23T1');
    expect((await readLogRecords(dir)).records.map((r) => r.msg)).toEqual(["m0", "m1"]);
  });

  it("reads lines longer than one chunk", async () => {
    const big = rec(1, { pad: "y".repeat(150_000) });
    await writeFile(join(dir, SERVER_LOG_FILE), line(rec(0)) + line(big) + line(rec(2)));
    const got = (await readLogRecords(dir)).records;
    expect(got.map((r) => r.msg)).toEqual(["m0", "m1", "m2"]);
    expect((got[1]!.pad as string).length).toBe(150_000);
  });

  it("is empty, not an error, when there is no log yet", async () => {
    expect(await readLogRecords(dir)).toMatchObject({ records: [], truncated: false, cursor: "0:0" });
  });
});

describe("readLogSince", () => {
  it("returns only what was appended after the cursor, and never a torn line", async () => {
    const file = join(dir, SERVER_LOG_FILE);
    await writeFile(file, line(rec(0)));
    const c0 = await endCursor(dir);
    await appendFile(file, line(rec(1)) + '{"time":"half');
    const r1 = await readLogSince(dir, c0);
    expect(r1.records.map((r) => r.msg)).toEqual(["m1"]);
    await appendFile(file, `"}\n` + line(rec(2)));
    const r2 = await readLogSince(dir, r1.cursor);
    // The completed torn line is not a record; the next one is.
    expect(r2.records.map((r) => r.msg)).toEqual(["m2"]);
  });

  it("follows a rotation: finishes the old file where it went, then the new one", async () => {
    const file = join(dir, SERVER_LOG_FILE);
    await writeFile(file, line(rec(0)));
    const c0 = await endCursor(dir);
    await appendFile(file, line(rec(1)));
    await rename(file, `${file}.1`);
    await writeFile(file, line(rec(2)));
    const got = await readLogSince(dir, c0);
    expect(got.records.map((r) => r.msg)).toEqual(["m1", "m2"]);
    expect(got.reset).toBeUndefined();
  });

  it("filters the tail like the query", async () => {
    const file = join(dir, SERVER_LOG_FILE);
    await writeFile(file, "");
    const c0 = await endCursor(dir);
    await appendFile(file, line(rec(1, { level: "debug" })) + line(rec(2, { level: "error" })));
    expect((await readLogSince(dir, c0, { level: "warn" })).records.map((r) => r.msg)).toEqual(["m2"]);
  });
});

describe("the level override file", () => {
  it("round-trips, normalises the spec, and lapses", async () => {
    const now = Date.now();
    const written = await writeLevelOverride(dir, " INFO , exec=DEBUG ", 60_000, now);
    expect(written.spec).toBe("info,exec=debug");
    expect(await readLevelOverride(dir, now)).toEqual(written);
    expect(await readLevelOverride(dir, now + 61_000)).toBeNull();
    const raw = JSON.parse(await readFile(join(dir, LOG_LEVEL_OVERRIDE_FILE), "utf8")) as { until: string };
    expect(Date.parse(raw.until)).toBe(now + 60_000);
    await clearLevelOverride(dir);
    expect(await readLevelOverride(dir)).toBeNull();
  });

  it("refuses what the server would ignore, and a raise that would not lapse within a day", async () => {
    await expect(writeLevelOverride(dir, "verbose")).rejects.toThrow(/invalid level/);
    await expect(writeLevelOverride(dir, "debug", 25 * 3_600_000)).rejects.toThrow(/capped/);
  });
});

describe("resolveLogDataDir", () => {
  it("prefers --data-dir, then --instance, then DISPATCH_DATA_DIR, then an installed stable", async () => {
    const env = { LOCALAPPDATA: dir, DISPATCH_DATA_DIR: join(dir, "from-env") } as NodeJS.ProcessEnv;
    expect(resolveLogDataDir({ dataDir: join(dir, "explicit"), env }).source).toBe("--data-dir");
    expect(resolveLogDataDir({ instance: "stable", env }).dataDir).toBe(join(stableRoot(env), "data"));
    expect(resolveLogDataDir({ env })).toEqual({ dataDir: join(dir, "from-env"), source: "DISPATCH_DATA_DIR" });
    await mkdir(join(stableRoot({ LOCALAPPDATA: dir, XDG_DATA_HOME: dir }), "data"), { recursive: true });
    if (process.platform === "win32") {
      expect(resolveLogDataDir({ env: { LOCALAPPDATA: dir } }).source).toBe("stable (installed)");
    }
  });

  it("honours DISPATCH_HOME for the stable root, as launch.py does", () => {
    expect(stableRoot({ DISPATCH_HOME: join(dir, "home") })).toBe(join(dir, "home"));
  });

  it("refuses an instance name it does not know", () => {
    expect(() => resolveLogDataDir({ instance: "prod", env: {} })).toThrow(/stable" or "dev/);
  });

  it("resolves dev to a checkout's .data", async () => {
    await writeFile(join(dir, "pnpm-workspace.yaml"), "packages: []\n");
    await mkdir(join(dir, "packages", "cli"), { recursive: true });
    const got = resolveLogDataDir({ instance: "dev", env: {}, cwd: join(dir, "packages", "cli") });
    expect(got.dataDir).toBe(join(dir, ".data"));
  });
});
