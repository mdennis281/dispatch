import { afterEach, expect, it, vi } from "vitest";
import { execFile, execFileSync, spawn } from "node:child_process";
import { join } from "node:path";
import { execa } from "execa";
import { HarnessRegistry } from "./harness/index.js";
import { defaultRegistry } from "./harness/default-registry.js";
import { QuietRegistry } from "./harness/registry.testkit.js";
import { allowRealProviders, takeReached } from "./real-providers.testkit.js";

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
    "started claude.exe auth status",
    "started claude -p name this chat",
    "started codex --version",
  ]);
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
  // A name no machine has, spelled so that the wire would have caught it.
  await execa(join("no", "such", "claude"), { reject: false });
  expect(caught()).toEqual([]);
});
