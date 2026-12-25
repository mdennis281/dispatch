/** What is said of a damaged credential file: which one, and where. Never what is in it. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureLogs } from "../log.js";
import { removeTemp } from "../temp.testkit.js";
import { plainKeyProtector, readCredentialFile } from "./data-key.js";
import { SecretsService } from "./secrets.js";
import { SshKeyStore } from "./ssh-keys/store.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => removeTemp(d)));
});
async function tmp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dispatch-credential-files-"));
  dirs.push(dir);
  return dir;
}

/** Stands in for the content. Not hexadecimal, and in no path or message. */
const FAKE = "ZmFrZS1rZXktZm9yLXRlc3Rz";
/** Its opening quote is lost, which JSON.parse reports by quoting the text around it. */
const DAMAGED = `{ "version": 1, "protection": "none", "key": ${FAKE}" }`;

describe("readCredentialFile", () => {
  it.each([
    ["a fault JSON.parse quotes the text of", DAMAGED, "is not valid JSON"],
    ["one it gives the position of", `{ "key": "${FAKE}" "x": 1 }`, "is not valid JSON at position 36 (line 1 column 37)"],
    ["something left after the end", `{ "key": "${FAKE}" }}`, "is not valid JSON at position 37 (line 1 column 38)"],
    ["a file that was cut off", `{ "key": "${FAKE}",`, /^is not valid JSON(?: at position \d+ \(line 1 column \d+\)|: it ends too early)$/],
    ["a file cut off after a value", "[1", /^is not valid JSON(?: at position \d+ \(line 1 column \d+\)|: it ends too early)$/],
    ["a short file, which it quotes whole", "ZmFrZS1r", "is not valid JSON"],
  ])("names the file and not its content: %s", async (_what, text, says) => {
    const file = join(await tmp(), "some.key");
    await writeFile(file, text);
    const err = (await readCredentialFile(file).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(Error);
    expect(err.message.slice(0, file.length + 1)).toBe(`${file} `);
    const rest = err.message.slice(file.length + 1);
    if (typeof says === "string") expect(rest).toBe(says);
    else expect(rest).toMatch(says);
    // Not on the way out by another door either: crash.log writes the stack.
    expect(err.cause).toBeUndefined();
    expect(err.stack).not.toContain(FAKE.slice(0, 4));
  });

  it("reads a good one, and a missing one as nothing", async () => {
    const file = join(await tmp(), "some.key");
    expect(await readCredentialFile(file)).toBeUndefined();
    await writeFile(file, '{ "a": 1 }');
    expect(await readCredentialFile(file)).toEqual({ a: 1 });
  });
});

/** A config folder with one SSH key and one secret in it. */
async function stores() {
  const configDir = await tmp();
  const ssh = () => new SshKeyStore({ configDir, protector: plainKeyProtector });
  const secrets = () => new SecretsService({ configDir, protector: plainKeyProtector });
  await ssh().create({ mode: "generate", name: "laptop" });
  await secrets().set({ scope: "global", name: "FAKE_TOKEN" }, "not a real one");
  return { configDir, ssh, secrets };
}

describe("the log line about a damaged file", () => {
  it.each(["ssh-keys.json", "ssh-keys.key", "secrets.json", "secrets.key"])("names %s at startup", async (name) => {
    const { configDir, ssh, secrets } = await stores();
    const file = join(configDir, name);
    const logs = captureLogs();
    try {
      await writeFile(file, DAMAGED);
      await (name.startsWith("ssh") ? ssh() : secrets()).start();
      // Valid JSON, and not what belongs there.
      await writeFile(file, `{ "version": 1, "protection": "${FAKE}", "key": 1 }`);
      await (name.startsWith("ssh") ? ssh() : secrets()).start();
    } finally {
      logs.restore();
    }
    expect(logs.records.map((r) => [r.level, r.err?.message])).toEqual([
      ["warn", `${file} is not valid JSON`],
      ["warn", expect.stringMatching(/ is not a valid (?:SSH key store|secrets file|data key file)$/)],
    ]);
    expect(logs.records[1]!.err!.message.startsWith(file)).toBe(true);
    expect(JSON.stringify(logs.records)).not.toContain(FAKE.slice(0, 4));
  });

  it("names it on a reload too", async () => {
    const { configDir, ssh, secrets } = await stores();
    const [keys, values] = [ssh(), secrets()];
    await keys.start({ watch: true });
    await values.start({ watch: true });
    const logs = captureLogs();
    try {
      const files = ["ssh-keys.json", "secrets.json"].map((n) => join(configDir, n));
      for (const f of files) await writeFile(f, DAMAGED);
      // The watchers poll every two seconds.
      await vi.waitFor(() => expect(logs.records.length).toBeGreaterThanOrEqual(2), { timeout: 10_000, interval: 50 });
      expect(new Set(logs.records.map((r) => r.err?.message))).toEqual(new Set(files.map((f) => `${f} is not valid JSON`)));
      // What was loaded before it was damaged goes on working.
      expect(values.resolve(undefined, "FAKE_TOKEN")).toBe("not a real one");
      expect(await readFile(files[1]!, "utf8")).toBe(DAMAGED);
    } finally {
      logs.restore();
      await keys.stop();
      values.stop();
    }
  }, 15_000);
});
