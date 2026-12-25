import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { plainKeyProtector } from "../data-key.js";
import { statIfExists } from "../../store/fsq.js";
import { SshKeyStore } from "./store.js";
import { removeTemp } from "../../temp.testkit.js";

// The one seam: a `stat` that fails for a reason other than "not there", which no real file gives
// on every platform.
vi.mock("../../store/fsq.js", async (original) => {
  const real = await original<typeof import("../../store/fsq.js")>();
  return { ...real, statIfExists: vi.fn(real.statIfExists) };
});
const real = (await vi.importActual<typeof import("../../store/fsq.js")>("../../store/fsq.js")).statIfExists;
/** The file whose name contains `part` cannot be looked at until the returned function is called. */
const busy = (part: string) => {
  vi.mocked(statIfExists).mockImplementation(async (p) => {
    if (p.includes(part)) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    return real(p);
  });
  return () => void vi.mocked(statIfExists).mockImplementation(real);
};

let dir: string;
const open = () => new SshKeyStore({ configDir: dir, protector: plainKeyProtector });
const pem = () => generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dispatch-sshkeys-"));
});
afterEach(async () => {
  await removeTemp(dir);
});

describe("SshKeyStore", () => {
  it("generates a key and never writes the private half in the clear", async () => {
    const s = open();
    await s.start();
    const key = await s.create({ mode: "generate", name: "deploy" });
    expect(key).toMatchObject({ name: "deploy", type: "ssh-ed25519", source: "generated", comment: "dispatch:deploy" });
    expect(key.publicKey).toMatch(/^ssh-ed25519 \S+ dispatch:deploy$/);
    const disk = await readFile(join(dir, "ssh-keys.json"), "utf8");
    expect(disk).not.toMatch(/PRIVATE KEY/);
    expect(JSON.stringify(await s.list())).not.toMatch(/PRIVATE KEY|"data"|"iv"/);

    // A fresh process decrypts it and can serve it.
    const again = open();
    await again.start();
    await again.grant({ keyId: key.id, scope: "project", projectId: "p1", via: "settings" });
    expect(again.identitiesFor("p1", "c1").map((i) => i.comment)).toEqual(["deploy"]);
  });

  it("imports a pasted key once and refuses the same key twice", async () => {
    const s = open();
    const text = pem();
    const k = await s.create({ mode: "import", name: "laptop", privateKey: text });
    expect(k.source).toBe("imported");
    await expect(s.create({ mode: "import", name: "again", privateKey: text })).rejects.toMatchObject({ status: 409 });
    await expect(s.create({ mode: "import", name: "junk", privateKey: "nope" })).rejects.toMatchObject({ status: 400 });
  });

  it("scopes grants: project grants reach every chat in the project, chat grants one chat, neither another project", async () => {
    const s = open();
    const a = await s.create({ mode: "generate", name: "a" });
    const b = await s.create({ mode: "generate", name: "b" });
    await s.grant({ keyId: a.id, scope: "project", projectId: "p1", via: "approval" });
    await s.grant({ keyId: b.id, scope: "chat", projectId: "p1", chatId: "c1", via: "approval" });
    const names = (p: string, c: string) => s.identitiesFor(p, c).map((i) => i.comment).sort();
    expect(names("p1", "c1")).toEqual(["a", "b"]);
    expect(names("p1", "c2")).toEqual(["a"]);
    expect(names("p2", "c1")).toEqual([]);

    // Idempotent, and a chat grant needs its chat.
    const again = await s.grant({ keyId: a.id, scope: "project", projectId: "p1", via: "settings" });
    expect(s.snapshot().grants.filter((g) => g.id === again.id)).toHaveLength(1);
    await expect(s.grant({ keyId: a.id, scope: "chat", projectId: "p1", via: "approval" })).rejects.toThrow(/chatId/);
  });

  it("revoking, deleting the chat, and deleting the key each take access away", async () => {
    const s = open();
    const a = await s.create({ mode: "generate", name: "a" });
    const g = await s.grant({ keyId: a.id, scope: "project", projectId: "p1", via: "settings" });
    await s.grant({ keyId: a.id, scope: "chat", projectId: "p1", chatId: "c1", via: "approval" });
    expect(await s.revoke(g.id)).toBe(true);
    expect(s.identitiesFor("p1", "c2")).toEqual([]);
    expect(s.identitiesFor("p1", "c1")).toHaveLength(1);
    await s.revokeChat("c1");
    expect(s.identitiesFor("p1", "c1")).toEqual([]);

    await s.grant({ keyId: a.id, scope: "project", projectId: "p1", via: "settings" });
    expect(await s.delete(a.id)).toBe(true);
    expect(s.snapshot()).toEqual({ keys: [], grants: [], pluginGrants: [] });
  });

  it("a second instance sharing the config dir sees grants the first made, and announces them", async () => {
    const one = open();
    const two = open();
    await one.start();
    await two.start();
    let changes = 0;
    two.onChange(() => changes++);
    const k = await one.create({ mode: "generate", name: "shared" });
    await one.grant({ keyId: k.id, scope: "project", projectId: "p1", via: "settings" });
    const seen = await two.list();
    expect(seen.keys.map((x) => x.name)).toEqual(["shared"]);
    expect(two.identitiesFor("p1", "anything")).toHaveLength(1);
    expect(changes).toBeGreaterThan(0);
  });

  it("records last use (batched), without blocking the signature", async () => {
    const s = open();
    const k = await s.create({ mode: "generate", name: "a" });
    await s.grant({ keyId: k.id, scope: "project", projectId: "p1", via: "settings" });
    s.identitiesFor("p1", "c1")[0]!.onUse!();
    expect((await s.list()).keys[0]!.lastUsedAt).toBeUndefined();
    await s.stop(); // flushes
    expect((await open().list()).keys[0]!.lastUsedAt).toBeTypeOf("number");
  });
});

