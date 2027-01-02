/**
 * What the sidebar shows and does, written down.
 *
 * NOT RUN ON PRS. The client's vitest runs in `node` and cannot mount a component, so a
 * green PR says nothing about the column everybody finds their chats in. This is what
 * says something, and nightly.yml runs it against main: a change you did not record is an
 * issue the next morning. Run it before and after changing the sidebar:
 *
 *   pnpm --filter @dispatch/shared build                     # once per checkout
 *   # on the code you trust: writes the DOM and screenshot baseline for this machine
 *   pnpm --filter @dispatch/client e2e:sidebar --update-snapshots=all
 *   # on your change: compares
 *   pnpm --filter @dispatch/client e2e:sidebar
 *
 * `recordings/*.txt` is committed, so a deliberate change to what the sidebar says or
 * asks for is a readable diff in your PR. The DOM and the pixels are not (see
 * ../recording/rig.ts); point DISPATCH_SIDEBAR_BASELINE at one directory to share them
 * between two worktrees. A run that finds no local baseline writes one, and the
 * screenshots report themselves as failed that first time.
 *
 * In a recording, `rows` is each row of the list: its words with their palette colours,
 * how far in it starts, its glyphs with theirs, `live` for one that pulses or spins, and
 * the hover titles. `apps` is the same for the sub-apps. `screen` is what assistive tech
 * is told.
 *
 * What it cannot see: any engine but Chromium, and movement, apart from the one scenario
 * that asks which rows were told to slide. Everything else runs with motion reduced.
 */
import { expect, test } from "@playwright/test";
import { readSidebarLayout } from "@dispatch/shared";
import * as fx from "./fixture.js";
import { SidebarRig, TOAST_CLOSE, type RigOptions } from "./rig.js";

const { ALPHA, ALPHA_FIRST_ROUND, ALPHA_HELPER, BRAVO, BRAVO_WORKER, CHARLIE, DELTA, ECHO, GOLF, INDIA, JULIET, KILO, MIKE, PAPA } = fx;
const PHONE = { touch: true, width: 390 };

/** One scenario: a title for people, an id for its files. */
function scenario(id: string, title: string, opts: RigOptions, run: (rig: SidebarRig) => Promise<void>): void {
  test(title, async () => {
    const rig = await SidebarRig.open(test.info(), id, opts);
    await run(rig);
    await rig.finish();
  });
}

/* ------------------------------------------------------------- the list */

scenario("list", "a project's chats at rest", {}, async (rig) => {
  const glyph = (id: string, icon: string) => rig.row(id).locator(`.lucide-${icon}`).hover();
  await rig.step("opened");
  await rig.step("hover the child-chats glyph of a chat with a finished branch", () => glyph(ALPHA, "messages-square"), { stay: true });
  await rig.step("hover its processes glyph", () => glyph(ALPHA, "square-terminal"), { stay: true });
  await rig.step("hover the child-chats glyph of a chat working below", () => glyph(BRAVO, "messages-square"), { stay: true });
  await rig.step("hover the child-chats glyph of a chat asked below", () => glyph(JULIET, "messages-square"), { stay: true });
  await rig.step("hover a glyph with nothing to report", () => glyph(DELTA, "messages-square"), { stay: true });
  await rig.step("hover a row that wants an answer: its dot makes way for the tray", () => rig.row(ECHO).hover(), { stay: true });
  await rig.step("move away");
});

scenario("time", "thirty seconds at a time", {}, async (rig) => {
  rig.runtime[CHARLIE] = 72_000;
  rig.processes[DELTA] = { session: 1, shells: 2 };
  await rig.step("half a minute: runtimes and processes are read again", () => rig.beat(30_000));
  rig.git.untracked = [];
  await rig.step("a minute: the checkout is read as well", () => rig.beat(30_000));
  await rig.step("an hour later every row has aged", () => rig.beat(fx.HOUR));
  rig.refused.add("GET /api/chats/processes").add("GET /api/metrics/chat-runtime").add("GET /api/git/status");
  rig.runtime[CHARLIE] = 1;
  await rig.step("a read that fails leaves the last reading up", () => rig.beat(60_000));
});

scenario("folding", "folding and unfolding a branch", {}, async (rig) => {
  const { page } = rig;
  await rig.step("unfold a finished branch", () => rig.useTray(ALPHA, /^Show 4 reviews/));
  await rig.step("unfold the helper inside it", () => rig.chevron(ALPHA_HELPER).click());
  await rig.step("fold the branch", () => rig.useTray(ALPHA, /^Hide/));
  await rig.step("unfold it again: the helper has forgotten that it was open", () => rig.useTray(ALPHA, /^Show/));
  await rig.step("open a review from inside", () => rig.row(ALPHA_FIRST_ROUND).click());
  await rig.step("fold around it: the open one stays", () => rig.useTray(ALPHA, "Show live chats only"));
  await rig.step("open the parent: nothing is left to keep it out", () => rig.row(ALPHA).click());
  await rig.step("a branch with work going on shows only that; show the rest", () => rig.useTray(BRAVO, /^Show all/));
  await rig.step("the worker's own fold, already half open", () => rig.chevron(BRAVO_WORKER).click());
  await rig.step("back to only the live ones", () => rig.useTray(BRAVO, "Show live chats only"));
  await rig.step("fold the worker by keyboard", async () => {
    await rig.chevron(BRAVO_WORKER).focus();
    await page.keyboard.press("Enter");
  });
  await rig.step("open the worker", () => rig.row(BRAVO_WORKER).click());
  await rig.step("unfold a branch once more", () => rig.useTray(ALPHA, /^Show/));
  await rig.step("it starts working: in the other queue its row is still unfolded", () => rig.status(ALPHA, "running"));
});

