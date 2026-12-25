import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { connect, type Socket } from "node:net";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SSH_KEY_ANSWERS } from "@dispatch/shared";
import { plainKeyProtector } from "../data-key.js";
import { SshReader } from "./openssh.js";
import { SshKeysService, slashPipe, type SshKeyAsk } from "./service.js";
import { removeTemp } from "../../temp.testkit.js";

/** The comments an agent endpoint lists — one REQUEST_IDENTITIES round trip. */
async function listed(endpoint: string): Promise<string[]> {
  const sock = await new Promise<Socket>((resolve, reject) => {
    const s = connect(endpoint, () => resolve(s));
    s.once("error", reject);
  });
  try {
    const body = await new Promise<Buffer>((resolve, reject) => {
      let buf = Buffer.alloc(0);
      sock.on("data", (c: Buffer) => {
        buf = Buffer.concat([buf, c]);
        if (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) resolve(buf.subarray(4, 4 + buf.readUInt32BE(0)));
      });
      sock.once("error", reject);
      sock.write(Buffer.from([0, 0, 0, 1, 11]));
    });
    const r = new SshReader(body);
    expect(r.byte()).toBe(12);
    return Array.from({ length: r.uint32() }, () => {
      r.string();
      return r.text();
    });
  } finally {
    sock.destroy();
  }
}

/** The endpoint a native client connects to: the pipe on Windows, the socket elsewhere. */
const native = (env: Record<string, string>) => env.DISPATCH_SSH_AGENT_PIPE ?? env.SSH_AUTH_SOCK!;

let dir: string;
let svc: SshKeysService;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dispatch-sshsvc-"));
  // runDir pinned to the temp dir so Windows doesn't sweep a real data dir.
  svc = new SshKeysService({ configDir: dir, dataDir: dir, runDir: dir, protector: plainKeyProtector });
  await svc.store.start();
});
afterEach(async () => {
  await svc.dispose();
  await removeTemp(dir);
});

const answering = (answer: string | null, seen: unknown[] = []): SshKeyAsk =>
  async (payload, question) => {
    seen.push({ payload, question });
    return answer === null ? { answer: null, message: "dismissed" } : { answer };
  };

describe("SshKeysService.request", () => {
  it("grants for the chat or the project as the human chooses, and recognises it next time", async () => {
    const key = await svc.store.create({ mode: "generate", name: "Deploy" });
    const seen: Array<{ payload: { keyName: string; projectName?: string }; question: { options: { label: string }[] } }> = [];
    const chat = svc.bind({
      chatId: "c1",
      projectId: "p1",
      projectName: async () => "Shop",
      ask: answering(SSH_KEY_ANSWERS.chat, seen),
    });
    const r = await chat.request({ key: "deploy", reason: "push the release tag" });
    expect(r).toMatchObject({ status: "granted", scope: "chat", already: false });
    expect(seen[0]!.payload).toMatchObject({ keyName: "Deploy", projectName: "Shop" });
    expect(seen[0]!.question.options.map((o) => o.label)).toEqual(Object.values(SSH_KEY_ANSWERS));
    // No second card for a key already granted.
    expect(await chat.request({ key: key.fingerprint, reason: "again" })).toMatchObject({ status: "granted", already: true });
    expect(seen).toHaveLength(1);

    const sibling = svc.bind({ chatId: "c2", projectId: "p1", ask: answering(SSH_KEY_ANSWERS.project) });
    expect((await sibling.list()).keys[0]!.access).toBe("none");
    expect(await sibling.request({ key: key.id, reason: "x" })).toMatchObject({ status: "granted", scope: "project" });
    const third = svc.bind({ chatId: "c3", projectId: "p1", ask: answering(null) });
    expect((await third.list()).keys[0]!.access).toBe("project");
  });

  it("treats deny, a dismissed card and free text as denials", async () => {
    await svc.store.create({ mode: "generate", name: "k" });
    for (const answer of [SSH_KEY_ANSWERS.deny, null, "sure, go ahead"]) {
      const b = svc.bind({ chatId: `c-${answer}`, projectId: "p1", ask: answering(answer) });
      expect((await b.request({ key: "k", reason: "r" })).status).toBe("denied");
    }
    expect(svc.store.snapshot().grants).toEqual([]);
  });

  it("is unavailable without a project, or for a key that isn't stored", async () => {
    await svc.store.create({ mode: "generate", name: "k" });
    const noProject = svc.bind({ chatId: "c", ask: answering(SSH_KEY_ANSWERS.chat) });
    expect(await noProject.request({ key: "k", reason: "r" })).toMatchObject({ status: "unavailable" });
    const b = svc.bind({ chatId: "c", projectId: "p", ask: answering(SSH_KEY_ANSWERS.chat) });
    const r = await b.request({ key: "nope", reason: "r" });
    expect(r).toMatchObject({ status: "unavailable" });
    expect(r.status === "unavailable" && r.message).toContain('"k"');
  });
});

