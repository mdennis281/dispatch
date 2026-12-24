/**
 * What the broker does with files and images: the ones a tool result carries,
 * the ones an agent asks a human to review, and the ones a human attaches.
 * Driven through the broker, so these hold whichever module does the work.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, readdir, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ImageRef, PermissionRequest } from "@dispatch/shared";
import type { ArtifactService } from "../artifacts.js";
import { MAX_INLINE_ASSET_BYTES } from "../mcp-assets.js";
import { scriptedBroker, type ScriptedBroker } from "./scripted-harness.testkit.js";

/** A 1x1 transparent PNG. */
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const PNG_BYTES = Buffer.from(PNG, "base64");

let t: ScriptedBroker;
afterEach(() => t.dispose());

/** Ids are generated; what matters is which refs share one and what the file is called after it. */
function portable<T>(value: T): T {
  const seen = new Map<string, string>();
  return JSON.parse(
    JSON.stringify(value).replace(/id-\d+/g, (id) => {
      if (!seen.has(id)) seen.set(id, `<${seen.size + 1}>`);
      return seen.get(id)!;
    }),
  ) as T;
}

const assetsOf = async (chatId: string): Promise<string[]> =>
  (await readdir(t.store.chatAssetsDir(chatId)).catch(() => [])).filter((n) => !n.startsWith("."));

describe("media in a tool result", () => {
  beforeEach(async () => {
    t = await scriptedBroker();
  });

  /** The persisted row for one tool result. */
  async function resultRow(content: unknown): Promise<{ images?: ImageRef[]; content: unknown }> {
    await t.start({}, t.worktree);
    await t.finish("c1", { type: "tool-result", toolUseId: "tu", ok: true, content });
    const row = (await t.rows("c1")).find((r) => r.kind === "tool_result");
    if (row?.kind !== "tool_result") throw new Error("no tool_result row");
    return { images: row.images && portable(row.images), content: portable(row.content) };
  }

  const STORED = { id: "<1>", path: "assets/<2>.png", mimeType: "image/png", width: 1, height: 1 };
  const REFERENCE = { type: "image", media_type: "image/png", asset: "assets/<1>.png" };
  const image = { type: "image", data: PNG, mimeType: "image/png" };

  it("stores inline bytes, trusts them over the declared type, and leaves a reference behind", async () => {
    const got = await resultRow([{ type: "image", data: PNG, mimeType: "application/octet-stream" }, { type: "text", text: "done" }]);
    expect(got).toEqual({ images: [STORED], content: [REFERENCE, { type: "text", text: "done" }] });
    expect(await assetsOf("c1")).toHaveLength(1);
  });

  it.each([
    ["a lone block, not in a list", image, REFERENCE],
    [
      "a result serialized into a text block, in either of its fields",
      [{ type: "text", text: JSON.stringify({ content: "x", structuredContent: [image] }) }],
      [{ type: "text", text: JSON.stringify({ content: "x", structuredContent: [REFERENCE] }) }],
    ],
  ])("finds media in %s", async (_name, content, left) => {
    expect(await resultRow(content)).toEqual({ images: [STORED], content: left });
  });

  it.each([
    ["text that merely opens with a brace", [{ type: "text", text: "{ not json" }]],
    ["a serialized result with no media in it", [{ type: "text", text: '{"content": [ {"type":"text","text":"hi"} ]}' }]],
    ["an image with no bytes", [{ type: "image", data: "", mimeType: "image/png" }]],
    ["a plain string", "ls output"],
    ["nothing", null],
  ])("leaves %s exactly as it came", async (_name, content) => {
    expect(await resultRow(content)).toEqual({ images: undefined, content });
    expect(await assetsOf("c1")).toEqual([]);
  });

  it("stops looking five levels down", async () => {
    const wrap = (inner: unknown, n: number): unknown =>
      n === 0 ? inner : wrap([{ type: "text", text: JSON.stringify({ content: inner }) }], n - 1);
    expect((await resultRow(wrap([image], 4))).images).toHaveLength(1);
    await t.dispose();
    t = await scriptedBroker();
    expect((await resultRow(wrap([image], 5))).images).toBeUndefined();
  });

  it("refuses inline bytes over the cap, and says what to send instead", async () => {
    const got = await resultRow([{ type: "image", data: "A".repeat(Math.ceil((MAX_INLINE_ASSET_BYTES * 4) / 3) + 8), mimeType: "video/mp4" }]);
    expect(got).toEqual({
      images: undefined,
      content: [
        {
          type: "text",
          text:
            "[dispatch: refused a 8.0 MB inline video/mp4 attachment (limit 8.0 MB). Return a resource_link or " +
            '{"dispatch":"asset","path":"…"} instead — the file is then shown to the user without its bytes ' +
            "entering the context window.]",
        },
      ],
    });
  });

  it("points at remote media rather than fetching it, and leaves the block alone", async () => {
    const content = [
      { type: "resource_link", uri: "https://x.test/clip.mp4", name: "Clip", mimeType: "video/mp4" },
      { type: "image_url", image_url: { url: "https://x.test/a.png" } },
    ];
    const got = await resultRow(content);
    expect(got.content).toEqual(content);
    expect(got.images).toEqual([
      { id: "<1>", path: "https://x.test/clip.mp4", mimeType: "video/mp4", alt: "Clip" },
      expect.objectContaining({ id: "<2>", path: "https://x.test/a.png" }),
    ]);
    expect(await assetsOf("c1")).toEqual([]);
  });

  it("copies a file named by reference from the chat's worktree, and tells the model one line", async () => {
    await writeFile(join(t.worktree, "clip.webm"), "0123456789");
    await writeFile(join(t.worktree, "odd.xyz"), "abc");
    const got = await resultRow([
      { type: "resource_link", uri: "clip.webm" },
      { type: "text", text: JSON.stringify({ dispatch: "asset", path: join(t.worktree, "odd.xyz"), alt: "The odd one" }) },
    ]);
    expect(got.images).toEqual([
      { id: "<1>", path: "assets/<2>.webm", mimeType: "video/webm", alt: "clip.webm" },
      { id: "<3>", path: "assets/<4>.xyz", mimeType: "application/octet-stream", alt: "The odd one" },
    ]);
    expect(got.content).toEqual([
      { type: "text", text: "[video: clip.webm — 10 B, shown to the user]" },
      { type: "text", text: "[file: The odd one — 3 B, shown to the user]" },
    ]);
    expect(await assetsOf("c1")).toHaveLength(2);
  });

  it("resolves a relative reference against the checkout when the chat has no worktree", async () => {
    await writeFile(join(t.repo, "shot.png"), PNG_BYTES);
    await t.start();
    await t.finish("c1", { type: "tool-result", toolUseId: "tu", ok: true, content: [{ type: "resource_link", uri: "shot.png" }] });
    const row = (await t.rows("c1")).find((r) => r.kind === "tool_result");
    expect(row).toMatchObject({ images: [{ mimeType: "image/png", alt: "shot.png" }] });
  });

  it("never copies a file from outside the chat's directory, a directory, or one that is not there", async () => {
    await mkdir(join(t.worktree, "folder"));
    // The running node binary: a real file, in neither the worktree nor the temp directory.
    const content = [
      { type: "resource_link", uri: pathToFileURL(process.execPath).href },
      { type: "resource_link", uri: process.execPath },
      { type: "resource_link", uri: "folder" },
      { type: "resource_link", uri: "missing.png" },
    ];
    expect(await resultRow(content)).toEqual({ images: undefined, content });
    expect(await assetsOf("c1")).toEqual([]);
  });
});