scenario("statuses", "what moves a chat from one queue to the next", {}, async (rig) => {
  await rig.step("an idle chat starts", () => rig.status(KILO, "running"));
  await rig.step("it waits on a tool", () => rig.status(KILO, "waiting"));
  await rig.step("it asks something", () => {
    rig.status(KILO, "awaiting-input");
    rig.emit({ type: "attention-add", item: fx.askItem(KILO) });
  });
  await rig.step("answered, but the scheduler holds it until there is a slot", () => {
    rig.emit({ type: "attention-resolve", id: `ask_${KILO}`, chatId: KILO });
    rig.scheduler.queued = [{ chatId: KILO, kind: "resume", tier: 0 }];
    rig.emit({ type: "scheduler", snapshot: rig.scheduler });
  });
  await rig.step("it runs again", () => {
    rig.scheduler.queued = [];
    rig.emit({ type: "scheduler", snapshot: rig.scheduler });
    rig.status(KILO, "running");
  });
  await rig.step("it finishes with its PR landed", () => rig.status(KILO, "idle", { prSettled: true }));
  await rig.step("an error", () => rig.status(CHARLIE, "error"));
  await rig.step("done", () => rig.status(CHARLIE, "done"));
  await rig.step("an unstarted chat gets its first turn", () => {
    rig.update(INDIA, { sessionId: "sess_india", status: "running", updatedAt: fx.NOW });
  });
  await rig.step("the question below Juliet is answered", () => {
    rig.status(fx.JULIET_ASKER, "idle");
    rig.emit({ type: "attention-resolve", id: `ask_${fx.JULIET_ASKER}`, chatId: fx.JULIET_ASKER });
  });
  await rig.step("a title and a purpose arrive", () => {
    rig.update(CHARLIE, { title: "**feat**: Charlie renamed", purpose: { kind: "issue:handle", label: "Handling issue #7" } });
  });
  await rig.step("somebody else deletes a chat", () => rig.update(DELTA, null));
  await rig.step("somebody is renaming a chat", async () => {
    await rig.choose(KILO, "Rename");
    await expect(rig.page.getByRole("textbox", { name: "Rename chat" })).toBeFocused();
    await rig.page.keyboard.type("Half a na");
  });
  await rig.step("it starts working under them: the row moves up and the edit goes on", () => rig.status(KILO, "running"));
  await rig.step("they type on, and it finishes: the row moves back down", async () => {
    await rig.page.keyboard.type("me");
    rig.status(KILO, "idle");
  });
  await rig.step("they save it", async () => {
    await rig.page.keyboard.type("!");
    await rig.page.keyboard.press("Enter");
  });
});

/* --------------------------------------------------------- what is folded */

scenario("review-round", "a pull request through two rounds of review", {}, async (rig) => {
  const record = (agent: object) => rig.emit({ type: "pr-record-update", record: { ...fx.prRecord(104, DELTA, agent), firstSeenAt: 0 } });
  const [one, two] = ["chat_round_1", "chat_round_2"];
  await rig.step("a PR is opened and a reviewer starts", () => {
    record({ chatId: one });
    rig.update(one, { ...fx.reviewerOf(104), title: "review: #104 round one", status: "running", updatedAt: fx.NOW });
  });
  await rig.step("its agent time comes in", async () => {
    rig.runtime[one] = 130_000;
    await rig.beat(30_000);
  });
  await rig.step("it posts five comments that block the merge", () => {
    record({ chatId: one, postedAt: fx.NOW, findings: 5, postedEvent: "REQUEST_CHANGES" });
  });
  await rig.step("it finishes, and folds away", () => rig.status(one, "idle"));
  await rig.step("unfold", () => rig.useTray(DELTA, /^Show 1 review/));
  await rig.step("a second reviewer starts", () => {
    record({ rounds: 2, chatId: two, pastRounds: [{ chatId: one, postedAt: fx.NOW, findings: 5, postedEvent: "REQUEST_CHANGES" }] });
    rig.update(two, { ...fx.reviewerOf(104), title: "review: #104 round two", status: "running", updatedAt: fx.NOW + 1 });
  });
  await rig.step("it asks for a permission", () => {
    rig.status(two, "awaiting-input");
    rig.emit({ type: "attention-add", item: { ...fx.askItem(two, "permission"), summary: "May I?" } });
  });
  await rig.step("it approves with nothing to say", () => {
    rig.emit({ type: "attention-resolve", id: `ask_${two}`, chatId: two });
    record({
      rounds: 2, chatId: two, postedAt: fx.NOW, findings: 0, postedEvent: "APPROVE",
      pastRounds: [{ chatId: one, postedAt: fx.NOW, findings: 5, postedEvent: "REQUEST_CHANGES" }],
    });
    rig.status(two, "idle");
  });
  await rig.step("a chat the reviewer started is folded under the review", () => {
    rig.update("chat_review_helper", { parentChatId: two, title: "Review helper", status: "running", updatedAt: fx.NOW });
  });
  await rig.step("fold control of a review", () => rig.rail.getByRole("button", { name: "Show all — 1 chat" }).click());
  await rig.step("and it is done", () => rig.status("chat_review_helper", "idle"));
  await rig.step("still unfolded after changing queue: open the first round", () => rig.rail.getByTestId("review-row").filter({ hasText: "5 comments" }).click());
});

scenario("spawned", "chats another chat started", {}, async (rig) => {
  const child = "chat_new_child";
  await rig.step("a chat is spawned under a running one", () => {
    rig.update(child, { parentChatId: CHARLIE, title: "**test**: New helper", sessionId: undefined, updatedAt: fx.NOW });
  });
  await rig.step("unfold", () => rig.useTray(CHARLIE, /^Show/));
  await rig.step("it starts", () => rig.status(child, "running"));
  await rig.step("it holds processes and agent time of its own", async () => {
    rig.runtime[child] = 65_000;
    rig.processes[child] = { session: 2, shells: 1 };
    await rig.beat(30_000);
  });
  await rig.step("it asks something", () => {
    rig.status(child, "awaiting-input");
    rig.emit({ type: "attention-add", item: { ...fx.askItem(child), summary: "Which one?" } });
  });
  await rig.step("it spawns one itself", () => {
    rig.update("chat_grandchild", { parentChatId: child, title: "Grandchild", status: "running", updatedAt: fx.NOW });
  });
  await rig.step("only that one is asking now: the row above it wears the dot as well", () => {
    rig.status(child, "running");
    rig.emit({ type: "attention-resolve", id: `ask_${child}`, chatId: child });
    rig.status("chat_grandchild", "awaiting-input");
    rig.emit({ type: "attention-add", item: { ...fx.askItem("chat_grandchild"), summary: "And this?" } });
  });
  await rig.step("one level further down is drawn at the deepest indent there is", () => {
    rig.update("chat_great_grandchild", { parentChatId: "chat_grandchild", title: "Great-grandchild", status: "running", updatedAt: fx.NOW });
  });
  await rig.step("open the grandchild", () => rig.rail.getByTitle("Grandchild", { exact: true }).click());
  await rig.step("the child is deleted: what it spawned moves up", () => rig.update(child, null));
});

