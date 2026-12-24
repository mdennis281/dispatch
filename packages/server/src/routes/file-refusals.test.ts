/**
 * What the file-serving routes (fs, files, assets, artifacts) answer when they
 * refuse. Recorded, not written: see http/answers.testkit.ts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.js";
import { loadConfig } from "../config.js";
import { EventBus } from "../bus.js";
import { Store } from "../store/index.js";
import { seedDefaultProvider } from "../harness/registry.testkit.js";
import { answers, type Ask } from "../http/answers.testkit.js";

let dir: string;
let wire: string;
let app: FastifyInstance;
let store: Store;
let projectId: string;
let chatId: string;

// One app for the file: these requests are refused, so nothing carries over.
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "cm-refusals-"));
  wire = dir.replace(/\\/g, "/");
  store = new Store(dir);
  await store.init();
  await seedDefaultProvider(store);
  app = await buildApp({ config: { ...loadConfig(), dataDir: dir }, store, bus: new EventBus() });
  const project = await app.inject({
    method: "POST", url: "/api/projects", payload: { name: "Widget", repoPath: dir, worktreeRoot: "wt" },
  });
  projectId = project.json().id as string;
  const chat = await app.inject({ method: "POST", url: "/api/chats", payload: { projectId, title: "Refusals" } });
  chatId = chat.json().id as string;
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await app?.close();
  await rm(dir, { recursive: true, force: true });
});

const ask = (asks: Ask[]) => answers(app, asks, {
  [dir]: "<dir>",
  [JSON.stringify(dir).slice(1, -1)]: "<dir>",
  [wire]: "<dir>",
  [encodeURIComponent(wire)]: "<dir>",
  [chatId]: "<chat>",
  [projectId]: "<project>",
});

/** The same question with something inside failing that nobody planned for. */
const bug = () => new TypeError("Cannot read properties of undefined (reading 'secret')");

describe("the file explorer", () => {
  it("answers what it cannot read", async () => {
    await writeFile(join(dir, "a.txt"), "hi");
    const at = encodeURIComponent(wire);
    expect(await ask([
      "GET /api/fs/probe",
      "GET /api/fs/probe?path=%20",
      "GET /api/fs/list",
      "GET /api/fs/list?path=packages",
      `GET /api/fs/list?path=${at}/nope`,
      `GET /api/fs/list?path=${at}/a.txt`,
      `GET /api/fs/list?path=${at}&limit=abc`,
      `GET /api/fs/list?path=${at}&limit=0`,
      `GET /api/fs/list?path=${at}&limit=1`,
      "GET /api/fs/details",
      "GET /api/fs/details?path=packages",
      "GET /api/fs/search",
      "GET /api/fs/search?root=packages&q=a",
      `GET /api/fs/search?root=${at}&q=a&select=folders`,
      `GET /api/fs/search?root=${at}&q=a&showHidden=yes`,
      `GET /api/fs/search?root=${at}&q=a&limit=many`,
      `GET /api/fs/search?root=${at}&q=a&limit=5&select=file&showHidden=false&includeIgnored=true&ext=.txt`,
    ])).toMatchInlineSnapshot(`
      "400 GET /api/fs/probe | path required
      400 GET /api/fs/probe?path=%20 | path required
      400 GET /api/fs/list | path required
      400 GET /api/fs/list?path=packages | not an absolute path: packages
      404 GET /api/fs/list?path=<dir>/nope | ENOENT: no such file or directory, scandir '<dir>\\nope'
      404 GET /api/fs/list?path=<dir>/a.txt | ENOTDIR: not a directory, scandir '<dir>\\a.txt'
      200 GET /api/fs/list?path=<dir>&limit=abc | ok
      200 GET /api/fs/list?path=<dir>&limit=0 | ok
      200 GET /api/fs/list?path=<dir>&limit=1 | ok
      400 GET /api/fs/details | path required
      400 GET /api/fs/details?path=packages | not an absolute path: packages
      400 GET /api/fs/search | root required
      400 GET /api/fs/search?root=packages&q=a | not an absolute path: packages
      200 GET /api/fs/search?root=<dir>&q=a&select=folders | ok
      200 GET /api/fs/search?root=<dir>&q=a&showHidden=yes | ok
      200 GET /api/fs/search?root=<dir>&q=a&limit=many | ok
      200 GET /api/fs/search?root=<dir>&q=a&limit=5&select=file&showHidden=false&includeIgnored=true&ext=.txt | ok"
    `);
  });

  it("answers a mutation it cannot read, and carries a failed one in a 200", async () => {
    expect(await ask([
      ["POST /api/fs/mutate"],
      ["POST /api/fs/mutate", { op: "explode", path: `${wire}/x` }],
      ["POST /api/fs/mutate", { op: "mkdir" }],
      ["POST /api/fs/mutate", { op: "delete", paths: "a.txt" }],
      ["POST /api/fs/mutate", { op: "mkdir", path: "relative" }],
    ])).toMatchInlineSnapshot(`
      "400 POST /api/fs/mutate | Invalid input: expected object, received undefined
      400 POST /api/fs/mutate {"op":"explode","path":"<dir>/x"} | Invalid discriminator value. Expected 'mkdir' | 'create-file' | 'rename' | 'move' | 'copy' | 'delete'
      400 POST /api/fs/mutate {"op":"mkdir"} | Invalid input: expected string, received undefined
      400 POST /api/fs/mutate {"op":"delete","paths":"a.txt"} | Invalid input: expected array, received string
      200 POST /api/fs/mutate {"op":"mkdir","path":"relative"} | ok"
    `);
  });

  it("does not pass a bug off as a missing file", async () => {
    vi.spyOn(app.services.fsExplorer, "list").mockRejectedValue(bug());
    expect(await ask([`GET /api/fs/list?path=${encodeURIComponent(wire)}`])).toMatchInlineSnapshot(`"404 GET /api/fs/list?path=<dir> | Cannot read properties of undefined (reading 'secret')"`);
  });
});

