/**
 * `dispatch logs` end to end through argv. The first build parsed `--level warn`
 * as a bare boolean (the flag was never registered as taking a value) and so
 * refused every filter it advertised — the reader's own tests could not see it.
 */
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LOG_LEVEL_OVERRIDE_FILE, SERVER_LOG_FILE, type LogRecord } from "@dispatch/shared";
import { runLogsCommand } from "./logs.js";
import { removeTemp } from "../../../server/src/temp.testkit.js";

let dir: string;
let out: string;
let err: string;

const rec = (i: number, over: Partial<LogRecord> = {}): LogRecord => ({
  time: new Date(Date.now() - (10 - i) * 60_000).toISOString(), level: "info", scope: "x", msg: `m${i}`, pid: 1, ...over,
});

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cm-logs-cmd-"));
  await writeFile(join(dir, SERVER_LOG_FILE), [
    rec(0, { msg: "old", time: new Date(Date.now() - 3 * 3_600_000).toISOString(), level: "error" }),
    rec(1, { level: "warn", chatId: "c1" }),
    rec(2, { level: "debug", scope: "exec" }),
    rec(3, { level: "error", scope: "http", reqId: "3f9a2b1c0d" }),
  ].map((r) => `${JSON.stringify(r)}\n`).join(""));
  out = "";
  err = "";
  vi.spyOn(process.stdout, "write").mockImplementation((c) => ((out += String(c)), true));
  vi.spyOn(process.stderr, "write").mockImplementation((c) => ((err += String(c)), true));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await removeTemp(dir);
});

describe("dispatch logs", () => {
  it("applies --level and --since and prints NDJSON with --json", async () => {
    await runLogsCommand(["--data-dir", dir, "--level", "warn", "--since", "1h", "--json"]);
    expect(out.trim().split("\n").map((l) => (JSON.parse(l) as LogRecord).msg)).toEqual(["m1", "m3"]);
    // Which instance it read goes to stderr, so stdout stays pure NDJSON.
    expect(err).toContain(dir);
  });

  it("takes the short forms: -n, -g, -l", async () => {
    await runLogsCommand(["--data-dir", dir, "-l", "info", "-g", "m", "-n", "1"]);
    expect(out.trim().split("\n")).toHaveLength(1);
    expect(out).toContain("ERROR http  m3");
  });

  it("filters by --chat and --scope", async () => {
    await runLogsCommand(["--data-dir", dir, "--chat", "c1"]);
    expect(out).toContain("chat=c1");
    expect(out).not.toContain("m3");
    out = "";
    await runLogsCommand(["--data-dir", dir, "--scope", "exec"]);
    expect(out.trim().split("\n")).toHaveLength(1);
  });

  it("finds the one request behind an error on screen by --req", async () => {
    await runLogsCommand(["--data-dir", dir, "--req", "3f9a2b1c0d"]);
    expect(out.trim().split("\n")).toHaveLength(1);
    expect(out).toContain("req=3f9a2b1c0d");
  });

  it("writes the override file with --for, and refuses a bad level", async () => {
    await runLogsCommand(["level", "exec=debug", "--for", "30m", "--data-dir", dir]);
    const file = JSON.parse(await readFile(join(dir, LOG_LEVEL_OVERRIDE_FILE), "utf8")) as { spec: string; until: string };
    expect(file.spec).toBe("info,exec=debug");
    expect(Date.parse(file.until) - Date.now()).toBeGreaterThan(29 * 60_000);
    await expect(runLogsCommand(["--data-dir", dir, "--level", "loud"])).rejects.toThrow(/--level must be/);
  });
});