/* --------------------------------------------------------------- the apps */

scenario("sub-apps", "running the project's apps", {}, async (rig) => {
  const app = (name: string) => rig.rail.locator("div.group").filter({ has: rig.page.getByText(name, { exact: true }) });
  const press = async (name: string, button: string) => {
    await app(name).hover();
    await app(name).getByRole("button", { name: button, exact: true }).click();
  };
  const docs = (more: Parameters<typeof fx.runner>[2]) => rig.emit({ type: "runner-update", runner: { kind: "process", ...fx.runner("run_docs", "docs", { startedAt: fx.NOW, ...more }) } });
  await rig.step("open the group", () => rig.header("Apps").click());
  await rig.step("start one", () => press("Docs site", "Run"));
  await rig.step("the server says it is starting", () => docs({ status: "starting" }));
  await rig.step("it is up", () => docs({ status: "running", port: 5555 }));
  await rig.step("stop it", () => press("Docs site", "Stop"));
  await rig.step("it is stopping", () => docs({ status: "stopping" }));
  await rig.step("it has stopped", () => docs({ status: "stopped" }));
  await rig.step("it fails without an exit code", () => docs({ status: "crashed" }));
  await rig.step("look at a crashed one's runs", () => press("Metrics", "Current and recent runs"));
  await rig.step("close them", () => rig.page.keyboard.press("Escape"));
  await rig.step("pick another branch: the rows are about that one now", async () => {
    await rig.nav(/^main$/).click();
    await rig.menu.getByRole("button", { name: /feature\/alpha/ }).click();
  });
  await rig.step("run on it", () => press("Metrics", "Run"));
  await rig.step("a branch with no worktree yet", async () => {
    await rig.nav(/^feature\/alpha$/).click();
    await rig.menu.getByRole("button", { name: /fix\/bare/ }).click();
    await press("Studio", "Run");
  });
});

/* ------------------------------------------------- new chats and old ones */

scenario("new-chat", "the row a new chat will land in", {}, async (rig) => {
  const create = rig.rail.getByRole("button", { name: "New chat", exact: true });
  await rig.step("click New chat", () => create.click());
  await rig.step("another chat arrives meanwhile, and is not mistaken for it", () => {
    rig.update("chat_not_ours", { parentChatId: CHARLIE, title: "Somebody else's", sessionId: undefined, createdAt: fx.NOW, updatedAt: fx.NOW });
  });
  await rig.step("ours arrives", () => {
    rig.update("chat_ours", { title: "New chat", sessionId: undefined, createdAt: fx.NOW, updatedAt: fx.NOW });
  });
  await rig.step("from the memory view, by keyboard", async () => {
    await rig.control(/^Memory/);
    await create.focus();
    await rig.page.keyboard.press("Enter");
  });
  await rig.step("nothing arrives for eight seconds: the button comes back", () => rig.page.waitForTimeout(8_200));
  await rig.step("in a project with no chats", async () => {
    await rig.pickProject("Empty repo");
    await create.click();
  });
});

scenario("older-chats", "the chats the load cap held back", {}, async (rig) => {
  const footer = rig.nav(/older chat|Loading/);
  rig.refused.add("GET /api/chats");
  await rig.step("ask for them, and the read fails: the offer stays", () => footer.click());
  rig.refused.clear();
  const answer = rig.hold("GET /api/chats");
  await rig.step("ask again", () => footer.click());
  await rig.step("they arrive", answer);
  await rig.step("open one", () => rig.row(PAPA).click());
  await rig.step("a project with nothing held back offers nothing", () => rig.pickProject("Other repo"));
});

/* ---------------------------------------------------------- a row's menu */

