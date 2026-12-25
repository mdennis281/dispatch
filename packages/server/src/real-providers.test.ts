import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { exec, execFile, execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { execa } from "execa";
import { HarnessRegistry } from "./harness/index.js";
import { defaultRegistry } from "./harness/default-registry.js";
import { QuietRegistry } from "./harness/registry.testkit.js";
import { allowRealProviders, takeReached } from "./real-providers.testkit.js";

/** A folder with a `claude` this platform finds by that name, and which says so if it ever runs. */
let shims: string;
beforeAll(async () => {
  shims = await mkdtemp(join(tmpdir(), "cm shims-"));
  const ran = join(shims, "ran");
  await writeFile(join(shims, "claude.cmd"), `@echo ran> "${ran}"\r\n`);
  await writeFile(join(shims, "claude"), `#!/bin/sh\necho ran > "${ran}"\n`, { mode: 0o755 });
});
afterAll(async () => {
  await rm(shims, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

// Each case trips the wire on purpose, so it takes what it caught.
const caught = () => takeReached().map((e) => e.message);
afterEach(() => {
  expect(caught()).toEqual([]);
});

it("catches a provider CLI however it is started, and starts nothing", async () => {
  const failure = await new Promise((done) => spawn("codex", ["app-server"]).on("error", done));
  expect(failure).toMatchObject({ code: "ENOENT" });
  await new Promise((done) => execFile(join("C:/x", "claude.exe"), ["auth", "status"], done));
  await execa("claude", ["-p", "name this chat"], { reject: false });
  expect(() => execFileSync("codex", ["--version"])).toThrow(/ENOENT/);
  expect(caught()).toEqual([
    "started codex app-server",
    "started claude auth status",
    "started claude -p name this chat",
    "started codex --version",
  ]);
});

it("catches one that is started through a shell, as an npm shim is on Windows", async () => {
  const env = { PATH: shims, Path: shims };
  await execa("claude", ["-p", "name this chat"], { reject: false, env });
  await execa(join(shims, "claude.cmd"), ["-p", "name this chat"], { reject: false });
  await execa("claude", ["auth", "status"], { reject: false, env: { PATH: "", Path: "" } });
  await new Promise((done) => exec("claude auth status", { env: { ...process.env, ...env } }, done));
  await new Promise((done) => exec(`"${join(shims, "claude")}" -p hi`, done));
  expect(existsSync(join(shims, "ran"))).toBe(false);
  expect(caught()).toEqual([
    "started claude -p name this chat",
    "started claude -p name this chat",
    "started claude auth status",
    "started claude auth status",
    "started claude -p hi",
  ]);
});

it("leaves a shell alone that only mentions one", async () => {
  const { stdout } = await promisify(exec)("echo claude");
  expect(stdout.trim()).toBe("claude");
});

it("catches a call to a model API", async () => {
  await expect(fetch("https://api.anthropic.com/api/oauth/usage?x=1")).rejects.toThrow("fetch failed");
  expect(caught()).toEqual(["called api.anthropic.com/api/oauth/usage"]);
});

it("says where it was reached from", async () => {
  await execa("claude", { reject: false });
  expect(takeReached()[0]!.stack).toContain("real-providers.test.ts");
});

it("leaves every other program alone, and an adapter asking which CLI it has", () => {
  expect(execFileSync(process.execPath, ["-p", "1+1"], { encoding: "utf8" }).trim()).toBe("2");
  expect(() => execFileSync(process.env.DISPATCH_CLAUDE_PATH!, ["--version"])).toThrow(/ENOENT/);
});

it("gives an app a quiet registry when the test names none", async () => {
  expect(defaultRegistry()).toBeInstanceOf(QuietRegistry);
  const real = await vi.importActual<typeof import("./harness/default-registry.js")>("./harness/default-registry.js");
  expect(real.defaultRegistry()).not.toBeInstanceOf(QuietRegistry);
  expect(real.defaultRegistry()).toBeInstanceOf(HarnessRegistry);
});

// Last: it lasts for the rest of the file.
it("steps aside for a suite that is about the real thing", async () => {
  allowRealProviders();
  expect(process.env.DISPATCH_CLAUDE_PATH).toBeUndefined();
  await execa("claude", ["-p", "hi"], { env: { PATH: shims, Path: shims } });
  expect(existsSync(join(shims, "ran"))).toBe(true);
  expect(caught()).toEqual([]);
});
