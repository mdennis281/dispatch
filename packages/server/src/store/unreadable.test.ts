/**
 * "Could not be read" against "is not there", for the reads whose answer is written back or acted on.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureLogs, resetLoggingForTest, type LogCapture } from "../log.js";
import { statIfExists } from "./fsq.js";
import { Store } from "./index.js";
import { unreadable } from "./unreadable.js";
import { removeTemp } from "../temp.testkit.js";

let dir: string;
let store: Store;
let logs: LogCapture;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cm-unreadable-"));
  store = new Store(dir);
  await store.init();
  resetLoggingForTest();
  logs = captureLogs();
});
afterEach(async () => {
  logs.restore();
  resetLoggingForTest();
  store.close();
  await removeTemp(dir);
});

describe("statIfExists", () => {
  it("answers null only for a file that is not there", async () => {
    expect(await statIfExists(join(dir, "nope"))).toBeNull();
    expect((await statIfExists(dir))?.isDirectory()).toBe(true);
    await expect(statIfExists("bad\0path")).rejects.toThrow();
  });
});

describe("unreadable", () => {
  it("logs the fault and throws something a person can act on, with the fault as its cause", async () => {
    const fault = new Error("EBUSY");
    const failed = Promise.reject(fault).catch(unreadable('The mode "audit"', { modeId: "audit" }));
    await expect(failed).rejects.toMatchObject({ message: expect.stringMatching(/^The mode "audit" could not be read\. .*try again/), cause: fault });
    expect(logs.records).toMatchObject([{ level: "warn", scope: "store", modeId: "audit", err: { message: "EBUSY" } }]);
  });
});

describe("an id that could never name a record", () => {
  it("answers null without a word: a mode named by its title does not exist, it is not unreadable", async () => {
    expect(await store.getMode("Read Only").catch(unreadable("The mode", {}))).toBeNull();
    expect(logs.records).toEqual([]);
  });
});

describe("expiring images over a damaged expiry list", () => {
  it("deletes nothing, so no image goes from \"expired\" to \"not found\"", async () => {
    const assets = join(dir, "chats", "c1", "assets");
    await mkdir(assets, { recursive: true });
    await writeFile(join(assets, "a.png"), "x");
    const list = join(dir, "chats", "c1", "assets-expired.json");
    await writeFile(list, "{ torn");
    await expect(store.expireChatAssets("c1", ["a.png"], 5)).rejects.toThrow();
    expect(existsSync(join(assets, "a.png"))).toBe(true);
    // The page asking about one image is told nothing is known, as before.
    expect(await store.chatAssetExpiredAt("c1", "a.png")).toBeNull();

    await writeFile(list, JSON.stringify({ "old.png": 1 }));
    expect(await store.expireChatAssets("c1", ["a.png"], 5)).toEqual(["a.png"]);
    expect(await store.chatAssetExpiredAt("c1", "old.png")).toBe(1);
    expect(await store.chatAssetExpiredAt("c1", "a.png")).toBe(5);
  });
});
