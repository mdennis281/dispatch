import { afterEach, describe, expect, it } from "vitest";
import { openRequestLog, useLogFocus } from "./logFocus.js";
import { useLayout } from "./layout.js";
import { useView } from "./view.js";

afterEach(() => useLogFocus.getState().taken());

describe("opening the log on one request", () => {
  it("goes to Server log, out from under an overlay, leaving the phone where it was", () => {
    useLayout.setState({ leftOpen: true, pane: "run" });
    useView.setState({ view: "chat", overlay: "processes" });
    openRequestLog("3f9a2b1c0d");
    expect(useView.getState()).toMatchObject({ view: "app-settings", appSection: "logs", overlay: null });
    // Neither is drawn under settings, so both are kept for the way back.
    expect(useLayout.getState()).toMatchObject({ leftOpen: true, pane: "run" });
    expect(useLogFocus.getState().reqId).toBe("3f9a2b1c0d");
  });
});
