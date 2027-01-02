/**
 * Characterization of `PluginService`: every public method, played through
 * stories against fake plugins, with all it does to the outside world written
 * down in order.
 *
 * A recording holds, for each step: what was read, written, deleted, started and
 * stopped, what each plugin was called with, every timer, event and log line,
 * when a signal fired, what each call returned and when it settled, and what a
 * caller asking for the rows, the contributions and the client folders would see
 * afterwards.
 *
 * What is pinned is the OUTLINE of each story, one word per effect, in
 * `service-recording.outline.txt`. After a change that is meant to alter it, run
 * this file with `-u` and read the diff. To show that a refactor changed nothing
 * at all, write the full recording before and after and compare the two files:
 *
 *     PLUGIN_CAPTURE=before.txt npx vitest run src/plugins/service-recording.test.ts
 *
 * The full one has every argument, and how many promise callbacks after the start
 * of its step each thing came. It also plays every story with only the collaborators
 * the service insists on, with slow ones, and once for each call out of the service,
 * with that call failing.
 *
 * Not here: a real `import()` of a real plugin (`service.test.ts` has that), and
 * what the collaborators do by themselves.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { writeFile } from "node:fs/promises";
import { OWNER_STORIES } from "./service-recording.owner-stories.testkit.js";
import { STORIES } from "./service-recording.stories.testkit.js";
import { called, record, recordedFs, recordedRealpath, type MakeService, type Method, type Story, type World } from "./service-recording.testkit.js";
import { PluginService } from "./service.js";

vi.mock("./manifest.js", async (original) => {
  const { pluginFiles } = await import("./service-recording.testkit.js");
  const { discoverPlugins, discoverPluginsAt, removePlugin } = pluginFiles;
  return { ...(await original<typeof import("./manifest.js")>()), discoverPlugins, discoverPluginsAt, removePlugin };
});
vi.mock("./contributions.js", async (original) => {
  const { pluginFiles } = await import("./service-recording.testkit.js");
  return { ...(await original<typeof import("./contributions.js")>()), readPluginContributions: pluginFiles.readPluginContributions };
});
// Its plugins have no files to take a hash of, and real ones would take longer than a step waits.
vi.mock("./service/client-files.js", async (original) => ({
  ...(await original<typeof import("./service/client-files.js")>()),
  clientVersion: async () => undefined,
}));
vi.mock("./service/previous.js", async () => {
  const { previousVersions } = await import("./service-recording.testkit.js");
  return { PreviousVersions: previousVersions };
});
// Asked for at each call and not when mocked: the rig itself loads `node:fs`, through
// log.ts, and the two would wait for each other.
const rig = vi.hoisted((): { fs?: typeof recordedFs; realpath?: typeof recordedRealpath } => ({}));
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  const over = (name: "existsSync" | "watchFile" | "unwatchFile") => (...args: unknown[]) =>
    ((rig.fs?.(real) ?? real)[name] as (...a: unknown[]) => unknown)(...args);
  return { ...real, existsSync: over("existsSync"), watchFile: over("watchFile"), unwatchFile: over("unwatchFile") };
});
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return { ...real, realpath: (path: string) => (rig.realpath ?? real.realpath)(path) };
});
Object.assign(rig, { fs: recordedFs, realpath: recordedRealpath });

const make: MakeService = (opts) => new PluginService(opts);

const NORMAL: World = {};

/**
 * Every public method. One that is added does not compile until it is here, and
 * then needs a story. `info` takes a record only the service has; `list` and
 * `get` are how anyone calls it.
 */
const METHODS: Record<Exclude<Method, "info">, true> = {
  load: true, activateShipped: true, activateAll: true, activationSettled: true, shutdown: true, dispose: true,
  whenReconciled: true, retryCleanups: true, discardCleanups: true, list: true, get: true, instance: true, oauthView: true,
  dependencyNodes: true, skills: true, instructions: true, personas: true, modes: true, mcpServers: true, clientRoot: true,
  setEnabled: true, setAutoUpdate: true, setSettings: true, patchSettings: true, reconcileSettings: true, watchSettings: true,
  prepareInstall: true, noteInstalled: true, recordSource: true, reload: true, restartsWith: true, providersOf: true, restartingProvider: true, inUse: true, uninstallPreview: true, uninstall: true, handle: true,
};

const everyStory = [...Object.entries(STORIES), ...Object.entries(OWNER_STORIES)].flatMap(([group, stories]) =>
  Object.entries(stories).map(([title, story]) => ({ title: `${group}: ${title}`, story })),
);

/** The words of an outline, with a word that comes several times in a row written once. */
function inWords(entries: Array<{ short?: string }>): string {
  const words: Array<{ word: string; times: number }> = [];
  for (const { short: word } of entries) {
    if (word === undefined) continue;
    if (words.at(-1)?.word === word) words.at(-1)!.times += 1;
    else words.push({ word, times: 1 });
  }
  return words.map(({ word, times }) => (times > 1 ? `${word}×${times}` : word)).join(" ").replace(/ \n/g, "\n");
}

describe("what the plugin host does", () => {
  const outlines: string[] = [];
  beforeAll(async () => {
    for (const { title, story } of everyStory) {
      const { entries } = await record(make, story, NORMAL);
      outlines.push(`${title}${inWords(entries)}\n`);
    }
  });

  it("is what the outline says", async () => {
    await expect(outlines.join("\n")).toMatchFileSnapshot("service-recording.outline.txt");
  });

  it("gives the real clock back", async () => {
    await new Promise((r) => setTimeout(r, 1));
  });

  it("has a story for every public method", () => {
    expect(Object.keys(METHODS).filter((m) => !called.has(m as Method))).toEqual([]);
  });
});

const capturePath = process.env.PLUGIN_CAPTURE;

describe.runIf(capturePath)("the full recording", () => {
  it("is written", { timeout: 10 * 60_000 }, async () => {
    const out: string[] = [];
    const section = async (title: string, story: Story, world: World, fault?: number) => {
      const { entries, ops } = await record(make, story, world, fault);
      out.push(`=== ${title}`, ...entries.map((e) => e.full), "");
      return { ops, starts: entries.filter((e) => e.short?.startsWith("import:")).length };
    };
    for (const { title, story } of everyStory) {
      const { ops, starts } = await section(title, story, NORMAL);
      await section(`${title} [bare host]`, story, { bare: true });
      const slow = await section(`${title} [slow]`, story, { slow: true });
      // Slow is about what overtakes what, which says nothing if the plugins never start.
      if (starts) expect(slow.starts, title).toBeGreaterThan(0);
      for (const [nth, op] of ops.entries()) await section(`${title} [call ${nth}, ${op}, fails]`, story, NORMAL, nth);
    }
    expect(out.length).toBeGreaterThan(everyStory.length);
    await writeFile(capturePath!, `${out.join("\n")}\n`);
  });
});
