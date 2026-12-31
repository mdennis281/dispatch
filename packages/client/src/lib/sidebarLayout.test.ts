import { beforeEach, describe, expect, it } from "vitest";
import { GLOBAL_PROJECT_ID, readSidebarLayout, type Project } from "@dispatch/shared";
import { useProjects } from "../stores/projects.js";
import { useSettings } from "../stores/settings.js";
import { sidebarLayout } from "./sidebarLayout.js";

const APP = readSidebarLayout({ groups: [], hidden: ["metrics"], defaultOpen: "controls" })!;
const OWN = readSidebarLayout({ groups: ["chats"] })!;
const project = (id: string, sidebar?: typeof OWN) => ({ id, name: id, subApps: [], sidebar }) as unknown as Project;

const inForce = (activeProjectId: string | null, app: typeof APP | undefined = APP) => {
  useSettings.getState().apply({ sidebar: app });
  useProjects.setState({ activeProjectId });
  return sidebarLayout();
};

beforeEach(() => {
  // The global project's row never has a layout from its config; this one is to show it would not count.
  useProjects.setState({ projects: [project("own", OWN), project("plain"), project(GLOBAL_PROJECT_ID, OWN)] });
});

describe("the layout in force", () => {
  it("is the app's for a project without one, and for the global project", () => {
    expect(inForce("plain")).toBe(APP);
    expect(inForce(GLOBAL_PROJECT_ID)).toBe(APP);
    expect(inForce(null)).toBe(APP);
  });

  it("is the project's where there is one, with nothing of the app's in it", () => {
    expect(inForce("own")).toBe(OWN);
    expect(inForce("own")).not.toHaveProperty("defaultOpen");
  });

  it("is the built-in one when neither has any", () => {
    useSettings.getState().apply({});
    useProjects.setState({ activeProjectId: "plain" });
    expect(sidebarLayout()).toBeUndefined();
  });
});
