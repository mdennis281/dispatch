import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../store/index.js";
import { EventBus } from "../bus.js";
import { readSidebarLayout, resolveWorkflow, type Project } from "@dispatch/shared";
import { ProjectConfigService } from "./project-config.js";
import {
  isManifestBacked,
  saveProjectDefaults,
  saveProjectRetention,
  saveProjectShellFilter,
  saveProjectSidebar,
  saveProjectWorkflow,
} from "./workflow-writer.js";
import { removeTemp } from "../temp.testkit.js";

let dataDir: string;
let repoDir: string;
let store: Store;
let bus: EventBus;
let projectConfig: ProjectConfigService;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "cm-wfw-data-"));
  repoDir = await mkdtemp(join(tmpdir(), "cm-wfw-repo-"));
  store = new Store(dataDir);
  await store.init();
  bus = new EventBus();
  projectConfig = new ProjectConfigService({ store, bus });
});
afterEach(async () => {
  store.close();
  await removeTemp(dataDir);
  await removeTemp(repoDir);
});

async function seedProject(over: Partial<Project> = {}): Promise<Project> {
  return store.saveProject({
    id: "p1",
    name: "Seed",
    repoPath: repoDir,
    worktreeRoot: join(repoDir, "..", "wt"),
    defaultBranch: "main",
    subApps: [],
    createdAt: 1,
    ...over,
  });
}

async function writeManifest(body: string): Promise<string> {
  const dir = join(repoDir, ".dispatch");
  await mkdir(dir, { recursive: true });
  const path = join(dir, "project.yaml");
  await writeFile(path, body, "utf8");
  return path;
}

const deps = () => ({ store, projectConfig });

