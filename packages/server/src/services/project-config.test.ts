import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../store/index.js";
import { EventBus } from "../bus.js";
import type { Project, WsServerEvent } from "@dispatch/shared";
import {
  ProjectConfigService,
  mergeProject,
  mergeById,
  configModeToModeConfig,
  renderInstructionsInjection,
  slugifyConfigName,
  type ConfigWatcher,
} from "./project-config.js";
import { parseFrontmatter } from "./frontmatter.js";
import { removeTemp } from "../temp.testkit.js";

let dataDir: string;
let repoDir: string;
let store: Store;
let bus: EventBus;
let events: WsServerEvent[];

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "cm-cfg-data-"));
  repoDir = await mkdtemp(join(tmpdir(), "cm-cfg-repo-"));
  store = new Store(dataDir);
  await store.init();
  bus = new EventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
});
afterEach(async () => {
  store.close();
  await removeTemp(dataDir);
  await removeTemp(repoDir);
});

/** Seed a Project pointing at the temp repo. */
async function seedProject(over: Partial<Project> = {}): Promise<Project> {
  const project: Project = {
    id: "p1",
    name: "Seed Name",
    repoPath: repoDir,
    worktreeRoot: join(repoDir, "..", "wt"),
    defaultBranch: "main",
    subApps: [],
    createdAt: 1,
    ...over,
  };
  return store.saveProject(project);
}

/** Write a file under the repo's `.dispatch/` dir (creating parents). */
async function writeConfig(rel: string, body: string): Promise<void> {
  const abs = join(repoDir, ".dispatch", rel);
  await mkdir(join(abs, ".."), { recursive: true });
  await writeFile(abs, body, "utf8");
}

/** A watch factory that captures the change listener for manual triggering. */
function captureWatch(): {
  factory: (dir: string, onChange: (file?: string) => void) => ConfigWatcher | null;
  /** Fire the watcher, optionally naming the file that changed. */
  trigger: (file?: string) => void;
  closed: () => boolean;
  /** The dir the service asked to watch, or null when it never asked. */
  dir: () => string | null;
} {
  let listener: ((file?: string) => void) | undefined;
  let watched: string | null = null;
  let isClosed = false;
  return {
    factory: (dir, onChange) => {
      watched = dir;
      listener = onChange;
      return { close: () => { isClosed = true; } };
    },
    trigger: (file) => listener?.(file),
    closed: () => isClosed,
    dir: () => watched,
  };
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Poll until `predicate` holds, or fail after `timeoutMs`. Debounced work is
 * "done after at least N ms", not "done at exactly N ms" — a fixed sleep sized to
 * the debounce window turns every slow CI tick into a false failure.
 */
async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`condition not met within ${timeoutMs}ms`);
    await delay(5);
  }
}

/* ------------------------------------------------------------------ helpers */

describe("project-config helpers", () => {
  it("slugifies a free-text name", () => {
    expect(slugifyConfigName("My Cool Agent!")).toBe("my-cool-agent");
    expect(slugifyConfigName("  ---  ")).toBe("");
  });

  it("parses YAML frontmatter + markdown body", () => {
    const { data, body } = parseFrontmatter(
      "---\nname: Builder\ntools:\n  - Read\n  - Bash\n---\nDo the work.",
    );
    expect(data.name).toBe("Builder");
    expect(data.tools).toEqual(["Read", "Bash"]);
    expect(body).toBe("Do the work.");
  });

  it("accepts an unquoted `: ` inside a value, as Claude Code does", () => {
    const { data, body } = parseFrontmatter(
      "---\nname: adding-a-gun\ndescription: Use when adding a new gun (or a caliber): the steps\ntools:\n  - Read\n---\nBody.",
    );
    expect(data.name).toBe("adding-a-gun");
    expect(data.description).toBe("Use when adding a new gun (or a caliber): the steps");
    expect(data.tools).toEqual(["Read"]);
    expect(body).toBe("Body.");
  });

  it("still reports genuinely broken frontmatter", () => {
    expect(() => parseFrontmatter("---\nname: [unclosed\n---\nBody.")).toThrow();
  });

  it("frontmatter-less content is all body", () => {
    const { data, body } = parseFrontmatter("just a body\nmore");
    expect(data).toEqual({});
    expect(body).toBe("just a body\nmore");
  });
});

/* -------------------------------------------------------------------- load */

