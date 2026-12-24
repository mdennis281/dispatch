/**
 * What the project and project-config routes answer when they refuse. Recorded,
 * not written: see http/answers.testkit.ts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { GLOBAL_PROJECT_ID, type Project } from "@dispatch/shared";
import { buildApp } from "../app.js";
import { EventBus } from "../bus.js";
import { Store } from "../store/index.js";
import { seedDefaultProvider } from "../harness/registry.testkit.js";
import { answers, type Ask } from "../http/answers.testkit.js";

let dir: string;
let app: FastifyInstance;
let store: Store;

const project = (id: string, repoPath: string): Project => ({
  id, name: id, repoPath, worktreeRoot: "wt", subApps: [], createdAt: 1,
});

/** A project whose committed `project.yaml` holds `yaml`; null for a folder in its place. */
async function withManifest(id: string, yaml: string | null): Promise<void> {
  const repo = join(dir, id);
  await mkdir(join(repo, ".git"), { recursive: true });
  await mkdir(join(repo, ".dispatch"), { recursive: true });
  const file = join(repo, ".dispatch", "project.yaml");
  if (yaml === null) await mkdir(file);
  else await writeFile(file, yaml);
  await store.saveProject(project(id, repo));
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "cm-project-refusals-"));
  store = new Store(join(dir, "data"));
  await store.init();
  await seedDefaultProvider(store);
  app = await buildApp({ store, bus: new EventBus(), config: {
    port: 0, host: "127.0.0.1", dataDir: join(dir, "data"), maxActiveSessions: 1, idleSessionMinutes: 30,
  } });
  await withManifest("good", "name: Good\n");
  await withManifest("broken", "name: [unclosed\n");
  await withManifest("wrong", "name: Wrong\nsubApps: 5\n");
  await withManifest("folder", null);
  await mkdir(join(dir, "plain"));
  await store.saveProject(project("plain", join(dir, "plain")));
  await store.saveProject(project("lost", join(dir, "not-there")));
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await app?.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

const ask = (asks: Ask[]) => answers(app, asks, { [dir]: "<dir>" });

/** The same question with something inside failing that nobody planned for. */
const bug = () => new TypeError("Cannot read properties of undefined (reading 'secret')");

describe("projects", () => {
  it("answers one it cannot make, find or save", async () => {
    expect(await ask([
      ["POST /api/projects"],
      ["POST /api/projects", { name: "x", repoPath: 5, worktreeRoot: "wt" }],
      ["POST /api/projects", { name: "x", repoPath: "relative/path", worktreeRoot: "wt" }],
      ["POST /api/projects", { id: GLOBAL_PROJECT_ID, name: "x", repoPath: join(dir, "g"), worktreeRoot: "wt" }],
      ["POST /api/projects", { id: "../x", name: "x", repoPath: join(dir, "g"), worktreeRoot: "wt" }],
      "GET /api/projects/nope",
      "GET /api/projects/..%2Fx",
      "GET /api/projects/nope/worktrees",
      ["PUT /api/projects/new", { name: "x" }],
      ["PUT /api/projects/good", { name: 5 }],
      ["PUT /api/projects/good", { subApps: "none" }],
      [`PUT /api/projects/${GLOBAL_PROJECT_ID}`, { name: "x", repoPath: dir, worktreeRoot: "wt" }],
      "DELETE /api/projects/nope",
      `DELETE /api/projects/${GLOBAL_PROJECT_ID}`,
    ])).toMatchInlineSnapshot(`
      "400 POST /api/projects | [ { "expected": "string", "code": "invalid_type", "path": [ "name" ], "message": "Invalid input: expected string, received undefined" }, { "expected": "string",…
      400 POST /api/projects {"name":"x","repoPath":5,"worktreeRoot":"wt"} | [ { "expected": "string", "code": "invalid_type", "path": [ "repoPath" ], "message": "Invalid input: expected string, received number" } ]
      400 POST /api/projects {"name":"x","repoPath":"relative/path","worktreeRoot":"wt"} | could not create relative/path: repo path must be absolute
      400 POST /api/projects {"id":"__global__","name":"x","repoPath":"<dir>/g","worktreeRoot":"wt"} | "__global__" is reserved for the global chat
      400 POST /api/projects {"id":"../x","name":"x","repoPath":"<dir>/g","worktreeRoot":"wt"} | invalid project id
      404 GET /api/projects/nope | not found
      400 GET /api/projects/..%2Fx | invalid project id
      404 GET /api/projects/nope/worktrees | not found
      400 PUT /api/projects/new {"name":"x"} | [ { "expected": "string", "code": "invalid_type", "path": [ "repoPath" ], "message": "Invalid input: expected string, received undefined" }, { "expected": "stri…
      400 PUT /api/projects/good {"name":5} | [ { "expected": "string", "code": "invalid_type", "path": [ "name" ], "message": "Invalid input: expected string, received number" } ]
      400 PUT /api/projects/good {"subApps":"none"} | [ { "expected": "array", "code": "invalid_type", "path": [ "subApps" ], "message": "Invalid input: expected array, received string" } ]
      400 PUT /api/projects/__global__ {"name":"x","repoPath":"<dir>","worktreeRoot":"wt"} | "__global__" is reserved and cannot be created, edited or deleted
      204 DELETE /api/projects/nope | ok
      400 DELETE /api/projects/__global__ | "__global__" is reserved and cannot be created, edited or deleted"
    `);
  });

  it("answers a worktree list that git, or a bug, stopped", async () => {
    const first = await ask(["GET /api/projects/plain/worktrees"]);
    vi.spyOn(app.services.worktrees, "list").mockRejectedValue(bug());
    expect([first, await ask(["GET /api/projects/plain/worktrees"])].join("\n")).toMatchInlineSnapshot(`
      "502 GET /api/projects/plain/worktrees | git worktree list --porcelain failed (exit 128): fatal: not a git repository (or any of the parent directories): .git
      502 GET /api/projects/plain/worktrees | Cannot read properties of undefined (reading 'secret')"
    `);
  });
});

