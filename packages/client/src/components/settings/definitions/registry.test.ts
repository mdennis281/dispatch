import { describe, expect, it } from "vitest";
import { listProviders } from "@dispatch/shared";
import { APP_SECTIONS } from "../appSections.js";
import { buildRegistry } from "./index.js";

const registry = buildRegistry(listProviders(), []);
const all = [...registry.values()].flatMap((s) =>
  s.groups.flatMap((g) => g.settings.map((def) => ({ section: s.section, def }))),
);

describe("settings registry", () => {
  it("gives every built-in section settings, and invents none", () => {
    expect([...registry.keys()].sort()).toEqual(APP_SECTIONS.map((s) => s.id).sort());
    for (const s of registry.values()) {
      expect(s.groups.flatMap((g) => g.settings).length, s.section).toBeGreaterThan(0);
    }
  });

  // The id is the DOM anchor a search hit scrolls to; two settings sharing one
  // would land the jump on the wrong row.
  it("has unique setting ids", () => {
    const ids = all.map((x) => x.def.id);
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
  });

  // A setting with nothing but a one-word label is one the search can only
  // find by that word — the reason the registry exists.
  it("describes every setting", () => {
    expect(all.filter((x) => !x.def.description?.trim()).map((x) => x.def.id)).toEqual([]);
  });

  it("gives each provider its own model and effort settings in Chat and Review", () => {
    for (const p of listProviders()) {
      const ids = all.map((x) => x.def.id);
      expect(ids).toContain(`chat.${p.id}.model`);
      expect(ids).toContain(`chat.${p.id}.effort`);
      expect(ids).toContain(`review.${p.id}.model`);
      expect(ids).toContain(`review.${p.id}.effort`);
    }
  });

  // What a viewer can touch is decided per setting now; these are the ones the
  // server lets a viewer write (or that never reach it). Notifications are
  // browser-scoped but write to the server too, so they stay locked.
  it("leaves only browser-local settings and the viewer's own sign-in viewer-editable", () => {
    const editable = all.filter(
      ({ def }) => def.viewerEditable ?? def.scope === "browser",
    );
    expect(new Set(editable.map((x) => x.section))).toEqual(
      new Set(["appearance", "keybinds", "storage", "auth", "permissions", "sidebar"]),
    );
    expect(editable.filter((x) => x.section === "storage").map((x) => x.def.id)).toEqual(["storage.survey"]);
    // The explanation and the check write nothing, and a viewer asks why too.
    // Modes open read-only for them.
    expect(editable.filter((x) => x.section === "permissions").map((x) => x.def.id)).toEqual(["permissions.how", "permissions.check", "permissions.modes"]);
  });
});