describe("ProjectConfigService — load a valid .dispatch/", () => {
  it("normalizes the manifest + referenced files into a ProjectConfig", async () => {
    const project = await seedProject();
    await writeConfig(
      "project.yaml",
      [
        "name: Hivebreak",
        "worktree: pnpm worktree",
        "ship: pnpm ship",
        "worktreeRoot: C:/wt",
        "defaults:",
        "  mode: plan",
        "  effort: high",
        "  model: claude-opus-4-8",
        "instructions:",
        "  - file: instructions/house.md",
        "  - text: Inline rule.",
        "subApps:",
        "  - id: game",
        "    name: game",
        "    cwd: apps/client",
        "    dev: pnpm dev",
        "    ports: [5173]",
        "    docker: docker-compose.yml",
        "mcpServers:",
        "  - name: chrome",
        "    transport:",
        "      type: stdio",
        "      command: npx",
        "      args: ['-y', 'chrome-mcp']",
        "  - name: remote",
        "    transport:",
        "      type: http",
        "      url: https://example.com/mcp",
        "",
      ].join("\n"),
    );
    await writeConfig("instructions/house.md", "House rules here.");
    await writeConfig(
      "agents/builder.md",
      [
        "---",
        "name: Builder",
        "description: Principal engineer",
        "permissionMode: plan",
        "tools:",
        "  - Read",
        "  - Bash",
        "model: claude-opus-4-8",
        "---",
        "You are a principal engineer.",
      ].join("\n"),
    );
    await writeConfig(
      "modes/careful.yaml",
      [
        "name: Careful",
        "description: read-only",
        "permissionMode: plan",
        "allowedTools: [Read, Grep]",
        "instructions: |",
        "  Look, don't touch.",
      ].join("\n"),
    );

    const svc = new ProjectConfigService({ store, bus });
    const result = await svc.load(project);

    expect(result.errors).toEqual([]);
    expect(result.sourceDir).toContain(".dispatch");
    const cfg = result.config!;
    expect(cfg.name).toBe("Hivebreak");
    expect(cfg.worktreeCmd).toBe("pnpm worktree");
    expect(cfg.shipCmd).toBe("pnpm ship");
    expect(cfg.worktreeRoot).toBe("C:/wt");
    expect(cfg.defaults).toMatchObject({ mode: "plan", effort: "high", model: "claude-opus-4-8" });

    // instructions: file read + inline text, concatenated.
    expect(cfg.instructions).toHaveLength(2);
    expect(cfg.instructions[0]).toMatchObject({ source: "file", file: "instructions/house.md", text: "House rules here." });
    expect(cfg.instructions[1]).toMatchObject({ source: "text", text: "Inline rule." });
    expect(cfg.instructionsText).toBe("House rules here.\n\nInline rule.");

    // subApp cwd → path, docker → dockerCompose.
    expect(cfg.subApps[0]).toMatchObject({
      id: "game",
      path: "apps/client",
      dockerCompose: "docker-compose.yml",
      ports: [5173],
    });

    // mcpServers array → keyed record, transport flattened.
    expect(cfg.mcpServers.chrome).toMatchObject({ type: "stdio", command: "npx", args: ["-y", "chrome-mcp"] });
    expect(cfg.mcpServers.remote).toMatchObject({ type: "http", url: "https://example.com/mcp" });

    // agent frontmatter → AgentConfig (project-scoped).
    expect(cfg.agents).toHaveLength(1);
    expect(cfg.agents[0]).toMatchObject({
      id: "builder",
      name: "Builder",
      permissionMode: "plan",
      allowedTools: ["Read", "Bash"],
      model: "claude-opus-4-8",
      scope: "project",
      projectId: "p1",
      instructions: "You are a principal engineer.",
    });

    // mode yaml → ConfigMode.
    expect(cfg.modes).toHaveLength(1);
    expect(cfg.modes[0]).toMatchObject({
      id: "careful",
      name: "Careful",
      permissionMode: "plan",
      allowedTools: ["Read", "Grep"],
      description: "read-only",
      instructions: "Look, don't touch.",
    });

    // resolved dirs.
    expect(cfg.memoryDir).toContain("memory");
    expect(cfg.agentsDir).toContain("agents");
    expect(cfg.modesDir).toContain("modes");
  });

  it("honors dir overrides (memory/agents/modes/skills/instructionsDir)", async () => {
    const project = await seedProject();
    await writeConfig(
      "project.yaml",
      ["name: X", "memory: mem", "agents: bots", "modes: postures", "skills: powers", "instructionsDir: docs"].join("\n"),
    );
    const svc = new ProjectConfigService({ store, bus });
    const cfg = (await svc.load(project)).config!;
    expect(cfg.memoryDir.endsWith("mem")).toBe(true);
    expect(cfg.agentsDir.endsWith("bots")).toBe(true);
    expect(cfg.modesDir.endsWith("postures")).toBe(true);
    expect(cfg.skillsDir.endsWith("powers")).toBe(true);
    expect(cfg.instructionsDir.endsWith("docs")).toBe(true);
  });
});

/* --------------------------------------------------------------- skills */

describe("ProjectConfigService — skills (both layouts + resilience)", () => {
  it("loads a SKILL.md dir skill AND a flat `<name>.md` skill into ProjectConfig", async () => {
    const project = await seedProject();
    await writeConfig("project.yaml", "name: X");
    // Layout A: a skill directory with SKILL.md (+ a supporting file).
    await writeConfig(
      "skills/sprite-gen/SKILL.md",
      ["---", "name: Sprite Gen", "description: Generate a sprite sheet", "---", "Do sprites."].join("\n"),
    );
    await writeConfig("skills/sprite-gen/gen.py", "print('hi')\n");
    // Layout B: a flat single-file skill.
    await writeConfig(
      "skills/add-npc.md",
      ["---", "name: Add NPC", "description: Import a new enemy", "---", "Add the NPC."].join("\n"),
    );

    const svc = new ProjectConfigService({ store, bus });
    const result = await svc.load(project);
    expect(result.errors).toEqual([]);
    const skills = result.config!.skills;
    expect(skills.map((s) => s.id).sort()).toEqual(["add-npc", "sprite-gen"]);

    const dirSkill = skills.find((s) => s.id === "sprite-gen")!;
    expect(dirSkill).toMatchObject({
      name: "Sprite Gen",
      description: "Generate a sprite sheet",
      dir: "sprite-gen",
      layout: "dir",
    });
    expect(dirSkill.path.replace(/\\/g, "/")).toContain("skills/sprite-gen/SKILL.md");

    const flatSkill = skills.find((s) => s.id === "add-npc")!;
    expect(flatSkill).toMatchObject({
      name: "Add NPC",
      description: "Import a new enemy",
      dir: "add-npc",
      layout: "flat",
    });
    expect(flatSkill.path.replace(/\\/g, "/")).toContain("skills/add-npc.md");
  });

  it("names a skill from its dir/file when frontmatter has no name", async () => {
    const project = await seedProject();
    await writeConfig("project.yaml", "name: X");
    await writeConfig("skills/lonely/SKILL.md", "Just a body, no frontmatter.");
    const svc = new ProjectConfigService({ store, bus });
    const skills = (await svc.load(project)).config!.skills;
    expect(skills).toHaveLength(1);
    expect(skills[0]).toMatchObject({ id: "lonely", name: "lonely", dir: "lonely", layout: "dir" });
  });

  it("a skill dir without SKILL.md → structured `skill` error, other skills still load", async () => {
    const project = await seedProject();
    await writeConfig("project.yaml", "name: X");
    await writeConfig("skills/good/SKILL.md", ["---", "name: Good", "---", "ok"].join("\n"));
    // A directory with no SKILL.md is malformed.
    await writeConfig("skills/broken/notes.txt", "not a skill");
    const svc = new ProjectConfigService({ store, bus });
    const result = await svc.load(project);
    expect(result.config!.skills.map((s) => s.id)).toEqual(["good"]);
    expect(
      result.errors.some((e) => e.scope === "skill" && e.file === "broken/SKILL.md"),
    ).toBe(true);
  });

  it("exposes config skills via getSkills after a reload (empty before / for unknown)", async () => {
    await seedProject({ name: "Seed" });
    await writeConfig("project.yaml", "name: X");
    await writeConfig("skills/foo/SKILL.md", ["---", "name: Foo", "---", "b"].join("\n"));
    const svc = new ProjectConfigService({ store, bus });
    expect(svc.getSkills("p1")).toEqual([]); // nothing loaded yet
    await svc.reload("p1");
    expect(svc.getSkills("p1").map((s) => s.id)).toEqual(["foo"]);
    expect(svc.getSkills("nope")).toEqual([]);
  });

  it("no skills/ dir → empty skills array (never an error)", async () => {
    const project = await seedProject();
    await writeConfig("project.yaml", "name: X");
    const svc = new ProjectConfigService({ store, bus });
    const result = await svc.load(project);
    expect(result.config!.skills).toEqual([]);
    expect(result.errors.some((e) => e.scope === "skill")).toBe(false);
  });
});

