import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lazyInstance, reservedDispatchPorts } from "./plugins.js";
import { removeTemp } from "../../temp.testkit.js";

const installed = vi.hoisted(() => ({ dataDir: "" }));
vi.mock("../inspect.js", () => ({ installedRootPaths: () => installed }));

let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "dispatch-plugin-wiring-"));
  installed.dataDir = join(tmp, "data");
  await mkdir(installed.dataDir);
});
afterEach(() => removeTemp(tmp));

describe("reservedDispatchPorts", () => {
  const stablePort = async () =>
    (await reservedDispatchPorts(5001)).find((p) => p.reason.includes("(stable)"))?.port;

  it("names the port the installed launcher actually took, re-read on each call", async () => {
    expect(await stablePort()).toBeUndefined();
    await writeFile(join(tmp, "runtime.json"), JSON.stringify({ port: 4321 }));
    expect(await stablePort()).toBe(4321);
  });

  it("does without it when the launcher's file is unreadable", async () => {
    await writeFile(join(tmp, "runtime.json"), "{ half a fi");
    expect(await stablePort()).toBeUndefined();
    expect((await reservedDispatchPorts(5001)).some((p) => p.port === 5001)).toBe(true);
  });
});

describe("lazyInstance", () => {
  it("writes nothing until a plugin asks who it is running in, then keeps the answer", () => {
    const read = lazyInstance(installed.dataDir);
    expect(existsSync(join(installed.dataDir, "instance.json"))).toBe(false);
    const first = read();
    expect(first?.id).toBeTruthy();
    expect(read()).toBe(first);
  });

  it("answers nothing, rather than throwing, when the identity cannot be stored", () => {
    expect(lazyInstance(undefined as never)()).toBeUndefined();
  });
});
