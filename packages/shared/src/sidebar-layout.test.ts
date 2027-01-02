import { describe, expect, it } from "vitest";
import * as z from "zod";
import {
  BUILTIN_SIDEBAR_LAYOUT,
  drawSidebarGroups,
  hasHomePage,
  landsOnHome,
  readSidebarLayout,
  SidebarLayoutSchema,
  type SidebarLayout,
} from "./sidebar-layout.js";

const REGISTRY = ["settings", "workspace", "memory", "git"].map((id) => ({ id }));

/** `controls: settings workspace | chats` — the drawn groups, short enough to compare whole. */
const drawn = (layout: SidebarLayout | undefined, controls = REGISTRY, hasApps = true): string =>
  drawSidebarGroups(layout, controls, hasApps)
    .map((g) => (g.controls.length ? `${g.id}: ${g.controls.map((c) => c.id).join(" ")}` : g.id))
    .join(" | ");
const read = (raw: unknown): SidebarLayout => {
  const layout = readSidebarLayout(raw);
  if (!layout) throw new Error("not a layout");
  return layout;
};

const CUSTOM = {
  groups: [
    { id: "chats" },
    { id: "g1", label: "Repo", controls: ["git", "memory"] },
    { id: "controls", label: "Everything else", controls: ["workspace"] },
    { id: "apps" },
  ],
  hidden: [],
  defaultOpen: "g1",
};

describe("drawSidebarGroups", () => {
  it("draws the built-in groups when nobody has arranged any", () => {
    expect(drawn(undefined)).toBe("home | controls: settings workspace memory git | apps | chats");
  });

  it("follows a layout's order, and puts what it does not mention at the end of Controls", () => {
    expect(drawn(read(CUSTOM))).toBe("home | chats | g1: git memory | controls: workspace settings | apps");
    expect(drawSidebarGroups(read(CUSTOM), REGISTRY, true).map((g) => g.label)).toEqual(["Home", "Chats", "Repo", "Everything else", "Apps"]);
  });

  it("shows a control registered later, in the registry's order", () => {
    expect(drawn(read(CUSTOM), [...REGISTRY, { id: "ci" }, { id: "acme:board" }])).toBe(
      "home | chats | g1: git memory | controls: workspace settings ci acme:board | apps",
    );
  });

  it("does not draw a hidden control, wherever it would have been", () => {
    expect(drawn(read({ groups: [], hidden: ["memory", "git"] }))).toBe("home | controls: settings workspace | apps | chats");
  });

  it("keeps an id with no control behind it and does not draw it", () => {
    const layout = read({ groups: [{ id: "g1", label: "Board", controls: ["acme:board", "git"] }] });
    expect(layout.groups.find((g) => g.id === "g1")!.controls).toEqual(["acme:board", "git"]);
    expect(drawn(layout)).toBe("home | controls: settings workspace memory | g1: git | apps | chats");
    expect(drawn(layout, [...REGISTRY, { id: "acme:board" }])).toBe(
      "home | controls: settings workspace memory | g1: acme:board git | apps | chats",
    );
  });

  it("does not draw a group with nothing in it, Controls included", () => {
    const layout = read({ groups: [{ id: "empty", label: "Empty" }, { id: "gone", controls: ["acme:board"] }, { id: "g1", controls: REGISTRY.map((c) => c.id) }] });
    expect(drawn(layout)).toBe("home | g1: settings workspace memory git | apps | chats");
  });

  it("has no Apps where they are hidden or there is no repo, and Chats always", () => {
    const hidden = read({ groups: [{ id: "apps", hidden: true }, { id: "chats", hidden: true }] });
    expect(drawn(hidden)).toBe("home | controls: settings workspace memory git | chats");
    expect(drawn(undefined, REGISTRY, false)).toBe("controls: settings workspace memory git | chats");
    expect(drawn(undefined, [])).toBe("home | apps | chats");
  });
});

