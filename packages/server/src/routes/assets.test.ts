/**
 * Integration tests for the 2b Wire-data endpoints: chat image upload + serve,
 * the Monaco worktree file read (working tree + path guard), and the checkpoints
 * snapshot. Real Fastify app on a temp dataDir; no SDK / git / network needed.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.js";
import { loadConfig } from "../config.js";
import { EventBus } from "../bus.js";
import { Store } from "../store/index.js";
import { IMAGE_PREVIEW_LIMIT_BYTES } from "./worktrees.js";
import { seedDefaultProvider } from "../harness/registry.testkit.js";

/** A 1×1 transparent PNG. */
const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

let dir: string;
let app: FastifyInstance;
let store: Store;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cm-assets-"));
  store = new Store(dir);
  await store.init();
  await seedDefaultProvider(store);
  const config = { ...loadConfig(), dataDir: dir };
  app = await buildApp({ config, store, bus: new EventBus() });
});

afterEach(async () => {
  await app?.close();
  await rm(dir, { recursive: true, force: true });
});

async function makeChat(): Promise<string> {
  const project = await app.inject({
    method: "POST",
    url: "/api/projects",
    payload: { name: "Widget", repoPath: dir, worktreeRoot: "wt" },
  });
  const projectId = project.json().id as string;
  const chat = await app.inject({
    method: "POST",
    url: "/api/chats",
    payload: { projectId, title: "Images" },
  });
  return chat.json().id as string;
}