describe("evidence on a review card", () => {
  const artifact = (id: string, over: object = {}) => ({ id, title: `Art ${id}`, type: "html", versions: [{ n: 1 }, { n: 2 }], ...over });
  const artifacts = {
    getMeta: async (_chat: string, id: string) =>
      id === "a1" ? artifact("a1")
        : id === "gone" ? artifact("gone", { expiredAt: 5 })
          : id === "empty" ? artifact("empty", { versions: [] })
            : null,
  } as unknown as ArtifactService;

  beforeEach(async () => {
    t = await scriptedBroker({ artifacts });
    await t.start({}, t.worktree);
  });

  const ask = (screenshots: string[], ids: string[] = []) =>
    t.broker.requestHumanReview("c1", { title: "T", summary: "S", screenshots, artifacts: ids } as never);

  /** The payload of the card a valid request raises. */
  async function cardFor(screenshots: string[], ids?: string[]): Promise<unknown> {
    const pending = ask(screenshots, ids);
    let request: PermissionRequest | undefined;
    for (let i = 0; i < 400 && !request; i++) {
      request = t.broker.pendingPermissionSnapshot()[0];
      if (!request) await new Promise((r) => setTimeout(r, 5));
    }
    t.broker.declineQuestion(request!.id);
    await pending;
    return portable((request!.input as { review: unknown }).review);
  }

  it("copies stills and clips, typed by their bytes, and types a URL by its extension", async () => {
    await writeFile(join(t.worktree, "a.dat"), PNG_BYTES);
    expect(await cardFor(["a.dat", " https://x.test/render ", "https://x.test/b.webp"], [" a1 ", "a1"])).toEqual({
      title: "T",
      summary: "S",
      screenshots: [
        { id: "<1>", path: "assets/<2>.png", mimeType: "image/png", alt: "a.dat", width: 1, height: 1 },
        { id: "<3>", path: "https://x.test/render", mimeType: "image/png", alt: "render" },
        { id: "<4>", path: "https://x.test/b.webp", mimeType: "image/webp", alt: "b.webp" },
      ],
      artifacts: [{ id: "a1", version: 2, title: "Art a1", type: "html" }],
    });
  });

  it("refuses what cannot be shown, in words the agent can act on", async () => {
    const at = (name: string) => join(t.worktree, name);
    await mkdir(at("folder"));
    await writeFile(at("notes.png"), "just text");
    for (const [name, head, mb] of [["big.png", PNG_BYTES, 9], ["big.gif", Buffer.from("GIF89a"), 9], ["huge.webm", Buffer.alloc(1), 33]] as const) {
      await writeFile(at(name), head);
      await truncate(at(name), mb * 1024 * 1024);
    }
    const refusals = await Promise.all(
      ["https://x.test/report.html", "missing.png", "folder", "notes.png", "big.png", "big.gif", "huge.webm"].map(async (ref) => {
        const result = await ask([ref]);
        return `${result.status}: ${(result as { message?: string }).message?.replaceAll(t.worktree, "<wt>").replaceAll("\\", "/")}`;
      }),
    );
    expect(refusals).toEqual([
      "invalid: Screenshot https://x.test/report.html doesn't look like an image or video (application/octet-stream).",
      "invalid: Screenshot <wt>/missing.png does not exist. Pass the absolute path the screenshot tool saved to.",
      "invalid: Screenshot <wt>/folder is not a file.",
      "invalid: Screenshot <wt>/notes.png is not an image or video (read as application/octet-stream).",
      "invalid: Screenshot <wt>/big.png is 9.0 MB; the limit is 8.0 MB. Capture the viewport rather than the full page.",
      "invalid: Screenshot <wt>/big.gif is 9.0 MB; the limit is 8.0 MB. Capture the viewport rather than the full page, or record it as WebM/MP4 instead of a GIF.",
      "invalid: Screenshot <wt>/huge.webm is 33.0 MB; the limit is 32.0 MB. Record a shorter clip at a lower resolution.",
    ]);
    expect(await assetsOf("c1")).toEqual([]);
  });

  it("refuses an artifact it cannot show, before copying any screenshot", async () => {
    await writeFile(join(t.worktree, "a.png"), PNG_BYTES);
    const messages = [];
    for (const id of ["nope", "gone", "empty"]) messages.push(await ask(["a.png"], [id]));
    expect(messages).toEqual([
      { status: "invalid", message: 'No artifact "nope" in this chat — pass the id artifact_create returned.' },
      { status: "invalid", message: 'Artifact "gone" has expired and its content was deleted — publish it again first.' },
      { status: "invalid", message: 'Artifact "empty" has no versions to show.' },
    ]);
    expect(await assetsOf("c1")).toEqual([]);
  });

  it("says so when artifacts are not enabled at all", async () => {
    await t.dispose();
    t = await scriptedBroker();
    await t.start({}, t.worktree);
    expect(await ask([], ["a1"])).toEqual({
      status: "invalid", message: "Artifacts are not enabled on this Dispatch, so none can be attached.",
    });
  });
});