describe("workflow-writer", () => {
  it("saves to the store when the repo has no manifest", async () => {
    await seedProject();
    const out = await saveProjectWorkflow(deps(), "p1", {
      profile: "review",
      autoMerge: "on-green",
    });

    expect(out?.target).toBe("store");
    expect(resolveWorkflow(await store.getProject("p1"))).toMatchObject({
      profile: "review",
      autoMerge: "on-green",
    });
  });

  it("writes into project.yaml when the repo has one", async () => {
    await writeManifest("name: Seed\n");
    await seedProject();

    const out = await saveProjectWorkflow(deps(), "p1", {
      profile: "review",
      autoMerge: "on-green",
      mergeMethod: "rebase",
    });

    expect(out?.target).toBe("manifest");
    const yaml = await readFile(join(repoDir, ".dispatch", "project.yaml"), "utf8");
    expect(yaml).toMatch(/profile: review/);
    expect(yaml).toMatch(/autoMerge: on-green/);
    expect(yaml).toMatch(/mergeMethod: rebase/);
  });

  it("survives a config reload — the regression that read as 'it didn't save'", async () => {
    // Writing a manifest-backed project to `.data` used to be reverted by the
    // next reload, because the manifest's workflow block overrides the record.
    await writeManifest("name: Seed\n");
    await seedProject();

    await saveProjectWorkflow(deps(), "p1", { profile: "review", autoMerge: "on-green" });
    await projectConfig.reload("p1");

    expect(resolveWorkflow(await store.getProject("p1"))).toMatchObject({
      profile: "review",
      autoMerge: "on-green",
    });
  });

  it("preserves comments, key order and unrelated keys in a hand-authored manifest", async () => {
    await writeManifest(
      [
        "# How this repo works",
        "name: Seed",
        "ship: pnpm ship",
        "workflow:",
        "  # keep the guard loud",
        "  profile: review",
        "  guard: deny",
        "subApps:",
        "  - id: web",
        "    name: Web",
        "    cwd: apps/web",
        "",
      ].join("\n"),
    );
    await seedProject();

    await saveProjectWorkflow(deps(), "p1", {
      profile: "review",
      guard: "warn",
      autoMerge: "on-green",
    });

    const yaml = await readFile(join(repoDir, ".dispatch", "project.yaml"), "utf8");
    expect(yaml).toContain("# How this repo works");
    expect(yaml).toContain("# keep the guard loud");
    expect(yaml).toContain("ship: pnpm ship");
    expect(yaml).toContain("- id: web");
    expect(yaml).toMatch(/guard: warn/);
    expect(yaml).not.toMatch(/guard: deny/);
  });

  it("overwrites a key the caller sent, without touching one it didn't", async () => {
    await writeManifest(
      "name: Seed\nworkflow:\n  profile: review\n  autoMerge: on-green\n  guard: deny\n",
    );
    await seedProject();

    await saveProjectWorkflow(deps(), "p1", { profile: "review", autoMerge: "off" });

    const yaml = await readFile(join(repoDir, ".dispatch", "project.yaml"), "utf8");
    expect(yaml).toContain("autoMerge: off");
    expect(yaml).not.toContain("on-green");
    // Absent ≠ "delete it" — see `saveProjectWorkflow`'s docblock.
    expect(yaml).toContain("guard: deny");
  });

  /**
   * The regression that turned this writer from a replace into a merge.
   *
   * `workflow.pr` is authored from a DIFFERENT settings pane than the rest of
   * the block, and `pr.requireReview` / `requireChecks` / `draft` have no editor
   * anywhere. So when the Workflow pane saved a block that — correctly, for it —
   * said nothing about `pr`, the entire `pr:` node was deleted out of a
   * COMMITTED file: reviewers, review requirements and the reviewer agent, gone
   * silently, with no UI able to put any of it back.
   */
  it("leaves an authored pr block alone when the caller only touches the workflow section", async () => {
    await writeManifest(
      [
        "name: Seed",
        "workflow:",
        "  profile: review",
        "  pr:",
        "    reviewers:",
        "      - copilot-pull-request-reviewer[bot]",
        "    requireReview: true",
        "    requireChecks: true",
        "    reviewAgent:",
        "      enabled: true",
        "      identity: dedicated",
        "",
      ].join("\n"),
    );
    await seedProject();

    await saveProjectWorkflow(deps(), "p1", { profile: "review", guard: "warn" });

    const yaml = await readFile(join(repoDir, ".dispatch", "project.yaml"), "utf8");
    expect(yaml).toContain("guard: warn");
    expect(yaml).toContain("- copilot-pull-request-reviewer[bot]");
    expect(yaml).toContain("requireReview: true");
    expect(yaml).toContain("requireChecks: true");
    expect(resolveWorkflow(await store.getProject("p1")).pr.reviewAgent).toMatchObject({
      enabled: true,
      identity: "dedicated",
    });
  });

  it("makes the same promise to a project with no manifest", async () => {
    await seedProject({
      workflow: {
        profile: "review",
        pr: { reviewers: ["someone"], reviewAgent: { enabled: true } },
      },
    });

    await saveProjectWorkflow(deps(), "p1", { profile: "review", guard: "warn" });

    expect(resolveWorkflow(await store.getProject("p1"))).toMatchObject({
      guard: "warn",
      pr: { reviewers: ["someone"], reviewAgent: { enabled: true } },
    });
  });

  it("merges INTO a nested block rather than replacing the whole node", async () => {
    await writeManifest(
      "name: Seed\nworkflow:\n  profile: review\n  pr:\n    requireChecks: true\n",
    );
    await seedProject();

    // What the Reviewer pane sends: a `pr` block holding only the half it owns.
    await saveProjectWorkflow(deps(), "p1", {
      profile: "review",
      pr: { reviewAgent: { enabled: true } },
    });

    const yaml = await readFile(join(repoDir, ".dispatch", "project.yaml"), "utf8");
    expect(yaml).toContain("requireChecks: true");
    expect(yaml).toContain("enabled: true");
  });

  it("null un-pins a key, so an `App default` option can actually clear one", async () => {
    // The merge means an omitted key KEEPS its old value — correct, because
    // `undefined` and "not mentioned" are the same thing over JSON. The cost
    // was that a control offering "inherit from the app" had nothing to send:
    // it dropped the key, the merge restored the pin, and the choice silently
    // undid itself on the next load.
    await writeManifest(
      "name: Seed\nworkflow:\n  profile: review\n  pr:\n    reviewAgent:\n      enabled: true\n      maxRounds: 6\n      rounds:\n        mode: dynamic\n        linesPerRound: 250\n",
    );
    await seedProject();

    await saveProjectWorkflow(deps(), "p1", {
      profile: "review",
      pr: { reviewAgent: { maxRounds: null, rounds: { linesPerRound: null } } },
    });

    const yaml = await readFile(join(repoDir, ".dispatch", "project.yaml"), "utf8");
    expect(yaml).not.toContain("maxRounds");
    expect(yaml).not.toContain("linesPerRound");
    // Only what was cleared — the untouched pins stay put.
    expect(yaml).toContain("mode: dynamic");
    expect(yaml).toContain("enabled: true");
  });

  it("removes a block its last key was cleared out of", async () => {
    // `rounds: {}` left behind reads as authored config to a human and as
    // nothing to the loader — the gap someone then 'fixes' by guessing at keys.
    await writeManifest(
      "name: Seed\nworkflow:\n  profile: review\n  pr:\n    reviewAgent:\n      enabled: true\n      rounds:\n        mode: dynamic\n",
    );
    await seedProject();

    await saveProjectWorkflow(deps(), "p1", {
      profile: "review",
      pr: { reviewAgent: { rounds: { mode: null } } },
    });

    const yaml = await readFile(join(repoDir, ".dispatch", "project.yaml"), "utf8");
    expect(yaml).not.toContain("rounds");
    expect(yaml).toContain("enabled: true");
  });

  it("un-pins on a project with no manifest too", async () => {
    // The store path has to make the same promise as the manifest one, or the
    // inherit option works or doesn't depending on whether the repo happens to
    // carry a `.dispatch/`.
    await seedProject({
      workflow: {
        profile: "review",
        pr: { reviewAgent: { enabled: true, maxRounds: 6, rounds: { mode: "dynamic" } } },
      },
    });

    await saveProjectWorkflow(deps(), "p1", {
      profile: "review",
      pr: { reviewAgent: { maxRounds: null, rounds: { mode: null } } },
    });

    const saved = await store.getProject("p1");
    expect(saved?.workflow?.pr?.reviewAgent?.maxRounds).toBeUndefined();
    expect(saved?.workflow?.pr?.reviewAgent?.rounds).toBeUndefined();
    expect(saved?.workflow?.pr?.reviewAgent?.enabled).toBe(true);
    // And the resolved policy is back on the shipped defaults.
    expect(resolveWorkflow(saved).pr.reviewAgent.maxRounds).toBe(4);
  });

  it("writes an empty reviewer list as the decision it is, not as an unset key", async () => {
    await writeManifest("name: Seed\nworkflow:\n  profile: review\n");
    await seedProject();

    await saveProjectWorkflow(deps(), "p1", { profile: "review", pr: { reviewers: [] } });

    // `resolveWorkflow` reads `[]` as "ask nobody" rather than falling back to
    // the profile's Copilot default — the write has to preserve that distinction.
    expect(resolveWorkflow(await store.getProject("p1")).pr.reviewers).toEqual([]);
  });

  it("refuses to write an invalid block instead of corrupting the manifest", async () => {
    await writeManifest("name: Seed\nworkflow:\n  profile: review\n");
    await seedProject();

    await expect(
      // `profile` is the one required field — an empty block must not land.
      saveProjectWorkflow(deps(), "p1", {} as never),
    ).rejects.toThrow();
    const yaml = await readFile(join(repoDir, ".dispatch", "project.yaml"), "utf8");
    expect(yaml).toContain("profile: review");
  });

  it("reports a missing project as null rather than throwing", async () => {
    expect(await saveProjectWorkflow(deps(), "nope", { profile: "none" })).toBeNull();
  });

  it("isManifestBacked reflects whether project.yaml exists", async () => {
    const p = await seedProject();
    const external = store.projectConfigDir(p.id);
    expect(isManifestBacked(p, external)).toBe(false);
    await writeManifest("name: Seed\n");
    expect(isManifestBacked(p, external)).toBe(true);
  });

  it("isManifestBacked sees a manifest that lives OUTSIDE the repo", async () => {
    // The case the repo-relative walk-up used to miss entirely: config in the
    // install's own dir, and a `.data` write that a manifest nothing looked
    // for would silently override on the next load.
    const p = await seedProject({ configLocation: "external" });
    const external = store.projectConfigDir(p.id);
    expect(isManifestBacked(p, external)).toBe(false);
    await mkdir(external, { recursive: true });
    await writeFile(join(external, "project.yaml"), "name: Seed\n", "utf8");
    expect(isManifestBacked(p, external)).toBe(true);
  });

  it("stores a shell filter on projects without a manifest and can reset it", async () => {
    await seedProject();
    await saveProjectShellFilter(deps(), "p1", ["shell", "memory"]);
    expect((await store.getProject("p1"))?.shellFilter).toEqual(["shell", "memory"]);

    await saveProjectShellFilter(deps(), "p1", undefined);
    expect((await store.getProject("p1"))?.shellFilter).toBeUndefined();
  });

  it("writes and removes the manifest shell filter without leaving a stale project override", async () => {
    await writeManifest("name: Seed\ndefaults:\n  model: test-model\n");
    await seedProject({ shellFilter: ["memory"] });

    await saveProjectShellFilter(deps(), "p1", ["shell", "wait"]);
    let yaml = await readFile(join(repoDir, ".dispatch", "project.yaml"), "utf8");
    expect(yaml).toContain("shellFilter:");
    expect(yaml).toContain("- wait");
    expect((await store.getProject("p1"))?.shellFilter).toEqual(["shell", "wait"]);

    await saveProjectShellFilter(deps(), "p1", undefined);
    yaml = await readFile(join(repoDir, ".dispatch", "project.yaml"), "utf8");
    expect(yaml).not.toContain("shellFilter");
    expect(yaml).toContain("model: test-model");
    expect((await store.getProject("p1"))?.shellFilter).toBeUndefined();
  });
});

