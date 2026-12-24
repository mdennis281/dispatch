import { describe, expect, it } from "vitest";
import type { LogRecord } from "@dispatch/shared";
import {
  DEFAULT_FILTERS,
  MAX_ROWS,
  canReadLogs,
  describeLevel,
  errorSummary,
  fieldsOf,
  formatBytes,
  formatLogTime,
  mergeTail,
  rowsFromPage,
  toQuery,
} from "./logsModel.js";

const rec = (msg: string, extra: Partial<LogRecord> = {}): LogRecord => ({
  time: "2026-12-23T10:11:12.345Z", level: "info", scope: "services", msg, pid: 7, ...extra,
});

const counter = () => {
  let n = 0;
  return () => ++n;
};

describe("rows", () => {
  it("turns a page (oldest first) into rows newest first, and a tail goes on top", () => {
    const next = counter();
    const rows = rowsFromPage([rec("a"), rec("b")], next);
    expect(rows.map((r) => r.record.msg)).toEqual(["b", "a"]);
    const merged = mergeTail(rows, [rec("c"), rec("d")], next);
    expect(merged.map((r) => r.record.msg)).toEqual(["d", "c", "b", "a"]);
    // Ids are unique across the merge, so React keys never collide on a prepend.
    expect(new Set(merged.map((r) => r.id)).size).toBe(4);
  });

  it("drops the oldest rows past the cap, so a tab left on Live stays bounded", () => {
    const next = counter();
    const rows = rowsFromPage(Array.from({ length: MAX_ROWS }, (_, i) => rec(`old ${i}`)), next);
    const merged = mergeTail(rows, [rec("new")], next);
    expect(merged).toHaveLength(MAX_ROWS);
    expect(merged[0]!.record.msg).toBe("new");
    expect(merged.at(-1)!.record.msg).toBe("old 1");
  });

  it("an empty tail returns the same array, so React skips the re-render", () => {
    const rows = rowsFromPage([rec("a")], counter());
    expect(mergeTail(rows, [], counter())).toBe(rows);
  });
});

describe("query", () => {
  it("trims what was typed and strips spaces out of a scope list", () => {
    expect(toQuery({ ...DEFAULT_FILTERS, q: "  trunk sync ", scope: "exec, broker", chat: " c1 ", req: "request 3f9a2b1c0d " }, 300)).toEqual({
      level: "info", since: "", q: "trunk sync", scope: "exec,broker", chat: "c1", project: "", req: "3f9a2b1c0d", limit: 300,
    });
  });
});

describe("a record's line", () => {
  it("lists its own fields with short labels, and leaves out what the line already shows", () => {
    const r = rec("PR poll failed", { chatId: "c1", repo: "o/r", number: 12, nested: { a: 1 } });
    expect(fieldsOf(r)).toEqual([["chat", "c1"], ["repo", "o/r"], ["number", "12"], ["nested", '{"a":1}']]);
  });

  it("summarises an error, adding the code only when the message doesn't lead with it", () => {
    expect(errorSummary({ name: "Error", message: "open failed", code: "EBUSY" })).toBe("Error: open failed [EBUSY]");
    expect(errorSummary({ name: "Error", message: "ENOENT: no such file", code: "ENOENT" }))
      .toBe("Error: ENOENT: no such file");
    expect(errorSummary(undefined)).toBeUndefined();
  });

  it("shows the viewer's clock, with the date only when it isn't today", () => {
    const at = new Date(2026, 11, 23, 9, 5, 7, 42);
    expect(formatLogTime(at.toISOString(), new Date(2026, 11, 23, 18))).toBe("09:05:07.042");
    expect(formatLogTime(at.toISOString(), new Date(2026, 11, 24, 1))).toBe("2026-12-23 09:05:07.042");
    expect(formatLogTime("not a time")).toBe("not a time");
  });

  it("sizes files the way a person reads them", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MB");
  });
});

describe("level panel", () => {
  const now = Date.parse("2026-12-23T10:00:00Z");

  it("reports a live override with the minutes left, rounded up", () => {
    const d = describeLevel({ effective: "info,exec=debug", base: "info",
      override: { spec: "info,exec=debug", until: "2026-12-23T10:29:01Z" } }, now);
    expect(d).toEqual({ effective: "info,exec=debug", base: "info",
      override: { spec: "info,exec=debug", minutesLeft: 30 } });
  });

  it("treats an override past its time as gone, before the server's next poll drops it", () => {
    const d = describeLevel({ effective: "debug", base: "info",
      override: { spec: "debug", until: "2026-12-23T09:59:00Z" } }, now);
    expect(d).toEqual({ effective: "info", base: "info" });
  });
});

describe("who may read it", () => {
  it("is the owner, or anyone on an install with auth off", () => {
    expect(canReadLogs(false, false)).toBe(true);
    expect(canReadLogs(true, true)).toBe(true);
    expect(canReadLogs(true, false)).toBe(false);
  });
});
