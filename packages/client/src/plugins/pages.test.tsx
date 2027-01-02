import { beforeEach, describe, expect, it } from "vitest";
import { GLOBAL_PROJECT_ID, drawSidebarGroups, readSidebarLayout, type PageDef, type SidebarLayout } from "@dispatch/shared";
import { allControls, controlsFor, pressControl } from "../lib/controls.js";
import { isFullWindow } from "../lib/fullWindow.js";
import { useChats } from "../stores/chats.js";
import { shownGroup, useSidebarGroups } from "../stores/sidebarGroups.js";
import { leaveAppSettings, openAppSettings, setView, useView } from "../stores/view.js";
import { projectRefOf, registerPage, shownCount } from "./pages.js";
import { resetSlots, useSlots } from "./slots.js";

const page = (more: Partial<PageDef> = {}): PageDef => ({ id: "todos", label: "To-do", icon: () => null, render: () => null, ...more });

/** What the hooks give a component, read the way they read it. */
const all = () => allControls(useSlots.getState().pages);
const ids = (projectId = "p1") => controlsFor(projectId, all()).map((c) => c.id);
const control = (id: string) => all().find((c) => c.id === id)!;
const view = () => useView.getState().view;

beforeEach(() => {
  useChats.setState({ activeChatId: "c1" });
  resetSlots();
  useView.setState({ view: "chat", settingsReturn: "chat" });
  useSidebarGroups.setState({ open: "chats", opened: null });
});

describe("registering a page", () => {
  it("adds a control after the built-ins, under the plugin's id, until it is taken back", () => {
    const before = ids();
    const off = registerPage("hello", page());
    expect(ids()).toEqual([...before, "hello:todos"]);
    off();
    expect(ids()).toEqual(before);
  });

  it("tells whoever is listening: a plugin loads after the sidebar and the editor are drawn", () => {
    let heard = 0;
    const stop = useSlots.subscribe(() => heard++);
    const off = registerPage("hello", page());
    off();
    stop();
    expect(heard).toBe(2);
  });

  it("refuses the same id twice from one plugin, and not from two", () => {
    registerPage("a", page());
    registerPage("b", page());
    expect(() => registerPage("a", page())).toThrow(/"a:todos" is already registered/);
  });

  it("refuses an element for an icon, and says what it wants", () => {
    expect(() => registerPage("a", page({ icon: (<i />) as unknown as PageDef["icon"] }))).toThrow(/icon must be a component/);
    expect(ids()).not.toContain("a:todos");
  });

  it("keeps a page's control the same object when another page arrives", () => {
    registerPage("a", page());
    const first = control("a:todos");
    registerPage("b", page());
    expect(control("a:todos")).toBe(first);
  });

  it("leaves one that needs a repo out of the global project", () => {
    registerPage("a", page({ needsRepo: true }));
    registerPage("b", page());
    expect(ids()).toEqual(expect.arrayContaining(["a:todos", "b:todos"]));
    expect(ids(GLOBAL_PROJECT_ID)).toContain("b:todos");
    expect(ids(GLOBAL_PROJECT_ID)).not.toContain("a:todos");
  });

  it("is found in the palette by its description, its keywords and its plugin", () => {
    registerPage("hello", page({ description: "a list", keywords: "checklist" }));
    const { palette } = control("hello:todos");
    expect(palette.subtitle("App")).toBe("a list");
    expect(palette.keywords).toContain("checklist");
    expect(palette.keywords).toContain("hello");
  });
});

describe("a page on screen", () => {
  it("opens beside the sidebar, and a second press goes back to the chat", () => {
    registerPage("hello", page());
    pressControl(control("hello:todos"));
    expect(view()).toBe("plugin:hello:todos");
    expect(isFullWindow(view())).toBe(false);
    pressControl(control("hello:todos"));
    expect(view()).toBe("chat");
  });

  it("goes back to the chat when its registration goes", () => {
    const off = registerPage("hello", page());
    pressControl(control("hello:todos"));
    off();
    expect(view()).toBe("chat");
  });

  it("is not what closing the app settings returns to, once it is gone", () => {
    const off = registerPage("hello", page());
    pressControl(control("hello:todos"));
    openAppSettings();
    off();
    expect(view()).toBe("app-settings");
    leaveAppSettings();
    expect(view()).toBe("chat");
  });

  it("stays when another page goes, or when an old registration is taken back twice", () => {
    const off = registerPage("hello", page());
    const other = registerPage("other", page());
    off();
    registerPage("hello", page());
    setView("plugin:hello:todos");
    off();
    other();
    expect(view()).toBe("plugin:hello:todos");
    expect(ids()).toContain("hello:todos");
  });
});

describe("a layout with a plugin's page in it", () => {
  const LAYOUT = readSidebarLayout({
    groups: [{ id: "g-mine", label: "Mine", controls: ["hello:todos"] }, "controls", "apps", "chats"],
    defaultOpen: "g-mine",
  })!;
  const drawn = (layout: SidebarLayout | undefined = LAYOUT) => drawSidebarGroups(layout, controlsFor("p1", all()), true);
  const open = () => shownGroup(useSidebarGroups.getState(), drawn(), LAYOUT.defaultOpen);

  it("opens the default group when the page that fills it arrives", () => {
    expect(drawn().map((g) => g.id)).not.toContain("g-mine");
    expect(open()).toBe("chats");
    registerPage("hello", page());
    expect(open()).toBe("g-mine");
  });

  it("does not, once somebody has opened another group", () => {
    useSidebarGroups.getState().openGroup("controls");
    registerPage("hello", page());
    expect(open()).toBe("controls");
  });

  it("puts one nobody has placed at the end of Controls", () => {
    registerPage("new", page());
    expect(drawn().find((g) => g.id === "controls")!.controls.at(-1)!.id).toBe("new:todos");
    expect(drawn(undefined).find((g) => g.id === "controls")!.controls.at(-1)!.id).toBe("new:todos");
  });
});

it("gives the plugin the repo of a project that has one, and nothing else of the row", () => {
  const row = { id: "p1", name: "App", repoPath: "/repo", worktreeRoot: "/trees" };
  expect(projectRefOf(row)).toEqual({ id: "p1", name: "App", repoPath: "/repo" });
  expect(projectRefOf({ ...row, id: GLOBAL_PROJECT_ID })).toEqual({ id: GLOBAL_PROJECT_ID, name: "App" });
});

it("shows a count only when it is a whole number above zero", () => {
  expect(shownCount(3)).toBe(3);
  for (const bad of [0, -1, 1.5, NaN, Infinity, "3", {}, null, undefined, Promise.resolve(3)]) expect(shownCount(bad)).toBeUndefined();
});
