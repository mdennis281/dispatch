import { beforeEach, afterEach, describe, expect, it } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { plainKeyProtector } from "../data-key.js";
import { SshKeyStore } from "./store.js";

let dir: string;
const open = () => new SshKeyStore({ configDir: dir, protector: plainKeyProtector });
const pem = () => generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dispatch-sshkeys-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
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
    expect(s.snapshot()).toEqual({ keys: [], grants: [] });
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
