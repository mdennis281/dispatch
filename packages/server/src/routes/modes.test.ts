/** Editing a mode over HTTP: which copy is written, and that nothing else on it moves. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modesForProject, type ModeCatalogEntry, type ModeConfig } from "@dispatch/shared";
import { Store } from "../store/index.js";
import { EventBus } from "../bus.js";
import { registerErrorPath } from "../http/error-path.js";
import { ProjectConfigService } from "../services/project-config.js";
import { registerModeRoutes } from "./modes.js";
import { removeTemp } from "../temp.testkit.js";

let root: string;
let store: Store;
let app: FastifyInstance;
let projectConfig: ProjectConfigService;
const file = (name: string) => join(root, ".dispatch", "modes", name);

const LISTS = {
  allowedTools: ["Read", "Edit"],
  disallowedTools: ["Bash", "mcp__dispatch-github__approve_pr"],
  autoAllowTools: ["WebSearch", "mcp__dispatch-chat__*"],
};
const PLUGIN_MODE: ModeConfig = { id: "from-plugin", name: "From plugin", permissionMode: "default", disallowedTools: ["Bash"], scope: "plugin", pluginId: "acme" };

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dispatch-mode-route-"));
  await mkdir(join(root, ".dispatch", "modes"), { recursive: true });
  await writeFile(join(root, ".dispatch", "project.yaml"), "name: P\n");
  // Named unlike its id, commented, and carrying a key the loader ignores: a
  // hand-written file, which is what an editor must not rewrite wholesale.
  await writeFile(
    file("review.yaml"),
    "# why this mode exists\nname: Careful review\npermissionMode: default\nowner: qa\n" +
      "allowedTools: [Read, Edit]\ndisallowedTools:\n  - Bash # no shell\n  - mcp__dispatch-github__approve_pr\n" +
      "autoAllowTools: [WebSearch, mcp__dispatch-chat__*]\ninstructions: Look twice.\n",
  );
  store = new Store(join(root, "data"));
  await store.init();
  await store.saveProject({ id: "p1", name: "P", repoPath: root, worktreeRoot: join(root, "wt"), subApps: [], createdAt: 1 });
  projectConfig = new ProjectConfigService({ store, bus: new EventBus(), watch: () => null });
  await projectConfig.reload("p1");
  app = Fastify();
  registerErrorPath(app, { isContractPath: () => false, ownsNotFound: false });
  app.decorate("cm", { store } as FastifyInstance["cm"]);
  app.decorate("services", { store, projectConfig, plugins: { modes: () => [PLUGIN_MODE] } } as unknown as FastifyInstance["services"]);
  registerModeRoutes(app);
});
afterEach(async () => {
  await app.close();
  store.close();
  await removeTemp(root);
});

const putFile = (id: string, payload: Record<string, unknown>) => app.inject({ method: "PUT", url: `/api/modes/${id}?project=p1`, payload });
const put = (id: string, payload: Record<string, unknown>) => app.inject({ method: "PUT", url: `/api/modes/${id}`, payload });

describe("PUT /api/modes/:id", () => {
  // What the Agents & modes dialog sent: no tool lists at all.
  it("keeps a stored mode's lists when the edit doesn't name them", async () => {
    await store.saveMode({ id: "strict", name: "Strict", permissionMode: "default", scope: "global", ...LISTS });
    const res = await put("strict", { name: "Stricter", permissionMode: "acceptEdits", scope: "global" });
    expect(res.statusCode).toBe(200);
    expect(await store.getMode("strict")).toMatchObject({ name: "Stricter", permissionMode: "acceptEdits", ...LISTS });
  });

  it("never leaves a stripped copy of a project's mode in the store", async () => {
    await put("careful-review", { name: "Careful review", permissionMode: "acceptEdits", scope: "project", projectId: "p1" });
    // A stored copy with no blocked tools is dormant while the file exists and
    // becomes the mode the moment it is deleted: the shell comes back unasked.
    expect(await store.getMode("careful-review")).toBeNull();
  });

  it("changes one list on a stored mode and leaves the others alone, for every list", async () => {
    for (const key of ["allowedTools", "disallowedTools", "autoAllowTools"] as const) {
      await store.saveMode({ id: "strict", name: "Strict", permissionMode: "default", scope: "global", ...LISTS });
      const res = await put("strict", { [key]: ["Grep"] });
      expect(res.json()).toEqual({ id: "strict", name: "Strict", permissionMode: "default", scope: "global", ...LISTS, [key]: ["Grep"] });
      // null is "no list"; on "only these tools" that is every tool, where [] is none.
      await put("strict", { [key]: [] });
      expect((await store.getMode("strict"))![key]).toEqual([]);
      await put("strict", { [key]: null });
      const { [key]: _gone, ...others } = LISTS;
      expect(await store.getMode("strict")).toEqual({ id: "strict", name: "Strict", permissionMode: "default", scope: "global", ...others });
    }
  });

  it("edits a project's own file in place, keeping what the edit doesn't name", async () => {
    const res = await putFile("careful-review", { disallowedTools: ["Bash", "PowerShell"] });
    expect(res.statusCode).toBe(200);
    const text = await readFile(file("review.yaml"), "utf8");
    expect(text).toContain("# why this mode exists");
    expect(text).toContain("- Bash # no shell");
    expect(text).toContain("owner: qa");
    expect(text).not.toContain("approve_pr");
    // Loaded, which is the copy the broker enforces.
    expect(projectConfig.getMode("careful-review")).toMatchObject({
      permissionMode: "default", allowedTools: LISTS.allowedTools, disallowedTools: ["Bash", "PowerShell"],
      autoAllowTools: LISTS.autoAllowTools, instructions: "Look twice.",
    });
    expect(await store.getMode("careful-review")).toBeNull();
    expect(await readdir(join(root, ".dispatch", "modes"))).toEqual(["review.yaml"]);
  });

  it("round-trips every list, empty and cleared, on a project's mode", async () => {
    for (const key of ["allowedTools", "disallowedTools", "autoAllowTools"] as const) {
      for (const value of [["Grep", "Glob"], [], ["Read"], null]) {
        expect((await putFile("careful-review", { [key]: value })).statusCode).toBe(200);
        expect(projectConfig.getMode("careful-review")![key]).toEqual(value ?? undefined);
      }
      await putFile("careful-review", { [key]: LISTS[key] });
    }
    expect(projectConfig.getMode("careful-review")).toMatchObject(LISTS);
  });

  it("won't rename a project's mode out from under the chats using it", async () => {
    const res = await putFile("careful-review", { name: "Other" });
    expect(res.statusCode).toBe(409);
    expect(projectConfig.getMode("careful-review")?.name).toBe("Careful review");
  });

  it("refuses modes with no copy to edit, and says where they come from", async () => {
    for (const [id, status, why] of [["careful-review", 409, "P's config"], ["from-plugin", 409, "plugin"], ["bypass", 409, "built into"], ["global", 400, "built-in"], ["nope", 404, "No mode"]] as const) {
      const res = await put(id, { disallowedTools: null });
      expect([id, res.statusCode, res.json().error]).toEqual([id, status, expect.stringContaining(why)]);
      expect(await store.getMode(id)).toBeNull();
    }
  });

  it("refuses to add an only-these pattern that would allow nothing, but keeps one already there", async () => {
    await store.saveMode({ id: "strict", name: "Strict", permissionMode: "default", scope: "global", allowedTools: ["mcp__old__get*"] });
    expect((await put("strict", { allowedTools: ["mcp__github__get_*"] })).statusCode).toBe(400);
    expect((await put("strict", { allowedTools: ["mcp__old__get*", "mcp__github"] })).statusCode).toBe(200);
    // A block may be a pattern, and copying a mode that has one must not mean dropping it.
    const disallowedTools = ["mcp__github__delete_*", "mcp__*", "Bash(rm:*)"];
    expect((await put("strict", { disallowedTools })).statusCode).toBe(200);
    expect((await store.getMode("strict"))?.disallowedTools).toEqual(disallowedTools);
  });

  it("says it is the name when a project mode's name can't be a file's", async () => {
    const create = (over: object) => app.inject({ method: "POST", url: "/api/modes", payload: { name: "审查", permissionMode: "default", ...over } });
    const refused = await create({ scope: "project", projectId: "p1" });
    expect([refused.statusCode, refused.json().error]).toEqual([400, expect.stringContaining("审查")]);
    expect((await create({})).statusCode).toBeLessThan(300);
  });

  // The page shows the loaded mode. A `git pull` that blocks one more tool while
  // the editor is open would be undone by saving the list the editor opened with.
  it("won't save over a list that changed after the editor opened it", async () => {
    const was = { disallowedTools: LISTS.disallowedTools };
    const text = await readFile(file("review.yaml"), "utf8");
    await writeFile(file("review.yaml"), text.replace("  - Bash # no shell\n", "  - Bash # no shell\n  - PowerShell\n"));
    const stale = await putFile("careful-review", { disallowedTools: [...LISTS.disallowedTools, "Write"], was });
    expect([stale.statusCode, stale.json().error]).toEqual([409, expect.stringContaining("changed")]);
    expect(await readFile(file("review.yaml"), "utf8")).toContain("- PowerShell");
    // The page reads the loaded copy next, so it has to be the file's by then.
    expect(projectConfig.getMode("careful-review")!.disallowedTools).toContain("PowerShell");
    // A field nobody else touched still saves.
    expect((await putFile("careful-review", { permissionMode: "plan", was: { permissionMode: "default" } })).statusCode).toBe(200);
    expect(projectConfig.getMode("careful-review")!.disallowedTools).toContain("PowerShell");

    await store.saveMode({ id: "strict", name: "Strict", permissionMode: "default", scope: "global", disallowedTools: ["Bash", "Write"] });
    expect((await put("strict", { disallowedTools: ["Bash", "Grep"], was: { disallowedTools: ["Bash"] } })).statusCode).toBe(409);
    expect((await put("strict", { autoAllowTools: ["Read"], was: {} })).statusCode).toBe(200);
    expect(await store.getMode("strict")).toMatchObject({ disallowedTools: ["Bash", "Write"], autoAllowTools: ["Read"] });
  });

  it("keeps both of two edits made at once", async () => {
    await store.saveMode({ id: "strict", name: "Strict", permissionMode: "default", scope: "global", ...LISTS });
    await Promise.all([put("strict", { disallowedTools: ["Write"] }), put("strict", { permissionMode: "plan" })]);
    expect(await store.getMode("strict")).toMatchObject({ permissionMode: "plan", disallowedTools: ["Write"], allowedTools: LISTS.allowedTools });
  });
});

describe("POST and DELETE /api/modes", () => {
  const post = (payload: Record<string, unknown>) => app.inject({ method: "POST", url: "/api/modes", payload });

  it("creates in the store or in the project's file, lists included, and never over an existing mode", async () => {
    const mine = (await post({ name: "Mine", permissionMode: "default", ...LISTS })).json();
    expect(await store.getMode(mine.id)).toMatchObject({ name: "Mine", scope: "global", ...LISTS });
    expect((await post({ id: mine.id, name: "Again", permissionMode: "plan" })).statusCode).toBe(409);

    const theirs = await post({ name: "Night shift", permissionMode: "dontAsk", scope: "project", projectId: "p1", ...LISTS });
    expect(theirs.statusCode).toBe(201);
    expect(projectConfig.getMode("night-shift")).toMatchObject({ permissionMode: "dontAsk", ...LISTS });
    expect(await store.getMode("night-shift")).toBeNull();
    expect((await post({ name: "Careful review", permissionMode: "plan", scope: "project", projectId: "p1" })).statusCode).toBe(409);
    expect(projectConfig.getMode("careful-review")).toMatchObject(LISTS);
    expect((await post({ name: "Global", id: "global", permissionMode: "plan" })).statusCode).toBe(400);
  });

  // `review.yaml` holds "Careful review". "Review" would be that file by name, and
  // writing it there would take the other mode's blocked tools with it.
  it("never writes over, or deletes, a file that is another mode's", async () => {
    const before = await readFile(file("review.yaml"), "utf8");
    expect((await post({ name: "Review", permissionMode: "plan", scope: "project", projectId: "p1" })).statusCode).toBe(201);
    expect(projectConfig.getMode("review")).toMatchObject({ permissionMode: "plan" });
    expect(projectConfig.getMode("careful-review")).toMatchObject(LISTS);
    expect((await app.inject({ method: "DELETE", url: "/api/modes/review?project=p1" })).statusCode).toBe(204);
    expect(projectConfig.getMode("review")).toBeNull();
    expect(await readFile(file("review.yaml"), "utf8")).toBe(before);

    // One with a typo doesn't load, so nothing lists it. It is still someone's rules.
    const typo = "name: Night\npermissionMode: defualt\ndisallowedTools: [Bash]\n";
    await writeFile(file("night.yaml"), typo);
    const res = await post({ name: "Night", permissionMode: "plan", scope: "project", projectId: "p1" });
    expect([res.statusCode, res.json().error]).toEqual([409, expect.stringContaining("night.yaml")]);
    expect(await readFile(file("night.yaml"), "utf8")).toBe(typo);
  });

  it("refuses a project with no config, where the mode would be saved and never load", async () => {
    const bare = join(root, "bare");
    await mkdir(bare);
    await store.saveProject({ id: "p2", name: "Bare", repoPath: bare, worktreeRoot: join(root, "wt2"), subApps: [], createdAt: 1 });
    const res = await post({ name: "Mine", permissionMode: "default", scope: "project", projectId: "p2" });
    expect([res.statusCode, res.json().error]).toEqual([409, expect.stringContaining("Bare")]);
    expect(await readdir(bare)).toEqual([]);
  });

  it("deletes the copy it was asked to, whatever the file is called", async () => {
    await store.saveMode({ id: "careful-review", name: "Careful review", permissionMode: "plan", scope: "global" });
    expect((await app.inject({ method: "DELETE", url: "/api/modes/careful-review?project=p1" })).statusCode).toBe(204);
    expect(projectConfig.getMode("careful-review")).toBeNull();
    expect(await store.getMode("careful-review")).not.toBeNull();
  });
});

describe("GET /api/mode-catalog", () => {
  it("lists every definition with its home, and marks the ones no chat gets", async () => {
    await store.saveMode({ id: "careful-review", name: "Shadowed", permissionMode: "plan", scope: "global" });
    await store.saveMode({ id: "auto", name: "Auto", permissionMode: "acceptEdits", scope: "global" });
    const rows = (await app.inject({ method: "GET", url: "/api/mode-catalog" })).json() as ModeCatalogEntry[];
    const row = (home: string, id: string) => rows.find((r) => r.home === home && r.mode.id === id);
    expect(row("project", "careful-review")).toMatchObject({ projectName: "P", inRepo: true, shadowed: false, mode: LISTS });
    expect(row("project", "careful-review")!.file).toMatch(/\/modes\/review\.yaml$/);
    // Every other project's chats get this one.
    expect(row("machine", "careful-review")!.shadowed).toBe(false);
    expect(row("plugin", "from-plugin")).toMatchObject({ shadowed: false, mode: { pluginId: "acme" } });
    expect([row("machine", "auto")!.shadowed, row("builtin", "auto")!.shadowed]).toEqual([false, true]);
    // What saving a project's mode from the old dialog left behind, and one that dialog made.
    await store.saveMode({ id: "careful-review", name: "Stripped", permissionMode: "plan", scope: "project", projectId: "p1" });
    await store.saveMode({ id: "old", name: "Old", permissionMode: "plan", scope: "project", projectId: "p1" });
    const again = (await app.inject({ method: "GET", url: "/api/mode-catalog" })).json() as ModeCatalogEntry[];
    expect(again.filter((r) => r.home === "machine" && r.mode.projectId).map((r) => [r.mode.name, r.projectName, r.shadowed])).toEqual(
      expect.arrayContaining([["Stripped", "P", true], ["Old", "P", false]]),
    );
    const offered = modesForProject((await app.inject({ method: "GET", url: "/api/modes" })).json(), "p1");
    expect(offered.filter((m) => ["careful-review", "old"].includes(m.id)).map((m) => m.name)).toEqual(["Careful review", "Old"]);
    expect(row("builtin", "global")).toMatchObject({ shadowed: false, mode: { disallowedTools: expect.arrayContaining(["Bash"]) } });
  });
});