scenario("row-menu", "what a row's menu does", {}, async (rig) => {
  const { page } = rig;
  await rig.step("open the menu of a chat holding processes", () => rig.useTray(ALPHA, "Chat options"));
  await rig.step("close it with Escape", () => page.keyboard.press("Escape"));
  await rig.step("open the menu of a chat holding none", () => rig.useTray(DELTA, "Chat options"));
  await rig.step("close it and open another", async () => {
    await page.keyboard.press("Escape");
    await rig.useTray(KILO, "Chat options");
  });
  await rig.step("rename", () => rig.menu.getByRole("button", { name: "Rename" }).click());
  await rig.step("Escape throws the edit away", async () => {
    await page.keyboard.type("Never saved");
    await page.keyboard.press("Escape");
  });
  await rig.step("rename again, and Enter saves", async () => {
    await rig.choose(KILO, "Rename");
    await expect(page.getByRole("textbox", { name: "Rename chat" })).toBeFocused();
    await page.keyboard.type("**feat**: Kilo renamed");
    await page.keyboard.press("Enter");
  });
  await rig.step("leaving the field saves too", async () => {
    await rig.choose(ECHO, "Rename");
    await expect(page.getByRole("textbox", { name: "Rename chat" })).toBeFocused();
    await page.keyboard.type("Echo renamed");
    // Forced, as below: the header of the open group says it has nothing to do.
    await rig.header("Chats").click({ force: true });
  });
  await rig.step("write a new title", () => rig.choose(CHARLIE, "Regenerate title"));
  await rig.step("copy the id", () => rig.choose(CHARLIE, "Copy chat ID"));
  rig.note("put on the clipboard", await rig.copied());
  // Put away by hand: left to its own timer it would go during whichever step came along.
  await rig.step("put the note away", () => page.locator(TOAST_CLOSE).click());
  await rig.step("pause the chat", () => rig.choose(CHARLIE, "Pause chat"));
  await rig.step("the menu of a paused chat", () => rig.useTray(CHARLIE, "Chat options"));
  await rig.step("close it", () => page.keyboard.press("Escape"));
  await rig.step("resume it", () => rig.choose(CHARLIE, "Resume chat"));
  await rig.step("delete: asks first", () => rig.choose(GOLF, "Delete chat"));
  await rig.step("cancel", () => page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click());
  rig.refused.add(`DELETE /api/chats/${GOLF}`);
  await rig.step("delete, and the server refuses", async () => {
    await rig.choose(GOLF, "Delete chat");
    await page.getByRole("dialog").getByRole("button", { name: "Delete chat" }).click();
  });
  rig.refused.clear();
  await rig.step("try again", () => page.getByRole("dialog").getByRole("button", { name: "Delete chat" }).click());
  await rig.step("delete the open chat: the next one opens", async () => {
    await rig.choose(ALPHA, "Delete chat");
    await page.getByRole("dialog").getByRole("button", { name: "Delete chat" }).click();
  });
});

scenario("processes", "ending what a branch is holding", {}, async (rig) => {
  await rig.step("point at a chat at rest with processes: the tray offers to end them", () => rig.row(ALPHA).hover(), { stay: true });
  await rig.step("point at that button", () => rig.tray(ALPHA, /^End/).hover(), { stay: true });
  const answer = rig.hold("POST /api/chats/processes/kill");
  await rig.step("press it", () => rig.useTray(ALPHA, /^End/), { stay: true });
  await rig.step("the server has ended them", answer);
  await rig.step("a chat mid-turn offers it in the menu only", () => rig.useTray(CHARLIE, "Chat options"));
  await rig.step("from the menu", () => rig.menu.getByRole("button", { name: /^Kill branch/ }).click());
  rig.refused.add("POST /api/chats/processes/kill");
  await rig.step("a kill that fails leaves the count where it was", () => rig.useTray(GOLF, /^End/));
  await rig.step("see them all", async () => {
    await rig.choose(GOLF, /^Running processes/);
    // What is in the overlay is not the sidebar's business. That it opened is.
    const overlay = rig.page.getByRole("heading", { name: "Running processes" });
    await expect(overlay).toBeVisible();
    await rig.page.keyboard.press("Escape");
    await expect(overlay).toHaveCount(0);
  });
});

/* ------------------------------------------------------- getting around */

scenario("switching", "chats, views and projects", {}, async (rig) => {
  await rig.step("open another chat", () => rig.row(CHARLIE).click());
  await rig.step("open the memory view", () => rig.control(/^Memory/));
  await rig.step("press it again: back to the chat", () => rig.control(/^Memory/));
  await rig.step("project settings", () => rig.control(/^Project settings/));
  await rig.step("workspace", () => rig.control(/^Workspace/));
  await rig.step("MCP tools", () => rig.control(/^MCP tools/));
  await rig.step("source control", () => rig.control(/^Source Control/));
  await rig.step("CI", () => rig.control(/^CI\/CD/));
  await rig.step("files", () => rig.control(/^Files/));
  await rig.step("metrics", () => rig.control(/^Metrics$/));
  await rig.step("a chat, from there", async () => {
    await rig.header("Chats").click();
    await rig.row(KILO).click();
  });
  await rig.step("another project", () => rig.pickProject("Other repo"));
  await rig.step("a chat in it", () => rig.row(MIKE).click());
  await rig.step("an empty project", () => rig.pickProject("Empty repo"));
  await rig.step("the chat that belongs to no project", async () => {
    await rig.rail.locator('button[aria-haspopup="menu"]').first().click();
    await rig.menu.getByRole("button", { name: "Global chat" }).click();
  });
  await rig.step("back to the first project", () => rig.pickProject("Sidebar fixture"));
  await rig.step("add a project: a page of its own, without the sidebar", async () => {
    await rig.rail.locator('button[aria-haspopup="menu"]').first().click();
    await rig.menu.getByRole("button", { name: /^(Add|New) project/ }).click();
    await expect(rig.rail).toHaveCount(0);
  });
});

