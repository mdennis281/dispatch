import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.js";
import { useLayout } from "./layout.js";
import { openPermissions, usePermissions } from "./permissions.js";
import { useView } from "./view.js";

let server: string[];
const slowly = <T>(value: () => T) => new Promise<T>((done) => setTimeout(() => done(value()), 5));

beforeEach(() => {
  server = ["Read"];
  type Settings = Awaited<ReturnType<typeof api.settings.get>>;
  vi.spyOn(api.settings, "get").mockImplementation(() => slowly(() => ({ autoAllowTools: server }) as Settings));
  vi.spyOn(api.settings, "setAutoAllowTools").mockImplementation((tools) =>
    slowly(() => ({ autoAllowTools: (server = tools ?? []) }) as Settings));
  vi.spyOn(api.modes, "catalog").mockImplementation(() => slowly(() => []));
  vi.spyOn(api.plugins, "list").mockResolvedValue([{ id: "remote-host", tools: ["fetch"] }, { id: "quiet" }] as Awaited<ReturnType<typeof api.plugins.list>>);
});
afterEach(async () => {
  await usePermissions.getState().load();
  usePermissions.getState().taken();
  vi.restoreAllMocks();
});

describe("opening the Permissions page", () => {
  it("comes out from under an overlay, leaving the phone where it was", () => {
    useLayout.setState({ leftOpen: true, pane: "run" });
    useView.setState({ view: "chat", overlay: "processes" });
    openPermissions({ kind: "check", modeId: "edit", tool: "Bash" });
    expect(useView.getState()).toMatchObject({ view: "app-settings", appSection: "permissions", overlay: null });
    // Neither is drawn under settings, so both are kept for the way back.
    expect(useLayout.getState()).toMatchObject({ leftOpen: true, pane: "run" });
    expect(usePermissions.getState().focus).toEqual({ kind: "check", modeId: "edit", tool: "Bash" });
  });

  // The settings page skips its phone index only while a focus is waiting, so an
  // opening that left none would drop the reader on a list of every section.
  it("leaves something waiting even when it points at nothing in particular", () => {
    openPermissions();
    expect(usePermissions.getState().focus).not.toBeNull();
  });

  it("knows the modes it kept from the last visit are old, until they are read again", async () => {
    await usePermissions.getState().load();
    expect(usePermissions.getState()).toMatchObject({ modes: [], loading: false });
    openPermissions({ kind: "mode", modeId: "just-written" });
    expect(usePermissions.getState().loading).toBe(true);
  });
});

it("reads once for the three sections that ask as they mount", async () => {
  const { load } = usePermissions.getState();
  await Promise.all([load(), load(), load()]);
  expect(api.modes.catalog).toHaveBeenCalledTimes(1);
  expect(usePermissions.getState().pluginTools).toEqual(["mcp__dispatch-plugin-remote-host__fetch"]);
});

// Both used to read the same list, and the second write dropped the first tool.
it("keeps both of two tools added faster than the first is saved", async () => {
  const { changeAppTools } = usePermissions.getState();
  await Promise.all([changeAppTools((l) => [...l, "Bash"]), changeAppTools((l) => [...l, "Grep"])]);
  expect(server).toEqual(["Read", "Bash", "Grep"]);
  expect(usePermissions.getState().appTools).toEqual(server);
});

it("goes on after a change that failed", async () => {
  vi.mocked(api.settings.setAutoAllowTools).mockRejectedValueOnce(new Error("offline"));
  const { changeAppTools } = usePermissions.getState();
  const failed = changeAppTools((l) => [...l, "Bash"]);
  const next = changeAppTools((l) => [...l, "Grep"]);
  await expect(failed).rejects.toThrow("offline");
  await next;
  expect(server).toEqual(["Read", "Grep"]);
});