describe("the file picker", () => {
  it("answers what it cannot search", async () => {
    await store.saveProject({ ...(await store.getProject(projectId))!, id: "bare", repoPath: "" });
    expect(await ask([
      "GET /api/files",
      "GET /api/files?chatId=nope",
      "GET /api/files?chatId=..%2Fx",
      "GET /api/files?projectId=nope",
      "GET /api/files?projectId=bare",
      `GET /api/files?chatId=${chatId}&limit=abc`,
      `GET /api/files?chatId=${chatId}&limit=0`,
    ])).toMatchInlineSnapshot(`
      "400 GET /api/files | chatId or projectId required
      404 GET /api/files?chatId=nope | chat not found
      400 GET /api/files?chatId=..%2Fx | invalid chat id
      404 GET /api/files?projectId=nope | project not found
      409 GET /api/files?projectId=bare | project has no checkout to search
      200 GET /api/files?chatId=<chat>&limit=abc | ok
      200 GET /api/files?chatId=<chat>&limit=0 | ok"
    `);
  });
});

describe("chat assets", () => {
  it("answers an upload it cannot take", async () => {
    const url = `POST /api/chats/${chatId}/assets`;
    expect(await ask([
      ["POST /api/chats/nope/assets", { data: "aGk=" }],
      ["POST /api/chats/nope/assets", {}],
      [url],
      [url, { data: "" }],
      [url, { data: 5 }],
      [url, { data: "%%%" }],
      [url, { data: "data:text/plain;base64," }],
      [url, { data: "aGk=", mimeType: 5 }],
      [url, { data: "aGk=", filename: 5 }],
      [url, { data: "aGk=", alt: 5 }],
      [url, { data: "aGk=", filename: "a.txt", width: -1, height: "tall" }],
    ])).toMatchInlineSnapshot(`
      "404 POST /api/chats/nope/assets {"data":"aGk="} | chat not found
      404 POST /api/chats/nope/assets {} | chat not found
      400 POST /api/chats/<chat>/assets | data (base64 or data URL) required
      400 POST /api/chats/<chat>/assets {"data":""} | data (base64 or data URL) required
      400 POST /api/chats/<chat>/assets {"data":5} | data (base64 or data URL) required
      400 POST /api/chats/<chat>/assets {"data":"%%%"} | empty file
      400 POST /api/chats/<chat>/assets {"data":"data:text/plain;base64,"} | empty file
      500 POST /api/chats/<chat>/assets {"data":"aGk=","mimeType":5} | Something went wrong inside Dispatch. The server log has the details.
      500 POST /api/chats/<chat>/assets {"data":"aGk=","filename":5} | Something went wrong inside Dispatch. The server log has the details.
      201 POST /api/chats/<chat>/assets {"data":"aGk=","alt":5} | ok
      201 POST /api/chats/<chat>/assets {"data":"aGk=","filename":"a.txt","width":-1,"height":"tall"} | ok"
    `);
  });

  it("answers a file it will not serve", async () => {
    await writeFile(join(dir, ".env"), "TOKEN=1");
    expect(await ask([
      `GET /api/chats/${chatId}/assets/nope.png`,
      "GET /api/chats/nope/media",
      `GET /api/chats/${chatId}/fs-asset`,
      "GET /api/chats/nope/fs-asset?path=a.png",
      `GET /api/chats/${chatId}/fs-asset?path=nope.png`,
      `GET /api/chats/${chatId}/fs-asset?path=.env`,
      `GET /api/chats/${chatId}/fs-asset?path=..%2F..%2F..%2F..%2Fetc%2Fpasswd`,
    ])).toMatchInlineSnapshot(`
      "404 GET /api/chats/<chat>/assets/nope.png | not found
      404 GET /api/chats/nope/media | chat not found
      400 GET /api/chats/<chat>/fs-asset | path required
      404 GET /api/chats/nope/fs-asset?path=a.png | chat not found
      404 GET /api/chats/<chat>/fs-asset?path=nope.png | not-found
      415 GET /api/chats/<chat>/fs-asset?path=.env | not-media
      403 GET /api/chats/<chat>/fs-asset?path=..%2F..%2F..%2F..%2Fetc%2Fpasswd | forbidden"
    `);
  });

  it("answers an asset deleted between the look and the read", async () => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const up = await app.inject({ method: "POST", url: `/api/chats/${chatId}/assets`, payload: { data: png } });
    const name = (up.json().path as string).split("/").pop()!;
    vi.spyOn(store, "openChatAsset").mockReturnValue(null);
    const got = await app.inject({ url: `/api/chats/${chatId}/assets/${name}` });
    expect([got.statusCode, got.json().error, got.headers["cache-control"]]).toMatchInlineSnapshot(`
      [
        500,
        "Something went wrong inside Dispatch. The server log has the details.",
        "private, max-age=31536000, immutable",
      ]
    `);
  });
});

