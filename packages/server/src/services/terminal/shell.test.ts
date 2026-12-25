import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { WsServerEvent } from "@dispatch/shared";
import { EventBus } from "../../bus.js";
import { TerminalService } from "../terminal.js";
import type { TerminalBackendSource } from "./types.js";

/** What Node's spawn does when no file handle is left: no throw, no streams, and the error a tick later. */
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: () => {
    const child = new EventEmitter();
    process.nextTick(() => child.emit("error", new Error("spawn powershell.exe EMFILE")));
    return child;
  },
}));

const settled = () => new Promise((r) => setImmediate(r));

// It read as a started shell until something touched its streams. By then the terminal was
// registered, so it stayed "live" with no shell, and the error nobody listened for was uncaught.
describe("a local shell the host has no file handles for", () => {
  it("is an error, and leaves no terminal behind", async () => {
    const svc = new TerminalService({ bus: new EventBus() });
    expect(() => svc.create("c1", "t", ".")).toThrow("too many open files");
    await settled();
    expect(svc.list()).toEqual([]);
  });

  it("ends a terminal that had to find out where it runs first, saying why", async () => {
    const bus = new EventBus();
    const events: WsServerEvent[] = [];
    bus.subscribe((e) => events.push(e));
    const backends: TerminalBackendSource = { size: 1, resolve: async () => ({ requested: "local" }) };
    const svc = new TerminalService({ bus, backends });
    svc.create("c1", "t", ".");
    await settled();
    expect(svc.list()).toMatchObject([{ status: "exited" }]);
    expect(events).toContainEqual(expect.objectContaining({ type: "notice", text: expect.stringContaining("too many open files") }));
  });
});