scenario("keyboard", "Tab through the column", {}, async (rig) => {
  const { page } = rig;
  /** Every stop on the way down, and whose tray is out when the focus is in it. */
  const walk = async (steps: number) => {
    const stops: string[] = [];
    for (let i = 0; i < steps; i++) {
      await page.keyboard.press("Tab");
      const at = await page.evaluate(async () => {
        const rail = document.querySelector('[data-shell-piece="rail"]')!;
        // Let the tray arrive before asking below whether it is out.
        const sliding = rail.getAnimations({ subtree: true }).filter((a) => a instanceof CSSTransition);
        await Promise.allSettled(sliding.map((a) => a.finished));
        const el = document.activeElement as HTMLElement;
        if (!rail.contains(el)) return null;
        const words = (el.ariaLabel || el.textContent || el.tagName).replace(/\s+/g, " ").trim();
        const cell = el.closest(".group\\/row");
        const tray = cell?.querySelector(".translate-x-full");
        const out = tray && tray.getBoundingClientRect().left < cell!.getBoundingClientRect().right - 1;
        return `${el.dataset.testid ?? "button"}: ${words}${out ? "  (tray out)" : ""}`;
      });
      if (!at) return [...stops, "(out of the sidebar)"];
      stops.push(at);
    }
    return stops;
  };
  await rig.step("focus the project switcher", () => rig.rail.locator("button").first().focus());
  rig.note("Tab, all the way down", `\n  ${(await walk(120)).join("\n  ")}`);
  await rig.step("unfold a branch, then Tab on from its row", async () => {
    await rig.useTray(ALPHA, /^Show/);
    await rig.row(ALPHA).focus();
  });
  rig.note("Tab, fourteen times", `\n  ${(await walk(14)).join("\n  ")}`);
  await rig.step("Enter opens the row that has the focus", async () => {
    await rig.row(GOLF).focus();
    await page.keyboard.press("Enter");
  });
  await rig.step("Space does too", async () => {
    await rig.row(ALPHA_HELPER).focus();
    await page.keyboard.press("Space");
  });
  await rig.step("the menu by keyboard", async () => {
    await rig.tray(GOLF, "Chat options").focus();
    await page.keyboard.press("Enter");
  });
  await rig.step("and out again", () => page.keyboard.press("Escape"));
  await rig.step("Tab into a tray and out again before it has slid in", async () => {
    // The slide takes 150 ms, too short to be sure of beating.
    const slow = await page.addStyleTag({ content: ".translate-x-full { transition-duration: 60s !important; }" });
    await rig.row(DELTA).focus();
    await page.keyboard.press("Tab");
    await expect(rig.tray(DELTA, "Chat options")).toBeFocused();
    // Without this the step would also pass with the tray already in, and prove nothing.
    expect(await rig.row(DELTA).evaluate((row) => row.parentElement!.scrollLeft)).toBeGreaterThan(0);
    await page.keyboard.press("Tab");
    await slow.evaluate((tag) => (tag as HTMLStyleElement).remove());
  });
  rig.note("scrolled sideways by it", await page.evaluate(() =>
    [...document.querySelectorAll("*")].filter((el) => el.scrollLeft).map((el) => `${el.className} by ${el.scrollLeft}px`)));
});

scenario("viewer", "somebody who may only look", { auth: fx.VIEWER }, async (rig) => {
  await rig.step("opened");
  await rig.step("a row's menu", () => rig.useTray(ALPHA, "Chat options"));
  await rig.step("copying is still allowed", () => rig.menu.getByRole("button", { name: "Copy chat ID" }).click());
  rig.note("put on the clipboard", await rig.copied());
});

/* ------------------------------------------------------------ the groups */

scenario("groups", "Controls, Apps and Chats: one open at a time", { height: 700 }, async (rig) => {
  const { page } = rig;
  const list = rig.rail.locator("#sidebar-group-chats");
  const scrolled = () => list.evaluate((el) => el.scrollTop);
  await rig.step("unfold a branch and scroll the chats", async () => {
    await rig.useTray(ALPHA, /^Show/);
    await list.evaluate((el) => (el.scrollTop = 150));
  });
  await rig.step("open Controls: Chats closes, and says how many wait for an answer", () => rig.header("Controls").click());
  await rig.step("one of them is answered", () => {
    rig.status(ECHO, "running");
    rig.emit({ type: "attention-resolve", id: `ask_${ECHO}`, chatId: ECHO });
  });
  await rig.step("a page: the group stays open", () => rig.control(/^Workspace/));
  await rig.step("open Apps: Controls keeps the mark of the page that is showing", () => rig.header("Apps").click());
  await rig.step("open Chats by keyboard: the branch is still unfolded", async () => {
    await rig.header("Chats").focus();
    await page.keyboard.press("Enter");
  });
  rig.note("still scrolled by", `${await scrolled()}px`);
  await rig.step("press the open one: it stays", () => rig.header("Chats").click({ force: true }));
  await rig.step("a new chat, from Controls: Chats opens to show it", async () => {
    await rig.header("Controls").click();
    await rig.nav("New chat").click();
  });
  await rig.step("Apps, then a project without a repo: no such group, so Chats", async () => {
    await rig.header("Apps").click();
    await rig.rail.locator('button[aria-haspopup="menu"]').first().click();
    await rig.menu.getByRole("button", { name: "Global chat" }).click();
  });
  await rig.step("its controls are the ones that need no repo", () => rig.header("Controls").click());
  await rig.step("back in a project with apps", () => rig.pickProject("Sidebar fixture"));
  rig.note("remembered on this device", await page.evaluate(() => localStorage.getItem("dispatch:sidebar-group")));
});

/* ------------------------------------------------------------- layouts */

/** As the settings page would save it: Controls renamed, a group of its own, and one control hidden. */
const APP_LAYOUT = {
  groups: [
    { id: "chats", label: "Chats", controls: [] },
    { id: "g-repo", label: "Repo", controls: ["git", "acme:board", "files"] },
    { id: "controls", label: "Everything else", controls: ["workspace"] },
    { id: "apps", label: "Apps", controls: [] },
  ],
  hidden: ["metrics"],
};
const PROJECT_LAYOUT = {
  groups: [
    { id: "g-ship", label: "Ship", controls: ["ci", "git"] },
    { id: "controls", label: "Controls", controls: [] },
    { id: "chats", label: "Chats", controls: [] },
    { id: "apps", label: "Apps", controls: [] },
  ],
  hidden: [],
  defaultOpen: "g-ship",
};

scenario("layout", "the app's layout: groups of its own, and Chats at the top", { layouts: { app: APP_LAYOUT } }, async (rig) => {
  await rig.step("opened: Chats is the last one opened, as before");
  await rig.step("open a group of its own: no row for a control that is not there", () => rig.header("Repo").click());
  await rig.step("a page from it", () => rig.nav(/^Source Control/).click());
  await rig.step("Controls by its new name: what is in no group is in here, and Repo keeps the mark", () => rig.header("Everything else").click());
  await rig.step("another project has the same groups", () => rig.pickProject("Other repo"));
  rig.note("headers shown", await rig.headersShown());
});