describe("SshKeyStore — a file that cannot be read is not an empty one", () => {
  it("refuses to add a key over a store it could not look at, and keeps the keys in it", async () => {
    await open().create({ mode: "generate", name: "old" });
    const s = open();
    const free = busy("ssh-keys.json");
    await expect(s.create({ mode: "generate", name: "new" })).rejects.toThrow("EBUSY");
    free();
    await s.create({ mode: "generate", name: "new" });
    expect((await open().list()).keys.map((k) => k.name).sort()).toEqual(["new", "old"]);
  });

  it("keeps every other plugin's grant when the grant file is busy, and reads it again next time", async () => {
    const first = open();
    const key = await first.create({ mode: "generate", name: "k" });
    await first.grantPlugin(key.id, "plug-a");
    const s = open();
    const free = busy("plugin-grants");
    // The keys themselves still load: they do not depend on the plugins' file.
    expect((await s.list()).keys).toHaveLength(1);
    await expect(s.grantPlugin(key.id, "plug-b")).rejects.toThrow(/could not be read, so nothing was changed/);
    free();
    // A delete refused half way must not have dropped the key from memory: the file has not
    // changed, so nothing would load it again.
    await s.grant({ keyId: key.id, scope: "project", projectId: "p1", via: "settings" });
    const freeAgain = busy("plugin-grants");
    await expect(s.delete(key.id)).rejects.toThrow(/nothing was changed/);
    freeAgain();
    expect(s.identitiesFor("p1", "c1").map((i) => i.comment)).toEqual(["k"]);
    await s.grantPlugin(key.id, "plug-b");
    expect((await open().list()).pluginGrants!.map((g) => g.pluginId).sort()).toEqual(["plug-a", "plug-b"]);
  });

  it("does not take a grant file it could not read for one that grants a plugin nothing", async () => {
    const first = open();
    const key = await first.create({ mode: "generate", name: "k" });
    await first.grantPlugin(key.id, "plug-a");
    // Never read by this one, so all it knows of is no grant at all.
    const s = open();
    const free = busy("plugin-grants");
    await expect(s.revokePlugin("plug-a")).rejects.toThrow(/could not be read, so nothing was changed/);
    free();
    expect(await s.revokePlugin("plug-a")).toEqual(["k"]);
    expect((await open().list()).pluginGrants).toEqual([]);
  });
});

