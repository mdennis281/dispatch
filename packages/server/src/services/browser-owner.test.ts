import { describe, expect, it, vi } from "vitest";
import { browserProcessOwner } from "./browser-owner.js";

type Row = { pid: number; ppid: number; commandLine?: string };
const table = (rows: Row[]) => ({
  rows,
  byPid: new Map(rows.map((r) => [r.pid, r])),
  children: new Map(rows.map((r) => [r.ppid, rows.filter((x) => x.ppid === r.ppid).map((x) => x.pid)])),
});
const chrome = (port: number): Row => ({ pid: 11, ppid: 10, commandLine: `chrome --remote-debugging-port=${port}` });
const tracker = (latest: Row[] | undefined, fresh: Row[]) => {
  const read = vi.fn(async () => table(fresh));
  return { read, t: { latest: () => latest && table(latest), read } as never };
};
const d = { pid: 10, port: 9222 } as never;

describe("browserProcessOwner", () => {
  it("answers from the last sweep when that shows it, without reading again", async () => {
    const { t, read } = tracker([chrome(9222)], []);
    expect(await browserProcessOwner(t, d)).toBe("ours");
    expect(read).not.toHaveBeenCalled();
  });

  it("reads once more for a browser launched since the last sweep", async () => {
    const { t, read } = tracker([], [chrome(9222)]);
    expect(await browserProcessOwner(t, d)).toBe("ours");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("says absent when that server's Chrome is on another port", async () => {
    expect(await browserProcessOwner(tracker(undefined, [chrome(9999)]).t, d)).toBe("absent");
  });

  it("says unknown when nothing can be known: no port, no table, no command lines", async () => {
    expect(await browserProcessOwner(tracker([], []).t, {} as never)).toBe("unknown");
    expect(await browserProcessOwner(tracker([], []).t, d)).toBe("unknown");
    expect(await browserProcessOwner(tracker([], [{ pid: 11, ppid: 10 }]).t, d)).toBe("unknown");
  });
});
