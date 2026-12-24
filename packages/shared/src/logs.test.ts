/**
 * The grammar every reader of server.log shares — the CLI, the route and the
 * viewer must agree on what a level spec means and what a filter matches.
 */
import { describe, expect, it } from "vitest";
import {
  asciiSafe,
  formatLevelSpec,
  formatLogRecord,
  levelForScope,
  matchesLogFilter,
  mayMatchLine,
  mostVerbose,
  parseLevelSpec,
  parseLogDuration,
  parseLogTime,
  type LevelSpec,
  type LogRecord,
} from "./logs.js";

const spec = (raw: string): LevelSpec => {
  const parsed = parseLevelSpec(raw);
  if ("error" in parsed) throw new Error(parsed.error);
  return parsed;
};

describe("level specs", () => {
  it("parses a base level with per-scope rules, tolerating case and spaces", () => {
    expect(spec(" WARN , exec=Debug,pr-watcher=info ")).toEqual({
      base: "warn",
      scopes: [{ scope: "exec", level: "debug" }, { scope: "pr-watcher", level: "info" }],
    });
    expect(formatLevelSpec(spec("exec=debug"))).toBe("info,exec=debug");
  });

  it("names what is wrong with a bad one", () => {
    expect(parseLevelSpec("loud")).toEqual({ error: expect.stringMatching(/not a level/) });
    expect(parseLevelSpec("info,warn")).toEqual({ error: expect.stringMatching(/two base levels/) });
    expect(parseLevelSpec("exec=chatty")).toEqual({ error: expect.stringMatching(/not a level/) });
    expect(parseLevelSpec("bad scope=debug")).toEqual({ error: expect.stringMatching(/scope name/) });
  });

  it("resolves a scope by its longest covering rule, dotted children included", () => {
    const s = spec("warn,exec=debug,exec.gh=error");
    expect(levelForScope(s, "exec")).toBe("debug");
    expect(levelForScope(s, "exec.git")).toBe("debug");
    expect(levelForScope(s, "exec.gh")).toBe("error");
    // A prefix that is not a dotted child is NOT covered.
    expect(levelForScope(s, "executor")).toBe("warn");
    expect(mostVerbose(s)).toBe("debug");
  });
});

describe("times", () => {
  it("reads durations and absolute times", () => {
    expect(parseLogDuration("90s")).toBe(90_000);
    expect(parseLogDuration("1.5h")).toBe(5_400_000);
    expect(parseLogDuration("2d")).toBe(172_800_000);
    expect(parseLogDuration("soon")).toBeNull();
    expect(parseLogTime("1h", 10_000_000)).toBe(10_000_000 - 3_600_000);
    expect(parseLogTime("2026-12-23T10:00:00Z")).toBe(Date.parse("2026-12-23T10:00:00Z"));
    expect(parseLogTime("yesterday-ish")).toBeNull();
  });
});

describe("filter and format", () => {
  const r: LogRecord = {
    time: "2026-12-23T10:11:12.345Z", level: "warn", scope: "pr-watcher", msg: "PR poll failed",
    pid: 7, chatId: "c1", repo: "o/r", number: 12, note: "two words",
    err: { name: "Error", message: "gh exited 1", code: "E1", stack: "at a (x.js:1:1)\nat b (y.js:2:2)" },
  };

  it("matches on every field the CLI exposes", () => {
    expect(matchesLogFilter(r, { level: "warn", scopes: ["pr-watcher"], chatId: "c1", text: "GH EXITED" })).toBe(true);
    expect(matchesLogFilter(r, { level: "error" })).toBe(false);
    expect(matchesLogFilter(r, { projectId: "p1" })).toBe(false);
    expect(matchesLogFilter({ ...r, reqId: "3f9a2b1c0d" }, { reqId: "3f9a2b1c0d" })).toBe(true);
    // The field, not the text: another record may mention the id.
    expect(matchesLogFilter({ ...r, note: "3f9a2b1c0d" }, { reqId: "3f9a2b1c0d" })).toBe(false);
    expect(mayMatchLine(JSON.stringify(r), { reqId: "3f9a2b1c0d" })).toBe(false);
    expect(matchesLogFilter(r, { since: Date.parse(r.time) + 1 })).toBe(false);
  });

  it("finds text the file stores escaped: non-ASCII, backslashes, quotes", () => {
    const rec: LogRecord = { time: r.time, level: "warn", scope: "git", msg: "Caf\u00e9 down", pid: 7,
      cwd: "C:\\work\\repo", note: 'said "no"' };
    // The line exactly as the server writes it (see serialize in log-serialize.ts).
    const line = asciiSafe(JSON.stringify(rec));
    for (const text of ["caf\u00e9", "CAF\u00c9", "c:\\work\\repo", 'said "no"']) {
      expect(mayMatchLine(line, { text }), text).toBe(true);
      expect(matchesLogFilter(rec, { text }), text).toBe(true);
    }
    expect(mayMatchLine(line, { text: "absent" })).toBe(false);
  });

  it("prints one ASCII line, ids shortened, values quoted only when they need it", () => {
    const text = formatLogRecord({ ...r, msg: "café — down" });
    expect(text).toBe(
      "2026-12-23 10:11:12.345Z WARN  pr-watcher  caf\\u00e9 \\u2014 down  chat=c1 repo=o/r number=12 " +
        'note="two words" - Error: gh exited 1 [E1]',
    );
    expect(text).not.toMatch(/[^\t\n\r\x20-\x7e]/);
  });

  it("appends the stack frames only when asked", () => {
    const lines = formatLogRecord(r, { stack: true, time: "short" }).split("\n");
    expect(lines[0]!.startsWith("10:11:12.345 WARN")).toBe(true);
    expect(lines.slice(1)).toEqual(["    at a (x.js:1:1)", "    at b (y.js:2:2)"]);
  });
});
