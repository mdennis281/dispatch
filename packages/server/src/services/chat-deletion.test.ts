/**
 * Deleting a chat when a record it depends on cannot be read. A real Store over
 * real files; everything it tears down is a recorder, because the question is
 * what had already happened by the time the read failed.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Chat, Project } from "@dispatch/shared";
import { EventBus } from "../bus.js";
import { Store } from "../store/index.js";
import { deleteChat, type ChatDeletionDeps } from "./chat-deletion.js";
import { removeTemp } from "../temp.testkit.js";

let dir: string;
let store: Store;
let did: string[];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cm-chat-del-"));
  store = new Store(dir);
  await store.init();
  did = [];
  await store.saveProject({ id: "p1", name: "P", repoPath: "/repo", worktreeRoot: "/wt", subApps: [], createdAt: 1 } as Project);
  await store.saveChat({
    id: "c1", projectId: "p1", title: "t", modeId: "auto", effort: "medium", worktrees: [], prs: [], createdAt: 1,
  } as Chat);
});
afterEach(async () => {
  store.close();
  await removeTemp(dir);
});

function deps(): ChatDeletionDeps {
  return {
    store,
    bus: new EventBus(),
    broker: { stop: async () => void did.push("stop"), drop: () => did.push("drop") > 0 },
    attention: { clearChat: () => [] },
    terminals: {},
    chatProcesses: { release: async () => void did.push("release") },
    checkpoints: { forget: async (_id: string, repo?: string) => void did.push(`forget ${repo}`) },
  } as unknown as ChatDeletionDeps;
}

describe("deleteChat", () => {
  it("clears the checkpoint refs through the project's checkout, then deletes", async () => {
    await deleteChat(deps(), "c1");
    expect(did).toEqual(["release", "drop", "forget /repo", "forget /repo"]);
    expect(await store.getChat("c1")).toBeNull();
  });

  it("refuses, with nothing torn down, when the project cannot be read", async () => {
    // Read as "no project", this left the refs in the user's repo and then dropped
    // the rows that were the only record of them.
    await writeFile(join(dir, "projects", "p1.json"), "{");
    await expect(deleteChat(deps(), "c1")).rejects.toThrow();
    expect(did).toEqual([]);
    expect(await store.getChat("c1")).not.toBeNull();
  });

  it("still deletes a chat whose project is really gone", async () => {
    await store.deleteProject("p1");
    await deleteChat(deps(), "c1");
    expect(await store.getChat("c1")).toBeNull();
  });
});