describe("saveProjectDefaults", () => {
  it("writes the project layer of every layered setting to the manifest and reloads it", async () => {
    await writeManifest("name: Seed\n# keep me\nworkflow:\n  profile: commit\n");
    await seedProject();

    await saveProjectDefaults(deps(), "p1", {
      defaults: { harness: "codex", mode: "plan", effort: "high", model: "gpt-5.6", showInjectedContext: true },
      spawnChat: { autoApprove: true },
    });

    const yaml = await readFile(join(repoDir, ".dispatch", "project.yaml"), "utf8");
    expect(yaml).toContain("# keep me");
    expect(yaml).toContain("harness: codex");
    expect(yaml).toContain("mode: plan");
    expect(yaml).toContain("autoApprove: true");
    // Read back through the loader — the only reader these keys have.
    expect(projectConfig.getDefaults("p1")).toMatchObject({
      harness: "codex",
      mode: "plan",
      effort: "high",
      model: "gpt-5.6",
      showInjectedContext: true,
    });
    expect(projectConfig.getSpawnAutoApprove("p1")).toBe(true);
    // And NOT mirrored into the row: the whole point of the move.
    expect((await store.getProject("p1")) as Record<string, unknown>).not.toHaveProperty("harness");
  });

  it("null removes a key (inherit) and an emptied block goes with it", async () => {
    await writeManifest("name: Seed\ndefaults:\n  harness: codex\n  effort: low\n");
    await seedProject();

    await saveProjectDefaults(deps(), "p1", { defaults: { harness: null } });
    let yaml = await readFile(join(repoDir, ".dispatch", "project.yaml"), "utf8");
    expect(yaml).not.toContain("harness");
    expect(yaml).toContain("effort: low");
    expect(projectConfig.getDefaults("p1")?.harness).toBeUndefined();

    await saveProjectDefaults(deps(), "p1", { defaults: { effort: null } });
    yaml = await readFile(join(repoDir, ".dispatch", "project.yaml"), "utf8");
    expect(yaml).not.toContain("defaults");
  });

  it("leaves keys it was not asked about alone", async () => {
    await writeManifest("name: Seed\ndefaults:\n  mode: plan\n");
    await seedProject();

    await saveProjectDefaults(deps(), "p1", { defaults: { effort: "max" } });

    expect(projectConfig.getDefaults("p1")).toMatchObject({ mode: "plan", effort: "max" });
  });

  it("refuses rather than writing to .data when the project has no manifest", async () => {
    await seedProject();
    await expect(
      saveProjectDefaults(deps(), "p1", { defaults: { harness: "codex" } }),
    ).rejects.toThrow(/no config dir/);
  });
});

