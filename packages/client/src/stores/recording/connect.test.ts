/**
 * What the app does each time the socket opens, and when that goes wrong.
 * How to read and rewrite the recordings: ./rig.testkit.ts.
 */
import { expect, it, vi } from "vitest";
import { c1, c2, p1, prRecord, settingsHidingDone, settingsWithoutProvider, takeover } from "./fixtures.testkit.js";
import { App, expectRecording, FIRST_CONNECT, type Scenario } from "./rig.testkit.js";

vi.setConfig({ testTimeout: 120_000 });

const hello = FIRST_CONNECT.when;
/** One of the core lists. Any of them failing fails the whole connect. */
const LISTS = "projects.list";
/** Compared with the first connect, because most of what they do is the same. */
const connects = (scenarios: Omit<Scenario, "once" | "unlike">[]): Scenario[] =>
  scenarios.map((s) => ({ ...s, once: true, unlike: FIRST_CONNECT }));

it("the first connect, with each of its requests failing and late", () =>
  expectRecording("connect", [FIRST_CONNECT]));

// The connect and the subscription to the open project both load the panels, and each read of them starts git and gh.
it("asks for nothing twice on the first connect, except the open cards", async () => {
  const { sent } = await App.run(FIRST_CONNECT);
  // Once for every chat, and once more when the open chat's rows are in.
  expect(sent.filter((request) => request.nth > 0).map((request) => request.label)).toEqual(["attention.pendingPermissions()"]);
});

// Else the phone's Chats button, which opens the list where no chat is open, goes to one nobody picked.
it.each(["project-home", "chat"] as const)("leaves no chat open on a reconnect only on the Home page: %s", async (view) => {
  const app = await App.run({
    title: "a reconnect with no chat open",
    given: async (app) => {
      await app.connect();
      // After the connect, so that it is this run's own copy of the store.
      const { useView } = await import("../view.js");
      useView.setState({ view });
      app.stores.chats.getState().setActiveChat(null);
    },
    when: hello,
  });
  const open = app.stores.chats.getState().activeChatId;
  if (view === "project-home") expect(open).toBeNull();
  else expect(open).not.toBeNull();
});

it("the connects that follow", () =>
  expectRecording("reconnect", connects([
    {
      title: "the project and chat that were open stay open, and the phone's chat list does not",
      given: async (app) => {
        await app.connect();
        app.stores.layout.setState({ mode: "sm" });
        app.stores.projects.getState().setActiveProject("p2");
        app.stores.chats.getState().setActiveChat("c3");
      },
      when: hello,
    },
    {
      title: "a project opened while the lists are still being read stays open",
      given: (app) => app.connect(),
      when: async (app) => {
        await app.start("hello", () => app.hello());
        await app.start("open project p2", () => app.stores.projects.getState().setActiveProject("p2"));
        await app.step("the lists are answered", () => {});
      },
    },
    {
      title: "a setting saved while the lists are still being read is not undone",
      given: (app) => app.connect(),
      when: async (app) => {
        await app.start("hello", () => app.hello());
        await app.start("another window hides finished chats", () => {
          app.replies["settings.get"] = () => settingsHidingDone;
          app.stores.attention.getState().setFilter(settingsHidingDone.attentionQueue);
        });
        await app.step("the lists are answered", () => {});
      },
    },
    {
      title: "the project and chat that were open are gone",
      given: async (app) => {
        await app.connect();
        app.stores.projects.getState().setActiveProject("p2");
        app.stores.chats.getState().setActiveChat("c3");
        app.replies["projects.list"] = () => [p1];
        app.replies["chats.list"] = () => [c1, c2];
      },
      when: hello,
    },
    {
      title: "a phone's first connect opens the chat list and not a chat",
      given: (app) => app.stores.layout.setState({ mode: "sm" }),
      when: hello,
    },
    {
      title: "a chat is waiting for the human to take the browser",
      given: (app) => {
        app.replies["attention.pendingPermissions"] = () => [takeover];
      },
      when: hello,
    },
    {
      title: "an empty install",
      given: (app) => {
        for (const list of ["projects.list", "chats.list", "attention.list"]) app.replies[list] = () => [];
        app.replies["settings.get"] = () => settingsWithoutProvider;
      },
      when: hello,
    },
    {
      title: "what waits is of a kind the queue hides, which this page learns from the settings",
      given: (app) => {
        app.replies["settings.get"] = () => settingsHidingDone;
      },
      when: hello,
    },
    {
      title: "what waits is of a kind the queue hides, which this page knew",
      given: async (app) => {
        app.replies["settings.get"] = () => settingsHidingDone;
        await app.connect();
      },
      when: hello,
    },
  ])));

it("a connect that does not land", () =>
  expectRecording("connect-retries", connects([
    {
      title: "a server that stays too busy is asked less and less often",
      when: async (app) => {
        app.down.set(LISTS, 503);
        await app.start("hello, with the lists failing", () => app.hello());
        await app.settle({ forMs: 24_000 });
        app.down.clear();
        await app.step("the server recovers", () => {});
      },
    },
    {
      title: "at most the retry already armed, once the socket is gone",
      when: async (app) => {
        app.down.set(LISTS, 503);
        await app.start("hello", () => app.hello());
        await app.settle({ timers: false });
        await app.step("the socket closes", () => app.stores.connection.getState().setState("reconnecting"));
      },
    },
    {
      title: "a new connect takes over from the one still waiting to retry",
      when: async (app) => {
        app.down.set(LISTS, 503);
        await app.start("hello", () => app.hello());
        await app.settle({ timers: false });
        app.down.clear();
        await hello(app);
      },
    },
    {
      title: "a second connect before the first has landed: both land, and only the first opens the chat list",
      when: async (app) => {
        await app.start("hello", () => app.hello());
        await app.step("hello again, with the first still unanswered", () => app.hello());
      },
    },
    {
      title: "an older connect that fails after a newer one began is not retried",
      when: async (app) => {
        await app.start("hello", () => app.hello());
        await app.start("hello again, with the first still unanswered", () => app.hello());
        app.down.set(LISTS, 503);
        await app.answerOne();
        app.down.clear();
        await app.step("the rest is answered", () => {});
      },
    },
    {
      title: "the PR list is asked for again on its own, and the rest of the app does not wait",
      when: async (app) => {
        app.down.set("prs.listed", 503);
        await app.start("hello, with the PR list failing", () => app.hello());
        await app.settle({ forMs: 24_000 });
        app.down.clear();
        await app.step("the server recovers", () => {});
      },
    },
    {
      title: "the PR list too: at most the retry already armed, once the socket is gone",
      when: async (app) => {
        app.down.set("prs.listed", 503);
        await app.start("hello", () => app.hello());
        await app.settle({ timers: false });
        await app.step("the socket closes", () => app.stores.connection.getState().setState("reconnecting"));
      },
    },
    {
      title: "an answer to the PR list's retry is dropped once a newer connect began",
      when: async (app) => {
        app.down.set("prs.listed", 503);
        await app.start("hello", () => app.hello());
        await app.settle({ timers: false });
        app.down.clear();
        app.replies["prs.listed"] = () => [prRecord, { ...prRecord, key: "from the older connect" }];
        await app.wait(1_000);
        delete app.replies["prs.listed"];
        await hello(app);
      },
    },
    {
      title: "a new connect takes over from the PR list's own retry",
      when: async (app) => {
        app.down.set("prs.listed", 503);
        await app.start("hello", () => app.hello());
        await app.settle({ timers: false });
        app.down.clear();
        await hello(app);
      },
    },
  ])));