describe("SshKeysService.create", () => {
  it("makes the key only once the card is approved, grants it as chosen, and serves it at once", async () => {
    const seen: Array<{ payload: Record<string, unknown>; question: { question: string } }> = [];
    const b = svc.bind({ chatId: "c1", projectId: "p1", projectName: async () => "Lab", ask: async (payload, question) => {
      // The card is up and nothing exists yet — the key is made after the answer.
      expect(svc.store.snapshot().keys).toEqual([]);
      seen.push({ payload, question });
      return { answer: SSH_KEY_ANSWERS.project };
    } });
    const r = await b.create({ name: "ai-box (dipduo@10.0.0.77)", reason: "replace the password ssh-mcp" });
    expect(r).toMatchObject({ status: "created", scope: "project", key: { name: "ai-box (dipduo@10.0.0.77)", type: "ssh-ed25519" } });
    expect(seen[0]!.payload).toMatchObject({ create: true, keyId: "", fingerprint: "", type: "ssh-ed25519", projectName: "Lab" });
    expect(seen[0]!.question.question).toContain("Create a new ssh-ed25519 SSH key");
    if (r.status !== "created") throw new Error("unreachable");
    expect(r.key.publicKey).toMatch(/^ssh-ed25519 \S+ dispatch:ai-box/);
    expect(svc.store.snapshot().grants).toMatchObject([{ keyId: r.key.id, scope: "project", projectId: "p1", via: "approval" }]);
    expect((await b.list()).keys[0]!.access).toBe("project");
    expect(await listed(native(await svc.envFor("c1", "p1")))).toEqual(["ai-box (dipduo@10.0.0.77)"]);
  });

  it("creates nothing when the card is denied, dismissed or answered in prose", async () => {
    for (const answer of [SSH_KEY_ANSWERS.deny, null, "yes please"]) {
      const b = svc.bind({ chatId: `c-${answer}`, projectId: "p1", ask: answering(answer) });
      expect((await b.create({ name: "new", reason: "r" })).status).toBe("denied");
    }
    expect(svc.store.snapshot()).toMatchObject({ keys: [], grants: [] });
  });

  it("refuses a name already taken (any case) without raising a card, and a chat with no project", async () => {
    await svc.store.create({ mode: "generate", name: "Pi" });
    const seen: unknown[] = [];
    const b = svc.bind({ chatId: "c", projectId: "p", ask: answering(SSH_KEY_ANSWERS.chat, seen) });
    const r = await b.create({ name: " pi ", reason: "r" });
    expect(r).toMatchObject({ status: "unavailable" });
    expect(r.status === "unavailable" && r.message).toContain("ssh_key_request");
    expect(seen).toEqual([]);
    const noProject = svc.bind({ chatId: "c", ask: answering(SSH_KEY_ANSWERS.chat) });
    expect(await noProject.create({ name: "x", reason: "r" })).toMatchObject({ status: "unavailable" });
    expect(svc.store.snapshot().keys).toHaveLength(1);
  });

  // Review finding on #615: the pre-card check alone let two approved cards
  // (or a card and Settings) store two keys under one name.
  it("re-checks the name after the answer: one taken while the card was up is refused, nothing made", async () => {
    const b = svc.bind({ chatId: "c", projectId: "p", ask: async () => {
      await svc.store.create({ mode: "generate", name: "AI-Box" }); // added in Settings meanwhile
      return { answer: SSH_KEY_ANSWERS.chat };
    } });
    const r = await b.create({ name: "ai-box", reason: "r" });
    expect(r).toMatchObject({ status: "unavailable" });
    expect(r.status === "unavailable" && r.message).toContain('"AI-Box" already exists');
    expect(svc.store.snapshot().keys.map((k) => k.name)).toEqual(["AI-Box"]);
    expect(svc.store.snapshot().grants).toEqual([]);
  });
});

