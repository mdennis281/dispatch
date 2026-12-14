import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserPreviewStatus } from "@dispatch/shared";

const browser = vi.fn();
vi.mock("../lib/api.js", () => ({ api: { chats: { browser: (id: string) => browser(id) } } }));

const { useBrowserPreview } = await import("./browserPreview.js");
const { useArtifactView } = await import("./artifacts.js");

const live = (chatId = "c1"): BrowserPreviewStatus => ({
  chatId,
  servers: [{ server: "playwright", state: "live", targets: [{ id: "P1", title: "One", url: "http://a" }] }],
});

beforeEach(() => {
  browser.mockReset();
  useBrowserPreview.setState({ presence: {}, status: {}, open: null, expanded: false, controlRequests: {} });
  useArtifactView.setState({ open: null, expanded: false });
});

describe("browser preview store", () => {
  it("records the probe, and coalesces concurrent probes of one chat", async () => {
    browser.mockResolvedValue(live());
    await Promise.all([useBrowserPreview.getState().probe("c1"), useBrowserPreview.getState().probe("c1")]);
    expect(browser).toHaveBeenCalledTimes(1);
    expect(useBrowserPreview.getState().status.c1?.servers[0]?.state).toBe("live");
  });

  it("keeps the last answer when a probe fails — a blip must not flicker the badge", async () => {
    useBrowserPreview.getState().setStatus("c1", live());
    browser.mockRejectedValue(new Error("offline"));
    expect(await useBrowserPreview.getState().probe("c1")).toBeNull();
    expect(useBrowserPreview.getState().status.c1?.servers).toHaveLength(1);
  });

  it("presence going empty clears the status at once (the session ended)", () => {
    const s = useBrowserPreview.getState();
    s.setStatus("c1", live());
    s.notePresence("c1", ["playwright"]);
    expect(useBrowserPreview.getState().status.c1?.servers).toHaveLength(1);
    s.notePresence("c1", []);
    expect(useBrowserPreview.getState().status.c1?.servers).toEqual([]);
  });

  it("a session-end [] clears a status this client only ever PROBED (it loaded mid-session)", () => {
    const s = useBrowserPreview.getState();
    s.setStatus("c1", live());
    s.notePresence("c1", []);
    expect(useBrowserPreview.getState().status.c1?.servers).toEqual([]);
  });

  it("an unchanged presence is not a change (no re-render, no re-probe)", () => {
    const s = useBrowserPreview.getState();
    s.notePresence("c1", ["playwright"]);
    const before = useBrowserPreview.getState().presence;
    s.notePresence("c1", ["playwright"]);
    expect(useBrowserPreview.getState().presence).toBe(before);
  });

  it("follows a stream's target list for that server only", () => {
    const s = useBrowserPreview.getState();
    s.setStatus("c1", {
      chatId: "c1",
      servers: [
        ...live().servers,
        { server: "chrome-devtools", state: "live", targets: [{ id: "D1", title: "", url: "" }] },
      ],
    });
    s.setTargets("c1", "playwright", [{ id: "P2", title: "Two", url: "http://b" }]);
    const servers = useBrowserPreview.getState().status.c1!.servers;
    expect(servers[0]!.targets.map((t) => t.id)).toEqual(["P2"]);
    expect(servers[1]!.targets.map((t) => t.id)).toEqual(["D1"]);
  });

  it("opening the browser pane closes the artifact pane, and the other way round", () => {
    useArtifactView.getState().openArtifact("c1", "a1");
    useBrowserPreview.getState().openPreview("c1", "playwright");
    expect(useArtifactView.getState().open).toBeNull();
    expect(useBrowserPreview.getState().open).toEqual({ chatId: "c1", server: "playwright", targetId: null, strict: false });

    useArtifactView.getState().openArtifact("c1", "a1");
    expect(useBrowserPreview.getState().open).toBeNull();
  });

  it("pick moves the open pane and makes the server choice stick; close resets expand", () => {
    const s = useBrowserPreview.getState();
    s.openPreview("c1");
    s.setExpanded(true);
    s.pick("chrome-devtools", "D1");
    expect(useBrowserPreview.getState().open).toEqual({ chatId: "c1", server: "chrome-devtools", targetId: "D1", strict: true });
    s.close();
    expect(useBrowserPreview.getState()).toMatchObject({ open: null, expanded: false });
  });

  it("holds the agent's control request until its owner clears it (the PR 3 hook)", () => {
    const s = useBrowserPreview.getState();
    s.requestControl("c1", { reason: "Log in to the staging site for me", server: "playwright" });
    const req = useBrowserPreview.getState().controlRequests.c1!;
    expect(req).toMatchObject({ reason: "Log in to the staging site for me", server: "playwright" });
    expect(typeof req.requestedAt).toBe("number");
    // Opening, closing, picking: none of them answer the request.
    s.openPreview("c1");
    s.close();
    expect(useBrowserPreview.getState().controlRequests.c1).toBeDefined();
    s.clearControlRequest("c1");
    expect(useBrowserPreview.getState().controlRequests.c1).toBeUndefined();
  });

  it("forgets a deleted chat entirely", () => {
    const s = useBrowserPreview.getState();
    s.setStatus("c1", live());
    s.notePresence("c1", ["playwright"]);
    s.requestControl("c1", { reason: "x" });
    s.openPreview("c1");
    s.forget("c1");
    const after = useBrowserPreview.getState();
    expect(after.status.c1).toBeUndefined();
    expect(after.presence.c1).toBeUndefined();
    expect(after.controlRequests.c1).toBeUndefined();
    expect(after.open).toBeNull();
  });
});
