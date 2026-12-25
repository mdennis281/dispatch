/**
 * What the loaders do that components and other stores call, and the two
 * subscriptions that call them when the open chat or project changes.
 * How to read and rewrite the recordings: ./rig.testkit.ts.
 */
import { it, vi } from "vitest";
import { longChat, takeover } from "./fixtures.testkit.js";
import { expectRecording, type App } from "./rig.testkit.js";

vi.setConfig({ testTimeout: 120_000 });

const open = (chatId: string) => (app: App) =>
  app.step(`ensureChatMessages("${chatId}")`, () => app.index.ensureChatMessages(chatId));
const older = (app: App) => app.step('loadOlderMessages("long")', () => app.index.loadOlderMessages("long"));

it("a chat's transcript", () =>
  expectRecording("transcripts", [
    { title: "opening a chat", when: open("c2") },
    {
      title: "opening it again reads nothing, until three others pushed it out",
      when: async (app) => {
        for (const id of ["c1", "c1", "c2", "c3", "c4", "c2", "c1"]) await open(id)(app);
      },
      once: true,
    },
    {
      title: "a server that stays too busy, the chat opened again, and the reader's Retry",
      when: async (app) => {
        app.down.set("chats.messages", 503);
        await open("c2")(app);
        await open("c2")(app);
        app.down.clear();
        await app.step('reloadChatMessages("c2")', () => app.index.reloadChatMessages("c2"));
      },
      once: true,
    },
    {
      title: "a server that cannot be reached is asked again as well",
      when: async (app) => {
        app.down.set("chats.messages", "no answer");
        await open("c2")(app);
      },
      once: true,
    },
    {
      title: "a chat that is gone is not asked for twice",
      when: async (app) => {
        app.down.set("chats.messages", 404);
        await open("c2")(app);
      },
      once: true,
    },
    {
      title: "a chat waiting on a takeover raises it when opened",
      given: (app) => {
        app.replies["attention.pendingPermissions"] = () => [takeover, { ...takeover, id: "other", chatId: "c3" }];
      },
      when: open("c1"),
      once: true,
    },
    {
      title: "the page above the oldest row",
      given: async (app) => {
        app.replies["chats.list"] = () => [longChat];
        await app.connect();
      },
      when: older,
    },
    {
      title: "the page above is asked for once at a time, and not past the first row",
      given: async (app) => {
        app.replies["chats.list"] = () => [longChat];
        await app.connect();
      },
      when: async (app) => {
        await app.start("loadOlderMessages, twice", () => {
          void app.index.loadOlderMessages("long");
          void app.index.loadOlderMessages("long");
        });
        await app.settle();
        await older(app);
        await older(app);
      },
      once: true,
    },
    {
      title: "rows the transcript only had a preview of",
      when: async (app) => {
        const { hydrateFullRows, hydrateToolCall } = app.index;
        const use = { id: "use", chatId: "c1" };
        await app.step("hydrateFullRows, with no ids", () => hydrateFullRows("c1", []));
        await app.step("hydrateFullRows", () => hydrateFullRows("c1", ["a", "b"]));
        await app.step("hydrateToolCall, nothing left out", () => hydrateToolCall(use, { id: "result" }));
        await app.step("hydrateToolCall, the input left out", () => hydrateToolCall({ ...use, inputOmitted: true }));
        await app.step("hydrateToolCall, both left out", () =>
          hydrateToolCall({ ...use, inputOmitted: true }, { id: "result", contentOmitted: true }));
      },
    },
  ]));

it("what a chat or project shows beside its transcript", () =>
  expectRecording("side-loads", [
    { title: "a chat's lifted guards", when: (app) => app.step("loadExemptions", () => app.index.loadExemptions("c1")) },
    { title: "open cards, for every chat", when: (app) => app.step("restorePendingPermissions", () => app.index.restorePendingPermissions()) },
    {
      // A card raised in that second is missing from the answer, and must not be taken for one that was resolved.
      title: "open cards are as old as the question, not as the answer",
      when: async (app) => {
        await app.start("restorePendingPermissions", () => app.index.restorePendingPermissions());
        await app.wait(1_000);
      },
      once: true,
    },
    {
      // No chat may appear without its PRs. When those fail the chats still come.
      title: "the older chats of a project",
      when: async (app) => {
        const { loadOlderChats } = await import("../../lib/actions.js");
        await app.step('loadOlderChats("p1")', () => loadOlderChats("p1"));
      },
    },
    { title: "a project's memories", when: (app) => app.step("loadProjectMemory", () => app.index.loadProjectMemory("p1")) },
    { title: "a worktree's diff", when: (app) => app.step("loadWorktreeDiff", () => app.index.loadWorktreeDiff("/trees/p1/a")) },
    {
      title: "the panels of the project on screen, which keep the diffs already read",
      given: (app) => {
        app.stores.projects.getState().setActiveProject("p1");
        void app.index.loadWorktreeDiff("/trees/p1/a");
      },
      when: (app) => app.step('loadProjectPanels("p1")', () => app.index.loadProjectPanels("p1")),
    },
  ]));

it("following the open chat and project", () =>
  expectRecording("live-data", [
    {
      title: "another chat, no chat, the same chat, another project",
      given: (app) => app.connect(),
      when: async (app) => {
        const { setActiveChat } = app.stores.chats.getState();
        const { setActiveProject } = app.stores.projects.getState();
        await app.step("open chat c2", () => setActiveChat("c2"));
        await app.step("close it", () => setActiveChat(null));
        await app.step("open it again", () => setActiveChat("c2"));
        await app.step("open project p2", () => setActiveProject("p2"));
        await app.step("open project p2 again", () => setActiveProject("p2"));
      },
      once: true,
    },
    {
      title: "started again it still follows once, and stopped not at all",
      given: (app) => app.connect(),
      when: async (app) => {
        const { setActiveChat } = app.stores.chats.getState();
        app.index.startLiveData();
        await app.step("open chat c2", () => setActiveChat("c2"));
        app.index.stopLiveData();
        await app.step("open chat c3, after stopLiveData", () => setActiveChat("c3"));
        await app.step("open project p2, after stopLiveData", () => app.stores.projects.getState().setActiveProject("p2"));
      },
      once: true,
    },
    {
      title: "another project while the first one's panels are still loading",
      given: (app) => app.connect(),
      when: async (app) => {
        const { setActiveProject } = app.stores.projects.getState();
        await app.start("open project p2", () => setActiveProject("p2"));
        await app.step("back to p1", () => setActiveProject("p1"));
      },
    },
  ]));
