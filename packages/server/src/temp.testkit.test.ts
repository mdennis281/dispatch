import { expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTemp } from "./temp.testkit.js";

/** A folder with a process working two levels down. That holds it, on Windows. */
async function heldFor(ms: number): Promise<{ dir: string; child: ChildProcess }> {
  const dir = await mkdtemp(join(tmpdir(), "cm-temp-"));
  const cwd = join(dir, "a", "b");
  await mkdir(cwd, { recursive: true });
  await writeFile(join(cwd, "file"), "x");
  const child = spawn(process.execPath, ["-e", `console.log(1); setTimeout(() => {}, ${ms})`], { cwd });
  await once(child.stdout, "data");
  return { dir, child };
}

it("removes a folder a process is still working in, once that process ends", async () => {
  const { dir } = await heldFor(1000);
  await removeTemp(dir);
  expect(existsSync(dir)).toBe(false);
});

it.runIf(process.platform === "win32")("gives up in time on one that is never let go, and names it", async () => {
  const { dir, child } = await heldFor(60_000);
  const started = Date.now();
  await expect(removeTemp(dir, 1000)).rejects.toMatchObject({ code: "EBUSY", path: join(dir, "a", "b") });
  expect(Date.now() - started).toBeLessThan(10_000);

  child.kill();
  await removeTemp(dir);
  expect(existsSync(dir)).toBe(false);
});

it("has nothing to say about a folder that is already gone", async () => {
  await removeTemp(join(tmpdir(), "cm-temp-never-made"));
});
