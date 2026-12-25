import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { statIfExists } from "../store/fsq.js";
import { removeTemp } from "../temp.testkit.js";
import { SecretsService, expandSecretsInMcpServers, plainKeyProtector, type SecretKey } from "./secrets.js";

// The one seam: a `stat` that fails for a reason other than "not there", which no real file gives
// on every platform.
vi.mock("../store/fsq.js", async (original) => {
  const real = await original<typeof import("../store/fsq.js")>();
  return { ...real, statIfExists: vi.fn(real.statIfExists) };
});
const busy = () => vi.mocked(statIfExists).mockRejectedValueOnce(Object.assign(new Error("EBUSY"), { code: "EBUSY" }));

let dir: string;
const svc = () => new SecretsService({ configDir: dir, protector: plainKeyProtector });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dispatch-secrets-"));
});
afterEach(() => removeTemp(dir));

describe("SecretsService", () => {
  it("round-trips a value through encryption and never writes it in the clear", async () => {
    const s = svc();
    await s.start();
    await s.set({ name: "API_KEY", scope: "global" }, "sk-very-secret");
    expect(s.resolve(undefined, "API_KEY")).toBe("sk-very-secret");
    const onDisk = await readFile(join(dir, "secrets.json"), "utf8");
    expect(onDisk).not.toContain("sk-very-secret");

    const fresh = svc();
    await fresh.start();
    expect(fresh.resolve("p1", "API_KEY")).toBe("sk-very-secret");
  });

  it("prefers a project's own secret over the global one", async () => {
    const s = svc();
    await s.set({ name: "TOKEN", scope: "global" }, "global");
    await s.set({ name: "TOKEN", scope: "project", projectId: "p1" }, "mine");
    expect(s.resolve("p1", "TOKEN")).toBe("mine");
    expect(s.resolve("p2", "TOKEN")).toBe("global");
    expect((await s.list("p2")).map((x) => x.scope)).toEqual(["global"]);
  });

  it("lists names without values", async () => {
    const s = svc();
    await s.set({ name: "A", scope: "global" }, "value-a");
    const listed = await s.list();
    expect(JSON.stringify(listed)).not.toContain("value-a");
    expect(listed[0]).toMatchObject({ name: "A", scope: "global" });
  });

  it("deletes, reports whether anything went, and doesn't announce its own writes", async () => {
    const s = svc();
    const seen: SecretKey[][] = [];
    s.onExternalChange((c) => void seen.push(c));
    await s.set({ name: "A", scope: "global" }, "x");
    expect(await s.delete({ name: "A", scope: "global" })).toBe(true);
    expect(await s.delete({ name: "A", scope: "global" })).toBe(false);
    expect(s.resolve(undefined, "A")).toBeUndefined();
    expect(seen).toHaveLength(0);
  });

  it("refuses to save over a file it could not look at, and keeps every secret in it", async () => {
    await svc().set({ name: "OLD", scope: "global" }, "keep-me");
    const s = svc();
    busy();
    await expect(s.set({ name: "NEW", scope: "global" }, "x")).rejects.toThrow("EBUSY");
    await s.set({ name: "NEW", scope: "global" }, "x");
    const fresh = svc();
    await fresh.start();
    expect(fresh.resolve(undefined, "OLD")).toBe("keep-me");
    expect(fresh.resolve(undefined, "NEW")).toBe("x");
  });

  it("does not tell sessions their secrets are gone when the file is busy for a moment", async () => {
    const s = svc();
    await s.set({ name: "A", scope: "global" }, "x");
    const seen: SecretKey[][] = [];
    s.onExternalChange((c) => void seen.push(c));
    busy();
    await expect(s.list()).rejects.toThrow("EBUSY");
    expect(s.resolve(undefined, "A")).toBe("x");
    expect(seen).toEqual([]);
  });

  it("refuses a project secret with no project and a malformed name", async () => {
    const s = svc();
    await expect(s.set({ name: "A", scope: "project" }, "x")).rejects.toThrow(/projectId/);
    await expect(s.set({ name: "not-valid", scope: "global" }, "x")).rejects.toThrow();
  });

  it("sees a save made by another instance sharing the config dir", async () => {
    const a = svc();
    const b = svc();
    await a.start();
    await b.start();
    const seen: SecretKey[][] = [];
    b.onExternalChange((c) => void seen.push(c));
    await a.set({ name: "SHARED", scope: "global" }, "from-a");
    // mtime granularity: make sure b's cached stamp can't equal the new one.
    await new Promise((r) => setTimeout(r, 20));
    await b.list();
    expect(b.resolve(undefined, "SHARED")).toBe("from-a");
    expect(seen.flat().map((k) => k.name)).toContain("SHARED");
    // …and b's own save keeps a's entry rather than overwriting the file from its cache.
    await b.set({ name: "OTHER", scope: "global" }, "from-b");
    const c = svc();
    await c.start();
    expect(c.resolve(undefined, "SHARED")).toBe("from-a");
  });

  it("refuses a ciphertext moved onto a different name", async () => {
    const s = svc();
    await s.set({ name: "REAL", scope: "global" }, "x");
    const path = join(dir, "secrets.json");
    const file = JSON.parse(await readFile(path, "utf8"));
    file.entries[0].name = "STOLEN";
    await writeFile(path, JSON.stringify(file));
    const fresh = svc();
    await fresh.start();
    expect(fresh.resolve(undefined, "STOLEN")).toBeUndefined();
  });
});

describe("expandSecretsInMcpServers", () => {
  it("fills every string field a runtime reads, leaves ${VAR} and the input untouched", () => {
    const servers = {
      remote: { type: "http", url: "https://x/${secret:PATH}", headers: { Authorization: "Bearer ${secret:K}" } },
      local: { type: "stdio", command: "npx", args: ["--key", "${secret:K}"], env: { A: "${secret:K}", B: "${HOME}" } },
    };
    const before = JSON.stringify(servers);
    const out = expandSecretsInMcpServers(servers as never, (n) => ({ K: "v", PATH: "p" })[n]);
    expect(out.remote).toMatchObject({ url: "https://x/p", headers: { Authorization: "Bearer v" } });
    expect(out.local).toMatchObject({ args: ["--key", "v"], env: { A: "v", B: "${HOME}" } });
    expect(JSON.stringify(servers)).toBe(before);
  });
});