/* ------------------------------------------------------------ resilience */

describe("ProjectConfigService — resilience (structured errors, never a throw)", () => {
  it("malformed YAML manifest → manifest error, config null (no throw)", async () => {
    const project = await seedProject();
    await writeConfig("project.yaml", "name: X\n  : : bad yaml : :\n\t- broken");
    const svc = new ProjectConfigService({ store, bus });
    const result = await svc.load(project);
    expect(result.config).toBeNull();
    expect(result.sourceDir).toContain(".dispatch");
    expect(result.errors.some((e) => e.scope === "manifest")).toBe(true);
  });

  it("keeps a terminal backend id it cannot read and says so in the load errors — the rest still loads (E12a)", async () => {
    const project = await seedProject();
    await writeConfig(
      "project.yaml",
      'name: X\ndefaults:\n  terminalBackend: "future:box"\n  terminalLocations: ["local", "future:box"]\n',
    );
    const result = await new ProjectConfigService({ store, bus }).load(project);
    expect(result.config).not.toBeNull();
    expect(result.config!.defaults).toMatchObject({ terminalBackend: "future:box", terminalLocations: ["local", "future:box"] });
    expect(result.errors.filter((e) => e.scope === "manifest").map((e) => e.message)).toEqual([
      expect.stringMatching(/^defaults\.terminalBackend: "future:box" — this version of Dispatch cannot read the id .*refused rather than run here\.$/),
      expect.stringMatching(/^defaults\.terminalLocations\[1\]: "future:box" — /),
    ]);
  });

  it("manifest missing required `name` → manifest schema error", async () => {
    const project = await seedProject();
    await writeConfig("project.yaml", "worktree: pnpm worktree");
    const svc = new ProjectConfigService({ store, bus });
    const result = await svc.load(project);
    expect(result.config).toBeNull();
    expect(result.errors[0]?.scope).toBe("manifest");
  });

  it("a referenced instruction file that is missing → per-file error, config still loads", async () => {
    const project = await seedProject();
    await writeConfig("project.yaml", ["name: X", "instructions:", "  - file: instructions/missing.md"].join("\n"));
    const svc = new ProjectConfigService({ store, bus });
    const result = await svc.load(project);
    expect(result.config).not.toBeNull();
    expect(result.errors.some((e) => e.scope === "instruction" && e.file === "instructions/missing.md")).toBe(true);
  });

  it("a bad mode file (no permissionMode) → mode error, other modes load", async () => {
    const project = await seedProject();
    await writeConfig("project.yaml", "name: X");
    await writeConfig("modes/good.yaml", ["name: Good", "permissionMode: default"].join("\n"));
    await writeConfig("modes/bad.yaml", ["name: Bad", "description: no perm mode"].join("\n"));
    const svc = new ProjectConfigService({ store, bus });
    const result = await svc.load(project);
    expect(result.config!.modes.map((m) => m.id)).toEqual(["good"]);
    expect(result.errors.some((e) => e.scope === "mode" && e.file === "bad.yaml")).toBe(true);
  });
});

/* ------------------------------------------------------- no-dir fallback */

describe("ProjectConfigService — back-compat (no .dispatch/)", () => {
  it("no dir → { sourceDir: null, config: null } and the store project is untouched", async () => {
    const project = await seedProject({ name: "Untouched", worktreeCmd: "pnpm worktree" });
    const svc = new ProjectConfigService({ store, bus });

    const result = await svc.reload("p1");
    expect(result).toMatchObject({ sourceDir: null, config: null, errors: [] });

    // No project mutation — the .data record is used as-is.
    const stored = await store.getProject("p1");
    expect(stored).toMatchObject({ name: "Untouched", worktreeCmd: "pnpm worktree" });
    expect(events.some((e) => e.type === "project-update")).toBe(false);

    // A config-update still fires so the UI knows there's no authored config.
    const cfgEvt = events.find((e) => e.type === "project-config-update");
    expect(cfgEvt).toMatchObject({ projectId: "p1", sourceDir: null, config: null });
    void project;
  });
});