scenario("project-layout", "a project's layout, in place of the app's", { layouts: { app: { ...APP_LAYOUT, defaultOpen: "apps" }, project: PROJECT_LAYOUT } }, async (rig) => {
  await rig.step("opened on the group it names");
  await rig.step("unfold a branch in Chats", async () => {
    await rig.header("Chats").click();
    await rig.useTray(ALPHA, /^Show/);
  });
  await rig.step("the layout changes: Chats moves, stays open, and the branch is still unfolded", () => {
    const groups = [PROJECT_LAYOUT.groups[2], PROJECT_LAYOUT.groups[3], PROJECT_LAYOUT.groups[0], PROJECT_LAYOUT.groups[1]];
    const project = { ...rig.projects.find((p) => p.id === fx.PROJECT_ID)!, sidebar: readSidebarLayout({ ...PROJECT_LAYOUT, groups }) };
    rig.emit({ type: "project-update", project });
  });
  await rig.step("a project without one: the app's, on the group that names", () => rig.pickProject("Other repo"));
  await rig.step("the global project uses the app's too, and has no Apps to start on", async () => {
    await rig.rail.locator('button[aria-haspopup="menu"]').first().click();
    await rig.menu.getByRole("button", { name: "Global chat" }).click();
  });
  await rig.step("back: on the group it names again", () => rig.pickProject("Sidebar fixture"));
  rig.note("headers shown", await rig.headersShown());
  rig.note("remembered on this device", await rig.page.evaluate(() => localStorage.getItem("dispatch:sidebar-group")));
});

scenario("layout-phone", "a layout on a phone", { ...PHONE, layouts: { app: { ...APP_LAYOUT, defaultOpen: "g-repo" } } }, async (rig) => {
  const { page } = rig;
  await rig.step("opened on the group it names");
  await page.getByRole("navigation").getByRole("button", { name: "More" }).tap();
  const sheet = page.getByRole("dialog", { name: "More" });
  await expect(sheet).not.toHaveAttribute("inert");
  rig.note("the More sheet", await sheet.ariaSnapshot());
  await rig.step("a page from the sheet", () => sheet.getByRole("button", { name: "Files" }).tap());
});

scenario("layout-editor", "a project gets a layout of its own, by keyboard", { layouts: { app: APP_LAYOUT } }, async (rig) => {
  const { page } = rig;
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const groups = page.getByRole("list", { name: "Groups, in order" });
  const press = async (name: string) => {
    await button(name).focus();
    await page.keyboard.press("Enter");
  };
  /** Where the focus went, which a mouse would never notice. */
  const focused = (name: string) => expect(button(name)).toBeFocused();

  await rig.header("Everything else").click();
  await rig.nav(/^Project settings/).click();
  await page.getByRole("button", { name: /^Sidebar(?! fixture)/ }).click();
  await press("Customize for this project");
  await expect(button("Save")).toBeVisible();

  await press("Move Files up");
  await focused("Move Files up");
  await press("Move Files up");
  await focused("Move Files down"); // The top: "up" has nowhere left to go.
  await press("Move Source Control to another group");
  await expect(page.getByRole("group", { name: "Move Source Control to" }).getByRole("button", { name: "Everything else" })).toBeFocused();
  await page.keyboard.press("Escape");
  await focused("Move Source Control to another group");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await focused("Move Source Control to another group");
  await press("Hide Memory");
  await focused("Show Memory");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("status").filter({ hasText: "Memory shown, in Everything else" })).toBeAttached();
  await focused("Move Memory up");
  await press("Hide Memory");
  await page.evaluate(() => void (Math.random = () => 0.123456789)); // A new group's id is random, and is in the request.
  await press("Add group");
  await page.keyboard.type("Later");
  const start = page.getByLabel(/^Group open at the start/);
  await expect(start.getByRole("option", { name: "Later (empty)" })).toHaveAttribute("disabled");
  await press("Move CI/CD to another group");
  await page.getByRole("group", { name: "Move CI/CD to" }).getByRole("button", { name: "Later" }).press("Enter");
  await start.selectOption({ label: "Later" });
  await press("Move CI/CD to another group");
  await page.getByRole("group", { name: "Move CI/CD to" }).getByRole("button", { name: "Everything else" }).press("Enter");
  await expect(page.getByText("Later is empty, so Chats opens instead.")).toBeVisible();
  await press("Move Later up");
  await focused("Move Later up");
  await press("Delete Repo");
  await focused("Add group");
  await start.selectOption({ label: "Everything else" });
  rig.note("the editor", await groups.ariaSnapshot());
  await rig.step("save: the sidebar follows", () => button("Save").click());
  await rig.step("the app's layout again", async () => {
    await press("Use the app layout");
    await button("Save").click();
  });
  // Changed and changed back is no edit, so what a git pull then brings is shown, not overwritten.
  const pulled = (sidebar?: typeof PROJECT_LAYOUT) =>
    rig.emit({ type: "project-update", project: { ...rig.projects.find((p) => p.id === fx.PROJECT_ID)!, sidebar } });
  await press("Customize for this project");
  await press("Use the app layout");
  pulled(PROJECT_LAYOUT);
  await expect(page.getByText("This project has its own layout")).toBeVisible();
  await expect(button("Save")).toHaveCount(0);
  pulled();
  // Shown into an empty group it is the only row, so neither arrow can take the focus.
  const hideAll = async () => {
    const hide = page.getByRole("list", { name: "Everything else", exact: true }).getByRole("button", { name: /^Hide / });
    for (let left = await hide.count(); left > 0; left--) {
      await hide.first().click();
      await expect(hide).toHaveCount(left - 1);
    }
  };
  await press("Customize for this project");
  await hideAll();
  await press("Show Memory");
  await focused("Move Memory to another group");
  await press("Delete Repo");
  await hideAll();
  await press("Show Memory");
  await focused("Hide Memory");
});

/**
 * A page of the plugin `demo`, registered when the scenario says so. Its count and its
 * content each fail on request, and an input in it holds state of its own.
 */
