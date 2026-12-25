/**
 * What an upload is stored as, and what a picture or video is served with: the
 * status, every header, how many bytes. Recorded. A browser decides from these
 * whether a recording can be seeked, whether an image is kept, and whether an
 * SVG opened in a tab may run its script.
 */
import { afterAll, beforeAll, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, sep } from "node:path";
import type { FastifyInstance } from "fastify";
import type { Chat, ImageRef } from "@dispatch/shared";
import { buildApp } from "../app.js";
import { EventBus } from "../bus.js";
import { QuietRegistry } from "../harness/registry.testkit.js";
import { Store } from "../store/index.js";

let dir: string;
let app: FastifyInstance;
let store: Store;

/** 1×1, and the declared size disagrees with any picture. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="3"/>';

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "cm-serving-"));
  store = new Store(join(dir, "data"), join(dir, "config"));
  app = await buildApp({ store, bus: new EventBus(), serviceOverrides: { harnesses: new QuietRegistry() }, config: {
    port: 0, host: "127.0.0.1", dataDir: join(dir, "data"), configDir: join(dir, "config"),
    maxActiveSessions: 1, idleSessionMinutes: 30,
  } });
  await mkdir(join(dir, "code", "repo", "out"), { recursive: true });
  await store.saveProject({ id: "p1", name: "One", repoPath: join(dir, "code", "repo"), worktreeRoot: "wt", subApps: [], createdAt: 1 });
  await store.saveChat({
    id: "c1", projectId: "p1", title: "c1", modeId: "default", effort: "medium", harness: "claude",
    worktrees: [], prs: [], createdAt: 1,
  } as Chat);
  await writeFile(join(dir, "code", "repo", "out", "chart.png"), PNG);
  await writeFile(join(dir, "code", "repo", "out", "chart.svg"), SVG);
});

afterAll(async () => {
  await app?.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

async function upload(body: object): Promise<ImageRef> {
  const res = await app.inject({ method: "POST", url: "/api/chats/c1/assets", payload: body });
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as ImageRef;
}

/** On every answer whatever was asked, or different each time. */
const SAME_FOR_ALL = new Set(["date", "connection", "x-request-id", "permissions-policy", "referrer-policy", "x-frame-options"]);

async function served(url: string, range?: string): Promise<string> {
  const res = await app.inject({ url, ...(range ? { headers: { range } } : {}) });
  const headers = Object.entries(res.headers).filter(([name]) => !SAME_FOR_ALL.has(name)).map(([name, v]) => `${name}: ${String(v)}`).sort();
  return [`${range ?? "(no range)"} → ${res.statusCode}, ${res.rawPayload.length} bytes`, ...headers.map((h) => `  ${h}`)].join("\n");
}

const RANGES = [undefined, "bytes=0-3", "bytes=60-", "bytes=-5", "bytes=10-9999", "bytes=9999-", "bytes=5-2", "bytes=-0", "bytes=0-1,4-5", "pages=1"];