/* ----------------------------------------------------------- sync + reload */

describe("ProjectConfigService — reload syncs the store (authored overrides .data)", () => {
  it("merges authored fields onto the stored project + emits project-update", async () => {
    await seedProject({ name: "Seed", worktreeCmd: "old-cmd", mcpServers: { keep: { type: "stdio", command: "keep" } } });
    await writeConfig(
      "project.yaml",
      [
        "name: Authored",
        "worktree: new-cmd",
        "subApps:",
        "  - id: app",
        "    name: app",
        "    cwd: apps/app",
        "mcpServers:",
        "  - name: chrome",
        "    transport: { type: stdio, command: npx }",
      ].join("\n"),
    );

    const svc = new ProjectConfigService({ store, bus });
    const result = await svc.reload("p1");
    expect(result.config?.name).toBe("Authored");

    const stored = (await store.getProject("p1"))!;
    // Authored wins.
    expect(stored.name).toBe("Authored");
    expect(stored.worktreeCmd).toBe("new-cmd");
    expect(stored.subApps[0]).toMatchObject({ id: "app", path: "apps/app" });
    // mcpServers merge: authored `chrome` added, stored `keep` preserved.
    expect(stored.mcpServers?.chrome).toMatchObject({ command: "npx" });
    expect(stored.mcpServers?.keep).toMatchObject({ command: "keep" });
    // Identity preserved.
    expect(stored.id).toBe("p1");
    expect(stored.repoPath).toBe(repoDir);

    expect(events.some((e) => e.type === "project-update")).toBe(true);
    expect(events.some((e) => e.type === "project-config-update")).toBe(true);
    expect(svc.getConfig("p1")?.name).toBe("Authored");
  });

  it("carries manifest `retention` onto the ProjectConfig", async () => {
    // `ProjectConfigSchema.parse` copies an EXPLICIT field list off the
    // manifest, so a key added to the schema and not to that list parses,
    // typechecks, and is silently `undefined` for every reader. That is exactly
    // how the per-project chat load cap shipped dead in review on PR #339 —
    // its own unit tests stubbed `projectRetention` and never went through here.
    await seedProject();
    await writeConfig(
      "project.yaml",
      ["name: Capped", "retention:", "  maxChatsPerProject: 50", ""].join("\n"),
    );
    const svc = new ProjectConfigService({ store, bus });
    await svc.reload("p1");

    expect(svc.getConfig("p1")?.retention).toEqual({ maxChatsPerProject: 50 });
  });

  it("repairs a hand-edited `sidebar`, and reports one it can make nothing of without losing the rest", async () => {
    await seedProject();
    const svc = new ProjectConfigService({ store, bus });
    await writeConfig("project.yaml", "name: Mine\nsidebar:\n  groups:\n    - chats\n    - {id: g1, controls: [git, git]}\n    - {id: g1, controls: [memory]}\n");
    expect((await svc.reload("p1")).errors).toEqual([]);
    expect((await store.getProject("p1"))?.sidebar?.groups.map((g) => [g.id, ...g.controls])).toEqual([
      ["home"], ["controls"], ["chats"], ["g1", "git", "memory"], ["apps"],
    ]);

    await writeConfig("project.yaml", "name: Mine\nship: make ship\nsidebar: wide\n");
    const { config, errors } = await svc.reload("p1");
    expect(config?.shipCmd).toBe("make ship");
    expect(errors.map((e) => e.message)).toEqual([expect.stringContaining("`sidebar` is not a layout")]);
    expect((await store.getProject("p1"))?.sidebar).toBeUndefined();
  });

  it("a second identical reload does NOT re-persist / re-emit project-update", async () => {
    await seedProject({ name: "Seed" });
    await writeConfig("project.yaml", "name: Authored\nsidebar: {groups: [chats], hidden: [metrics]}");
    const svc = new ProjectConfigService({ store, bus });
    await svc.reload("p1");
    const countAfterFirst = events.filter((e) => e.type === "project-update").length;
    await svc.reload("p1");
    const countAfterSecond = events.filter((e) => e.type === "project-update").length;
    expect(countAfterSecond).toBe(countAfterFirst); // no churn
  });
});