describe("files a human attaches", () => {
  it("names each one by absolute path with its size, and says when an upload never landed", async () => {
    t = await scriptedBroker();
    await t.start();
    await t.finish("c1");
    const path = await t.store.writeChatAsset("c1", "notes.txt", Buffer.from("hello"));
    await t.broker.sendMessage("c1", "read these", {
      images: [
        { id: "f1", path, mimeType: "text/plain", alt: "Notes" },
        { id: "f2", path: "assets/lost.pdf", mimeType: "application/pdf" },
        { id: "i1", path: "assets/pic.png", mimeType: "image/png" },
        { id: "i2", path: "assets/..", mimeType: "image/png" },
        { id: "i3", path: "elsewhere/pic.png", mimeType: "image/png" },
      ],
    });
    for (let i = 0; i < 400 && t.runtime().sent.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
    const input = t.runtime().sent.at(-1)!;
    const dir = t.store.chatAssetsDir("c1");
    expect(input.text).toContain(
      [
        "The user attached these files to this message. They are saved on disk — read them from these paths:",
        `- Notes (5 B, text/plain): ${join(dir, "notes.txt")}`,
        `- lost.pdf (missing): ${join(dir, "lost.pdf")}`,
      ].join("\n"),
    );
    // Only Dispatch's own `assets/<name>` refs are made absolute.
    expect(input.images?.map((i) => i.path)).toEqual([join(dir, "pic.png"), "assets/..", "elsewhere/pic.png"]);
  });
});