it("stores an upload as what its bytes say it is", async () => {
  const data = PNG.toString("base64");
  const text = Buffer.from("hello").toString("base64");
  const lines: string[] = [];
  for (const [what, body] of Object.entries({
    "a bare paste": { data },
    "a paste with a size that is right": { data, width: 7, height: 8 },
    "a size nobody measured": { data, width: 0.5, height: "tall" },
    "a data URL": { data: `data:image/png;base64,${data}`, alt: "shot" },
    "a PNG called a JPEG": { data, mimeType: "image/jpeg", filename: "a.jpg" },
    "bytes nobody knows, called an image": { data: text, mimeType: "image/webp" },
    "bytes nobody knows, named like an image": { data: text, filename: "a.gif" },
    "bytes nobody knows, called nothing": { data: text },
    "an image type with a strange name": { data: text, mimeType: "image/x-odd+thing" },
    "a text file": { data: text, filename: "notes.md" },
    "a TypeScript file, called a video": { data: text, filename: "app.ts", mimeType: "video/mp2t" },
    "a path and odd letters": { data: text, filename: "C:\\\\tmp\\\\..my quite odd report (1).txt", alt: "mine" },
    "a type and no name": { data: text, mimeType: "application/pdf" },
    "a name with no extension": { data: text, filename: "Makefile", mimeType: "text/plain" },
  })) {
    const { id, path, ...ref } = await upload(body);
    expect(id).toMatch(/^[\w-]{21}$/);
    lines.push(`${what} → ${path.replace(/^assets\/(?:[\w-]{21}(?=\.\w+$)|[\w-]{8}(?=-))/, (id) => `assets/<id${id.length === 15 ? 8 : ""}>`)} ${JSON.stringify(ref)}`);
  }
  expect(lines.join("\n")).toMatchInlineSnapshot(`
    "a bare paste → assets/<id>.png {"mimeType":"image/png","width":1,"height":1}
    a paste with a size that is right → assets/<id>.png {"mimeType":"image/png","width":7,"height":8}
    a size nobody measured → assets/<id>.png {"mimeType":"image/png","width":1,"height":1}
    a data URL → assets/<id>.png {"mimeType":"image/png","alt":"shot","width":1,"height":1}
    a PNG called a JPEG → assets/<id>.png {"mimeType":"image/png","width":1,"height":1}
    bytes nobody knows, called an image → assets/<id>.webp {"mimeType":"image/webp"}
    bytes nobody knows, named like an image → assets/<id>.gif {"mimeType":"image/gif"}
    bytes nobody knows, called nothing → assets/<id>.png {"mimeType":"image/png"}
    an image type with a strange name → assets/<id>.png {"mimeType":"image/x-odd+thing"}
    a text file → assets/<id8>-notes.md {"mimeType":"application/octet-stream","alt":"notes.md"}
    a TypeScript file, called a video → assets/<id8>-app.ts {"mimeType":"application/octet-stream","alt":"app.ts"}
    a path and odd letters → assets/<id8>-my_quite_odd_report_1_.txt {"mimeType":"text/plain","alt":"mine"}
    a type and no name → assets/<id8>-file.pdf {"mimeType":"application/pdf","alt":"file"}
    a name with no extension → assets/<id8>-Makefile.txt {"mimeType":"text/plain","alt":"Makefile"}"
  `);
});

it("serves an uploaded picture whole or in part, to be kept", async () => {
  const { path } = await upload({ data: PNG.toString("base64") });
  const out: string[] = [];
  for (const range of RANGES) out.push(await served(`/api/chats/c1/assets/${path.split("/").pop()!}`, range));
  expect(out.join("\n")).toMatchInlineSnapshot(`
    "(no range) → 200, 70 bytes
      accept-ranges: bytes
      cache-control: private, max-age=31536000, immutable
      content-length: 70
      content-security-policy: frame-ancestors 'self'
      content-type: image/png
      x-content-type-options: nosniff
    bytes=0-3 → 206, 4 bytes
      accept-ranges: bytes
      cache-control: private, max-age=31536000, immutable
      content-length: 4
      content-range: bytes 0-3/70
      content-security-policy: frame-ancestors 'self'
      content-type: image/png
      x-content-type-options: nosniff
    bytes=60- → 206, 10 bytes
      accept-ranges: bytes
      cache-control: private, max-age=31536000, immutable
      content-length: 10
      content-range: bytes 60-69/70
      content-security-policy: frame-ancestors 'self'
      content-type: image/png
      x-content-type-options: nosniff
    bytes=-5 → 206, 5 bytes
      accept-ranges: bytes
      cache-control: private, max-age=31536000, immutable
      content-length: 5
      content-range: bytes 65-69/70
      content-security-policy: frame-ancestors 'self'
      content-type: image/png
      x-content-type-options: nosniff
    bytes=10-9999 → 206, 60 bytes
      accept-ranges: bytes
      cache-control: private, max-age=31536000, immutable
      content-length: 60
      content-range: bytes 10-69/70
      content-security-policy: frame-ancestors 'self'
      content-type: image/png
      x-content-type-options: nosniff
    bytes=9999- → 416, 0 bytes
      accept-ranges: bytes
      content-length: 0
      content-range: bytes */70
      content-security-policy: frame-ancestors 'self'
      x-content-type-options: nosniff
    bytes=5-2 → 416, 0 bytes
      accept-ranges: bytes
      content-length: 0
      content-range: bytes */70
      content-security-policy: frame-ancestors 'self'
      x-content-type-options: nosniff
    bytes=-0 → 416, 0 bytes
      accept-ranges: bytes
      content-length: 0
      content-range: bytes */70
      content-security-policy: frame-ancestors 'self'
      x-content-type-options: nosniff
    bytes=0-1,4-5 → 200, 70 bytes
      accept-ranges: bytes
      cache-control: private, max-age=31536000, immutable
      content-length: 70
      content-security-policy: frame-ancestors 'self'
      content-type: image/png
      x-content-type-options: nosniff
    pages=1 → 200, 70 bytes
      accept-ranges: bytes
      cache-control: private, max-age=31536000, immutable
      content-length: 70
      content-security-policy: frame-ancestors 'self'
      content-type: image/png
      x-content-type-options: nosniff"
  `);
});

