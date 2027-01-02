import { describe, expect, it } from "vitest";
import { BUILTIN_SIDEBAR_LAYOUT, hasHomePage, landsOnHome, readSidebarLayout, type SidebarLayout } from "@dispatch/shared";
import * as edit from "./layoutEdits.js";

const CONTROLS = ["settings", "memory", "git"].map((id) => ({ id }));
const SAVED = readSidebarLayout({
  groups: [{ id: "chats" }, { id: "g1", label: "Repo", controls: ["git", "acme:board"] }, { id: "controls" }, { id: "apps" }],
  hidden: ["memory"],
  defaultOpen: "g1",
})!;
const LAYOUT = edit.placeAll(SAVED, CONTROLS);

const show = (l: SidebarLayout): string =>
  [...l.groups.map((g) => [g.id + (g.hidden ? " (hidden)" : ""), ...g.controls].join(" ")), `hidden: ${l.hidden.join(" ")}`].join(" | ");

describe("layout edits", () => {
  it("start with everything placed, and keep a control that is not there right now", () => {
    expect(show(LAYOUT)).toBe("home | chats | g1 git acme:board | controls settings | apps | hidden: memory");
    expect(show(edit.placeAll(undefined, CONTROLS))).toBe("home | controls settings memory git | apps | chats | hidden: ");
  });

  it("move a group, and leave it where there is nowhere to go", () => {
    expect(show(edit.moveGroup(LAYOUT, "g1", -1))).toBe("home | g1 git acme:board | chats | controls settings | apps | hidden: memory");
    expect(show(edit.moveGroup(LAYOUT, "g1", 1))).toBe("home | chats | controls settings | g1 git acme:board | apps | hidden: memory");
    expect(edit.moveGroup(LAYOUT, "home", -1)).toEqual(LAYOUT);
    expect(edit.moveGroup(LAYOUT, "apps", 1)).toEqual(LAYOUT);
  });

  it("add and rename a group", () => {
    const added = edit.addGroup(LAYOUT, "g2", "New group");
    expect(added.groups.at(-1)).toEqual({ id: "g2", label: "New group", controls: [] });
    expect(edit.renameGroup(added, "g2", "Ops").groups.at(-1)!.label).toBe("Ops");
  });

  it("delete a group: its controls go to Controls, and it is no longer the one to start on", () => {
    const next = edit.removeGroup(LAYOUT, "g1");
    expect(show(next)).toBe("home | chats | controls settings git acme:board | apps | hidden: memory");
    expect(next).not.toHaveProperty("defaultOpen");
    expect(edit.removeGroup(edit.addGroup(LAYOUT, "g2", "x"), "g2").defaultOpen).toBe("g1");
  });

  it("move a control within a group, to another, out of sight and back", () => {
    expect(show(edit.moveControl(LAYOUT, "git", 1))).toBe("home | chats | g1 acme:board git | controls settings | apps | hidden: memory");
    expect(edit.moveControl(LAYOUT, "git", -1)).toEqual(LAYOUT);
    expect(show(edit.placeControl(LAYOUT, "git", "controls"))).toBe("home | chats | g1 acme:board | controls settings git | apps | hidden: memory");
    expect(show(edit.hideControl(LAYOUT, "git"))).toBe("home | chats | g1 acme:board | controls settings | apps | hidden: memory git");
    expect(show(edit.placeControl(LAYOUT, "memory", "controls"))).toBe("home | chats | g1 git acme:board | controls settings memory | apps | hidden: ");
  });

  it("hide Apps, which cannot then be the group to start on, and show them", () => {
    const hidden = edit.setGroupHidden(edit.setDefaultOpen(LAYOUT, "apps"), "apps", true);
    expect(show(hidden)).toContain("apps (hidden)");
    expect(hidden).not.toHaveProperty("defaultOpen");
    expect(edit.setGroupHidden(edit.setGroupHidden(LAYOUT, "apps", true), "apps", false)).toEqual(LAYOUT);
  });

  it("turn Home off and on, and choose whether a switch lands on it", () => {
    const off = edit.setGroupHidden(LAYOUT, "home", true);
    expect([hasHomePage(off), landsOnHome(off)]).toEqual([false, false]);
    const stay = edit.setLanding(LAYOUT, false);
    expect([hasHomePage(stay), landsOnHome(stay)]).toEqual([true, false]);
    expect(JSON.stringify(readSidebarLayout(stay))).toBe(JSON.stringify(stay));
    expect(edit.setLanding(stay, true)).toEqual(LAYOUT);
  });

  it("never need repairing when read back", () => {
    for (const next of [LAYOUT, edit.removeGroup(LAYOUT, "g1"), edit.hideControl(LAYOUT, "git"), edit.setGroupHidden(LAYOUT, "apps", true), edit.addGroup(LAYOUT, "g2", "x")]) {
      expect(JSON.stringify(readSidebarLayout(next))).toBe(JSON.stringify(next));
    }
  });
});

describe("settle", () => {
  it("is what was saved once the edits come back to it", () => {
    const there = edit.moveControl(LAYOUT, "git", 1);
    expect(edit.settle(there, SAVED, CONTROLS)).toBe(there);
    expect(edit.settle(edit.moveControl(there, "git", -1), SAVED, CONTROLS)).toBe(SAVED);
  });

  it("is also what was saved when that says where a switch lands", () => {
    const saved = readSidebarLayout({ ...SAVED, defaultOpen: "chats", landing: "chat" })!;
    const there = edit.setDefaultOpen(edit.placeAll(saved, CONTROLS), "apps");
    expect(edit.settle(edit.setDefaultOpen(there, "chats"), saved, CONTROLS)).toBe(saved);
  });

  it("does not write the built-in layout out", () => {
    const builtin = edit.placeAll(undefined, CONTROLS);
    const away = edit.hideControl(builtin, "git");
    expect(edit.settle(away, undefined, CONTROLS)).toBe(away);
    expect(edit.settle(edit.placeControl(away, "git", "controls"), undefined, CONTROLS)).toBeUndefined();
    expect(edit.settle(builtin, BUILTIN_SIDEBAR_LAYOUT, CONTROLS)).toBe(BUILTIN_SIDEBAR_LAYOUT);
  });
});
