import { mkdtempSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withFileLock } from "./file-lock.js";
import { removeTemp } from "../../../server/src/temp.testkit.js";

const busy = () => new Error("busy");
let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "file-lock-"));
  file = join(dir, "data.json");
});
afterEach(() => removeTemp(dir));

const exists = (p: string) => stat(p).then(() => true, () => false);

describe("withFileLock", () => {
  it("serialises overlapping read-modify-write tasks", async () => {
    await writeFile(file, "0");
    const bump = () =>
      withFileLock(
        file,
        async () => {
          const n = Number(await readFile(file, "utf8"));
          await new Promise((r) => setTimeout(r, 5));
          await writeFile(file, String(n + 1));
        },
        { waitMs: 5_000, busy },
      );
    await Promise.all(Array.from({ length: 8 }, bump));
    expect(await readFile(file, "utf8")).toBe("8");
    expect(await exists(`${file}.lock`)).toBe(false);
  });

  it("releases the lock when the task throws", async () => {
    await expect(
      withFileLock(file, async () => { throw new Error("boom"); }, { waitMs: 1_000, busy }),
    ).rejects.toThrow("boom");
    expect(await exists(`${file}.lock`)).toBe(false);
  });

  it("recovers a lock whose owner process is gone", async () => {
    await mkdir(`${file}.lock`);
    // A pid far above any real one: kill(pid, 0) answers ESRCH.
    await writeFile(join(`${file}.lock`, "owner.json"), JSON.stringify({ pid: 2 ** 22 + 12345, nonce: "dead" }));
    await expect(withFileLock(file, async () => "ran", { waitMs: 1_000, busy })).resolves.toBe("ran");
  });

  it("throws the caller's busy error while a live owner holds it", async () => {
    await mkdir(`${file}.lock`);
    await writeFile(join(`${file}.lock`, "owner.json"), JSON.stringify({ pid: process.pid, nonce: "live" }));
    await expect(withFileLock(file, async () => "ran", { waitMs: 100, busy })).rejects.toThrow("busy");
    // Not ours, so not removed.
    expect(await exists(join(`${file}.lock`, "owner.json"))).toBe(true);
  });

  it("does not release a lock that another holder took over", async () => {
    await withFileLock(
      file,
      async () => {
        // Simulate a stale-owner recovery by someone else mid-task.
        await writeFile(join(`${file}.lock`, "owner.json"), JSON.stringify({ pid: process.pid, nonce: "theirs" }));
      },
      { waitMs: 1_000, busy },
    );
    const owner = JSON.parse(await readFile(join(`${file}.lock`, "owner.json"), "utf8")) as { nonce: string };
    expect(owner.nonce).toBe("theirs");
  });
});
