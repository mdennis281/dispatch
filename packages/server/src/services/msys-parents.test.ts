import { describe, expect, it } from "vitest";
import { MsysReconnector, adoptOrphans, parseMsysParents } from "./msys-parents.js";
import type { ProcRow } from "./processes.js";

const PS = [
  "      PID    PPID    PGID     WINPID   TTY         UID    STIME COMMAND",
  "    26582       1   26582        500  ?         197609 01:37:43 /usr/bin/bash",
  "    26584   26582   26582        700  ?         197609 01:37:43 /usr/bin/bash",
  "S   26590   26584   26582        800  pty0      197609 01:37:44 /usr/bin/sleep",
  "I1026591   26584   26582        900  pty0      197609   Nov 18 /usr/bin/cat",
].join("\n");

describe("parseMsysParents", () => {
  it("maps Windows pids to the Windows pid of their MSYS parent", () => {
    const parents = parseMsysParents(PS);
    expect(parents.get(700)).toBe(500);
    expect(parents.get(800)).toBe(700);
    // A full-width pid runs straight into the state letter.
    expect(parents.get(900)).toBe(700);
  });

  it("has no parent for a top-level shell, whose PPID is MSYS's 1", () => {
    expect(parseMsysParents(PS).has(500)).toBe(false);
  });
});

describe("adoptOrphans", () => {
  const row = (pid: number, ppid: number, startedAt?: number): ProcRow => ({ pid, ppid, startedAt });
  const ppidOf = (rows: ProcRow[], pid: number) => rows.find((r) => r.pid === pid)?.ppid;

  it("reattaches a shell whose Windows parent exited on exec", () => {
    const rows = [row(500, 4, 100), row(700, 666, 200), row(701, 700, 300)];
    const out = adoptOrphans(rows, new Map([[700, 500]]));
    expect(ppidOf(out, 700)).toBe(500);
    expect(ppidOf(out, 701)).toBe(700);
  });

  it("leaves a row alone when its Windows parent is alive", () => {
    const rows = [row(4, 0, 1), row(500, 4, 100), row(700, 4, 200)];
    expect(ppidOf(adoptOrphans(rows, new Map([[700, 500]])), 700)).toBe(4);
  });

  it("refuses a parent that is missing, younger, or of unknown age", () => {
    const parents = new Map([[700, 500]]);
    expect(ppidOf(adoptOrphans([row(700, 666, 200)], parents), 700)).toBe(666);
    expect(ppidOf(adoptOrphans([row(500, 4, 900), row(700, 666, 200)], parents), 700)).toBe(666);
    expect(ppidOf(adoptOrphans([row(500, 4), row(700, 666, 200)], parents), 700)).toBe(666);
  });
});

describe("MsysReconnector", () => {
  const rows = (childStart = 200): ProcRow[] => [
    { pid: 500, ppid: 4, startedAt: 100 },
    { pid: 700, ppid: 666, startedAt: childStart },
  ];
  const child = (out: ProcRow[]) => out.find((r) => r.pid === 700)?.ppid;

  it("keeps a proven link through a read where ps failed", async () => {
    let answer: () => Promise<string> = async () => PS;
    const msys = new MsysReconnector(() => answer());
    expect(child(await msys.reconnect(rows()))).toBe(500);
    answer = () => Promise.reject(new Error("timed out"));
    expect(child(await msys.reconnect(rows()))).toBe(500);
    expect(child(await msys.reconnect(rows()))).toBe(500);
  });

  it("does not hand a remembered link to a recycled pid", async () => {
    let answer = PS;
    const msys = new MsysReconnector(async () => answer);
    await msys.reconnect(rows());
    answer = "";
    expect(child(await msys.reconnect(rows(9_000)))).toBe(666);
  });
});