it("serves a file the agent wrote whole or in part, never to be kept", async () => {
  const out: string[] = [];
  for (const range of RANGES) out.push(await served("/api/chats/c1/fs-asset?path=out/chart.png", range));
  for (const range of [undefined, "bytes=0-3", "bytes=9999-"]) out.push(await served("/api/chats/c1/fs-asset?path=out/chart.svg", range));
  expect(out.join("\n")).toMatchInlineSnapshot(`
    "(no range) → 200, 70 bytes
      accept-ranges: bytes
      cache-control: private, no-cache
      content-length: 70
      content-security-policy: frame-ancestors 'self'
      content-type: image/png
      x-content-type-options: nosniff
    bytes=0-3 → 206, 4 bytes
      accept-ranges: bytes
      cache-control: private, no-cache
      content-length: 4
      content-range: bytes 0-3/70
      content-security-policy: frame-ancestors 'self'
      content-type: image/png
      x-content-type-options: nosniff
    bytes=60- → 206, 10 bytes
      accept-ranges: bytes
      cache-control: private, no-cache
      content-length: 10
      content-range: bytes 60-69/70
      content-security-policy: frame-ancestors 'self'
      content-type: image/png
      x-content-type-options: nosniff
    bytes=-5 → 206, 5 bytes
      accept-ranges: bytes
      cache-control: private, no-cache
      content-length: 5
      content-range: bytes 65-69/70
      content-security-policy: frame-ancestors 'self'
      content-type: image/png
      x-content-type-options: nosniff
    bytes=10-9999 → 206, 60 bytes
      accept-ranges: bytes
      cache-control: private, no-cache
      content-length: 60
      content-range: bytes 10-69/70
      content-security-policy: frame-ancestors 'self'
      content-type: image/png
      x-content-type-options: nosniff
    bytes=9999- → 416, 0 bytes
      accept-ranges: bytes
      cache-control: private, no-cache
      content-length: 0
      content-range: bytes */70
      content-security-policy: frame-ancestors 'self'
      content-type: image/png
      x-content-type-options: nosniff
    bytes=5-2 → 416, 0 bytes
      accept-ranges: bytes
      cache-control: private, no-cache
      content-length: 0
      content-range: bytes */70
      content-security-policy: frame-ancestors 'self'
      content-type: image/png
      x-content-type-options: nosniff
    bytes=-0 → 416, 0 bytes
      accept-ranges: bytes
      cache-control: private, no-cache
      content-length: 0
      content-range: bytes */70
      content-security-policy: frame-ancestors 'self'
      content-type: image/png
      x-content-type-options: nosniff
    bytes=0-1,4-5 → 200, 70 bytes
      accept-ranges: bytes
      cache-control: private, no-cache
      content-length: 70
      content-security-policy: frame-ancestors 'self'
      content-type: image/png
      x-content-type-options: nosniff
    pages=1 → 200, 70 bytes
      accept-ranges: bytes
      cache-control: private, no-cache
      content-length: 70
      content-security-policy: frame-ancestors 'self'
      content-type: image/png
      x-content-type-options: nosniff
    (no range) → 200, 62 bytes
      accept-ranges: bytes
      cache-control: private, no-cache
      content-length: 62
      content-security-policy: default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'
      content-type: image/svg+xml
      x-content-type-options: nosniff
    bytes=0-3 → 206, 4 bytes
      accept-ranges: bytes
      cache-control: private, no-cache
      content-length: 4
      content-range: bytes 0-3/62
      content-security-policy: default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'
      content-type: image/svg+xml
      x-content-type-options: nosniff
    bytes=9999- → 416, 0 bytes
      accept-ranges: bytes
      cache-control: private, no-cache
      content-length: 0
      content-range: bytes */62
      content-security-policy: default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'
      content-type: image/svg+xml
      x-content-type-options: nosniff"
  `);
});