describe("saveProjectSidebar", () => {
  const LAYOUT = readSidebarLayout({
    groups: [{ id: "chats" }, { id: "g1", label: "Repo", controls: ["git", "acme:board"] }],
    hidden: ["metrics"],
    defaultOpen: "g1",
  })!;
  const yaml = () => readFile(join(repoDir, ".dispatch", "project.yaml"), "utf8");

  it("writes the layout, puts it on the project's row, and takes both away again", async () => {
    await writeManifest("name: Seed\n# keep me\n");
    await seedProject();

    const out = await saveProjectSidebar(deps(), "p1", LAYOUT);
    expect(await yaml()).toContain("# keep me");
    expect(projectConfig.getConfig("p1")?.sidebar).toEqual(LAYOUT);
    expect(out?.project.sidebar).toEqual(LAYOUT);
    expect((await store.getProject("p1"))?.sidebar).toEqual(LAYOUT);

    const back = await saveProjectSidebar(deps(), "p1", null);
    expect(await yaml()).toMatch(/^name: Seed\s+# keep me\s*$/);
    expect(back?.project.sidebar).toBeUndefined();
    expect((await store.getProject("p1"))?.sidebar).toBeUndefined();
  });

  it("needs a manifest to write to, but not to be rid of a layout whose manifest is gone", async () => {
    await seedProject({ sidebar: LAYOUT });
    await expect(saveProjectSidebar(deps(), "p1", LAYOUT)).rejects.toThrow(/no config dir/);
    expect((await saveProjectSidebar(deps(), "p1", null))?.target).toBe("store");
    expect((await store.getProject("p1"))?.sidebar).toBeUndefined();
  });
});

describe("saveProjectRetention", () => {
  it("replaces the retention block whole and the loader reads it back", async () => {
    await writeManifest("name: Seed\n# keep me\nretention:\n  maxChatsPerProject: 40\n");
    await seedProject();

    // Seeded from disk by the pane, so the load cap rides along with the edit.
    await saveProjectRetention(deps(), "p1", { maxChatsPerProject: 40, artifactCacheMb: 100, artifactPreloadMb: 0 });

    const yaml = await readFile(join(repoDir, ".dispatch", "project.yaml"), "utf8");
    expect(yaml).toContain("# keep me");
    // 0 is a real answer here (content only), so pruning must not drop it.
    expect(yaml).toContain("artifactPreloadMb: 0");
    expect(projectConfig.getConfig("p1")?.retention).toEqual({
      maxChatsPerProject: 40,
      artifactCacheMb: 100,
      artifactPreloadMb: 0,
    });
  });

  it("an empty or null block removes the key, so the project inherits everything", async () => {
    await writeManifest("name: Seed\nretention:\n  artifactCacheMb: 100\n");
    await seedProject();

    await saveProjectRetention(deps(), "p1", {});
    expect(await readFile(join(repoDir, ".dispatch", "project.yaml"), "utf8")).not.toContain("retention");

    await writeManifest("name: Seed\nretention:\n  artifactCacheMb: 100\n");
    await saveProjectRetention(deps(), "p1", null);
    expect(await readFile(join(repoDir, ".dispatch", "project.yaml"), "utf8")).not.toContain("retention");
  });

  it("refuses rather than writing to .data when the project has no manifest", async () => {
    await seedProject();
    await expect(saveProjectRetention(deps(), "p1", { artifactCacheMb: 1 })).rejects.toThrow(/no config dir/);
  });
});