function registerDemoPage(): void {
  type Hook = (project: { id: string; name: string; repoPath?: string }) => unknown;
  const w = window as unknown as { demo: { React: typeof import("react"); slots: { page(def: Record<string, unknown>): () => void } }; demoOff: () => void; demoSet: Record<string, (v: unknown) => void> };
  const { createElement: h, useEffect, useState } = w.demo.React;
  w.demoSet = {};
  /** What the scenario set last under this name. */
  const useSet = (name: string, first: unknown) => {
    const [value, set] = useState(first);
    useEffect(() => void (w.demoSet[name] = set), [name]);
    if (value === "throw") throw new Error(`the ${name} broke`);
    return value;
  };
  const useCount: Hook = () => useSet("count", 3);
  const render: Hook = (project) => {
    useSet("page", null);
    return h("div", null, h("p", null, `${project.name} at ${project.repoPath ?? "no repo"}`), h("input", { "aria-label": "Note" }));
  };
  w.demoOff = w.demo.slots.page({ id: "notes", label: "Notes", icon: () => h("svg", { "aria-hidden": true }), needsRepo: true, useCount, render });
}

const PLUGIN_LAYOUT = {
  groups: [{ id: "g-demo", label: "Mine", controls: ["demo:notes"] }, ...APP_LAYOUT.groups],
  hidden: [],
  defaultOpen: "g-demo",
  // With no Home to land on, a switch keeps the page that is open: the case recorded below.
  landing: "chat",
};

scenario("plugin-page", "a plugin's page, from arriving late to going away", { plugin: true, layouts: { app: PLUGIN_LAYOUT } }, async (rig) => {
  const { page } = rig;
  const main = page.locator("main");
  const note = main.getByLabel("Note");
  const set = (name: string, to: unknown) => page.evaluate(([name, to]) => (window as unknown as { demoSet: Record<string, (v: unknown) => void> }).demoSet[name as string]!(to), [name, to]);
  await page.waitForFunction(() => "demo" in window);
  await rig.step("before it registers: the group that starts open is not there, so Chats is");
  await rig.step("it registers: its group appears, open", () => page.evaluate(registerDemoPage));
  await rig.step("open it", () => rig.nav(/^Notes/).click());
  await note.fill("about this project");
  rig.note("the page", await main.ariaSnapshot());
  await rig.step("another project", () => rig.pickProject("Other repo"));
  await expect(note).toHaveValue("");
  rig.note("the page", await main.ariaSnapshot());
  await rig.step("the count throws: the row stays, without one", () => set("count", "throw"));
  await rig.step("the page throws: it says so, and the sidebar is as it was", () => set("page", "throw"));
  rig.note("the page", await main.ariaSnapshot());
  await main.getByRole("button", { name: "Retry" }).click();
  await expect(note).toBeVisible();
  await rig.step("press it again: back to the chat", () => rig.nav(/^Notes/).click());
  await rig.step("and once more", () => rig.nav(/^Notes/).click());
  await rig.step("the global project, which has no repo for it", async () => {
    await rig.rail.locator('button[aria-haspopup="menu"]').first().click();
    await rig.menu.getByRole("button", { name: "Global chat" }).click();
  });
  await rig.pickProject("Sidebar fixture");
  await rig.nav(/^Notes/).click();
  await expect(note).toBeVisible();
  await rig.step("it goes while it is on screen: back to the chat, and the group is gone", () => page.evaluate(() => (window as unknown as { demoOff: () => void }).demoOff()));

  // An editor that is already open has to notice both.
  await rig.header("Everything else").click();
  await rig.nav(/^Project settings/).click();
  await page.getByRole("button", { name: /^Sidebar(?! fixture)/ }).click();
  await page.getByRole("button", { name: "Customize for this project", exact: true }).click();
  const mine = page.getByRole("list", { name: "Mine", exact: true });
  await expect(mine).toContainText("demo:notes (not available)");
  await page.evaluate(registerDemoPage);
  await expect(mine).toContainText("Notes");
  await expect(mine).not.toContainText("not available");
});

scenario("layout-viewer", "somebody who may only look at a layout", { auth: fx.VIEWER, layouts: { project: PROJECT_LAYOUT } }, async (rig) => {
  const { page } = rig;
  const editor = page.getByRole("list", { name: "Groups, in order" });
  const live = editor.locator(":is(button, input, select):enabled");
  await rig.control(/^Project settings/);
  await page.getByRole("button", { name: /^Sidebar(?! fixture)/ }).click();
  await expect(page.getByRole("note").filter({ hasText: "Read-only access" })).toBeVisible();
  await expect(editor.getByRole("button", { name: "Hide CI/CD" })).toBeVisible();
  await expect(live).toHaveCount(0);
  for (const name of ["Use the app layout", "Add group", "Reset to the built-in layout"]) await expect(page.getByRole("button", { name })).toBeDisabled();
  await page.evaluate('import("/src/stores/view.ts").then((m) => m.openAppSettings("sidebar"))');
  await expect(page.getByText("One project has its own layout")).toBeVisible();
  await expect(editor.getByRole("button", { name: "Hide Metrics" })).toBeVisible();
  await expect(live).toHaveCount(0);
  await expect(page.getByLabel(/^Group open at the start/)).toBeDisabled();
  await expect(page.getByRole("note").filter({ hasText: "Read-only access" })).toBeVisible();
  // A link only goes somewhere, so it works for them too.
  await page.getByText("One project has its own layout").getByRole("button").click();
  await expect(page.getByRole("button", { name: "Use the app layout" })).toBeVisible();
});

/* ----------------------------------------------------------- on a phone */