describe("artifacts", () => {
  it("answers what is not there", async () => {
    const meta = await app.services.artifacts.create(chatId, { title: "Page", type: "html", content: "x" });
    const at = `/api/chats/${chatId}/artifacts/${meta.id}`;
    const lines = await ask([
      "GET /api/chats/nope/artifacts",
      "GET /api/chats/..%2Fx/artifacts",
      "GET /api/chats/nope/artifacts/a",
      "GET /api/chats/nope/artifacts/a/head",
      "GET /api/chats/nope/artifacts/a/storage",
      `GET /api/chats/nope/artifact-blobs/${"0".repeat(64)}`,
      `GET /api/chats/${chatId}/artifact-blobs/${"0".repeat(64)}`,
      `GET /api/chats/${chatId}/artifact-blobs/nothash`,
      `GET /api/chats/${chatId}/artifacts/nope`,
      `GET /api/chats/${chatId}/artifacts/nope/head`,
      `GET /api/chats/${chatId}/artifacts/nope/storage`,
      `GET /api/chats/${chatId}/artifacts/a%20b`,
      `GET /api/chats/${chatId}/artifacts/a%20b/head`,
      `GET ${at}?version=0`,
      `GET ${at}?version=1.5`,
      `GET ${at}?version=two`,
      `GET ${at}?version=`,
      `GET ${at}?version=9`,
      `GET ${at}/head?version=0`,
      `GET ${at}/head?version=9`,
      ["POST /api/chats/nope/artifacts/a/errors", { version: 1, errors: [] }],
      [`POST ${at}/errors`],
      [`POST ${at}/errors`, { version: 0, errors: ["x"] }],
      [`POST ${at}/errors`, { version: 1, errors: "x" }],
      [`POST ${at}/errors`, { version: 1, errors: [5] }],
      ["PATCH /api/chats/nope/artifacts/a/storage", { set: {} }],
      [`PATCH ${at}/storage`, { set: { k: 5 } }],
      [`PATCH ${at}/storage`, { set: "x" }],
      [`PATCH ${at}/storage`, { clear: "yes" }],
    ]);
    expect(lines.replaceAll(meta.id, "<page>")).toMatchInlineSnapshot(`
      "404 GET /api/chats/nope/artifacts | chat not found
      404 GET /api/chats/..%2Fx/artifacts | chat not found
      404 GET /api/chats/nope/artifacts/a | chat not found
      404 GET /api/chats/nope/artifacts/a/head | chat not found
      404 GET /api/chats/nope/artifacts/a/storage | chat not found
      404 GET /api/chats/nope/artifact-blobs/0000000000000000000000000000000000000000000000000000000000000000 | chat not found
      404 GET /api/chats/<chat>/artifact-blobs/0000000000000000000000000000000000000000000000000000000000000000 | not found
      400 GET /api/chats/<chat>/artifact-blobs/nothash | not a blob id
      404 GET /api/chats/<chat>/artifacts/nope | No artifact "nope" in this chat.
      404 GET /api/chats/<chat>/artifacts/nope/head | No artifact "nope" in this chat.
      404 GET /api/chats/<chat>/artifacts/nope/storage | No artifact "nope" in this chat.
      400 GET /api/chats/<chat>/artifacts/a%20b | "a b" is not an artifact id.
      400 GET /api/chats/<chat>/artifacts/a%20b/head | "a b" is not an artifact id.
      400 GET /api/chats/<chat>/artifacts/<page>?version=0 | version must be a positive integer
      400 GET /api/chats/<chat>/artifacts/<page>?version=1.5 | version must be a positive integer
      400 GET /api/chats/<chat>/artifacts/<page>?version=two | version must be a positive integer
      400 GET /api/chats/<chat>/artifacts/<page>?version= | version must be a positive integer
      404 GET /api/chats/<chat>/artifacts/<page>?version=9 | Artifact "<page>" has no version 9 (kept: 1–1).
      400 GET /api/chats/<chat>/artifacts/<page>/head?version=0 | version must be a positive integer
      200 GET /api/chats/<chat>/artifacts/<page>/head?version=9 | ok
      404 POST /api/chats/nope/artifacts/a/errors {"version":1,"errors":[]} | chat not found
      400 POST /api/chats/<chat>/artifacts/<page>/errors | [ { "expected": "object", "code": "invalid_type", "path": [], "message": "Invalid input: expected object, received undefined" } ]
      400 POST /api/chats/<chat>/artifacts/<page>/errors {"version":0,"errors":["x"]} | [ { "origin": "number", "code": "too_small", "minimum": 0, "inclusive": false, "path": [ "version" ], "message": "Too small: expected number to be >0" } ]
      400 POST /api/chats/<chat>/artifacts/<page>/errors {"version":1,"errors":"x"} | [ { "expected": "array", "code": "invalid_type", "path": [ "errors" ], "message": "Invalid input: expected array, received string" } ]
      400 POST /api/chats/<chat>/artifacts/<page>/errors {"version":1,"errors":[5]} | [ { "expected": "string", "code": "invalid_type", "path": [ "errors", 0 ], "message": "Invalid input: expected string, received number" } ]
      404 PATCH /api/chats/nope/artifacts/a/storage {"set":{}} | chat not found
      400 PATCH /api/chats/<chat>/artifacts/<page>/storage {"set":{"k":5}} | [ { "expected": "string", "code": "invalid_type", "path": [ "set", "k" ], "message": "Invalid input: expected string, received number" } ]
      400 PATCH /api/chats/<chat>/artifacts/<page>/storage {"set":"x"} | [ { "expected": "record", "code": "invalid_type", "path": [ "set" ], "message": "Invalid input: expected record, received string" } ]
      400 PATCH /api/chats/<chat>/artifacts/<page>/storage {"clear":"yes"} | [ { "expected": "boolean", "code": "invalid_type", "path": [ "clear" ], "message": "Invalid input: expected boolean, received string" } ]"
    `);
  });

  it("answers an expired one with when", async () => {
    const { artifacts } = app.services;
    const meta = await artifacts.create(chatId, { title: "Old", type: "svg", content: "<svg/>" });
    await artifacts.sweep([chatId], -1);
    const at = `/api/chats/${chatId}/artifacts/${meta.id}`;
    const lines = await ask([`GET ${at}`, `GET ${at}/head`, `GET ${at}/storage`, [`PATCH ${at}/storage`, { set: {} }]]);
    expect(lines.replaceAll(meta.id, "<old>").replace(/\d{13}/g, "<ms>").replace(/\d{4}-\d\d-\d\d/g, "<day>"))
      .toMatchInlineSnapshot(`
        "410 GET /api/chats/<chat>/artifacts/<old> | expired + {"expiredAt":<ms>}
        410 GET /api/chats/<chat>/artifacts/<old>/head | expired + {"expiredAt":<ms>}
        410 GET /api/chats/<chat>/artifacts/<old>/storage | expired + {"expiredAt":<ms>}
        410 PATCH /api/chats/<chat>/artifacts/<old>/storage {"set":{}} | expired + {"expiredAt":<ms>}"
      `);
  });

  it("answers a chat whose record cannot be read", async () => {
    vi.spyOn(store, "getChat").mockRejectedValue(Object.assign(new Error("EBUSY: locked"), { code: "EBUSY" }));
    expect(await ask([
      `GET /api/chats/${chatId}/artifacts`,
      `GET /api/chats/${chatId}/artifacts/a/head`,
      `GET /api/chats/${chatId}/media`,
    ])).toMatchInlineSnapshot(`
      "404 GET /api/chats/<chat>/artifacts | chat not found
      404 GET /api/chats/<chat>/artifacts/a/head | chat not found
      500 GET /api/chats/<chat>/media | Something went wrong inside Dispatch. The server log has the details."
    `);
  });
});