describe("readSidebarLayout", () => {
  it("returns a sound layout as it is, and reading it twice changes nothing", () => {
    const once = read(CUSTOM);
    expect(once).toEqual({
      groups: [
        { id: "home", label: "Home", controls: [] },
        { id: "chats", label: "Chats", controls: [] },
        { id: "g1", label: "Repo", controls: ["git", "memory"] },
        { id: "controls", label: "Everything else", controls: ["workspace"] },
        { id: "apps", label: "Apps", controls: [] },
      ],
      hidden: [],
      defaultOpen: "g1",
    });
    // As text: the settings page and the project sync both compare layouts that way.
    expect(JSON.stringify(read(once))).toBe(JSON.stringify(once));
    expect(read(BUILTIN_SIDEBAR_LAYOUT)).toEqual(BUILTIN_SIDEBAR_LAYOUT);
  });

  it.each([null, undefined, "controls", 7, true, [], ["chats"], {}, { grops: [] }, { groups: "chats" }, { groups: null }])(
    "says %j is no layout at all",
    (raw) => expect(readSidebarLayout(raw)).toBeUndefined(),
  );

  it("puts back Controls, Apps and Chats when they are missing", () => {
    expect(drawn(read({ groups: [] }))).toBe("home | controls: settings workspace memory git | apps | chats");
    expect(drawn(read({ groups: [{ id: "g1", controls: ["git"] }] }))).toBe("home | controls: settings workspace memory | g1: git | apps | chats");
    expect(drawn(read({ groups: [{ id: "chats" }] }))).toBe("home | controls: settings workspace memory git | chats | apps");
  });

  it("makes one group of two with the same id, and loses none of their controls", () => {
    const layout = read({ groups: [{ id: "g1", label: "First", controls: ["git"] }, { id: "chats" }, { id: "g1", label: "Second", controls: ["memory"] }, { id: "chats" }] });
    expect(drawn(layout)).toBe("home | controls: settings workspace | g1: git memory | chats | apps");
    expect(layout.groups.find((g) => g.id === "g1")!.label).toBe("First");
  });

  it("keeps a control in one place: the first group it is in, unless it is hidden", () => {
    const layout = read({
      groups: [{ id: "a", controls: ["git", "git", "memory"] }, { id: "b", controls: ["git", "workspace"] }],
      hidden: ["memory", "memory"],
    });
    expect(layout.hidden).toEqual(["memory"]);
    expect(drawn(layout)).toBe("home | controls: settings | a: git | b: workspace | apps | chats");
  });

  it("does not put controls in Chats or Apps: they turn up in Controls", () => {
    expect(drawn(read({ groups: [{ id: "chats", controls: ["git"] }, { id: "apps", controls: ["memory"] }] }))).toBe(
      "home | controls: settings workspace memory git | chats | apps",
    );
  });

  it("names Chats and Apps itself, and falls back to a group's id for a name", () => {
    const labels = read({ groups: [{ id: "chats", label: "Talk" }, { id: "apps", label: "Run" }, { id: "g1", label: "  " }, { id: "controls", label: "" }] }).groups.map((g) => g.label);
    expect(labels).toEqual(["Home", "Chats", "Apps", "g1", "Controls"]);
  });

  it("reads what people write by hand: bare ids, numbers, stray spaces", () => {
    const layout = read({ groups: ["chats", { id: 1, label: 2026, controls: [" git ", 5] }], defaultOpen: 1 });
    expect(layout.groups.map((g) => [g.id, g.label, ...g.controls])).toEqual([["home", "Home"], ["controls", "Controls"], ["chats", "Chats"], ["1", "2026", "git", "5"], ["apps", "Apps"]]);
    expect(layout.defaultOpen).toBe("1");
  });

  it("skips what it cannot read and keeps the rest, with an id made up where there is none", () => {
    const layout = read({ groups: [null, 5.5, [], { label: "No id", controls: ["git", null, {}, ["memory"]] }, { id: "g1", controls: "git" }], hidden: "memory" });
    expect(layout.groups.map((g) => `${g.id}/${g.label}`)).toContain("group-4/No id");
    expect(layout.groups.find((g) => g.id === "group-4")!.controls).toEqual(["git"]);
    expect(layout.hidden).toEqual([]);
  });

  it("forgets a default group that is not in the layout, and keeps one that is only hidden", () => {
    expect(read({ groups: [], defaultOpen: "g9" })).not.toHaveProperty("defaultOpen");
    expect(read({ groups: [{ id: "apps", hidden: true }], defaultOpen: "apps" }).defaultOpen).toBe("apps");
  });

  it("treats an id that is a property of every object as any other id", () => {
    const layout = read({ groups: [{ id: "constructor", controls: ["git"] }, { id: "toString" }] });
    expect(layout.groups.find((g) => g.id === "constructor")).toEqual({ id: "constructor", label: "constructor", controls: ["git"] });
  });
});

describe("the Home page", () => {
  it("is in every layout, a saved one from before it included, and can be moved", () => {
    expect(hasHomePage(undefined)).toBe(true);
    // Nothing a reader makes: it adds the group. But no header would mean no way back to the page.
    expect(hasHomePage({ groups: [], hidden: [] })).toBe(false);
    expect(read(CUSTOM).groups[0]!.id).toBe("home");
    expect(drawn(read({ groups: ["chats", "home"] }))).toBe("controls: settings workspace memory git | chats | home | apps");
  });

  it("is what a project switch opens, unless it is hidden or the layout says otherwise", () => {
    expect(landsOnHome(undefined)).toBe(true);
    expect(landsOnHome(read(CUSTOM))).toBe(true);
    const off = read({ groups: [{ id: "home", hidden: true }] });
    expect([hasHomePage(off), landsOnHome(off)]).toEqual([false, false]);
    expect(drawn(off)).toBe("controls: settings workspace memory git | apps | chats");
    const chat = read({ landing: "chat" });
    expect([hasHomePage(chat), landsOnHome(chat)]).toEqual([true, false]);
  });

  it("keeps only a landing it knows", () => {
    expect(read({ groups: [], landing: "home" })).not.toHaveProperty("landing");
    expect(readSidebarLayout({ landing: "nowhere" })).toBeUndefined();
  });
});

describe("SidebarLayoutSchema", () => {
  const Host = z.object({ name: z.string(), sidebar: SidebarLayoutSchema.optional() });

  it("never fails the file it is in", () => {
    for (const sidebar of ["nonsense", 5, null, [], { groups: { a: 1 } }]) {
      const out = Host.parse({ name: "x", sidebar });
      expect(out.name).toBe("x");
      expect(out.sidebar).toBeUndefined();
    }
  });

  it("adds nothing where there is none", () => {
    expect(Object.keys(Host.parse({ name: "x" }))).toEqual(["name"]);
  });
});