describe("ProjectConfigService — mergeProject precedence", () => {
  it("keeps stored values for fields the manifest omits", async () => {
    const stored = await seedProject({ name: "Seed", worktreeCmd: "keep-cmd", shipCmd: "keep-ship" });
    const svc = new ProjectConfigService({ store, bus });
    await writeConfig("project.yaml", "name: Authored");
    const cfg = (await svc.load(stored)).config!;
    const merged = mergeProject(stored, cfg);
    expect(merged.name).toBe("Authored");
    // Omitted authored fields fall back to the stored record.
    expect(merged.worktreeCmd).toBe("keep-cmd");
    expect(merged.shipCmd).toBe("keep-ship");
  });

  it("MERGES subApps by id: config overrides a colliding id, a .data-only sub-app survives", async () => {
    const stored = await seedProject({
      name: "Seed",
      subApps: [
        { id: "game", name: "Game (data)", path: "apps/old", dev: "old-dev" },
        { id: "metrics", name: "Metrics", path: "services/metrics", dev: "metrics-dev" },
      ],
    });
    const svc = new ProjectConfigService({ store, bus });
    await writeConfig(
      "project.yaml",
      [
        "name: Authored",
        "subApps:",
        "  - id: game",
        "    name: Game (config)",
        "    cwd: apps/new",
        "    dev: new-dev",
        "    ports: [5173]",
        "    docker: docker-compose.yml",
      ].join("\n"),
    );
    const cfg = (await svc.load(stored)).config!;
    const merged = mergeProject(stored, cfg);

    const byId = Object.fromEntries(merged.subApps.map((s) => [s.id, s]));
    // Config wins on the colliding `game` id — its dev/ports/docker are used.
    expect(byId.game).toMatchObject({
      name: "Game (config)",
      path: "apps/new",
      dev: "new-dev",
      ports: [5173],
      dockerCompose: "docker-compose.yml",
    });
    // The .data-only `metrics` sub-app survives (not dropped).
    expect(byId.metrics).toMatchObject({ path: "services/metrics", dev: "metrics-dev" });
    // No duplicate ids.
    expect(merged.subApps.map((s) => s.id).sort()).toEqual(["game", "metrics"]);
  });

  it("getMcpServers / getSubApps expose the config-sourced set (empty for an unconfigured project)", async () => {
    await seedProject({ name: "Seed" });
    await writeConfig(
      "project.yaml",
      [
        "name: Authored",
        "subApps:",
        "  - id: app",
        "    name: App",
        "    cwd: apps/app",
        "    dev: pnpm dev",
        "mcpServers:",
        "  - name: chrome",
        "    transport: { type: stdio, command: npx, args: [ -y, chrome-mcp ] }",
      ].join("\n"),
    );
    const svc = new ProjectConfigService({ store, bus });
    // Before load → nothing (no config cached yet).
    expect(svc.getMcpServers("p1")).toEqual({});
    expect(svc.getSubApps("p1")).toEqual([]);

    await svc.reload("p1");
    expect(svc.getMcpServers("p1").chrome).toMatchObject({ type: "stdio", command: "npx" });
    expect(svc.getSubApps("p1")[0]).toMatchObject({ id: "app", path: "apps/app", dev: "pnpm dev" });
    // An unknown project → empty (never throws).
    expect(svc.getMcpServers("nope")).toEqual({});
    expect(svc.getSubApps("nope")).toEqual([]);
  });
});

/* ------------------------------------------------ agent/mode registry (P3) */

describe("project-config registry helpers", () => {
  it("mergeById lets `preferred` win on id collision, keeping unique fallbacks", () => {
    const preferred = [{ id: "a", v: 1 }, { id: "b", v: 1 }];
    const fallback = [{ id: "b", v: 2 }, { id: "c", v: 2 }];
    const merged = mergeById(preferred, fallback);
    expect(merged.map((e) => e.id)).toEqual(["a", "b", "c"]);
    expect(merged.find((e) => e.id === "b")?.v).toBe(1); // preferred won
    expect(merged.find((e) => e.id === "c")?.v).toBe(2); // unique fallback kept
  });

  it("configModeToModeConfig maps a ConfigMode onto the store ModeConfig shape", () => {
    const mode = configModeToModeConfig(
      {
        id: "careful",
        name: "Careful",
        description: "read-only",
        permissionMode: "plan",
        allowedTools: ["Read"],
        instructions: "Look, don't touch.",
      },
      "p1",
    );
    // The overlay and blurb ride along: without them a `.dispatch/modes/`
    // mode could set a posture but never say what the posture is for.
    expect(mode).toMatchObject({
      id: "careful",
      name: "Careful",
      description: "read-only",
      permissionMode: "plan",
      instructions: "Look, don't touch.",
      scope: "project",
      projectId: "p1",
    });
  });

  it("renderInstructionsInjection delimits non-empty text and returns null for blank", () => {
    const out = renderInstructionsInjection("House rules here.");
    expect(out).toContain("Project instructions");
    expect(out).toContain(".dispatch/");
    expect(out).toContain("House rules here.");
    expect(renderInstructionsInjection("")).toBeNull();
    expect(renderInstructionsInjection("   \n  ")).toBeNull();
    expect(renderInstructionsInjection(undefined)).toBeNull();
  });
});

describe("ProjectConfigService — agent/mode/instruction registry (config-sourced)", () => {
  async function loadedService(): Promise<ProjectConfigService> {
    await seedProject();
    await writeConfig(
      "project.yaml",
      ["name: X", "instructions:", "  - file: instructions/house.md"].join("\n"),
    );
    await writeConfig("instructions/house.md", "Always run pnpm lint before shipping.");
    await writeConfig(
      "agents/builder.md",
      ["---", "name: Builder", "permissionMode: plan", "---", "You are a builder."].join("\n"),
    );
    await writeConfig("modes/careful.yaml", ["name: Careful", "permissionMode: plan"].join("\n"));
    const svc = new ProjectConfigService({ store, bus });
    await svc.reload("p1");
    return svc;
  }

  it("exposes config agents + modes through the registry accessors after a reload", async () => {
    const svc = await loadedService();

    expect(svc.configAgents().map((a) => a.id)).toEqual(["builder"]);
    expect(svc.getAgent("builder")).toMatchObject({
      id: "builder",
      permissionMode: "plan",
      scope: "project",
      projectId: "p1",
      instructions: "You are a builder.",
    });
    expect(svc.getAgent("nope")).toBeNull();

    expect(svc.configModes().map((m) => m.id)).toEqual(["careful"]);
    expect(svc.getMode("careful")).toMatchObject({
      id: "careful",
      permissionMode: "plan",
      scope: "project",
      projectId: "p1",
    });
    expect(svc.getMode("nope")).toBeNull();
  });

  it("builds a bounded, delimited instructions injection (empty project → null)", async () => {
    const svc = await loadedService();
    const injection = svc.buildInstructionsInjection("p1");
    expect(injection).toContain("Project instructions");
    expect(injection).toContain("Always run pnpm lint before shipping.");

    // A project with no loaded config injects nothing.
    expect(svc.buildInstructionsInjection("absent")).toBeNull();
  });

  it("registry is empty before any config is loaded (no cache entry)", () => {
    const svc = new ProjectConfigService({ store, bus });
    expect(svc.configAgents()).toEqual([]);
    expect(svc.configModes()).toEqual([]);
    expect(svc.getAgent("builder")).toBeNull();
    expect(svc.getMode("careful")).toBeNull();
    expect(svc.buildInstructionsInjection("p1")).toBeNull();
  });
});

