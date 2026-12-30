/** What a reconnect does to the memory lists, which the sidebar counts and the Memory page shows. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectMemory } from "@dispatch/shared";

const list = vi.fn();
vi.mock("../lib/api.js", () => ({ api: { memory: { list: (projectId: string) => list(projectId) } } }));

const { useMemory } = await import("./memory.js");
const { loadProjectMemory } = await import("./projectLoads.js");

const row = (name: string) => ({ projectId: "p1", name }) as ProjectMemory;
const names = () => useMemory.getState().byProject.p1?.map((m) => m.name);

beforeEach(() => {
  list.mockReset();
  useMemory.setState({ byProject: {}, loaded: {} });
  useMemory.getState().setForProject("p1", [row("a"), row("b")]);
});

describe("a reconnect", () => {
  it("keeps the list up until the new one arrives, which then replaces it", async () => {
    useMemory.getState().forgetLoaded();
    let answer!: (rows: ProjectMemory[]) => void;
    list.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const read = loadProjectMemory("p1");
    expect(names()).toEqual(["a", "b"]);

    // "a" was deleted and "c" written while the tab was not listening.
    answer([row("c"), row("b")]);
    await read;
    expect(names()).toEqual(["b", "c"]);
    expect(useMemory.getState().loaded.p1).toBe(true);
  });

  it("asks for the list to be read again, and still does after a read that failed", async () => {
    useMemory.getState().forgetLoaded();
    list.mockRejectedValue(new Error("503"));
    await loadProjectMemory("p1");
    expect(names()).toEqual(["a", "b"]);
    expect(useMemory.getState().loaded.p1).toBeFalsy();
  });
});
