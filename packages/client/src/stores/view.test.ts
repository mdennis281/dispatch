import { useLayout } from "./layout.js";
import { beforeEach, describe, expect, it } from "vitest";
import { leaveAppSettings, openAppSettings, openProjectSettings, setView, toggleAppSettings, useView, type AppView } from "./view.js";

const now = () => useView.getState().view;

beforeEach(() => useView.setState({ view: "chat", settingsReturn: "chat", appSection: "appearance" }));

it("enters every page on its index, whatever the last one was on", () => {
  setView("mcp");
  useView.getState().setPageDetail(true);
  setView("mcp");
  expect(useView.getState().pageDetail).toBe(true);
  setView("app-settings");
  expect(useView.getState().pageDetail).toBe(false);
});

describe("app settings", () => {
  it("goes back to the view it was opened over, whichever that was", () => {
    for (const view of ["chat", "home", "git", "project-settings", "new-project"] as AppView[]) {
      useView.setState({ view });
      openAppSettings("logs");
      expect(useView.getState()).toMatchObject({ view: "app-settings", appSection: "logs" });
      leaveAppSettings();
      expect(now()).toBe(view);
    }
  });

  it("keeps the way back when a second deep link lands while it is open", () => {
    useView.setState({ view: "git" });
    openAppSettings();
    openAppSettings("permissions");
    expect(useView.getState().appSection).toBe("permissions");
    leaveAppSettings();
    expect(now()).toBe("git");
  });

  it("opens and leaves on the gear", () => {
    toggleAppSettings();
    expect(now()).toBe("app-settings");
    toggleAppSettings();
    expect(now()).toBe("chat");
  });

  // On a phone both are drawn over the main area, so a chat opened from settings
  // was hidden behind the list that settings had been opened from.
  it("keeps the phone's list and pane for the way back, and drops them for anywhere else", () => {
    const covered = { leftOpen: true, pane: "run" } as const;
    useLayout.setState(covered);
    openAppSettings();
    leaveAppSettings();
    expect(useLayout.getState()).toMatchObject(covered);
    openAppSettings();
    setView("chat");
    expect(useLayout.getState()).toMatchObject({ leftOpen: false, pane: "chat" });
  });

  it("does nothing when asked to leave from somewhere else", () => {
    openProjectSettings("chat");
    leaveAppSettings();
    expect(useView.getState()).toMatchObject({ view: "project-settings", projectSection: "chat" });
  });
});