/* --------------------------------------------------------------- watcher */

describe("ProjectConfigService — watch + debounced reload", () => {
  it("a watch event debounced-reloads and emits project-config-update", async () => {
    const project = await seedProject();
    await writeConfig("project.yaml", "name: V1");
    const watch = captureWatch();
    const svc = new ProjectConfigService({ store, bus, debounceMs: 15, watch: watch.factory });

    await svc.reload("p1");
    expect(svc.getConfig("p1")?.name).toBe("V1");
    svc.watchProject(project);

    // Author a change on disk, then fire the watcher.
    await writeConfig("project.yaml", "name: V2");
    events.length = 0;
    watch.trigger();
    // Not yet — still within the debounce window.
    expect(svc.getConfig("p1")?.name).toBe("V1");
    // Wait on the EVENT, which the service publishes after swapping the config in
    // — waiting on the config alone can win the race and see no event yet.
    await waitFor(() => events.some((e) => e.type === "project-config-update"));

    expect(svc.getConfig("p1")?.name).toBe("V2");

    svc.stop();
    expect(watch.closed()).toBe(true);
  });

  it("watchProject ignores a memory-stats.json write", async () => {
    // An EXTERNAL config dir is the project's entity dir, so the store's
    // recall telemetry is written INSIDE the tree this watches recursively.
    // Reloading the whole config on every recall would be pure churn.
    const project = await seedProject();
    await writeConfig("project.yaml", "name: V1");
    const watch = captureWatch();
    const svc = new ProjectConfigService({ store, bus, debounceMs: 5, watch: watch.factory });
    await svc.reload("p1");
    svc.watchProject(project);

    events.length = 0;
    watch.trigger("memory-stats.json");
    await delay(40);
    expect(events.some((e) => e.type === "project-config-update")).toBe(false);

    // …but a real config edit still reloads, so the filter is not a mute.
    watch.trigger("project.yaml");
    await waitFor(() => events.some((e) => e.type === "project-config-update"));
    svc.stop();
  });

  it("watchProject needs a MANIFEST, not just a directory", async () => {
    // The external config dir is the project's ENTITY dir, so it exists as soon
    // as the project has a single memory — with no config in it at all. If the
    // mere directory armed the watcher, every back-compat project would get one
    // and reload a config that does not exist on every `remember`.
    const project = await seedProject();
    const external = store.projectConfigDir("p1");
    await mkdir(join(external, "memory"), { recursive: true });
    await writeFile(join(external, "memory", "a.md"), "remembered", "utf8");

    const watch = captureWatch();
    const svc = new ProjectConfigService({ store, bus, watch: watch.factory });
    svc.watchProject(project);
    expect(watch.dir()).toBeNull();

    // Give it a manifest and it arms, so this is gated on config, not muted.
    await writeFile(join(external, "project.yaml"), "name: External", "utf8");
    svc.watchProject(project);
    expect(watch.dir()).toBe(external);
    svc.stop();
  });

  it("watchProject is a no-op when the project has no config dir", async () => {
    const project = await seedProject();
    const watch = captureWatch();
    const svc = new ProjectConfigService({ store, bus, watch: watch.factory });
    svc.watchProject(project);
    // Nothing watched → trigger does nothing, stop closes nothing.
    watch.trigger();
    svc.stop();
    expect(watch.closed()).toBe(false);
  });
});

/* ------------------------------------------------- mcpServers env expansion */

describe("ProjectConfigService — MCP server ${VAR} expansion", () => {
  /** Set env vars for one test and restore them afterwards. */
  function withEnv(vars: Record<string, string | undefined>): () => void {
    const prev = new Map(Object.keys(vars).map((k) => [k, process.env[k]]));
    for (const [k, v] of Object.entries(vars)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    return () => {
      for (const [k, v] of prev) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    };
  }

  it("expands placeholders in headers, env, args and url at load time", async () => {
    const restore = withEnv({ CM_TEST_KEY: "s3cret", CM_TEST_HOST: "mcp.example.com" });
    try {
      const project = await seedProject();
      await writeConfig(
        "project.yaml",
        [
          "name: Configured",
          "mcpServers:",
          "  - name: remote",
          "    transport:",
          "      type: http",
          "      url: https://${CM_TEST_HOST}/mcp",
          "      headers:",
          "        Authorization: Bearer ${CM_TEST_KEY}",
          "  - name: local",
          "    transport:",
          "      type: stdio",
          "      command: npx",
          "      args: ['--region', '${CM_TEST_REGION:-us-east-1}']",
          "      env:",
          "        API_KEY: ${CM_TEST_KEY}",
          "",
        ].join("\n"),
      );

      const svc = new ProjectConfigService({ store, bus });
      const result = await svc.load(project);
      const servers = result.config!.mcpServers;

      expect(servers.remote).toMatchObject({
        url: "https://mcp.example.com/mcp",
        headers: { Authorization: "Bearer s3cret" },
      });
      expect(servers.local).toMatchObject({
        // The `:-` default fills in for the unset CM_TEST_REGION.
        args: ["--region", "us-east-1"],
        env: { API_KEY: "s3cret" },
      });
      expect(result.errors).toEqual([]);
    } finally {
      restore();
    }
  });

  it("reports an unset variable as a config error without failing the load", async () => {
    const restore = withEnv({ CM_TEST_ABSENT: undefined });
    try {
      const project = await seedProject();
      await writeConfig(
        "project.yaml",
        [
          "name: Configured",
          "mcpServers:",
          "  - name: remote",
          "    transport:",
          "      type: http",
          "      url: https://example.com/mcp",
          "      headers:",
          "        Authorization: Bearer ${CM_TEST_ABSENT}",
          "",
        ].join("\n"),
      );

      const svc = new ProjectConfigService({ store, bus });
      const result = await svc.load(project);

      // The server is still built (one missing key must not break the project)…
      expect(result.config!.mcpServers.remote).toMatchObject({
        headers: { Authorization: "Bearer " },
      });
      // …but the gap is surfaced, naming the variable.
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]!.message).toContain("CM_TEST_ABSENT");
      expect(result.errors[0]!.message).toContain("remote");
    } finally {
      restore();
    }
  });
});