scenario("phone", "on a phone", PHONE, async (rig) => {
  const { page } = rig;
  const picker = page.getByRole("navigation").getByRole("button", { name: /Chats/ });
  await rig.step("opened on the list");
  await rig.step("tap a chat: the list goes away", () => rig.row(CHARLIE).tap());
  await rig.step("bring it back", () => picker.tap());
  await rig.step("hold a row: its tray comes out and the chat does not open", () => rig.press(rig.row(ALPHA), 600));
  await rig.step("tap a button in the tray", () => rig.tray(ALPHA, /^Show/).tap());
  await rig.step("hold another row", () => rig.press(rig.row(BRAVO), 600));
  await rig.step("press anywhere else: it goes back in", () => rig.header("Chats").tap({ force: true }));
  await rig.step("a short press opens the chat", () => rig.press(rig.row(KILO), 80));
  await rig.step("the menu from a held row", async () => {
    await picker.tap();
    await rig.press(rig.row(KILO), 600);
    await rig.tray(KILO, "Chat options").tap();
  });
  await rig.step("rename from it", () => rig.menu.getByRole("button", { name: "Rename" }).tap());
  await rig.step("save", async () => {
    await page.keyboard.type("Kilo by thumb");
    await page.keyboard.press("Enter");
  });
  await rig.step("open a view", () => rig.control(/^Memory/));
  await rig.step("from a view with no chat open, the bar's Chats goes to the list", () => picker.tap());
  await rig.step("start a chat", async () => {
    await picker.tap();
    await rig.nav("New chat").tap();
  });
});

/* -------------------------------------------------------- how it looks */

/** Lets rows slide, and tells which were told to since the last time it was asked. */
async function watchSlides(rig: SidebarRig): Promise<() => Promise<string[]>> {
  await rig.page.emulateMedia({ reducedMotion: "no-preference" });
  await rig.page.evaluate(() => {
    const moved: string[] = [];
    (window as unknown as { __moved: string[] }).__moved = moved;
    new MutationObserver((all) => {
      for (const m of all) {
        const row = m.target as HTMLElement;
        const by = /translateY\((-?)/.exec(row.style.transform);
        // Twice for one slide, or once, depending on which writes the observer is told of together.
        if (by && row.dataset.flipId) moved.push(`${row.dataset.flipId} ${by[1] ? "up" : "down"}`);
      }
    }).observe(document.querySelector('[data-shell-piece="rail"]')!, { attributes: true, attributeFilter: ["style"], subtree: true });
  });
  return async () => {
    const all = await rig.page.evaluate(() => (window as unknown as { __moved: string[] }).__moved.splice(0));
    return [...new Set(all)].sort();
  };
}

scenario("slide", "which rows slide when the order changes", {}, async (rig) => {
  const moved = await watchSlides(rig);
  await rig.step("an idle chat near the end starts", () => rig.status(KILO, "running"));
  // Down, not up, for the ones it passes: a row is first put back where it was.
  rig.note("told to slide, from", await moved());
  await rig.step("unfold a branch: the rows under it are simply lower", () => rig.useTray(ALPHA, /^Show/));
  rig.note("told to slide, from", await moved());
  await rig.step("another starts while the group is closed, and it is opened again", async () => {
    await rig.header("Controls").click();
    rig.status(DELTA, "running");
    await expect.poll(() => rig.page.evaluate(`import("/src/stores/chats.ts").then((m) => m.useChats.getState().byId["${DELTA}"].status)`)).toBe("running");
    await rig.header("Chats").click();
  });
  // Nobody saw the row leave its old place, so nothing may move now.
  rig.note("told to slide, from", await moved());
});

scenario("slide-boot", "no row slides because the boot animation ended", {}, async (rig) => {
  const { page } = rig;
  const root = page.locator("html");
  const moved = await watchSlides(rig);
  /** The sidebar draws again with every row where it was. */
  const redraw = async (when: string) => {
    const row = rig.row(KILO);
    rig.update(KILO, { title: `${rig.chats.find((c) => c.id === KILO)!.title}, ${when}` });
    await expect(row).toContainText(when);
  };
  // Its own boot is over first, or that would take the attribute away from this one.
  await expect(root).not.toHaveAttribute("data-shell-entrance");
  await page.addStyleTag({ content: '[data-shell-piece="rail"] > * { animation-duration: 600s !important; }' });
  await root.evaluate((el) => void (el.dataset.shellEntrance = "direct"));
  await redraw("during it");
  await expect.poll(() => rig.rail.locator(":scope > *").last().evaluate((el) => getComputedStyle(el).transform)).not.toBe("none");
  rig.note("told to slide during it", await moved());
  await root.evaluate((el) => void delete el.dataset.shellEntrance);
  await redraw("after it");
  rig.note("told to slide after it", await moved());
  await rig.step("a real change of order still slides", () => rig.status(KILO, "running"));
  rig.note("told to slide, from", await moved());
});

for (const theme of ["dark", "light"] as const) {
  scenario(`look-${theme}`, `how it looks, ${theme}`, { theme }, async (rig) => {
    const { page } = rig;
    await rig.shot("rest");
    await rig.useTray(ALPHA, /^Show/);
    await rig.chevron(ALPHA_HELPER).click();
    await rig.useTray(BRAVO, /^Show all/);
    await rig.row(BRAVO_WORKER).click();
    await rig.shot("unfolded");
    // The tray is out while its menu is open only because the focus is in the row.
    await rig.tray(ALPHA, "Chat options").focus();
    await rig.shot("tray");
    await page.keyboard.press("Enter");
    await rig.shot("menu");
    await page.keyboard.press("Escape");
    await rig.choose(KILO, "Rename");
    await expect(page.getByRole("textbox", { name: "Rename chat" })).toBeFocused();
    // A caret blinks; the selection it starts with does not.
    await rig.shot("rename");
    await page.keyboard.press("Escape");
    await rig.nav("New chat").click();
    await rig.shot("creating");
    await rig.control(/^Memory/);
    await rig.shot("view");
    await rig.header("Apps").click();
    await rig.shot("apps");
    await rig.pickProject("Empty repo");
    await rig.shot("empty");
    await rig.step("at the end");
  });
}

scenario("look-phone", "how it looks, phone", { ...PHONE, height: 844 }, async (rig) => {
  await rig.shot("rest");
  await rig.press(rig.row(ALPHA), 600);
  await rig.shot("held");
  await rig.step("at the end");
});

scenario("look-viewer", "how it looks to somebody who may only look", { auth: fx.VIEWER }, async (rig) => {
  await rig.useTray(ALPHA, "Chat options");
  await rig.shot("menu");
  await rig.step("at the end");
});
