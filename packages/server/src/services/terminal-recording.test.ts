/**
 * Characterization of `TerminalService`: every public method, played through
 * stories against fake shells and a fake backend, with all it does to the outside
 * world written down in order.
 *
 * A recording holds, for each step: what was written to which shell, the spawns,
 * kills and timers, every event on the bus, every row and transcript write, what
 * listeners and run hooks were told, what each call returned and when it settled,
 * and what a caller asking for the lists would see afterwards.
 *
 * What is pinned is the OUTLINE of each story, one word per effect, in
 * `terminal-recording.outline.txt`. After a change that is meant to alter it, run
 * this file with `-u` and read the diff. To show that a refactor changed nothing
 * at all, write the full recording before and after and compare the two files:
 *
 *     TERMINAL_CAPTURE=before.txt npx vitest run src/services/terminal-recording.test.ts
 *
 * The full one also plays every story with no store, with one that is slow, and
 * once for each call the service makes, with that call failing.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { writeFile } from "node:fs/promises";
import { BACKEND_STORIES } from "./terminal-recording.backend-stories.testkit.js";
import { STORIES } from "./terminal-recording.stories.testkit.js";
import { called, record, show, type MakeService, type Method, type Story, type World } from "./terminal-recording.testkit.js";
import { commandWrite, probeLine, TerminalService } from "./terminal.js";

vi.mock("nanoid", async (original) => {
  const { nextNanoid } = await import("./terminal-recording.testkit.js");
  return { ...(await original<typeof import("nanoid")>()), nanoid: nextNanoid };
});
vi.mock("node:child_process", async (original) => {
  const { recordedNodeSpawn } = await import("./terminal-recording.testkit.js");
  return { ...(await original<typeof import("node:child_process")>()), spawn: recordedNodeSpawn };
});
vi.mock("tree-kill", async () => {
  const { recordedTreeKill } = await import("./terminal-recording.testkit.js");
  return { default: recordedTreeKill };
});

const make: MakeService = (opts) => new TerminalService(opts);

const NORMAL: World = { store: "kept", listeners: true };

/** Every public method. One that is added does not compile until it is here, and then needs a story. */
const METHODS: Record<Method, true> = {
  run: true, create: true, kill: true, killAndWait: true, killChat: true, killMatching: true, purge: true, reap: true, dispose: true,
  backendChanged: true, detachBackend: true, flush: true, reconcile: true, sweep: true, idleShells: true, list: true, listChat: true,
  catalog: true, scrollback: true, tail: true, livePids: true, runs: true, onRun: true, onBackgroundEnd: true, waitForBackground: true,
  backgroundOf: true, stopping: true, whereIs: true,
};

const everyStory = Object.entries({ ...STORIES, ...BACKEND_STORIES }).flatMap(([group, stories]) =>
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

describe("what the terminals do", () => {
  const outlines: string[] = [];
  beforeAll(async () => {
    for (const { title, story } of everyStory) {
      const { entries } = await record(make, story, NORMAL);
      outlines.push(`${title}${inWords(entries)}\n`);
    }
  });

  it("is what the outline says", async () => {
    await expect(outlines.join("\n")).toMatchFileSnapshot("terminal-recording.outline.txt");
  });

  it("gives the real clock back", async () => {
    await new Promise((r) => setTimeout(r, 1));
  });

  it("has a story for every public method", () => {
    expect((Object.keys(METHODS) as Method[]).filter((m) => !called.has(m))).toEqual([]);
  });
});

const capturePath = process.env.TERMINAL_CAPTURE;

describe.runIf(capturePath)("the full recording", () => {
  it("is written", { timeout: 10 * 60_000 }, async () => {
    const out: string[] = [];
    const section = async (title: string, story: Story, world: World, fault?: number): Promise<string[]> => {
      const { entries, ops } = await record(make, story, world, fault);
      out.push(`=== ${title}`, ...entries.map((e) => e.full), "");
      return ops;
    };
    out.push("=== what is written to a shell");
    for (const flavour of ["posix", "powershell"] as const) {
      out.push(probeLine("MARK", flavour));
      for (const first of [true, false]) for (const background of [true, false]) out.push(commandWrite("echo 'a'\nb", flavour, first, background));
    }
    for (const { title, story } of everyStory) {
      const ops = await section(title, story, NORMAL);
      await section(`${title} [no store, nobody listening]`, story, { store: "none", listeners: false });
      await section(`${title} [slow store]`, story, { store: "slow", listeners: true });
      for (const [nth, op] of ops.entries()) await section(`${title} [call ${nth}, ${op}, fails]`, story, NORMAL, nth);
    }
    expect(out.length).toBeGreaterThan(everyStory.length);
    await writeFile(capturePath!, `${out.map((l) => (typeof l === "string" ? l : show(l))).join("\n")}\n`);
  });
});