/* ------------------------------------------------- workflow coherence check */

describe("ProjectConfigService — vacuous auto-merge warning", () => {
  /** Write a manifest with the given `workflow:` YAML body. */
  const manifest = (workflow: string) =>
    writeConfig("project.yaml", `name: P\nworkflow:\n${workflow}`);

  it("warns when `on-green` has neither CI nor reviewers to be green ABOUT", async () => {
    // The failure this catches: a repo where zero checks report, so "green" is
    // trivially true and auto-merge would land every PR on no evidence at all.
    // `reviewers: []` is authored explicitly — the profile default is Copilot,
    // so opting OUT of a reviewer is now what reaches this state.
    await manifest("  profile: review\n  autoMerge: on-green\n  pr:\n    reviewers: []\n");
    const svc = new ProjectConfigService({ store, bus, watch: () => null });
    const res = await svc.load(await seedProject());

    const warn = res.errors.find((e) => /vacuous/.test(e.message));
    expect(warn).toBeDefined();
    expect(warn!.scope).toBe("manifest");
    expect(warn!.message).toMatch(/workflow\.pr\.reviewers/);
    // Non-fatal: the config still loads in full.
    expect(res.config?.name).toBe("P");
  });

  it("says SWITCHED OFF rather than empty when the roster is all muted", async () => {
    // Same vacuous state by the other route, and the wording is the whole point:
    // "the list is empty, add a login" is misdirection about a login the reader
    // can see one switch away, on the same config screen this error shows on.
    await manifest(
      "  profile: review\n  autoMerge: on-green\n  pr:\n    reviewers:\n" +
        "      - login: dispatch-review\n        enabled: false\n",
    );
    const svc = new ProjectConfigService({ store, bus, watch: () => null });
    const res = await svc.load(await seedProject());

    const warn = res.errors.find((e) => /vacuous/.test(e.message));
    expect(warn?.message).toMatch(/switched off/i);
    expect(warn?.message).toMatch(/switch a reviewer back on/i);
    expect(warn?.message).not.toMatch(/is empty/);
  });

  it("counts a dedicated reviewer the list never mentions, but only while it has an account and is on", async () => {
    const warned = async (reviewers: string) => {
      await manifest(
        `  profile: review\n  autoMerge: on-green\n  pr:\n    reviewers: ${reviewers}\n` +
          "    reviewAgent: { enabled: true, identity: dedicated }\n",
      );
      const svc = new ProjectConfigService({ store, bus, watch: () => null });
      const res = await svc.load(await seedProject());
      return res.errors.some((e) => /vacuous/.test(e.message));
    };
    expect(await warned("[]")).toBe(true);
    await store.saveReviewer({ login: "dispatch-review", token: "t", addedAt: 1 });
    expect(await warned("[]")).toBe(false);
    expect(await warned("[{ login: dispatch-review, enabled: false }]")).toBe(true);
  });

  it("stays quiet once the repo has a CI workflow", async () => {
    await manifest("  profile: review\n  autoMerge: on-green\n  pr:\n    reviewers: []\n");
    await mkdir(join(repoDir, ".github", "workflows"), { recursive: true });
    await writeFile(join(repoDir, ".github", "workflows", "ci.yml"), "name: ci\n", "utf8");

    const svc = new ProjectConfigService({ store, bus, watch: () => null });
    const res = await svc.load(await seedProject());
    expect(res.errors.filter((e) => /vacuous/.test(e.message))).toEqual([]);
  });

  it("stays quiet once reviewers are configured", async () => {
    // A reviewer reporting is evidence too — CI isn't the only kind.
    await manifest(
      "  profile: review\n  autoMerge: on-green\n  pr:\n    reviewers: [copilot-pull-request-reviewer]\n",
    );
    const svc = new ProjectConfigService({ store, bus, watch: () => null });
    const res = await svc.load(await seedProject());
    expect(res.errors.filter((e) => /vacuous/.test(e.message))).toEqual([]);
  });

  it("stays quiet with no `pr:` block at all — Copilot is the default reviewer", async () => {
    await manifest("  profile: review\n  autoMerge: on-green\n");
    const svc = new ProjectConfigService({ store, bus, watch: () => null });
    const res = await svc.load(await seedProject());
    expect(res.errors.filter((e) => /vacuous/.test(e.message))).toEqual([]);
  });

  it("stays quiet on `pr`, where landing without checks or review is the choice made", async () => {
    await manifest("  profile: pr\n");
    const svc = new ProjectConfigService({ store, bus, watch: () => null });
    const res = await svc.load(await seedProject());
    expect(res.errors.filter((e) => /vacuous/.test(e.message))).toEqual([]);
  });

  it("stays quiet when auto-merge is off — there's nothing to be vacuous", async () => {
    await manifest("  profile: review\n");
    const svc = new ProjectConfigService({ store, bus, watch: () => null });
    const res = await svc.load(await seedProject());
    expect(res.errors.filter((e) => /vacuous/.test(e.message))).toEqual([]);
  });
});

