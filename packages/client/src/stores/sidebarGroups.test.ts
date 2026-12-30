import { beforeEach, describe, expect, it, vi } from "vitest";

const saved = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => saved.get(k) ?? null,
  setItem: (k: string, v: string) => void saved.set(k, v),
});

const fresh = async () => {
  vi.resetModules();
  return import("./sidebarGroups.js");
};

beforeEach(() => saved.clear());

describe("the sidebar's open group", () => {
  it("is Chats until somebody opens another", async () => {
    expect((await fresh()).useSidebarGroups.getState().open).toBe("chats");
  });

  it("is remembered across a reload", async () => {
    (await fresh()).useSidebarGroups.getState().openGroup("controls");
    expect((await fresh()).useSidebarGroups.getState().open).toBe("controls");
  });

  it("falls back to Chats for a group this build does not have", async () => {
    saved.set("dispatch:sidebar-group", "my-group");
    expect((await fresh()).useSidebarGroups.getState().open).toBe("chats");
  });

  it("shows Chats where there are no Apps, and keeps Apps for where there are", async () => {
    const { shownGroup, useSidebarGroups } = await fresh();
    useSidebarGroups.getState().openGroup("apps");
    const { open } = useSidebarGroups.getState();
    expect(shownGroup(open, ["controls", "chats"])).toBe("chats");
    expect(shownGroup(open, ["controls", "apps", "chats"])).toBe("apps");
  });
});
