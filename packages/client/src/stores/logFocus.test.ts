import { afterEach, describe, expect, it } from "vitest";
import { openRequestLog, useLogFocus } from "./logFocus.js";
import { useLayout } from "./layout.js";
import { useView } from "./view.js";

afterEach(() => useLogFocus.getState().taken());

describe("opening the log on one request", () => {
  it("goes to Server log, out from under whatever covered it on a phone", () => {
    useLayout.setState({ leftOpen: true, pane: "run" });
    useView.setState({ view: "chat", overlay: "mcp" });
    openRequestLog("3f9a2b1c0d");
    expect(useView.getState()).toMatchObject({ view: "app-settings", appSection: "logs", overlay: null });
    expect(useLayout.getState()).toMatchObject({ leftOpen: false, pane: "chat" });
    expect(useLogFocus.getState().reqId).toBe("3f9a2b1c0d");
  });
});
