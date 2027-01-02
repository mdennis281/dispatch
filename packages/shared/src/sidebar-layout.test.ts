import { describe, expect, it } from "vitest";
import * as z from "zod";
import {
  BUILTIN_SIDEBAR_LAYOUT,
  drawSidebarGroups,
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
    expect(drawn(undefined)).toBe("controls: settings workspace memory git | apps | chats");
  });

  it("follows a layout's order, and puts what it does not mention at the end of Controls", () => {
    expect(drawn(read(CUSTOM))).toBe("chats | g1: git memory | controls: workspace settings | apps");
    expect(drawSidebarGroups(read(CUSTOM), REGISTRY, true).map((g) => g.label)).toEqual(["Chats", "Repo", "Everything else", "Apps"]);
  });

  it("shows a control registered later, in the registry's order", () => {
    expect(drawn(read(CUSTOM), [...REGISTRY, { id: "ci" }, { id: "acme:board" }])).toBe(
      "chats | g1: git memory | controls: workspace settings ci acme:board | apps",
    );
  });

  it("does not draw a hidden control, wherever it would have been", () => {
    expect(drawn(read({ groups: [], hidden: ["memory", "git"] }))).toBe("controls: settings workspace | apps | chats");
  });

  it("keeps an id with no control behind it and does not draw it", () => {
    const layout = read({ groups: [{ id: "g1", label: "Board", controls: ["acme:board", "git"] }] });
    expect(layout.groups.find((g) => g.id === "g1")!.controls).toEqual(["acme:board", "git"]);
    expect(drawn(layout)).toBe("controls: settings workspace memory | g1: git | apps | chats");
    expect(drawn(layout, [...REGISTRY, { id: "acme:board" }])).toBe(
      "controls: settings workspace memory | g1: acme:board git | apps | chats",
    );
  });

  it("does not draw a group with nothing in it, Controls included", () => {
    const layout = read({ groups: [{ id: "empty", label: "Empty" }, { id: "gone", controls: ["acme:board"] }, { id: "g1", controls: REGISTRY.map((c) => c.id) }] });
    expect(drawn(layout)).toBe("g1: settings workspace memory git | apps | chats");
  });

  it("has no Apps where they are hidden or there is no repo, and Chats always", () => {
    const hidden = read({ groups: [{ id: "apps", hidden: true }, { id: "chats", hidden: true }] });
    expect(drawn(hidden)).toBe("controls: settings workspace memory git | chats");
    expect(drawn(undefined, REGISTRY, false)).toBe("controls: settings workspace memory git | chats");
    expect(drawn(undefined, [])).toBe("apps | chats");
  });
});

describe("readSidebarLayout", () => {
  it("returns a sound layout as it is, and reading it twice changes nothing", () => {
    const once = read(CUSTOM);
    expect(once).toEqual({
      groups: [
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
    expect(drawn(read({ groups: [] }))).toBe("controls: settings workspace memory git | apps | chats");
    expect(drawn(read({ groups: [{ id: "g1", controls: ["git"] }] }))).toBe("controls: settings workspace memory | g1: git | apps | chats");
    expect(drawn(read({ groups: [{ id: "chats" }] }))).toBe("controls: settings workspace memory git | chats | apps");
  });

  it("makes one group of two with the same id, and loses none of their controls", () => {
    const layout = read({ groups: [{ id: "g1", label: "First", controls: ["git"] }, { id: "chats" }, { id: "g1", label: "Second", controls: ["memory"] }, { id: "chats" }] });
    expect(drawn(layout)).toBe("controls: settings workspace | g1: git memory | chats | apps");
    expect(layout.groups.find((g) => g.id === "g1")!.label).toBe("First");
  });

  it("keeps a control in one place: the first group it is in, unless it is hidden", () => {
    const layout = read({
      groups: [{ id: "a", controls: ["git", "git", "memory"] }, { id: "b", controls: ["git", "workspace"] }],
      hidden: ["memory", "memory"],
    });
    expect(layout.hidden).toEqual(["memory"]);
    expect(drawn(layout)).toBe("controls: settings | a: git | b: workspace | apps | chats");
  });

  it("does not put controls in Chats or Apps: they turn up in Controls", () => {
    expect(drawn(read({ groups: [{ id: "chats", controls: ["git"] }, { id: "apps", controls: ["memory"] }] }))).toBe(
      "controls: settings workspace memory git | chats | apps",
    );
  });

  it("names Chats and Apps itself, and falls back to a group's id for a name", () => {
    const labels = read({ groups: [{ id: "chats", label: "Talk" }, { id: "apps", label: "Run" }, { id: "g1", label: "  " }, { id: "controls", label: "" }] }).groups.map((g) => g.label);
    expect(labels).toEqual(["Chats", "Apps", "g1", "Controls"]);
  });

  it("reads what people write by hand: bare ids, numbers, stray spaces", () => {
    const layout = read({ groups: ["chats", { id: 1, label: 2026, controls: [" git ", 5] }], defaultOpen: 1 });
    expect(layout.groups.map((g) => [g.id, g.label, ...g.controls])).toEqual([["controls", "Controls"], ["chats", "Chats"], ["1", "2026", "git", "5"], ["apps", "Apps"]]);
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
  const WITH_HOME = [{ id: "home" }, ...REGISTRY];

  it("is what a project switch opens, unless its control is hidden or the layout says otherwise", () => {
    expect(landsOnHome(undefined)).toBe(true);
    expect(landsOnHome(read(CUSTOM))).toBe(true);
    expect(landsOnHome(read({ hidden: ["home"] }))).toBe(false);
    expect(landsOnHome(read({ landing: "chat" }))).toBe(false);
  });

  it("keeps only a landing it knows", () => {
    expect(read({ groups: [], landing: "home" })).not.toHaveProperty("landing");
    expect(readSidebarLayout({ landing: "nowhere" })).toBeUndefined();
  });

  it("is first in Controls where it was a group, which goes", () => {
    // As the editor saved them: every control placed.
    const saved = { groups: [{ id: "home", label: "Home", controls: [] }, { id: "controls", controls: ["settings", "git"] }, { id: "g1", controls: ["memory"] }], hidden: ["workspace"], defaultOpen: "home" };
    const layout = read(saved);
    expect(drawn(layout, WITH_HOME)).toBe("controls: home settings git | g1: memory | apps | chats");
    expect(layout).not.toHaveProperty("defaultOpen");
    expect(JSON.stringify(read(layout))).toBe(JSON.stringify(layout));
    expect(drawn(read({ groups: ["chats", "home"] }), WITH_HOME)).toBe("controls: home settings workspace memory git | chats | apps");
  });

  it("stays off where that group was hidden", () => {
    const layout = read({ groups: [{ id: "home", hidden: true }] });
    expect(landsOnHome(layout)).toBe(false);
    expect(drawn(layout, WITH_HOME)).toBe("controls: settings workspace memory git | apps | chats");
  });

  it("stays where somebody has put it, in a group of that name too", () => {
    expect(drawn(read({ groups: ["home", { id: "g1", controls: ["home"] }] }), WITH_HOME)).toBe("controls: settings workspace memory git | g1: home | apps | chats");
    expect(drawn(read({ groups: [{ id: "home", label: "Mine", controls: ["git"] }] }), WITH_HOME)).toBe("controls: home settings workspace memory | home: git | apps | chats");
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
