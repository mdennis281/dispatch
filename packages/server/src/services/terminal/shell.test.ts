/**
 * A local shell the host cannot start. Node reports most of these on the child it
 * returns, a tick later, instead of throwing. Each has to end the terminal with the
 * reason, in a chat whose shells are always local and in one that had to ask first.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { WsServerEvent } from "@dispatch/shared";
import { EventBus } from "../../bus.js";
import { TerminalService } from "../terminal.js";
import type { TerminalBackendSource } from "./types.js";

const node = vi.hoisted(() => ({ spawn: undefined as (() => unknown) | undefined }));
vi.mock("node:child_process", async (original) => {
  const real = await original<typeof import("node:child_process")>();
  return { ...real, spawn: (...args: Parameters<typeof real.spawn>) => (node.spawn ? node.spawn() : real.spawn(...args)) };
});
afterEach(() => {
  node.spawn = undefined;
});

/** A child Node could not start: no pid, and the error a tick later. */
function failedChild(code: string, streams: object): () => unknown {
  return () => {
    const child = Object.assign(new EventEmitter(), streams);
    process.nextTick(() => child.emit("error", new Error(`spawn shell ${code}`)));
    return child;
  };
}
const withStreams = { stdin: new EventEmitter(), stdout: new EventEmitter(), stderr: new EventEmitter() };

const HERE = fileURLToPath(new URL(".", import.meta.url));
/** Like a worktree that was deleted. Node refuses it before any process exists, so these run the real spawn. */
const GONE = join(HERE, "deleted-worktree");

const LOCAL: TerminalBackendSource = { size: 1, resolve: async () => ({ requested: "local" }) };
const OFFLINE: TerminalBackendSource = {
  size: 1,
  resolve: async () => ({ requested: "box", label: "Test box", offline: "Test box is offline", fallback: "local" }),
};

async function open(cwd: string, backends?: TerminalBackendSource) {
  const bus = new EventBus();
  const notices: string[] = [];
  bus.subscribe((e: WsServerEvent) => e.type === "notice" && notices.push(e.text));
  const svc = new TerminalService({ bus, backends });
  svc.create("c1", "t", cwd);
  await new Promise((r) => setImmediate(r));
  return { svc, notices, row: svc.list()[0], transcript: (await svc.tail("c1", "t")).output };
}

describe.each([
  ["in a chat whose shells are local", undefined],
  ["in a chat that had to ask where they run", LOCAL],
])("a local shell that cannot start, %s", (_where, backends) => {
  it.each([
    ["the folder is gone", GONE, undefined, `the folder ${GONE} does not exist`],
    ["the program is missing", HERE, failedChild("ENOENT", withStreams), "could not be started"],
    ["no file handle is left", HERE, failedChild("EMFILE", {}), "too many open files"],
  ])("ends the terminal and says why: %s", async (_why, cwd, spawn, reason) => {
    node.spawn = spawn;
    const { svc, notices, row, transcript } = await open(cwd, backends);

    expect(row).toMatchObject({ status: "exited" });
    expect(notices).toEqual([expect.stringContaining(reason)]);
    expect(transcript).toContain(reason);
    expect(await svc.run({ chatId: "c1", name: "t", command: "echo hi", cwd })).toMatchObject({
      output: "",
      exitCode: null,
      error: expect.stringContaining(reason),
    });
  });
});

it("a shell that cannot start in place of a plugin's machine never claims to run here", async () => {
  const { notices, row, transcript } = await open(GONE, OFFLINE);

  expect(notices).toEqual([expect.stringContaining(`Test box is offline, and the Dispatch host could not start a shell: the folder ${GONE} does not exist`)]);
  expect(notices[0] + transcript).not.toMatch(/LOCALLY/);
  expect(row).toMatchObject({ status: "exited", location: { backend: "box", state: "failed" } });
});
