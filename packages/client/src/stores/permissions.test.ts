import { afterEach, describe, expect, it } from "vitest";
import { useLayout } from "./layout.js";
import { openPermissions, usePermissions } from "./permissions.js";
import { useView } from "./view.js";

afterEach(() => usePermissions.getState().taken());

describe("opening the Permissions page", () => {
  it("comes out from under whatever covered it on a phone", () => {
    useLayout.setState({ leftOpen: true, pane: "run" });
    useView.setState({ view: "chat", overlay: "mcp" });
    openPermissions({ kind: "check", modeId: "edit", tool: "Bash" });
    expect(useView.getState()).toMatchObject({ view: "app-settings", appSection: "permissions", overlay: null });
    expect(useLayout.getState()).toMatchObject({ leftOpen: false, pane: "chat" });
    expect(usePermissions.getState().focus).toEqual({ kind: "check", modeId: "edit", tool: "Bash" });
  });

  // The settings page skips its phone index only while a focus is waiting, so an
  // opening that left none would drop the reader on a list of every section.
  it("leaves something waiting even when it points at nothing in particular", () => {
    openPermissions();
    expect(usePermissions.getState().focus).not.toBeNull();
  });
});
