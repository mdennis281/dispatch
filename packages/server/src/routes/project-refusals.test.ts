/**
 * What the project and project-config routes answer when they refuse. Recorded,
 * not written: see http/answers.testkit.ts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { GLOBAL_PROJECT_ID, type Project } from "@dispatch/shared";
import { buildApp } from "../app.js";
import { EventBus } from "../bus.js";
import { Store } from "../store/index.js";
import { seedDefaultProvider } from "../harness/registry.testkit.js";
import { answers, type Ask } from "../http/answers.testkit.js";
import { removeTemp } from "../temp.testkit.js";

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
  await withManifest("alias", "name: Alias\nshipCmd: *.log\n");
  await mkdir(join(dir, "plain"));
  await store.saveProject(project("plain", join(dir, "plain")));
  await store.saveProject(project("lost", join(dir, "not-there")));
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await app?.close();
  await removeTemp(dir);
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
      "400 POST /api/projects | name, repoPath and worktreeRoot required
      400 POST /api/projects {"name":"x","repoPath":5,"worktreeRoot":"wt"} | repoPath must be text
      400 POST /api/projects {"name":"x","repoPath":"relative/path","worktreeRoot":"wt"} | could not create relative/path: repo path must be absolute
      400 POST /api/projects {"id":"__global__","name":"x","repoPath":"<dir>/g","worktreeRoot":"wt"} | "__global__" is reserved for the global chat
      400 POST /api/projects {"id":"../x","name":"x","repoPath":"<dir>/g","worktreeRoot":"wt"} | invalid project id
      404 GET /api/projects/nope | project not found
      400 GET /api/projects/..%2Fx | invalid project id
      404 GET /api/projects/nope/worktrees | project not found
      400 PUT /api/projects/new {"name":"x"} | repoPath and worktreeRoot required
      400 PUT /api/projects/good {"name":5} | name must be text
      400 PUT /api/projects/good {"subApps":"none"} | subApps must be a list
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
      500 GET /api/projects/plain/worktrees | Something went wrong inside Dispatch. The server log has the details."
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
    ["sidebar", { groups: [] }],
  ];

  it("answers a block it cannot read", async () => {
    expect(await ask([
      ["PUT /api/projects/good/config/workflow", { profile: 5 }],
      ["PUT /api/projects/good/config/workflow", { profile: "no-such-profile" }],
      ["PUT /api/projects/good/config/workflow", { profile: "review", ship: null }],
      ["PUT /api/projects/good/config/workflow", { profile: "review", pr: { draft: null } }],
      ["PUT /api/projects/good/config/defaults", { defaults: null }],
      ["PUT /api/projects/good/config/shell-filter"],
      ["PUT /api/projects/good/config/shell-filter", {}],
      ["PUT /api/projects/good/config/shell-filter", { shellFilter: "loud" }],
      ["PUT /api/projects/good/config/defaults", { defaults: { effort: "heroic" } }],
      ["PUT /api/projects/good/config/defaults", { defaults: "none" }],
      ["PUT /api/projects/good/config/agent-context", { houseRules: 5, fullLimit: "x" }],
      ["PUT /api/projects/good/config/retention", { artifactCacheMb: "big" }],
      ["PUT /api/projects/good/config/issues", { mode: 5, enabled: "yes" }],
      "PUT /api/projects/good/config/issues",
      ["PUT /api/projects/good/config/sidebar", {}],
      ["PUT /api/projects/good/config/sidebar", { groups: "chats" }],
      ["PUT /api/projects/good/config/sidebar", { groups: [{ label: "Repo" }] }],
      "PUT /api/projects/good/config/sidebar",
    ])).toMatchInlineSnapshot(`
      "400 PUT /api/projects/good/config/workflow {"profile":5} | profile must be none, commit, pr or review
      400 PUT /api/projects/good/config/workflow {"profile":"no-such-profile"} | profile must be none, commit, pr or review
      400 PUT /api/projects/good/config/workflow {"profile":"review","ship":null} | ship must be text
      400 PUT /api/projects/good/config/workflow {"profile":"review","pr":{"draft":null}} | pr.draft must be true or false
      400 PUT /api/projects/good/config/defaults {"defaults":null} | defaults must be an object
      400 PUT /api/projects/good/config/shell-filter | shellFilter required
      400 PUT /api/projects/good/config/shell-filter {} | shellFilter required
      400 PUT /api/projects/good/config/shell-filter {"shellFilter":"loud"} | shellFilter must be a list
      400 PUT /api/projects/good/config/defaults {"defaults":{"effort":"heroic"}} | defaults.effort must be low, medium, high, xhigh or max
      400 PUT /api/projects/good/config/defaults {"defaults":"none"} | defaults must be an object
      200 PUT /api/projects/good/config/agent-context {"houseRules":5,"fullLimit":"x"} | ok
      400 PUT /api/projects/good/config/retention {"artifactCacheMb":"big"} | artifactCacheMb must be a number
      400 PUT /api/projects/good/config/issues {"mode":5,"enabled":"yes"} | enabled must be true or false; mode must be triage or implement
      200 PUT /api/projects/good/config/issues | ok
      400 PUT /api/projects/good/config/sidebar {} | groups required
      400 PUT /api/projects/good/config/sidebar {"groups":"chats"} | groups must be a list
      400 PUT /api/projects/good/config/sidebar {"groups":[{"label":"Repo"}]} | groups[0].id required
      200 PUT /api/projects/good/config/sidebar | ok"
    `);
  });

  it("answers a save the project cannot hold", async () => {
    const asks = (id: string) => BLOCKS.map(([leaf, body]): Ask => [`PUT /api/projects/${id}/config/${leaf}`, body]);
    expect(await ask([...asks("nope"), ...asks("plain"), ...asks("broken"), ...asks("wrong").slice(0, 3),
      ...asks("folder").slice(0, 3), ...asks("alias").slice(0, 3)])).toMatchInlineSnapshot(`
        "404 PUT /api/projects/nope/config/workflow {"profile":"review"} | project not found
        404 PUT /api/projects/nope/config/shell-filter {"shellFilter":null} | project not found
        404 PUT /api/projects/nope/config/defaults {"defaults":{"model":"opus"}} | project not found
        404 PUT /api/projects/nope/config/agent-context {} | project not found
        404 PUT /api/projects/nope/config/retention {} | project not found
        404 PUT /api/projects/nope/config/issues null | project not found
        404 PUT /api/projects/nope/config/sidebar {"groups":[]} | project not found
        200 PUT /api/projects/plain/config/workflow {"profile":"review"} | ok
        200 PUT /api/projects/plain/config/shell-filter {"shellFilter":null} | ok
        400 PUT /api/projects/plain/config/defaults {"defaults":{"model":"opus"}} | This project has no config dir yet. Create one (Project settings → Create config) and these defaults will be written to its project.yaml.
        400 PUT /api/projects/plain/config/agent-context {} | This project has no config dir yet. Create one (Project settings → Create config) and the agent-context settings will be written to its project.yaml.
        400 PUT /api/projects/plain/config/retention {} | This project has no config dir yet. Create one (Project settings → Create config) and the retention overrides will be written to its project.yaml.
        400 PUT /api/projects/plain/config/issues null | This project has no config dir yet. Create one (Project settings → Create config) and the issue settings will be written to its project.yaml.
        400 PUT /api/projects/plain/config/sidebar {"groups":[]} | This project has no config dir yet. Create one (Project settings → Create config) and the sidebar layout will be written to its project.yaml.
        400 PUT /api/projects/broken/config/workflow {"profile":"review"} | <dir>/broken/.dispatch/project.yaml is not valid YAML: Flow sequence in block collection must be sufficiently indented and end with a ] at line 2, column 1: nam…
        400 PUT /api/projects/broken/config/shell-filter {"shellFilter":null} | <dir>/broken/.dispatch/project.yaml is not valid YAML: Flow sequence in block collection must be sufficiently indented and end with a ] at line 2, column 1: nam…
        400 PUT /api/projects/broken/config/defaults {"defaults":{"model":"opus"}} | <dir>/broken/.dispatch/project.yaml is not valid YAML: Flow sequence in block collection must be sufficiently indented and end with a ] at line 2, column 1: nam…
        400 PUT /api/projects/broken/config/agent-context {} | <dir>/broken/.dispatch/project.yaml is not valid YAML: Flow sequence in block collection must be sufficiently indented and end with a ] at line 2, column 1: nam…
        400 PUT /api/projects/broken/config/retention {} | <dir>/broken/.dispatch/project.yaml is not valid YAML: Flow sequence in block collection must be sufficiently indented and end with a ] at line 2, column 1: nam…
        400 PUT /api/projects/broken/config/issues null | <dir>/broken/.dispatch/project.yaml is not valid YAML: Flow sequence in block collection must be sufficiently indented and end with a ] at line 2, column 1: nam…
        400 PUT /api/projects/broken/config/sidebar {"groups":[]} | <dir>/broken/.dispatch/project.yaml is not valid YAML: Flow sequence in block collection must be sufficiently indented and end with a ] at line 2, column 1: nam…
        400 PUT /api/projects/wrong/config/workflow {"profile":"review"} | <dir>/wrong/.dispatch/project.yaml is not a valid project manifest: subApps: Invalid input: expected array, received number
        400 PUT /api/projects/wrong/config/shell-filter {"shellFilter":null} | <dir>/wrong/.dispatch/project.yaml is not a valid project manifest: subApps: Invalid input: expected array, received number
        400 PUT /api/projects/wrong/config/defaults {"defaults":{"model":"opus"}} | <dir>/wrong/.dispatch/project.yaml is not a valid project manifest: subApps: Invalid input: expected array, received number
        400 PUT /api/projects/folder/config/workflow {"profile":"review"} | project.yaml is a folder
        400 PUT /api/projects/folder/config/shell-filter {"shellFilter":null} | project.yaml is a folder
        400 PUT /api/projects/folder/config/defaults {"defaults":{"model":"opus"}} | project.yaml is a folder
        400 PUT /api/projects/alias/config/workflow {"profile":"review"} | <dir>/alias/.dispatch/project.yaml is not valid YAML: Unresolved alias (the anchor must be set before the alias): .log
        400 PUT /api/projects/alias/config/shell-filter {"shellFilter":null} | <dir>/alias/.dispatch/project.yaml is not valid YAML: Unresolved alias (the anchor must be set before the alias): .log
        400 PUT /api/projects/alias/config/defaults {"defaults":{"model":"opus"}} | <dir>/alias/.dispatch/project.yaml is not valid YAML: Unresolved alias (the anchor must be set before the alias): .log"
      `);
  });

  it("keeps what the project has when a merge is sent null", async () => {
    const kept = { ...project("merged", join(dir, "plain")), defaultBranch: "trunk", subApps: [{ id: "web", name: "Web", path: "web" }] };
    await store.saveProject(kept);
    const before = await store.getProject("merged");
    expect(await ask([
      ["PUT /api/projects/merged", { subApps: null }],
      ["PUT /api/projects/merged", { workflow: null }],
      ["PUT /api/projects/merged", { configLocation: null }],
      ["PUT /api/projects/merged", { defaultBranch: null, name: "x" }],
    ])).toMatchInlineSnapshot(`
      "400 PUT /api/projects/merged {"subApps":null} | subApps must be a list
      400 PUT /api/projects/merged {"workflow":null} | workflow must be an object
      400 PUT /api/projects/merged {"configLocation":null} | configLocation must be repo or external
      400 PUT /api/projects/merged {"defaultBranch":null,"name":"x"} | defaultBranch must be text"
    `);
    expect(await store.getProject("merged")).toEqual(before);
  });

  it("takes inherit where nothing was set", async () => {
    await withManifest("bare", "name: Bare\n");
    expect(await ask([
      ["PUT /api/projects/bare/config/shell-filter", { shellFilter: null }],
      ["PUT /api/projects/bare/config/defaults", { defaults: { model: null }, spawnChat: { autoApprove: null } }],
      ["PUT /api/projects/bare/config/workflow", { profile: "review", pr: { reviewAgent: { model: null } } }],
      ["PUT /api/projects/bare/config/workflow", { profile: null }],
    ])).toMatchInlineSnapshot(`
      "200 PUT /api/projects/bare/config/shell-filter {"shellFilter":null} | ok
      200 PUT /api/projects/bare/config/defaults {"defaults":{"model":null},"spawnChat":{"autoApprove":null}} | ok
      200 PUT /api/projects/bare/config/workflow {"profile":"review","pr":{"reviewAgent":{"model":null}}} | ok
      400 PUT /api/projects/bare/config/workflow {"profile":null} | profile must be none, commit, pr or review"
    `);
  });

  it("does not pass a bug off as a save the person got wrong", async () => {
    vi.spyOn(app.services.projectConfig, "reload").mockRejectedValue(bug());
    expect(await ask([
      ["PUT /api/projects/good/config/defaults", { defaults: { model: "opus" } }],
      ["POST /api/projects/good/config/location", { location: "external" }],
    ])).toMatchInlineSnapshot(`
      "500 PUT /api/projects/good/config/defaults {"defaults":{"model":"opus"}} | Something went wrong inside Dispatch. The server log has the details.
      500 POST /api/projects/good/config/location {"location":"external"} | Something went wrong inside Dispatch. The server log has the details."
    `);
  });

  it("names the file a move could not write", async () => {
    await withManifest("held", "name: Held\n");
    // A folder where the file has to go: the one refusal every platform makes.
    await mkdir(join(store.projectConfigDir("held"), "project.yaml"), { recursive: true });
    expect(await ask([["POST /api/projects/held/config/location", { location: "external" }]])).toMatchInlineSnapshot(`"400 POST /api/projects/held/config/location {"location":"external"} | project.yaml is a folder"`);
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
      400 GET /api/projects/..%2Fx/config | invalid project id
      404 POST /api/projects/nope/config/reload | project not found
      404 POST /api/projects/nope/config/scaffold | project not found
      400 POST /api/projects/good/config/scaffold {"force":"yes"} | force must be true or false
      404 GET /api/projects/nope/config/export | project not found
      404 DELETE /api/projects/nope/config/item?rel=a.md | project not found
      400 DELETE /api/projects/plain/config/item?rel=a.md | project has no config dir
      200 POST /api/projects/good/config/reload | ok
      400 DELETE /api/projects/good/config/item | rel required
      400 DELETE /api/projects/good/config/item?rel=..%2Fsecret | invalid path
      400 DELETE /api/projects/good/config/item?rel=project.yaml | refusing to delete project.yaml
      200 DELETE /api/projects/good/config/item?rel=never-there.md | ok
      400 POST /api/projects/good/config/location | location required
      400 POST /api/projects/good/config/location {"location":"moon"} | location must be repo or external
      404 POST /api/projects/nope/config/location {"location":"repo"} | project not found
      400 POST /api/projects/lost/config/location {"location":"repo"} | cannot move config into the repo: <dir>/not-there does not exist
      400 POST /api/projects/good/config/import | data required
      400 POST /api/projects/good/config/import {"data":5} | data must be text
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
