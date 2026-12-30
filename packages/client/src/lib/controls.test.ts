import { describe, expect, it } from "vitest";
import { GLOBAL_PROJECT_ID } from "@dispatch/shared";
import { commandScore } from "./fuzzy.js";
import { controlsFor, pressControl } from "./controls.js";
import { useLayout } from "../stores/layout.js";
import { useView } from "../stores/view.js";

const ids = (projectId: string | null) => controlsFor(projectId).map((c) => c.id);

/** The controls as the palette would list them for this query, best first. */
const ranked = (query: string) =>
  controlsFor("p1")
    .map((c) => ({ id: c.id, score: commandScore(query, `${c.label} ${c.palette.subtitle("App")} Navigate`, c.palette.keywords) ?? -1 }))
    .sort((a, b) => b.score - a.score)
    .map((r) => r.id);

describe("controlsFor", () => {
  it("lists every control, in the order they are drawn", () => {
    expect(ids("p1")).toEqual(["project-settings", "workspace", "mcp", "memory", "git", "ci", "files", "metrics"]);
  });

  it("leaves the repo-shaped ones out of the global project", () => {
    expect(ids(GLOBAL_PROJECT_ID)).toEqual(["project-settings", "workspace", "mcp", "memory", "metrics"]);
  });

  it("is the same list each time, so a selector may return it", () => {
    expect(controlsFor("p1")).toBe(controlsFor("p2"));
    expect(controlsFor(GLOBAL_PROJECT_ID)).toBe(controlsFor(GLOBAL_PROJECT_ID));
  });
});

describe("pressControl", () => {
  const files = controlsFor("p1").find((c) => c.id === "files")!;

  it("opens the page, and goes back to the chat from it", () => {
    useView.setState({ view: "chat" });
    pressControl(files);
    expect(useView.getState().view).toBe("files");
    pressControl(files);
    expect(useView.getState().view).toBe("chat");
  });

  it("uncovers the page when a phone's chat list is over it", () => {
    useView.setState({ view: "files" });
    useLayout.setState({ mode: "sm", leftOpen: true });
    pressControl(files);
    expect(useView.getState().view).toBe("files");
    expect(useLayout.getState().leftOpen).toBe(false);
    pressControl(files);
    expect(useView.getState().view).toBe("chat");
    useLayout.setState({ mode: "lg" });
  });

  it("clears what a phone would draw over the page", () => {
    useView.setState({ view: "chat" });
    useLayout.setState({ leftOpen: true, moreOpen: true, pane: "run" });
    pressControl(files);
    expect(useLayout.getState()).toMatchObject({ leftOpen: false, moreOpen: false, pane: "chat" });
  });
});

it.each(["memory", "mcp", "files", "metrics"])("puts the page called %j first", (query) => {
  expect(ranked(query)[0]).toBe(query);
});

// Pull requests have no control of their own, so the words for them have to find
// the page they are a tab of.
it.each(["pr", "prs", "pull request", "pull requests"])("finds Workspace for %j", (query) => {
  expect(ranked(query)[0]).toBe("workspace");
});
