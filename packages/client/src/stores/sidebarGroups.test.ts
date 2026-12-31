import { beforeEach, describe, expect, it, vi } from "vitest";
import { useProjects } from "./projects.js";
import { shownGroup, useSidebarGroups } from "./sidebarGroups.js";

const saved = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => saved.get(k) ?? null,
  setItem: (k: string, v: string) => void saved.set(k, v),
});

const KEY = "dispatch:sidebar-group";
const DRAWN = ["controls", "apps", "chats", "mine"].map((id) => ({ id }));

const shown = (defaultOpen?: string, drawn = DRAWN) => shownGroup(useSidebarGroups.getState(), drawn, defaultOpen);
const { openGroup } = useSidebarGroups.getState();
const switchTo = useProjects.getState().setActiveProject;

/** What this device has stored, read the way a page load reads it. */
const reload = async () => {
  vi.resetModules();
  const { open, opened } = (await import("./sidebarGroups.js")).useSidebarGroups.getState();
  useSidebarGroups.setState({ open, opened });
};

beforeEach(() => {
  saved.clear();
  useProjects.setState({ activeProjectId: null });
  useSidebarGroups.setState({ open: "chats", opened: null });
});

describe("the last group opened", () => {
  it("is Chats until somebody opens another", async () => {
    await reload();
    expect(shown()).toBe("chats");
  });

  it("is remembered across a reload and a project switch", async () => {
    openGroup("mine");
    await reload();
    expect(shown()).toBe("mine");
    switchTo("other");
    expect(shown()).toBe("mine");
  });

  it("is Chats where that group is not drawn, and is kept for where it is", () => {
    openGroup("apps");
    expect(shown(undefined, [{ id: "controls" }, { id: "chats" }])).toBe("chats");
    expect(shown()).toBe("apps");
  });
});

describe("a group the layout names", () => {
  it("is open on load, over the one opened last", async () => {
    openGroup("apps");
    await reload();
    expect(shown("mine")).toBe("mine");
  });

  it("gives way to what is opened, until the project is switched", () => {
    switchTo("a");
    openGroup("chats");
    expect(shown("mine")).toBe("chats");
    switchTo("b");
    expect(shown("mine")).toBe("mine");
    switchTo("a");
    expect(shown("mine")).toBe("mine");
  });

  it("does not become the one opened last", () => {
    openGroup("apps");
    switchTo("b");
    expect(shown("mine")).toBe("mine");
    expect(shown()).toBe("apps");
    expect(saved.get(KEY)).toBe("apps");
  });

  it("is Chats when it is not drawn", () => {
    useSidebarGroups.setState({ open: "apps" });
    expect(shown("gone")).toBe("chats");
  });
});
