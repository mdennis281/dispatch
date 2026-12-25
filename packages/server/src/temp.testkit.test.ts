import { expect, it } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTemp } from "./temp.testkit.js";

it("removes a folder a process is still working in, once that process ends", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cm-temp-"));
  await mkdir(join(dir, "a", "b"), { recursive: true });
  await writeFile(join(dir, "a", "b", "file"), "x");
  // On Windows this holds `a/b` for as long as it runs. Elsewhere nothing does.
  const child = spawn(process.execPath, ["-e", "console.log(1); setTimeout(() => {}, 1000)"], { cwd: join(dir, "a", "b") });
  await once(child.stdout, "data");

  await removeTemp(dir);
  expect(existsSync(dir)).toBe(false);
});

it("has nothing to say about a folder that is already gone", async () => {
  await removeTemp(join(tmpdir(), "cm-temp-never-made"));
});