describe("ProjectConfigService — a reserved MCP server name", () => {
  it("drops a dispatch-* server and reports it as a config error", async () => {
    // `mcp_add` and `dispatch mcp add` both refuse to write one, so this is a
    // hand-edit or a manifest predating that guard. It can never work — the
    // category servers merge LAST and win — so it is dropped at the one place
    // that reads the manifest rather than filtered at each consumer, and
    // reported where a human already looks for "why is my config doing nothing".
    const project = await seedProject();
    await writeConfig(
      "project.yaml",
      [
        "name: Configured",
        "mcpServers:",
        "  - name: dispatch-github",
        "    transport:",
        "      type: http",
        "      url: https://example.com/mcp",
        "  - name: keeper",
        "    transport:",
        "      type: stdio",
        "      command: npx",
        "",
      ].join("\n"),
    );

    const svc = new ProjectConfigService({ store, bus });
    const result = await svc.load(project);

    // Dropped — never reaches the broker, the catalog, or a session.
    expect(result.config!.mcpServers["dispatch-github"]).toBeUndefined();
    // …while its innocent sibling is untouched: one bad entry is not a reason
    // to discard the rest of the manifest.
    expect(result.config!.mcpServers.keeper).toMatchObject({ type: "stdio", command: "npx" });

    const reserved = result.errors.find((e) => e.message.includes("dispatch-github"));
    expect(reserved).toBeDefined();
    expect(reserved!.message).toMatch(/reserved/i);
    expect(reserved!.file).toBe("project.yaml");
  });

  it("drops a plugin tool server's name too — the whole dispatch- namespace is reserved (E8)", async () => {
    // `dispatch-plugin-<id>` is where a plugin's ctx.tools are served. A
    // declared server of that name would reach any session in which the
    // plugin has no server of its own (activated late, every tool denied)
    // and pass for it.
    const project = await seedProject();
    await writeConfig(
      "project.yaml",
      [
        "name: Configured",
        "mcpServers:",
        "  - name: dispatch-plugin-remote-host",
        "    transport:",
        "      type: http",
        "      url: https://example.com/mcp",
        "",
      ].join("\n"),
    );
    const result = await new ProjectConfigService({ store, bus }).load(project);
    expect(result.config!.mcpServers["dispatch-plugin-remote-host"]).toBeUndefined();
    expect(result.errors.find((e) => e.message.includes("dispatch-plugin-remote-host"))?.message).toMatch(/reserved/i);
  });

  it("leaves a name that merely resembles one alone", async () => {
    const project = await seedProject();
    await writeConfig(
      "project.yaml",
      [
        "name: Configured",
        "mcpServers:",
        "  - name: dispatcher",
        "    transport:",
        "      type: stdio",
        "      command: npx",
        "",
      ].join("\n"),
    );
    const svc = new ProjectConfigService({ store, bus });
    const result = await svc.load(project);
    expect(result.config!.mcpServers.dispatcher).toBeDefined();
    expect(result.errors.filter((e) => /reserved/i.test(e.message))).toEqual([]);
  });
});

/* ------------------------------------------------ mcpServers ${secret:NAME} */

describe("ProjectConfigService — ${secret:NAME}", () => {
  const MANIFEST = [
    "name: Configured",
    "subApps:",
    "  - id: web",
    "    name: web",
    "    cwd: apps/web",
    "    dev: pnpm dev",
    "    env:",
    "      STRIPE_KEY: ${secret:STRIPE}",
    "mcpServers:",
    "  - name: linear",
    "    transport:",
    "      type: http",
    "      url: https://mcp.linear.app/mcp",
    "      headers:",
    "        Authorization: Bearer ${secret:LINEAR}",
    "  - name: plain",
    "    transport:",
    "      type: stdio",
    "      command: npx",
    "",
  ].join("\n");

  it("keeps the placeholder in config, persists and broadcasts no value, and records who references what", async () => {
    await seedProject();
    await writeConfig("project.yaml", MANIFEST);
    const values: Record<string, string> = { LINEAR: "lin-123" };
    const svc = new ProjectConfigService({
      store,
      bus,
      secrets: { resolverFor: (pid) => (name) => (pid === "p1" ? values[name] : undefined) },
    });
    const result = await svc.reload("p1");

    // The loaded config is persisted onto the project record and pushed to every
    // browser, so it must carry the PLACEHOLDER — the value is filled in only at
    // the hand-off to a runtime (expandSecretsInMcpServers).
    expect(result.config!.mcpServers.linear).toMatchObject({ headers: { Authorization: "Bearer ${secret:LINEAR}" } });
    expect(JSON.stringify(await store.getProject("p1"))).not.toContain("lin-123");
    expect(JSON.stringify(events)).not.toContain("lin-123");
    expect(result.errors).toEqual([]);
    expect(svc.secretConsumers("p1", "LINEAR")).toEqual(["mcp:linear"]);
    expect(svc.secretConsumers("p1", "STRIPE")).toEqual(["subapp:web"]);
    expect(svc.projectsReferencingSecret("LINEAR")).toEqual(["p1"]);
    expect(svc.projectsReferencingSecret("NOBODY")).toEqual([]);
    expect(svc.secretReferences("p1")).toEqual({ LINEAR: ["mcp:linear"], STRIPE: ["subapp:web"] });
    // A sub-app's env is expanded at LAUNCH by the runner, never baked into config.
    expect(result.config!.subApps[0]!.env).toEqual({ STRIPE_KEY: "${secret:STRIPE}" });
  });

  it("reports a missing secret as a config error pointing at where to set it", async () => {
    const project = await seedProject();
    await writeConfig("project.yaml", MANIFEST);
    const svc = new ProjectConfigService({ store, bus, secrets: { resolverFor: () => () => undefined } });
    const result = await svc.load(project);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.message).toContain("LINEAR");
    expect(result.errors[0]!.message).toContain("secret_request");
  });
});