describe("slashPipe", () => {
  it("spells a named pipe the way ssh.exe's -o IdentityAgent accepts it", () => {
    expect(slashPipe("\\\\.\\pipe\\dispatch-ssh-agent-ab12")).toBe("//./pipe/dispatch-ssh-agent-ab12");
  });
});

describe("SshKeysService.envFor", () => {
  it("points the chat at its own agent, the same one every time", async () => {
    const a = await svc.envFor("c1", "p1");
    expect(a.SSH_AUTH_SOCK).toBeTruthy();
    expect((await svc.envFor("c1", "p1")).SSH_AUTH_SOCK).toBe(a.SSH_AUTH_SOCK);
    expect((await svc.envFor("c2", "p1")).SSH_AUTH_SOCK).not.toBe(a.SSH_AUTH_SOCK);
    expect(svc.cachedEnv("c1", "p1")).toEqual(a);
    // Forward slashes: ssh.exe's `-o IdentityAgent=` refuses the backslashed name.
    if (process.platform === "win32") expect(a.DISPATCH_SSH_AGENT_PIPE).toMatch(/^\/\/\.\/pipe\/dispatch-ssh-agent-[0-9a-f]+$/);
    if (process.platform === "win32") expect(await listed(a.DISPATCH_SSH_AGENT_PIPE!)).toEqual([]);
    if (process.platform === "win32") expect((await svc.bind({ chatId: "c1", projectId: "p1", ask: answering(null) }).list()).agent?.pipe).toBe(a.DISPATCH_SSH_AGENT_PIPE);
    // Never a second PATH spelling beside the one the environment uses.
    const pathKeys = Object.keys({ ...process.env, ...a }).filter((k) => k.toUpperCase() === "PATH");
    expect(pathKeys).toHaveLength(1);
  });

  it("forgets the chat's agent when the chat is deleted, with its chat grants", async () => {
    const k = await svc.store.create({ mode: "generate", name: "k" });
    await svc.store.grant({ keyId: k.id, scope: "chat", projectId: "p1", chatId: "c1", via: "approval" });
    await svc.envFor("c1", "p1");
    await svc.chatDeleted("c1");
    expect(svc.cachedEnv("c1", "p1")).toBeUndefined();
    expect(svc.store.snapshot().grants).toEqual([]);
  });
});

describe("SshKeysService.projectEnv (sub-apps)", () => {
  it("serves the project's project grants — not a chat's — live, from one agent per project", async () => {
    const proj = await svc.store.create({ mode: "generate", name: "proj" });
    const chat = await svc.store.create({ mode: "generate", name: "chat" });
    await svc.store.grant({ keyId: chat.id, scope: "chat", projectId: "p1", chatId: "c1", via: "approval" });
    const base = { PATH: "/usr/bin", OTHER: "x" };
    const env = await svc.projectEnv("p1", base);
    expect(env.SSH_AUTH_SOCK).toBeTruthy();
    // Same forward-slash spelling as a chat's, so ssh.exe -o IdentityAgent works in a sub-app too.
    if (process.platform === "win32") expect(env.DISPATCH_SSH_AGENT_PIPE).toMatch(/^[/][/][.][/]pipe[/]/);
    expect(await listed(native(env))).toEqual([]);
    // Granted while the sub-app runs: its next request sees it, no restart.
    await svc.store.grant({ keyId: proj.id, scope: "project", projectId: "p1", via: "settings" });
    expect(await listed(native(env))).toEqual(["proj"]);
    // Same agent for the project's next sub-app; a different one for another project.
    expect((await svc.projectEnv("p1", base)).SSH_AUTH_SOCK).toBe(env.SSH_AUTH_SOCK);
    expect((await svc.projectEnv("p2", base)).SSH_AUTH_SOCK).not.toBe(env.SSH_AUTH_SOCK);
    // Not the chat's agent either.
    expect((await svc.envFor("c1", "p1")).SSH_AUTH_SOCK).not.toBe(env.SSH_AUTH_SOCK);
    // Only the base's own PATH spelling, and only what the overlay sets.
    expect(Object.keys(env).filter((k) => k.toUpperCase() === "PATH").every((k) => k === "PATH")).toBe(true);
    expect(env.OTHER).toBeUndefined();
  });
});

