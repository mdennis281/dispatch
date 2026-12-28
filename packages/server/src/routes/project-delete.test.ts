/** Deleting a project over HTTP: nothing its `.dispatch/` config put in memory outlives the record. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.js";
import { EventBus } from "../bus.js";
import { ProjectConfigService } from "../services/project-config.js";
import { Store } from "../store/index.js";
import { removeTemp } from "../temp.testkit.js";

const DEBOUNCE_MS = 20;

let dir: string;
let app: FastifyInstance;
let store: Store;
let projectConfig: ProjectConfigService;
/** The watchers open right now, by the dir each one watches. */
let open: Map<string, () => void>;

const configDir = (id: string) => join(dir, id, ".dispatch");

async function seed(id: string): Promise<void> {
  await mkdir(join(configDir(id), "agents"), { recursive: true });
  await mkdir(join(configDir(id), "modes"), { recursive: true });
  await writeFile(
    join(configDir(id), "project.yaml"),
    `name: ${id} authored\nmcpServers:\n  - name: tracker\n    transport: { type: http, url: "https://example.test", headers: { key: "\${secret:TOKEN}" } }\n`,
  );
  await writeFile(join(configDir(id), "agents", "a.md"), `---\nname: ${id} agent\n---\nBuild.\n`);
  await writeFile(join(configDir(id), "modes", "m.yaml"), `name: ${id} mode\npermissionMode: plan\n`);
  await store.saveProject({ id, name: id, repoPath: join(dir, id), worktreeRoot: join(dir, "wt"), subApps: [], createdAt: 1 });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cm-project-delete-"));
  store = new Store(join(dir, "data"));
  await store.init();
  await seed("gone");
  await seed("kept");
  open = new Map();
  const bus = new EventBus();
  projectConfig = new ProjectConfigService({
    store, bus, debounceMs: DEBOUNCE_MS,
    watch: (watched, onChange) => {
      open.set(watched, onChange);
      return { close: () => void open.delete(watched) };
    },
  });
  app = await buildApp({
    store, bus, serviceOverrides: { projectConfig },
    config: { port: 0, host: "127.0.0.1", dataDir: join(dir, "data"), maxActiveSessions: 1, idleSessionMinutes: 30 },
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  projectConfig.stop();
  await app.close();
  await removeTemp(dir);
});

const ids = async (url: string) =>
  (await app.inject({ url })).json<Array<{ id: string }>>().map((e) => e.id);
const remove = async (id: string) =>
  expect((await app.inject({ method: "DELETE", url: `/api/projects/${id}` })).statusCode).toBe(204);

/** Everything the server still says about the two projects. */
const held = async () => ({
  projects: (await ids("/api/projects")).filter((id) => !id.startsWith("__")),
  agents: await ids("/api/agents"),
  modes: (await ids("/api/modes")).filter((id) => id.endsWith("-mode")),
  watched: [...open.keys()],
  secretUsers: projectConfig.projectsReferencingSecret("TOKEN"),
});
const onlyKept = () => ({
  projects: ["kept"], agents: ["kept-agent"], modes: ["kept-mode"], watched: [configDir("kept")], secretUsers: ["kept"],
});

/** Hold the next load of a project after it has read the disk. */
function holdLoad(): { loaded: Promise<void>; release: () => void } {
  const load = projectConfig.load.bind(projectConfig);
  let release!: () => void;
  let reached!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const loaded = new Promise<void>((r) => (reached = r));
  vi.spyOn(projectConfig, "load").mockImplementationOnce(async (project) => {
    const result = await load(project);
    reached();
    await gate;
    return result;
  });
  return { loaded, release };
}

describe("DELETE /api/projects/:id", () => {
  it("lets go of the project's agents, modes, secrets and watcher, and of nobody else's", async () => {
    await projectConfig.start();
    expect((await held()).agents.sort()).toEqual(["gone-agent", "kept-agent"]);
    expect(open.size).toBe(2);

    await remove("gone");

    expect(await held()).toEqual(onlyKept());
  });

  // The event comes once the record is gone, not before the request: the debounce
  // is a real 20ms, and a slow CI runner took longer than that to get this far (#791).
  it("drops a reload that was waiting out its debounce", async () => {
    await projectConfig.start();
    const reload = vi.spyOn(projectConfig, "reload");
    const deleteProject = store.deleteProject.bind(store);
    vi.spyOn(store, "deleteProject").mockImplementationOnce(async (id) => {
      await deleteProject(id);
      open.get(configDir(id))!();
    });

    await remove("gone");
    await new Promise((r) => setTimeout(r, DEBOUNCE_MS * 4));

    expect(reload).not.toHaveBeenCalled();
    expect(await held()).toEqual(onlyKept());
  });

  // The load ends in a save of the merged record, so this one brought back the
  // project itself and not just its config.
  it("is not undone by a reload that had already read the project", async () => {
    await projectConfig.start();
    await writeFile(join(configDir("gone"), "project.yaml"), "name: Renamed\n");
    const { loaded, release } = holdLoad();
    const reloading = projectConfig.reload("gone");
    await loaded;

    await remove("gone");
    release();
    await reloading;

    expect(await held()).toEqual(onlyKept());
  });

  it("is not undone by a reload that finishes while the record is being removed", async () => {
    await projectConfig.start();
    await writeFile(join(configDir("gone"), "project.yaml"), "name: Renamed\n");
    const { loaded, release } = holdLoad();
    const reloading = projectConfig.reload("gone");
    await loaded;
    const deleteProject = store.deleteProject.bind(store);
    vi.spyOn(store, "deleteProject").mockImplementationOnce(async (id) => {
      const removing = deleteProject(id);
      release();
      await reloading;
      await removing;
    });

    await remove("gone");

    expect(await held()).toEqual(onlyKept());
  });

  it("is not undone by a reload that starts while the record is being removed", async () => {
    await projectConfig.start();
    await writeFile(join(configDir("gone"), "project.yaml"), "name: Renamed\n");
    const { loaded, release } = holdLoad();
    const deleteProject = store.deleteProject.bind(store);
    let reloading!: Promise<unknown>;
    vi.spyOn(store, "deleteProject").mockImplementationOnce(async (id) => {
      reloading = projectConfig.reload(id);
      await loaded;
      const removing = deleteProject(id);
      release();
      await reloading;
      await removing;
    });

    await remove("gone");

    expect(await held()).toEqual(onlyKept());
  });

  it("is not undone by a reload that starts during the removal and finishes after it", async () => {
    await projectConfig.start();
    await writeFile(join(configDir("gone"), "project.yaml"), "name: Renamed\n");
    const { loaded, release } = holdLoad();
    const deleteProject = store.deleteProject.bind(store);
    let reloading!: Promise<unknown>;
    vi.spyOn(store, "deleteProject").mockImplementationOnce(async (id) => {
      reloading = projectConfig.reload(id);
      await loaded;
      await deleteProject(id);
    });

    await remove("gone");
    release();
    await reloading;

    expect(await held()).toEqual(onlyKept());
  });

  // Two installs share the config root, so the record can go without this one being asked.
  it("lets go on the next reload of a project whose record was removed elsewhere", async () => {
    await projectConfig.start();
    await store.deleteProject("gone");

    await projectConfig.reload("gone");

    expect(await held()).toEqual(onlyKept());
  });

  it("goes on watching a project whose record could not be read", async () => {
    await projectConfig.start();
    vi.spyOn(store, "getProject").mockRejectedValueOnce(new Error("held open"));
    await projectConfig.reload("gone");

    open.get(configDir("gone"))!();

    await vi.waitFor(() => expect(projectConfig.getConfig("gone")?.name).toBe("gone authored"));
  });

  it("keeps the project's config when the record could not be removed", async () => {
    await projectConfig.start();
    vi.spyOn(store, "deleteProject").mockRejectedValueOnce(new Error("held open"));

    expect((await app.inject({ method: "DELETE", url: "/api/projects/gone" })).statusCode).toBe(500);

    expect((await held()).agents.sort()).toEqual(["gone-agent", "kept-agent"]);
    expect(open.size).toBe(2);
    await projectConfig.reload("gone");
    expect(projectConfig.getConfig("gone")?.name).toBe("gone authored");
  });

  it("loads a project made again under the same id", async () => {
    await projectConfig.start();
    await remove("gone");
    await seed("gone");

    await projectConfig.start();

    expect((await held()).agents.sort()).toEqual(["gone-agent", "kept-agent"]);
    expect(open.size).toBe(2);
  });
});