describe("chat assets", () => {
  it("uploads a base64 image → ImageRef and serves the bytes back", async () => {
    const chatId = await makeChat();
    const up = await app.inject({
      method: "POST",
      url: `/api/chats/${chatId}/assets`,
      payload: { data: PNG_B64, mimeType: "image/png", alt: "dot", width: 1, height: 1 },
    });
    expect(up.statusCode).toBe(201);
    const ref = up.json() as { id: string; path: string; mimeType: string; width?: number };
    expect(ref.path).toMatch(/^assets\/.+\.png$/);
    expect(ref.mimeType).toBe("image/png");
    expect(ref.width).toBe(1);

    const name = ref.path.split("/").pop()!;
    const got = await app.inject({ method: "GET", url: `/api/chats/${chatId}/assets/${name}` });
    expect(got.statusCode).toBe(200);
    expect(got.headers["content-type"]).toContain("image/png");
    expect(got.rawPayload.length).toBe(Buffer.from(PNG_B64, "base64").length);
  });

  it("answers 410 for an image retention expired, and still 404 for one that never existed", async () => {
    // The transcript keeps naming an expired screenshot forever; 410 is what
    // lets the client say "expired" instead of drawing a broken picture.
    const chatId = await makeChat();
    await store.writeChatAsset(chatId, "shot.png", Buffer.from(PNG_B64, "base64"));
    expect(await store.expireChatAssets(chatId, ["shot.png"], 1234)).toEqual(["shot.png"]);

    const gone = await app.inject({ method: "GET", url: `/api/chats/${chatId}/assets/shot.png` });
    expect(gone.statusCode).toBe(410);
    expect(gone.json()).toMatchObject({ error: "expired", expiredAt: 1234 });

    const never = await app.inject({ method: "GET", url: `/api/chats/${chatId}/assets/nope.png` });
    expect(never.statusCode).toBe(404);
  });

  it("accepts an upload larger than Fastify's 1 MiB JSON default (bodyLimit raised)", async () => {
    const chatId = await makeChat();
    // ~2 MiB of bytes → base64 ~2.7 MiB, so the JSON body blows past Fastify's
    // 1 MiB default. Regresses the annotator "Payload Too Large" on Apply.
    const big = Buffer.alloc(2 * 1024 * 1024, 7).toString("base64");
    expect(big.length).toBeGreaterThan(1024 * 1024);
    const up = await app.inject({
      method: "POST",
      url: `/api/chats/${chatId}/assets`,
      payload: { data: big, mimeType: "image/png" },
    });
    expect(up.statusCode).toBe(201);
    expect((up.json() as { path: string }).path).toMatch(/^assets\/.+\.png$/);
  });

  it("accepts a data: URL, drops a bad width, and sniffs the real one", async () => {
    const chatId = await makeChat();
    const up = await app.inject({
      method: "POST",
      url: `/api/chats/${chatId}/assets`,
      payload: { data: `data:image/png;base64,${PNG_B64}`, width: 1.5 },
    });
    expect(up.statusCode).toBe(201);
    const ref = up.json() as { path: string; mimeType: string; width?: number };
    expect(ref.mimeType).toBe("image/png");
    // 1.5 is refused as before — but the dimension is no longer simply lost.
    // The PNG header is read at upload, so the caption has a size to show even
    // when the client sent a junk one (or none at all).
    expect(ref.width).toBe(1);
  });

  it("corrects a mislabelled upload from the bytes", async () => {
    // A clipboard paste routinely carries the wrong type. Storing it under the
    // declared one meant a .jpg extension on PNG bytes, served with a
    // content-type the browser refuses to paint.
    const chatId = await makeChat();
    const up = await app.inject({
      method: "POST",
      url: `/api/chats/${chatId}/assets`,
      payload: { data: PNG_B64, mimeType: "image/jpeg", filename: "shot.jpg" },
    });
    expect(up.statusCode).toBe(201);
    const ref = up.json() as { path: string; mimeType: string };
    expect(ref.mimeType).toBe("image/png");
    expect(ref.path.endsWith(".png")).toBe(true);
  });

  describe("chat media index", () => {
    it("returns every image in the chat, past the transcript window", async () => {
      const chatId = await makeChat();
      const bytes = Buffer.from(PNG_B64, "base64");
      await store.writeChatAsset(chatId, "old.png", bytes);
      await store.writeChatAsset(chatId, "new.png", bytes);

      // 400 rows, with images near the START — outside the 150-row window a
      // client opens with. Deriving the gallery from that window is what made a
      // chat with eleven screenshots report five.
      const rows: unknown[] = [];
      const push = (row: Record<string, unknown>) =>
        rows.push({ id: `r${rows.length}`, chatId, ts: rows.length, turn: 1, ...row });
      push({ kind: "tool_use", toolUseId: "t0", name: "Read", input: { file_path: "a/old.png" } });
      push({
        kind: "tool_result",
        toolUseId: "t0",
        ok: true,
        content: [],
        images: [{ id: "i0", path: "assets/old.png", mimeType: "image/png" }],
      });
      for (let i = 0; i < 400; i += 1) push({ kind: "assistant", text: `filler ${i}` });
      push({ kind: "tool_use", toolUseId: "t1", name: "Read", input: { file_path: "b/new.png" } });
      push({
        kind: "tool_result",
        toolUseId: "t1",
        ok: true,
        content: [],
        images: [{ id: "i1", path: "assets/new.png", mimeType: "image/png" }],
      });
      await writeFile(
        join(dir, "chats", chatId, "messages.jsonl"),
        rows.map((r) => JSON.stringify(r)).join(String.fromCharCode(10)) +
          String.fromCharCode(10),
      );

      const got = await app.inject({ method: "GET", url: `/api/chats/${chatId}/media` });
      expect(got.statusCode).toBe(200);
      const { items } = got.json() as { items: { asset: { path: string; alt?: string } }[] };
      expect(items.map((i) => i.asset.path)).toEqual(["assets/old.png", "assets/new.png"]);
      // Captioned from the tool call, not the content-addressed asset name.
      expect(items.map((i) => i.asset.alt)).toEqual(["old.png", "new.png"]);
    });

    it("404s for a chat that does not exist", async () => {
      const got = await app.inject({ method: "GET", url: "/api/chats/nope/media" });
      expect(got.statusCode).toBe(404);
    });
  });

  describe("fs-asset — a file the agent wrote and only mentioned", () => {
    it("serves a media file from the chat's root", async () => {
      const chatId = await makeChat();
      await mkdir(join(dir, "out"), { recursive: true });
      await writeFile(join(dir, "out", "chart.png"), Buffer.from(PNG_B64, "base64"));

      const got = await app.inject({
        method: "GET",
        url: `/api/chats/${chatId}/fs-asset?path=out/chart.png`,
      });
      expect(got.statusCode).toBe(200);
      expect(got.headers["content-type"]).toBe("image/png");
      // Never `immutable`: this is a live working-tree path whose bytes are
      // rewritten every time the agent re-runs its script.
      expect(got.headers["cache-control"]).toBe("private, no-cache");
      expect(got.rawPayload.length).toBe(Buffer.from(PNG_B64, "base64").length);
    });

    it("refuses a traversal, a non-media file and a missing path", async () => {
      const chatId = await makeChat();
      await writeFile(join(dir, "secret.txt"), "SECRET");
      const at = (path: string) =>
        app.inject({ method: "GET", url: `/api/chats/${chatId}/fs-asset?path=${encodeURIComponent(path)}` });

      // `process.execPath` is guaranteed to exist and to sit outside both the
      // chat root and tmp — a literal "/etc/passwd" would 404 on Windows for
      // the wrong reason and prove nothing about the confinement.
      expect((await at(process.execPath)).statusCode).toBe(403);
      // The endpoint exists to show pictures; it must not be a file read.
      expect((await at("secret.txt")).statusCode).toBe(415);
      expect((await at("nope.png")).statusCode).toBe(404);
      expect((await at("")).statusCode).toBe(400);
    });

    it("sets a sandbox CSP on SVG, which renders as a document in a tab", async () => {
      const chatId = await makeChat();
      await writeFile(join(dir, "d.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');
      const got = await app.inject({
        method: "GET",
        url: `/api/chats/${chatId}/fs-asset?path=d.svg`,
      });
      expect(got.statusCode).toBe(200);
      expect(got.headers["content-type"]).toBe("image/svg+xml");
      expect(got.headers["content-security-policy"]).toContain("default-src 'none'");
    });

    it("honours a byte range, so a video can seek", async () => {
      const chatId = await makeChat();
      const bytes = Buffer.from(PNG_B64, "base64");
      await writeFile(join(dir, "a.png"), bytes);
      const got = await app.inject({
        method: "GET",
        url: `/api/chats/${chatId}/fs-asset?path=a.png`,
        headers: { range: "bytes=0-9" },
      });
      expect(got.statusCode).toBe(206);
      expect(got.headers["content-range"]).toBe(`bytes 0-9/${bytes.length}`);
      expect(got.rawPayload.length).toBe(10);
    });
  });

  it("rejects an empty body and a missing chat", async () => {
    const chatId = await makeChat();
    const bad = await app.inject({
      method: "POST",
      url: `/api/chats/${chatId}/assets`,
      payload: {},
    });
    expect(bad.statusCode).toBe(400);

    const noChat = await app.inject({
      method: "POST",
      url: `/api/chats/nope/assets`,
      payload: { data: PNG_B64 },
    });
    expect(noChat.statusCode).toBe(404);

    const miss = await app.inject({
      method: "GET",
      url: `/api/chats/${chatId}/assets/does-not-exist.png`,
    });
    expect(miss.statusCode).toBe(404);
  });
});

describe("worktree file read (Monaco)", () => {
  it("reads a working-tree file and guards traversal", async () => {
    const wt = await mkdtemp(join(tmpdir(), "cm-wt-"));
    try {
      await mkdir(join(wt, "src"), { recursive: true });
      await writeFile(join(wt, "src", "a.ts"), "export const a = 1;\n", "utf8");

      const ok = await app.inject({
        method: "GET",
        url: `/api/worktrees/file?worktreePath=${encodeURIComponent(wt)}&relPath=${encodeURIComponent("src/a.ts")}`,
      });
      expect(ok.statusCode).toBe(200);
      const file = ok.json() as { content: string; exists: boolean; binary: boolean; encoding: string };
      expect(file.exists).toBe(true);
      expect(file.binary).toBe(false);
      expect(file.encoding).toBe("utf8");
      expect(file.content).toContain("export const a = 1;");

      const missing = await app.inject({
        method: "GET",
        url: `/api/worktrees/file?worktreePath=${encodeURIComponent(wt)}&relPath=nope.ts`,
      });
      expect(missing.statusCode).toBe(200);
      expect((missing.json() as { exists: boolean }).exists).toBe(false);

      const traversal = await app.inject({
        method: "GET",
        url: `/api/worktrees/file?worktreePath=${encodeURIComponent(wt)}&relPath=${encodeURIComponent("../escape.txt")}`,
      });
      expect(traversal.statusCode).toBe(400);
    } finally {
      await rm(wt, { recursive: true, force: true });
    }
  });

  it("serves image previews past 2 MiB and caps them at 25 MiB", async () => {
    const wt = await mkdtemp(join(tmpdir(), "cm-wt-image-"));
    try {
      await store.upsertWorktreeRecord(wt, {
        projectId: "preview-test",
        branch: "preview-test",
        origin: "external",
      });
      const png = Buffer.from(PNG_B64, "base64");
      const overTwoMiB = Buffer.concat([png, Buffer.alloc(3 * 1024 * 1024)]);
      await writeFile(join(wt, "large.png"), overTwoMiB);

      const full = await app.inject({
        method: "GET",
        url: `/api/worktrees/image?worktreePath=${encodeURIComponent(wt)}&relPath=large.png`,
      });
      expect(full.statusCode).toBe(200);
      expect(full.headers["content-type"]).toBe("image/png");
      expect(full.headers["x-dispatch-truncated"]).toBe("0");
      expect(Number(full.headers["x-dispatch-preview-limit"])).toBe(
        IMAGE_PREVIEW_LIMIT_BYTES,
      );
      expect(full.rawPayload.length).toBe(overTwoMiB.length);

      // The larger allowance belongs only to the raw image route. Monaco text
      // and diff reads still carry the original 2 MiB memory/wire guard.
      const monaco = await app.inject({
        method: "GET",
        url: `/api/worktrees/file?worktreePath=${encodeURIComponent(wt)}&relPath=large.png`,
      });
      expect((monaco.json() as { truncated: boolean }).truncated).toBe(true);

      const overLimit = Buffer.concat([
        png,
        Buffer.alloc(IMAGE_PREVIEW_LIMIT_BYTES + 1024),
      ]);
      await writeFile(join(wt, "too-large.png"), overLimit);
      const capped = await app.inject({
        method: "GET",
        url: `/api/worktrees/image?worktreePath=${encodeURIComponent(wt)}&relPath=too-large.png`,
      });
      expect(capped.statusCode).toBe(200);
      expect(capped.headers["x-dispatch-truncated"]).toBe("1");
      expect(Number(capped.headers["x-dispatch-file-size"])).toBe(overLimit.length);
      expect(capped.rawPayload.length).toBe(IMAGE_PREVIEW_LIMIT_BYTES);

      const lfsPointer = Buffer.from(
        "version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 42\n",
      );
      await writeFile(join(wt, "pointer.png"), lfsPointer);
      const textShaped = await app.inject({
        method: "GET",
        url: `/api/worktrees/image?worktreePath=${encodeURIComponent(wt)}&relPath=pointer.png`,
      });
      expect(textShaped.statusCode).toBe(415);
      expect(textShaped.json()).toMatchObject({ error: "not-media" });

      await writeFile(
        join(wt, "source.svg"),
        '<svg xmlns="http://www.w3.org/2000/svg"><circle r="1" /></svg>',
      );
      const svgSource = await app.inject({
        method: "GET",
        url: `/api/worktrees/image?worktreePath=${encodeURIComponent(wt)}&relPath=source.svg`,
      });
      expect(svgSource.statusCode).toBe(415);
      expect(svgSource.json()).toMatchObject({ error: "not-image" });

      const unregistered = await mkdtemp(join(tmpdir(), "cm-unregistered-image-"));
      try {
        await writeFile(join(unregistered, "private.png"), png);
        const denied = await app.inject({
          method: "GET",
          url: `/api/worktrees/image?worktreePath=${encodeURIComponent(unregistered)}&relPath=private.png`,
        });
        expect(denied.statusCode).toBe(403);
        expect(denied.json()).toMatchObject({ error: "unknown-worktree" });
      } finally {
        await rm(unregistered, { recursive: true, force: true });
      }
    } finally {
      await rm(wt, { recursive: true, force: true });
    }
  });
});

describe("chat checkpoints snapshot", () => {
  it("returns [] for a chat with no checkpoints", async () => {
    const chatId = await makeChat();
    const res = await app.inject({ method: "GET", url: `/api/chats/${chatId}/checkpoints` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([]);
  });
});

describe("asset range requests", () => {
  /**
   * `<video>` refuses to expose a seek bar unless the server answers 206, so
   * these are the difference between "a recording plays" and "a recording is
   * watchable".
   */
  const BODY = Buffer.from("0123456789");
  const B64 = BODY.toString("base64");

  async function upload(): Promise<{ chatId: string; name: string }> {
    const chatId = await makeChat();
    const up = await app.inject({
      method: "POST",
      url: `/api/chats/${chatId}/assets`,
      payload: { data: B64, mimeType: "video/mp4", filename: "clip.mp4" },
    });
    expect(up.statusCode).toBe(201);
    const ref = up.json() as { path: string };
    return { chatId, name: ref.path.split("/").pop()! };
  }

  it("stores a video under its own extension and media type", async () => {
    const { chatId, name } = await upload();
    expect(name.endsWith(".mp4")).toBe(true);
    const got = await app.inject({ method: "GET", url: `/api/chats/${chatId}/assets/${name}` });
    expect(got.headers["content-type"]).toContain("video/mp4");
  });

  it("advertises accept-ranges on the FIRST, rangeless response", async () => {
    // A browser decides whether to seek by looking for this header here; omit
    // it and it never asks for a range at all.
    const { chatId, name } = await upload();
    const got = await app.inject({ method: "GET", url: `/api/chats/${chatId}/assets/${name}` });
    expect(got.statusCode).toBe(200);
    expect(got.headers["accept-ranges"]).toBe("bytes");
  });

  it("answers a closed range with 206 and just those bytes", async () => {
    const { chatId, name } = await upload();
    const got = await app.inject({
      method: "GET",
      url: `/api/chats/${chatId}/assets/${name}`,
      headers: { range: "bytes=2-5" },
    });
    expect(got.statusCode).toBe(206);
    expect(got.headers["content-range"]).toBe("bytes 2-5/10");
    expect(got.rawPayload.toString()).toBe("2345");
  });

  it("answers an open-ended range to the end of the file", async () => {
    const { chatId, name } = await upload();
    const got = await app.inject({
      method: "GET",
      url: `/api/chats/${chatId}/assets/${name}`,
      headers: { range: "bytes=7-" },
    });
    expect(got.statusCode).toBe(206);
    expect(got.headers["content-range"]).toBe("bytes 7-9/10");
    expect(got.rawPayload.toString()).toBe("789");
  });

  it("reads a suffix range as the LAST n bytes, not the first", async () => {
    const { chatId, name } = await upload();
    const got = await app.inject({
      method: "GET",
      url: `/api/chats/${chatId}/assets/${name}`,
      headers: { range: "bytes=-3" },
    });
    expect(got.statusCode).toBe(206);
    expect(got.rawPayload.toString()).toBe("789");
  });

  it("clamps an end past EOF instead of failing", async () => {
    const { chatId, name } = await upload();
    const got = await app.inject({
      method: "GET",
      url: `/api/chats/${chatId}/assets/${name}`,
      headers: { range: "bytes=8-99" },
    });
    expect(got.statusCode).toBe(206);
    expect(got.headers["content-range"]).toBe("bytes 8-9/10");
  });

  it("416s a start past EOF", async () => {
    const { chatId, name } = await upload();
    const got = await app.inject({
      method: "GET",
      url: `/api/chats/${chatId}/assets/${name}`,
      headers: { range: "bytes=50-60" },
    });
    expect(got.statusCode).toBe(416);
    expect(got.headers["content-range"]).toBe("bytes */10");
  });

  it("falls back to the whole file for a malformed or multi-range header", async () => {
    const { chatId, name } = await upload();
    for (const range of ["rows=1-2", "bytes=abc", "bytes=0-1,4-5"]) {
      const got = await app.inject({
        method: "GET",
        url: `/api/chats/${chatId}/assets/${name}`,
        headers: { range },
      });
      expect(got.statusCode).toBe(200);
      expect(got.rawPayload.length).toBe(BODY.length);
    }
  });
});

describe("chat file attachments", () => {
  const upload = async (chatId: string, payload: Record<string, unknown>) =>
    app.inject({ method: "POST", url: `/api/chats/${chatId}/assets`, payload });

  it("stores a non-image under a readable name and keeps the original as alt", async () => {
    const chatId = await makeChat();
    const text = Buffer.from("# Notes\nhello\n").toString("base64");
    const up = await upload(chatId, { data: text, mimeType: "text/markdown", filename: "My Notes.md" });
    expect(up.statusCode).toBe(201);
    const ref = up.json() as { path: string; mimeType: string; alt?: string };
    // The id prefix keeps two `notes.md` apart; the tail is what the agent reads.
    expect(ref.path).toMatch(/^assets\/[A-Za-z0-9_-]{8}-My_Notes\.md$/);
    expect(ref.alt).toBe("My Notes.md");
    expect(ref.mimeType).toBe("text/markdown");

    const got = await app.inject({
      method: "GET",
      url: `/api/chats/${chatId}/assets/${ref.path.split("/").pop()}`,
    });
    expect(got.statusCode).toBe(200);
    expect(got.body).toBe("# Notes\nhello\n");
  });

  it("does not believe a browser that calls a TypeScript file a video", async () => {
    // Browsers report `.ts` as `video/mp2t`; trusting it would render the
    // attachment as a broken video player and hide it from the model.
    const chatId = await makeChat();
    const up = await upload(chatId, {
      data: Buffer.from("export const x = 1;\n").toString("base64"),
      mimeType: "video/mp2t",
      filename: "x.ts",
    });
    const ref = up.json() as { path: string; mimeType: string };
    expect(ref.path).toMatch(/-x\.ts$/);
    expect(ref.mimeType).toBe("application/octet-stream");
  });

  it("keeps a nameless, typeless paste on the image path", async () => {
    const chatId = await makeChat();
    const ref = (await upload(chatId, { data: PNG_B64 })).json() as { path: string };
    expect(ref.path).toMatch(/^assets\/[A-Za-z0-9_-]{21}\.png$/);
  });

  it("strips path components from the filename", async () => {
    const chatId = await makeChat();
    const ref = (
      await upload(chatId, {
        data: Buffer.from("x").toString("base64"),
        filename: "..\\..\\evil/.env",
      })
    ).json() as { path: string; alt: string };
    expect(ref.path).toMatch(/^assets\/[A-Za-z0-9_-]{8}-env$/);
    expect(ref.alt).toBe(".env");
  });
});