it("answers with the asset missing when it goes between the look and the open", async () => {
  const { path } = await upload({ data: PNG.toString("base64") });
  const open = store.openChatAsset.bind(store);
  store.openChatAsset = () => null;
  try {
    expect(await served(`/api/chats/c1/assets/${path.split("/").pop()!}`)).toMatchInlineSnapshot(`
      "(no range) → 404, 46 bytes
        accept-ranges: bytes
        content-length: 46
        content-security-policy: frame-ancestors 'self'
        content-type: application/json; charset=utf-8
        x-content-type-options: nosniff"
    `);
  } finally {
    store.openChatAsset = open;
  }
});

it("lists every picture in a chat, in order", async () => {
  const pic = (id: string): ImageRef => ({ id, path: `chats/c1/assets/${id}.png`, mimeType: "image/png" });
  await store.appendMessage({ id: "m1", chatId: "c1", ts: 1, kind: "user", text: "look", images: [pic("a"), pic("b")] } as never);
  await store.appendMessage({ id: "m2", chatId: "c1", ts: 2, kind: "assistant", text: "nothing here" } as never);
  await store.appendMessage({ id: "m3", chatId: "c1", ts: 3, kind: "user", text: "and", images: [pic("c")] } as never);
  expect((await app.inject({ url: "/api/chats/c1/media" })).json()).toMatchInlineSnapshot(`
    {
      "items": [
        {
          "asset": {
            "id": "a",
            "mimeType": "image/png",
            "path": "chats/c1/assets/a.png",
          },
          "from": "user",
          "rowId": "m1",
        },
        {
          "asset": {
            "id": "b",
            "mimeType": "image/png",
            "path": "chats/c1/assets/b.png",
          },
          "from": "user",
          "rowId": "m1",
        },
        {
          "asset": {
            "id": "c",
            "mimeType": "image/png",
            "path": "chats/c1/assets/c.png",
          },
          "from": "user",
          "rowId": "m3",
        },
      ],
    }
  `);
});

it("offers the places a folder picker starts from", async () => {
  const res = await app.inject({ url: "/api/fs/roots" });
  const body = res.json() as { home: string; projectsRoot: string; sep: string; platform: string; roots: { kind: string }[] };
  const fwd = (p: string) => p.replace(/\\/g, "/");
  expect(body.home).toBe(fwd(homedir()));
  expect(body.sep).toBe(sep);
  expect(body.projectsRoot).toBe(fwd(join(dir, "code")));
  expect(body.platform).toBe(process.platform === "win32" ? "win32" : "posix");
  // Drives and mounts are the machine's own. What the project adds is not.
  const mine = JSON.stringify(body.roots.filter((r) => JSON.stringify(r).includes("cm-serving-"))).replaceAll(fwd(dir), "<dir>");
  expect(JSON.parse(mine)).toMatchInlineSnapshot(`
    [
      {
        "detail": "<dir>/code/repo",
        "kind": "project",
        "label": "One",
        "path": "<dir>/code/repo",
      },
    ]
  `);
});
