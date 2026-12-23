import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SSH_KEY_ANSWERS } from "@dispatch/shared";
import { plainKeyProtector } from "../data-key.js";
import { SshKeysService, type SshKeyAsk } from "./service.js";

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
  await rm(dir, { recursive: true, force: true });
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

describe("SshKeysService.envFor", () => {
  it("points the chat at its own agent, the same one every time", async () => {
    const a = await svc.envFor("c1", "p1");
    expect(a.SSH_AUTH_SOCK).toBeTruthy();
    expect((await svc.envFor("c1", "p1")).SSH_AUTH_SOCK).toBe(a.SSH_AUTH_SOCK);
    expect((await svc.envFor("c2", "p1")).SSH_AUTH_SOCK).not.toBe(a.SSH_AUTH_SOCK);
    expect(svc.cachedEnv("c1", "p1")).toEqual(a);
    if (process.platform === "win32") expect(a.DISPATCH_SSH_AGENT_PIPE).toMatch(/^\\\\\.\\pipe\\/);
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
