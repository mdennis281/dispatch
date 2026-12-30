import { beforeEach, describe, expect, it } from "vitest";
import { leaveAppSettings, openAppSettings, openProjectSettings, toggleAppSettings, useView, type AppView } from "./view.js";

const now = () => useView.getState().view;

beforeEach(() => useView.setState({ view: "chat", settingsReturn: "chat", appSection: "appearance" }));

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

  it("does nothing when asked to leave from somewhere else", () => {
    openProjectSettings("chat");
    leaveAppSettings();
    expect(useView.getState()).toMatchObject({ view: "project-settings", projectSection: "chat" });
  });
});