describe("SshKeysService.forPlugin (ctx.ssh)", () => {
  it("lists and serves only the keys granted to that plugin, narrowed to one on request", async () => {
    const a = await svc.store.create({ mode: "generate", name: "alpha" });
    const b = await svc.store.create({ mode: "generate", name: "beta" });
    await svc.store.create({ mode: "generate", name: "not-granted" });
    await svc.store.grant({ keyId: b.id, scope: "project", projectId: "p1", via: "settings" });
    await svc.store.grantPlugin(a.id, "rh");
    await svc.store.grantPlugin(b.id, "rh");
    await svc.store.grantPlugin(b.id, "other");
    const ssh = svc.forPlugin("rh");

    const keys = await ssh.keys();
    expect(keys.map((k) => k.name)).toEqual(["alpha", "beta"]);
    // Public halves only.
    expect(Object.keys(keys[0]!).sort()).toEqual(["fingerprint", "id", "name", "publicKey", "type"]);

    const all = await ssh.agent();
    if (process.platform === "win32") expect(all).toMatch(/^\\\\\.\\pipe\\/);
    expect(await listed(all)).toEqual(["alpha", "beta"]);
    expect(await ssh.agent()).toBe(all);
    const one = await ssh.agent({ key: "Alpha" });
    expect(one).not.toBe(all);
    expect(await listed(one)).toEqual(["alpha"]);
    expect(await ssh.agent({ key: a.fingerprint })).toBe(one);
    await expect(ssh.agent({ key: "not-granted" })).rejects.toThrow(/not.*granted|granted to this plugin/);

    // Revoked in Settings: the next request has it gone.
    const grant = svc.store.snapshot().pluginGrants!.find((g) => g.pluginId === "rh" && g.keyId === a.id)!;
    await svc.store.revoke(grant.id);
    expect(await listed(all)).toEqual(["beta"]);
    expect(await listed(one)).toEqual([]);
  });

  it("tells the plugin when ITS keys change, not on every store write", async () => {
    const a = await svc.store.create({ mode: "generate", name: "a" });
    const ssh = svc.forPlugin("rh");
    const seen: string[][] = [];
    const off = ssh.onChange((keys) => seen.push(keys.map((k) => k.name)));
    await svc.store.grant({ keyId: a.id, scope: "project", projectId: "p1", via: "settings" });
    await svc.store.grantPlugin(a.id, "someone-else");
    expect(seen).toEqual([]);
    await svc.store.grantPlugin(a.id, "rh");
    await svc.store.rename(a.id, "renamed");
    expect(seen).toEqual([["a"], ["renamed"]]);
    off();
    await svc.store.delete(a.id);
    expect(seen).toHaveLength(2);
  });

  it("closes its agents when the plugin goes down, and refuses every call after", async () => {
    const a = await svc.store.create({ mode: "generate", name: "a" });
    await svc.store.grantPlugin(a.id, "rh");
    const ssh = svc.forPlugin("rh");
    const endpoint = await ssh.agent();
    const seen: unknown[] = [];
    ssh.onChange((k) => seen.push(k));
    await ssh.close();
    await expect(listed(endpoint)).rejects.toThrow();
    await expect(ssh.agent()).rejects.toThrow(/deactivated/);
    await expect(ssh.keys()).rejects.toThrow(/deactivated/);
    await svc.store.rename(a.id, "b");
    expect(seen).toEqual([]);
    // The next activation gets a fresh one.
    expect(await listed(await svc.forPlugin("rh").agent())).toEqual(["b"]);
  });

  it("drops an uninstalled plugin's grants", async () => {
    const a = await svc.store.create({ mode: "generate", name: "a" });
    await svc.store.grantPlugin(a.id, "rh");
    await svc.store.grantPlugin(a.id, "keep");
    await svc.pluginRemoved("rh");
    expect(svc.store.snapshot().pluginGrants!.map((g) => g.pluginId)).toEqual(["keep"]);
  });
});
