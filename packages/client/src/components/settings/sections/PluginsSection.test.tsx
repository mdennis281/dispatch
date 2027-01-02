/**
 * What the plugin card offers somebody who may not manage plugins. The server refuses
 * them whatever this shows (routes/plugins.ts, since #633); what is asserted here is that
 * the page stops inviting the refusal, and still says how the plugin is set up.
 */
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { PluginInfo } from "@dispatch/shared";
import { hasOwnerAccess } from "../../../stores/ownerAccess.js";
import { PluginCard } from "./PluginsSection.js";

const plugin = {
  id: "remote-host",
  name: "Remote host",
  version: "1.2.0",
  dir: "/plugins/remote-host",
  origin: "url",
  source: {
    type: "git", cloneUrl: "https://example.com/o/r.git", url: "https://example.com/o/r", sha: "a".repeat(40),
    ref: "main", refKind: "branch", subdir: "", installedAt: 1,
  },
  autoUpdate: "notify",
  enabled: true,
  status: "active",
  capabilities: ["terminals"],
  settings: { region: "eu" },
  settingsSchema: { type: "object", properties: { region: { type: "string", title: "Region" } } },
  oauth: [{ name: "main", connected: false }],
  pendingCleanups: { count: 1, chats: ["c1"], attempts: 3, oldestAt: 1, nextAt: 2 },
} as unknown as PluginInfo;

const card = (canManage: boolean, over: Partial<PluginInfo> = {}) =>
  renderToStaticMarkup(
    <PluginCard plugin={{ ...plugin, ...over }} all={[plugin]} canManage={canManage} onChange={() => {}} onCheck={() => {}} onRemoved={() => {}} />,
  );

/** Every control only the owner's requests are answered for. */
const OWNER_CONTROLS = ["Open folder", "Check for updates", "Uninstall", "Connect<", "Retry now", "Forget", "Notify"];

describe("PluginCard", () => {
  it("offers the owner everything", () => {
    const html = card(true);
    for (const label of OWNER_CONTROLS) expect(html).toContain(label);
    expect(html).not.toMatch(/<fieldset[^>]* disabled=""/);
    expect(html).not.toMatch(/role="switch"[^>]* disabled=""/);
  });

  it("offers anyone else none of it, and still shows the state", () => {
    const html = card(false);
    for (const label of OWNER_CONTROLS) expect(html).not.toContain(label);
    expect(html).toMatch(/<fieldset[^>]* disabled=""/);
    expect(html).toMatch(/role="switch"[^>]* disabled=""/);
    for (const state of ["Remote host", "v1.2.0", "Active", "Region", "eu", "Not connected", "1 chat cleanup"]) {
      expect(html).toContain(state);
    }
  });

  it("offers the owner an installed update, and says what became of one that did not start", () => {
    const ready = { updateReady: { version: "2.0.0" }, needsRestart: true };
    expect(card(true, ready)).toMatch(/v2\.0\.0 is installed\..*v1\.2\.0 keeps running until you apply it\..*Apply now/);
    expect(card(true, { ...ready, autoUpdate: "auto" })).toContain("or until nothing is using the plugin");
    expect(card(true, ready)).not.toContain("Switch it off and on");
    expect(card(false, ready)).toContain("v2.0.0 is installed.");
    expect(card(false, ready)).not.toContain("Apply now");
    expect(card(true, { updateError: "boom" })).toContain("The update did not start: boom. v1.2.0 is running again.");
  });

  it("offers only Uninstall for one whose files are gone", () => {
    const error = "Uninstalled, but not everything it left behind was removed";
    const html = card(true, {
      status: "uninstalled", error, enabled: false, origin: "unknown",
      capabilities: [], settings: {}, settingsSchema: undefined, oauth: undefined, pendingCleanups: undefined,
    });
    for (const s of ["Uninstall unfinished", error, "Uninstall</"]) expect(html).toContain(s);
    for (const s of ["Open folder", plugin.dir, "Source unknown", "declares no capabilities"]) expect(html).not.toContain(s);
    expect(html).toMatch(/role="switch"[^>]* disabled=""/);
  });

  it("says how to edit a setting the form cannot, and that saving works, only to somebody who may", () => {
    const listOnly = { settingsSchema: { type: "object", properties: { hosts: { type: "array" } } } } as Partial<PluginInfo>;
    expect(card(true, listOnly)).toContain("Not editable here (hosts)");
    // Not an empty box either.
    expect(card(false, listOnly)).not.toContain("plugin-settings-form");
    const refused = { settingsErrors: ["region: must be a string"] };
    expect(card(true, refused)).toContain("saving other keys still works");
    expect(card(false, refused)).toContain("region: must be a string");
    expect(card(false, refused)).not.toContain("saving other keys");
  });
});

describe("hasOwnerAccess", () => {
  const as = (enabled: boolean, owner?: boolean) =>
    hasOwnerAccess({
      status: { enabled },
      user: owner === undefined ? null : { owner },
    } as unknown as Parameters<typeof hasOwnerAccess>[0]);

  it("is the owner, or the one local person when sign-in is off", () => {
    expect(as(true, true)).toBe(true);
    expect(as(true, false)).toBe(false);
    expect(as(true)).toBe(false);
    expect(as(false)).toBe(true);
  });
});