describe("SshKeyStore — sub-apps and plugins", () => {
  it("serves a project's sub-apps its PROJECT grants only, never a chat's", async () => {
    const s = open();
    await s.start();
    const proj = await s.create({ mode: "generate", name: "proj" });
    const chat = await s.create({ mode: "generate", name: "chat" });
    await s.grant({ keyId: proj.id, scope: "project", projectId: "p1", via: "settings" });
    await s.grant({ keyId: chat.id, scope: "chat", projectId: "p1", chatId: "c1", via: "approval" });
    expect(s.identitiesForProject("p1").map((i) => i.comment)).toEqual(["proj"]);
    expect(s.identitiesForProject("p2")).toEqual([]);
    // The chat itself still sees both.
    expect(s.identitiesFor("p1", "c1").map((i) => i.comment).sort()).toEqual(["chat", "proj"]);
  });

  it("keeps plugin grants in their own file, leaving ssh-keys.json readable by an older instance", async () => {
    const s = open();
    await s.start();
    const a = await s.create({ mode: "generate", name: "a" });
    const b = await s.create({ mode: "generate", name: "b" });
    const before = await readFile(join(dir, "ssh-keys.json"), "utf8");
    const g = await s.grantPlugin(a.id, "remote-host");
    expect(await s.grantPlugin(a.id, "remote-host")).toEqual(g); // idempotent
    // The keys file was not touched: an older host parses it with a schema
    // that knows chat and project grants only.
    expect(await readFile(join(dir, "ssh-keys.json"), "utf8")).toBe(before);
    const side = JSON.parse(await readFile(join(dir, "ssh-key-plugin-grants.json"), "utf8"));
    expect(side).toMatchObject({ version: 1, grants: [{ keyId: a.id, pluginId: "remote-host", via: "settings" }] });

    expect(s.identitiesForPlugin("remote-host").map((i) => i.comment)).toEqual(["a"]);
    expect(s.identitiesForPlugin("remote-host", b.id)).toEqual([]);
    expect(s.identitiesForPlugin("other")).toEqual([]);
    // Plugin grants reach no chat or sub-app.
    expect(s.identitiesForProject("p1")).toEqual([]);
    expect(s.keysForPlugin("remote-host").map((k) => k.name)).toEqual(["a"]);

    // A second process sees them.
    const again = open();
    await again.start();
    expect((await again.list()).pluginGrants).toHaveLength(1);
    expect(again.identitiesForPlugin("remote-host")).toHaveLength(1);

    expect(await s.revoke(g.id)).toBe(true);
    expect(s.identitiesForPlugin("remote-host")).toEqual([]);
    await expect(s.grantPlugin(a.id, "Not An Id")).rejects.toThrow(/plugin id/);
    await expect(s.grantPlugin("nope", "remote-host")).rejects.toThrow(/No such key/);
  });

  it("drops a plugin's grants on uninstall and a key's on delete, and ignores grants of a key an older instance deleted", async () => {
    const s = open();
    await s.start();
    const a = await s.create({ mode: "generate", name: "a" });
    const b = await s.create({ mode: "generate", name: "b" });
    await s.grantPlugin(a.id, "x");
    await s.grantPlugin(b.id, "x");
    await s.grantPlugin(b.id, "y");
    await s.delete(a.id);
    expect((await s.list()).pluginGrants!.map((g) => `${g.pluginId}:${g.keyId}`).sort()).toEqual([`x:${b.id}`, `y:${b.id}`]);
    expect(await s.revokePlugin("x")).toEqual(["b"]);
    expect(await s.revokePlugin("x")).toEqual([]);
    expect((await s.list()).pluginGrants!.map((g) => g.pluginId)).toEqual(["y"]);

    // An older instance deletes key b: it rewrites ssh-keys.json and knows
    // nothing of the plugin file, so the grant is left naming a missing key.
    const raw = JSON.parse(await readFile(join(dir, "ssh-keys.json"), "utf8"));
    raw.keys = raw.keys.filter((k: { id: string }) => k.id !== b.id);
    await writeFile(join(dir, "ssh-keys.json"), JSON.stringify(raw));
    const fresh = open();
    await fresh.start();
    expect((await fresh.list()).pluginGrants).toEqual([]);
    expect(fresh.identitiesForPlugin("y")).toEqual([]);
  });

  it("has nothing to take from a plugin without a grant, even when the keys cannot be read", async () => {
    const s = open();
    const a = await s.create({ mode: "generate", name: "a" });
    await s.grantPlugin(a.id, "x");
    await writeFile(join(dir, "ssh-keys.json"), 'nope "c2VjcmV0"');
    const fresh = open();
    // Asked before every new plugin install: a damaged key store must not stop those.
    expect(await fresh.revokePlugin("y")).toEqual([]);
    // Without what the parser says, which quotes the file.
    const failure = await fresh.revokePlugin("x").catch((err: unknown) => err as Error);
    expect(failure).toMatchObject({ message: `${join(dir, "ssh-keys.json")} is not valid JSON` });
    expect((failure as Error).cause).toBeUndefined();
  });

  it("tells its listeners of the other instance's grants when a revoke is what finds them", async () => {
    const one = open();
    const two = open();
    const a = await one.create({ mode: "generate", name: "a" });
    await two.start();
    let changes = 0;
    two.onChange(() => changes++);
    await one.grantPlugin(a.id, "x");
    expect(await two.revokePlugin("y")).toEqual([]);
    expect(two.keysForPlugin("x")).toHaveLength(1);
    expect(changes).toBe(1);
  });

  it("a broken plugin grants file grants nothing, and costs the chats none of their keys", async () => {
    const s = open();
    await s.start();
    const a = await s.create({ mode: "generate", name: "a" });
    await s.grant({ keyId: a.id, scope: "project", projectId: "p1", via: "settings" });
    await writeFile(join(dir, "ssh-key-plugin-grants.json"), "{ not json");
    const fresh = open();
    await fresh.start();
    expect(fresh.identitiesFor("p1", "c1")).toHaveLength(1);
    expect(fresh.identitiesForPlugin("x")).toEqual([]);
  });

  it("does not call a plugin's grants revoked while the file that holds them is broken", async () => {
    const s = open();
    const a = await s.create({ mode: "generate", name: "a" });
    await s.grantPlugin(a.id, "x");
    const file = join(dir, "ssh-key-plugin-grants.json");
    const good = await readFile(file, "utf8");
    for (const broken of [good.slice(0, -1), good.replace('"version": 1', '"version": 2')]) {
      await writeFile(file, broken);
      const fresh = open();
      // Mended by hand later, it would grant `x` the key again.
      await expect(fresh.revokePlugin("x")).rejects.toThrow(/ssh-key-plugin-grants\.json is not a valid list .* Fix or delete it/);
      await expect(fresh.revokePlugin("x")).rejects.toThrow(/Fix or delete it/);
      expect(await readFile(file, "utf8")).toBe(broken);
      await writeFile(file, good);
      expect(await fresh.revokePlugin("x")).toEqual(["a"]);
    }
    // A new grant replaces a broken file, and with it whatever was in there.
    await writeFile(file, "{ not json");
    const fresh = open();
    await fresh.grantPlugin(a.id, "y");
    expect(await fresh.revokePlugin("x")).toEqual([]);
  });
});