describe("project config", () => {
  const BLOCKS: Array<[string, unknown]> = [
    ["workflow", { profile: "review" }],
    ["shell-filter", { shellFilter: null }],
    ["defaults", { defaults: { model: "opus" } }],
    ["agent-context", {}],
    ["retention", {}],
    ["issues", null],
  ];

  it("answers a block it cannot read", async () => {
    expect(await ask([
      ["PUT /api/projects/good/config/workflow", { profile: 5 }],
      ["PUT /api/projects/good/config/workflow", { profile: "no-such-profile" }],
      ["PUT /api/projects/good/config/shell-filter"],
      ["PUT /api/projects/good/config/shell-filter", {}],
      ["PUT /api/projects/good/config/shell-filter", { shellFilter: "loud" }],
      ["PUT /api/projects/good/config/defaults", { defaults: { effort: "heroic" } }],
      ["PUT /api/projects/good/config/defaults", { defaults: "none" }],
      ["PUT /api/projects/good/config/agent-context", { houseRules: 5, fullLimit: "x" }],
      ["PUT /api/projects/good/config/retention", { artifactCacheMb: "big" }],
      ["PUT /api/projects/good/config/issues", { mode: 5, enabled: "yes" }],
    ])).toMatchInlineSnapshot(`
      "400 PUT /api/projects/good/config/workflow {"profile":5} | [ { "code": "invalid_value", "values": [ "none", "commit", "review" ], "path": [ "profile" ], "message": "Invalid option: expected one of \\"none\\"|\\"commit\\"|\\"…
      400 PUT /api/projects/good/config/workflow {"profile":"no-such-profile"} | [ { "code": "invalid_value", "values": [ "none", "commit", "review" ], "path": [ "profile" ], "message": "Invalid option: expected one of \\"none\\"|\\"commit\\"|\\"…
      400 PUT /api/projects/good/config/shell-filter | shellFilter is required (use null to inherit)
      400 PUT /api/projects/good/config/shell-filter {} | shellFilter is required (use null to inherit)
      400 PUT /api/projects/good/config/shell-filter {"shellFilter":"loud"} | [ { "expected": "array", "code": "invalid_type", "path": [], "message": "Invalid input: expected array, received string" } ]
      400 PUT /api/projects/good/config/defaults {"defaults":{"effort":"heroic"}} | [ { "code": "invalid_value", "values": [ "low", "medium", "high", "xhigh", "max" ], "path": [ "defaults", "effort" ], "message": "Invalid option: expected one o…
      400 PUT /api/projects/good/config/defaults {"defaults":"none"} | [ { "expected": "object", "code": "invalid_type", "path": [ "defaults" ], "message": "Invalid input: expected object, received string" } ]
      200 PUT /api/projects/good/config/agent-context {"houseRules":5,"fullLimit":"x"} | ok
      400 PUT /api/projects/good/config/retention {"artifactCacheMb":"big"} | [ { "expected": "number", "code": "invalid_type", "path": [ "artifactCacheMb" ], "message": "Invalid input: expected number, received string" } ]
      400 PUT /api/projects/good/config/issues {"mode":5,"enabled":"yes"} | [ { "expected": "boolean", "code": "invalid_type", "path": [ "enabled" ], "message": "Invalid input: expected boolean, received string" }, { "code": "invalid_va…"
    `);
  });

  it("answers a save the project cannot hold", async () => {
    const asks = (id: string) => BLOCKS.map(([leaf, body]): Ask => [`PUT /api/projects/${id}/config/${leaf}`, body]);
    expect(await ask([...asks("nope"), ...asks("plain"), ...asks("broken"), ...asks("wrong").slice(0, 3),
      ...asks("folder").slice(0, 3)])).toMatchInlineSnapshot(`
        "404 PUT /api/projects/nope/config/workflow {"profile":"review"} | project not found
        404 PUT /api/projects/nope/config/shell-filter {"shellFilter":null} | project not found
        404 PUT /api/projects/nope/config/defaults {"defaults":{"model":"opus"}} | project not found
        404 PUT /api/projects/nope/config/agent-context {} | project not found
        404 PUT /api/projects/nope/config/retention {} | project not found
        404 PUT /api/projects/nope/config/issues null | project not found
        200 PUT /api/projects/plain/config/workflow {"profile":"review"} | ok
        200 PUT /api/projects/plain/config/shell-filter {"shellFilter":null} | ok
        400 PUT /api/projects/plain/config/defaults {"defaults":{"model":"opus"}} | This project has no config dir yet. Create one (Project settings → Create config) and these defaults will be written to its project.yaml.
        400 PUT /api/projects/plain/config/agent-context {} | This project has no config dir yet. Create one (Project settings → Create config) and the agent-context settings will be written to its project.yaml.
        400 PUT /api/projects/plain/config/retention {} | This project has no config dir yet. Create one (Project settings → Create config) and the retention overrides will be written to its project.yaml.
        400 PUT /api/projects/plain/config/issues null | This project has no config dir yet. Create one (Project settings → Create config) and the issue settings will be written to its project.yaml.
        400 PUT /api/projects/broken/config/workflow {"profile":"review"} | <dir>/broken/.dispatch/project.yaml is not valid YAML: Flow sequence in block collection must be sufficiently indented and end with a ] at line 2, column 1: nam…
        400 PUT /api/projects/broken/config/shell-filter {"shellFilter":null} | <dir>/broken/.dispatch/project.yaml is not valid YAML: Flow sequence in block collection must be sufficiently indented and end with a ] at line 2, column 1: nam…
        400 PUT /api/projects/broken/config/defaults {"defaults":{"model":"opus"}} | <dir>/broken/.dispatch/project.yaml is not valid YAML: Flow sequence in block collection must be sufficiently indented and end with a ] at line 2, column 1: nam…
        400 PUT /api/projects/broken/config/agent-context {} | <dir>/broken/.dispatch/project.yaml is not valid YAML: Flow sequence in block collection must be sufficiently indented and end with a ] at line 2, column 1: nam…
        400 PUT /api/projects/broken/config/retention {} | <dir>/broken/.dispatch/project.yaml is not valid YAML: Flow sequence in block collection must be sufficiently indented and end with a ] at line 2, column 1: nam…
        400 PUT /api/projects/broken/config/issues null | <dir>/broken/.dispatch/project.yaml is not valid YAML: Flow sequence in block collection must be sufficiently indented and end with a ] at line 2, column 1: nam…
        400 PUT /api/projects/wrong/config/workflow {"profile":"review"} | <dir>/wrong/.dispatch/project.yaml is not a valid project manifest: subApps: Invalid input: expected array, received number
        400 PUT /api/projects/wrong/config/shell-filter {"shellFilter":null} | <dir>/wrong/.dispatch/project.yaml is not a valid project manifest: subApps: Invalid input: expected array, received number
        400 PUT /api/projects/wrong/config/defaults {"defaults":{"model":"opus"}} | <dir>/wrong/.dispatch/project.yaml is not a valid project manifest: subApps: Invalid input: expected array, received number
        400 PUT /api/projects/folder/config/workflow {"profile":"review"} | EISDIR: illegal operation on a directory, read
        400 PUT /api/projects/folder/config/shell-filter {"shellFilter":null} | EISDIR: illegal operation on a directory, read
        400 PUT /api/projects/folder/config/defaults {"defaults":{"model":"opus"}} | EISDIR: illegal operation on a directory, read"
      `);
  });

  it("does not pass a bug off as a save the person got wrong", async () => {
    vi.spyOn(app.services.projectConfig, "reload").mockRejectedValue(bug());
    expect(await ask([
      ["PUT /api/projects/good/config/defaults", { defaults: { model: "opus" } }],
      ["POST /api/projects/good/config/location", { location: "external" }],
    ])).toMatchInlineSnapshot(`
      "400 PUT /api/projects/good/config/defaults {"defaults":{"model":"opus"}} | Cannot read properties of undefined (reading 'secret')
      400 POST /api/projects/good/config/location {"location":"external"} | Cannot read properties of undefined (reading 'secret')"
    `);
  });

  it("answers a file, a move or an archive it cannot take", async () => {
    // A stored-but-corrupt archive: the end record is there and points nowhere.
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    const empty = eocd.toString("base64");
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt16LE(1, 8);
    const corrupt = eocd.toString("base64");
    expect(await ask([
      "GET /api/projects/nope/config",
      "GET /api/projects/..%2Fx/config",
      "POST /api/projects/nope/config/reload",
      "POST /api/projects/nope/config/scaffold",
      ["POST /api/projects/good/config/scaffold", { force: "yes" }],
      "GET /api/projects/nope/config/export",
      "DELETE /api/projects/nope/config/item?rel=a.md",
      "DELETE /api/projects/plain/config/item?rel=a.md",
      "POST /api/projects/good/config/reload",
      "DELETE /api/projects/good/config/item",
      "DELETE /api/projects/good/config/item?rel=..%2Fsecret",
      "DELETE /api/projects/good/config/item?rel=project.yaml",
      "DELETE /api/projects/good/config/item?rel=never-there.md",
      ["POST /api/projects/good/config/location"],
      ["POST /api/projects/good/config/location", { location: "moon" }],
      ["POST /api/projects/nope/config/location", { location: "repo" }],
      ["POST /api/projects/lost/config/location", { location: "repo" }],
      ["POST /api/projects/good/config/import"],
      ["POST /api/projects/good/config/import", { data: 5 }],
      ["POST /api/projects/good/config/import", { data: "%%%" }],
      ["POST /api/projects/good/config/import", { data: "aGVsbG8=" }],
      ["POST /api/projects/good/config/import", { data: empty }],
      ["POST /api/projects/good/config/import", { data: corrupt }],
      ["POST /api/projects/nope/config/import", { data: "aGVsbG8=" }],
      `GET /api/projects/${GLOBAL_PROJECT_ID}/config`,
      [`PUT /api/projects/${GLOBAL_PROJECT_ID}/config/workflow`, {}],
    ])).toMatchInlineSnapshot(`
      "404 GET /api/projects/nope/config | project not found
      404 GET /api/projects/..%2Fx/config | project not found
      404 POST /api/projects/nope/config/reload | project not found
      404 POST /api/projects/nope/config/scaffold | project not found
      200 POST /api/projects/good/config/scaffold {"force":"yes"} | ok
      404 GET /api/projects/nope/config/export | project not found
      404 DELETE /api/projects/nope/config/item?rel=a.md | project not found
      400 DELETE /api/projects/plain/config/item?rel=a.md | project has no config dir
      200 POST /api/projects/good/config/reload | ok
      400 DELETE /api/projects/good/config/item | invalid path
      400 DELETE /api/projects/good/config/item?rel=..%2Fsecret | invalid path
      400 DELETE /api/projects/good/config/item?rel=project.yaml | refusing to delete project.yaml
      200 DELETE /api/projects/good/config/item?rel=never-there.md | ok
      400 POST /api/projects/good/config/location | location must be "repo" or "external"
      400 POST /api/projects/good/config/location {"location":"moon"} | location must be "repo" or "external"
      404 POST /api/projects/nope/config/location {"location":"repo"} | project not found
      400 POST /api/projects/lost/config/location {"location":"repo"} | cannot move config into the repo: <dir>/not-there does not exist
      400 POST /api/projects/good/config/import | data (base64 archive) required
      400 POST /api/projects/good/config/import {"data":5} | data (base64 archive) required
      400 POST /api/projects/good/config/import {"data":"%%%"} | empty archive
      400 POST /api/projects/good/config/import {"data":"aGVsbG8="} | not a zip archive (no EOCD record)
      400 POST /api/projects/good/config/import {"data":"UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA=="} | archive is empty
      400 POST /api/projects/good/config/import {"data":"UEsFBgAAAAABAAEAAAAAAAAAAAAAAA=="} | corrupt zip (bad central directory signature)
      404 POST /api/projects/nope/config/import {"data":"aGVsbG8="} | project not found
      400 GET /api/projects/__global__/config | "__global__" is the global chat and has no project config
      400 PUT /api/projects/__global__/config/workflow {} | "__global__" is the global chat and has no project config"
    `);
  });
});
