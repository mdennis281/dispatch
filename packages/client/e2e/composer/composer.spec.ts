/**
 * What the composer does, written down.
 *
 * NOT RUN ON PRS. The client's vitest runs in `node` and cannot mount a component,
 * and no test there imports Composer.tsx, so a green PR says nothing about the one
 * surface everybody types into. This is what says something, and nightly.yml runs it
 * against main: a change you did not record is an issue the next morning. Run it
 * before and after changing the composer:
 *
 *   pnpm --filter @dispatch/shared build                     # once per checkout
 *   # on the code you trust: writes the DOM and screenshot baseline for this machine
 *   pnpm --filter @dispatch/client e2e:composer --update-snapshots=all
 *   # on your change: compares
 *   pnpm --filter @dispatch/client e2e:composer
 *
 * `recordings/*.txt` is committed, so a deliberate change to what the composer
 * sends or says is a readable diff in your PR. The DOM and the pixels are not (see
 * ../recording/rig.ts); point DISPATCH_COMPOSER_BASELINE at one directory to share them
 * between two worktrees. A run that finds no local baseline writes one, and the
 * screenshots report themselves as failed that first time.
 *
 * `fit-*-<platform>.txt` depends on the width of the fonts, so it is per platform. The
 * Linux ones are the nightly runner's: when a change to the toolbar is meant to move
 * them, run "Nightly tests" on your branch and commit the two files from its
 * `browser-recordings` artifact.
 *
 * Whether typing got slower is a separate question with a separate spec, because it
 * has to run alone: `pnpm --filter @dispatch/client e2e:composer-cost`.
 *
 * What it cannot see: a real microphone (speech recognition is faked, so what is
 * covered is everything from the recogniser's events onwards), a real on-screen
 * keyboard (`--dp-kb` is set by hand), and any engine but Chromium.
 */
import { expect, test } from "@playwright/test";
import * as fx from "./fixture.js";
import { Rig, type FileSpec, type RigOptions } from "./rig.js";

const { ALPHA, BRAVO, CHARLIE, DELTA, ECHO, FOXTROT } = fx;

/** One scenario: a title for people, an id for its files. */
function scenario(
  id: string,
  title: string,
  opts: RigOptions,
  run: (rig: Rig) => Promise<void>,
  variant?: string,
): void {
  test(title, async () => {
    const rig = await Rig.open(test.info(), id, opts);
    await run(rig);
    await rig.finish(variant);
  });
}

const image = (name: string): FileSpec => ({ name, type: "image/png", body: "not really a png" });
const text = (name: string): FileSpec => ({ name, type: "text/markdown", body: "# notes" });

/** The app's own modules, imported in the page: what a plugin or the Settings page would call. */
const PREFS = "/src/lib/composerPrefs.ts";
const ENGINES = "/src/lib/engines.ts";
const KEYBINDS = "/src/stores/keybinds.ts";

/* ------------------------------------------------------------ text and send */

scenario("typing", "typing and sending from an idle chat", {}, async (rig) => {
  const { page } = rig;
  const type = (t: string) => page.keyboard.type(t);
  const press = (k: string) => page.keyboard.press(k);

  await rig.step("opened: the caret is already in the box");
  await rig.step("send with nothing typed", () => press("Control+Enter"));
  await rig.step("type a line", () => type("first line"));
  await rig.step("Enter starts a new paragraph", async () => {
    await press("Enter");
    await type("second");
  });
  await rig.step("Shift+Enter breaks the line", async () => {
    await press("Shift+Enter");
    await type("third");
  });
  await rig.step("markdown stays literal", async () => {
    await press("Enter");
    await type("1. one **bold** # not a heading");
  });
  await rig.step("Ctrl+Enter sends", () => press("Control+Enter"));
  await rig.step("spaces alone do not send", async () => {
    await type("   ");
    await press("Control+Enter");
  });
  await rig.step("type and click Send in one breath", async () => {
    await type("by button");
    await rig.tool("Send").click();
  });
  await rig.step("Ctrl+Shift+Enter just sends when idle", async () => {
    await rig.editor.click();
    await type("idle interrupt chord");
    await press("Control+Shift+Enter");
  });
  await rig.step("Enter as the Send key, bound while the editor is open", async () => {
    await page.evaluate(async (path) => {
      const m = (await import(/* @vite-ignore */ path)) as {
        useKeybinds: { getState: () => { setBinding: (id: string, chord: string) => void } };
      };
      m.useKeybinds.getState().setBinding("composer.send", "enter");
    }, KEYBINDS);
  });
  await rig.step("Enter now sends", async () => {
    await type("plain enter");
    await press("Enter");
  });
});

scenario("send-modes", "sending into a running turn", { chat: CHARLIE }, async (rig) => {
  const { page } = rig;
  const send = async (words: string, chord: string) => {
    await rig.editor.click();
    await page.keyboard.type(words);
    await page.keyboard.press(chord);
  };
  await rig.step("a turn is running");
  await rig.step("Ctrl+Enter uses the default", () => send("steer it", "Control+Enter"));
  await rig.step("Shift+Enter queues", () => send("queue it", "Shift+Enter"));
  await rig.step("Ctrl+Shift+Enter interrupts", () => send("interrupt it", "Control+Shift+Enter"));
  await rig.step("Enter is still a newline", () => send("still here", "Enter"));
  await rig.step("open the other send types", () => rig.tool("Other send types").click());
  await rig.step("a row sends with that type", () => rig.item(/^Queue/).click());
  await rig.step("pin Interrupt as the default", async () => {
    await rig.tool("Other send types").click();
    await rig.item("Make Interrupt the default").click();
  });
  await rig.step("close the menu and send with the new default", async () => {
    await page.keyboard.press("Escape");
    await send("by the new default", "Control+Enter");
  });
  await rig.step("the button uses it too", async () => {
    await page.keyboard.type("by the button");
    await rig.tool("Interrupt").click();
  });
  rig.sendModeStatus = 409;
  await rig.step("a refused pin goes back and says so", async () => {
    await rig.tool("Other send types").click();
    await rig.item("Make Queue the default").click();
  });
  await rig.step("sending clears the message", async () => {
    await page.keyboard.press("Escape");
    await send("clears the error", "Control+Enter");
  });
  await rig.step("two steering, one waiting", () =>
    rig.emit({ type: "chat-status", chatId: CHARLIE, status: "running", queued: 2, pending: 1 }),
  );
  await rig.step("one steering, two waiting", () =>
    rig.emit({ type: "chat-status", chatId: CHARLIE, status: "running", queued: 1, pending: 2 }),
  );
  await rig.step("Stop", () => rig.tool("Stop").click());
  await rig.step("the turn ends", () =>
    rig.emit({ type: "chat-status", chatId: CHARLIE, status: "idle", queued: 0, pending: 0 }),
  );
});

/* ------------------------------------------------------------------- drafts */

scenario("drafts", "drafts survive switching chats and reloading", {}, async (rig) => {
  const { page } = rig;
  await rig.step("type in Alpha", async () => {
    await page.keyboard.type("alpha draft");
    await page.keyboard.press("Enter");
    await page.keyboard.type("second line ");
  });
  await rig.step("attach a file", () => rig.paste({ files: [text("notes.md")] }));
  await rig.step("open Bravo: empty, focused", () => rig.openChat(BRAVO));
  await rig.step("type in Bravo", () => page.keyboard.type("bravo draft"));
  await rig.step("back to Alpha: text, trailing space and file", () => rig.openChat(ALPHA));
  await rig.step("the caret is at the end", () => page.keyboard.type("more"));
  await rig.step("switch away with the last keystroke unsaved", async () => {
    await page.keyboard.type("!");
    await rig.openChat(BRAVO);
  });
  await rig.step("and back", () => rig.openChat(ALPHA));
  await rig.step("reload", () => rig.reload());
  await rig.step("send clears the draft", () => page.keyboard.press("Control+Enter"));
  await rig.step("reload again", () => rig.reload());
  await rig.step("Bravo still has its own", () => rig.openChat(BRAVO));
  await rig.step("deleting the text deletes the draft", async () => {
    await page.keyboard.press("Control+A");
    await page.keyboard.press("Backspace");
  });
  await rig.step("opening a chat does not steal the caret from another field", async () => {
    await page.evaluate(() => {
      const input = Object.assign(document.createElement("input"), { id: "elsewhere" });
      document.body.append(input);
    });
    await page.locator("#elsewhere").focus();
    await page.evaluate((title) => {
      const row = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes(title));
      row!.click();
    }, fx.TITLE[ALPHA]!);
    await expect(page.getByText(`A reply in ${fx.TITLE[ALPHA]}.`)).toBeVisible();
  });
  rig.note("still in the other field", await page.evaluate(() => document.activeElement?.id));
});

scenario("failed-send", "a refused message comes back to the box", {}, async (rig) => {
  const { page } = rig;
  const edit = () => page.getByTestId("pending-send").getByRole("button", { name: "Edit" }).first();
  rig.ack = "refuse";
  await rig.step("send text and a file", async () => {
    await rig.paste({ files: [text("notes.md")] });
    await expect(rig.composer.getByText("notes.md")).toBeVisible();
    await rig.editor.click();
    await page.keyboard.type("lost line one");
    await page.keyboard.press("Enter");
    await page.keyboard.type("lost line two");
    await page.keyboard.press("Control+Enter");
  });
  await rig.step("Edit puts both back", () => edit().click());
  await rig.step("send it again", () => page.keyboard.press("Control+Enter"));
  await rig.step("start another message, then Edit: appended below", async () => {
    await page.keyboard.type("already typing");
    await edit().click();
  });
  await rig.step("clear, and send only a file", async () => {
    await page.keyboard.press("Control+A");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Control+Enter");
  });
  await rig.step("Edit brings back the file alone", () => edit().click());
  rig.ack = "hold";
  await rig.step("a send nobody has answered yet", () => rig.tool("Send").click());
});

/* -------------------------------------------------------------- attachments */

scenario("attachments", "attaching, removing and annotating", {}, async (rig) => {
  const { page } = rig;
  const pick = async (files: { name: string; mimeType: string; buffer: Buffer }[]) => {
    await rig.tool("Attach").click();
    const chooser = page.waitForEvent("filechooser");
    await rig.item(/^Attach files/).click();
    await (await chooser).setFiles(files);
  };
  await rig.step("open the attach menu", () => rig.tool("Attach").click());
  await rig.step("close it", () => page.keyboard.press("Escape"));
  await rig.step("pick two files", () =>
    pick([
      { name: "shot.png", mimeType: "image/png", buffer: fx.PNG },
      { name: "report.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF") },
    ]),
  );
  await rig.step("paste an image", () => rig.paste({ files: [image("pasted.png")] }));
  await rig.step("drop a file on the text", () => rig.drag("drop", ".ProseMirror", { files: [text("dropped.md")] }));
  await rig.step("drop a file on the toolbar", () =>
    rig.drag("drop", "input[type=file]", { files: [{ name: "Makefile", type: "", body: "all:" }] }),
  );
  await rig.step("remove the second", () =>
    rig.composer.getByRole("button", { name: "remove attachment" }).nth(1).click({ force: true }),
  );
  await rig.step("send the attachments with no text", async () => {
    await rig.editor.click();
    await page.keyboard.press("Control+Enter");
  });

  await rig.step("open an image to annotate", async () => {
    await rig.paste({ files: [image("draw-on-me.png")] });
    await rig.tool("Edit image").click();
    await expect(page.getByRole("dialog", { name: "Edit image" }).getByRole("button", { name: "Apply" })).toBeVisible();
  });
  await rig.step("draw and apply: the marked copy takes its place", async () => {
    const dialog = page.getByRole("dialog", { name: "Edit image" });
    const box = (await dialog.locator("canvas").first().boundingBox())!;
    await page.mouse.move(box.x + box.width * 0.45, box.y + box.height * 0.45);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.55, box.y + box.height * 0.55, { steps: 6 });
    await page.mouse.up();
    await dialog.getByRole("button", { name: "Apply" }).click();
    await expect(dialog).toBeHidden();
  });
  await rig.step("open it again and cancel", async () => {
    await rig.tool("Edit image").click();
    await page.getByRole("dialog", { name: "Edit image" }).getByRole("button", { name: "Cancel" }).click();
  });
  await rig.step("remove it", () =>
    rig.composer.getByRole("button", { name: "remove attachment" }).first().click({ force: true }),
  );
});

scenario("uploads", "uploads that fail, dawdle or finish elsewhere", {}, async (rig) => {
  const { page } = rig;
  let release: () => void = () => {};
  const hold = () =>
    new Promise<null>((r) => {
      release = () => r(null);
    });

  rig.onUpload = async () => ({ status: 413, json: { error: "too big for the fixture" } });
  await rig.step("an upload is refused", () => rig.paste({ files: [image("huge.png")] }));
  rig.onUpload = hold;
  await rig.step("a slow upload clears the error and shows a spinner", () => rig.paste({ files: [image("slow.png")] }));
  await rig.step("nothing sends while it is going up", async () => {
    await rig.editor.click();
    await page.keyboard.type("wait for it");
    await page.keyboard.press("Control+Enter");
  });
  await rig.step("it lands", () => release());
  await rig.step("now it sends", () => page.keyboard.press("Control+Enter"));
  await rig.step("start another and leave for Bravo", async () => {
    await rig.paste({ files: [image("left-behind.png")] });
    await rig.openChat(BRAVO);
  });
  await rig.step("it lands while Bravo is open", () => release());
  await rig.step("and is waiting in Alpha", () => rig.openChat(ALPHA));
  rig.onUpload = null;
  await rig.step("a folder is refused, the file beside it attached", () =>
    rig.drag("drop", ".ProseMirror", { files: [text("folder"), text("beside.md")], folders: 1 }),
  );
  await rig.step("two folders and nothing else", () =>
    rig.drag("drop", ".ProseMirror", { files: [text("a"), text("b")], folders: 2 }),
  );
});

scenario("paste-and-paths", "pasted text, dragged paths and the path picker", {}, async (rig) => {
  const { page } = rig;
  const clear = async () => {
    await rig.editor.click();
    await page.keyboard.press("Control+A");
    await page.keyboard.press("Backspace");
  };
  await rig.step("paste plain text with line breaks", () => rig.paste({ text: "one\ntwo\n\nthree" }));
  await rig.step("paste a link from a page: markdown, literally", async () => {
    await clear();
    await rig.paste({
      html: '<p>See <a href="https://example.com/a?b=1&amp;c=2">the &lt;docs&gt;</a></p><p><a href="https://example.com">https://example.com</a><br>end</p>',
      text: "See the <docs>",
    });
  });
  await rig.step("paste rich text without a link: ProseMirror's own handling", async () => {
    await clear();
    await rig.paste({ html: "<p>plain <b>bold</b></p>", text: "plain bold" });
  });
  await rig.step("drop an editor tab: its path", async () => {
    await clear();
    await rig.drag("drop", ".ProseMirror", { uriList: "file:///C:/work/a%20b.ts\nfile:///C:/work/c.ts" });
  });
  await rig.step("drop a path as text, on the toolbar", () =>
    rig.drag("drop", "input[type=file]", { text: "/home/me/notes.md" }),
  );
  await rig.step("drop a word: not ours", () => rig.drag("drop", "input[type=file]", { text: "just a word" }));
  await rig.step("open the path picker: it starts in the chat's worktree", async () => {
    await clear();
    await rig.tool("Attach").click();
    await rig.item(/^Insert file path/).click();
    await expect(page.getByRole("option", { name: /notes\.md/ })).toBeVisible();
  });
  await rig.step("choose two: inserted with the server's separators", async () => {
    await page.getByRole("option", { name: /notes\.md/ }).click();
    await page.getByRole("option", { name: /todo\.txt/ }).click({ modifiers: ["Control"] });
    await page.getByRole("button", { name: /^Select/ }).click();
  });
  await rig.step("open it from a chat with no worktree, and cancel", async () => {
    await rig.openChat(BRAVO);
    await rig.tool("Attach").click();
    await rig.item(/^Insert file path/).click();
    await page.getByRole("button", { name: "Cancel" }).click();
  });
});

scenario("drag-overlay", "what a drag over the window promises", {}, async (rig) => {
  const { page } = rig;
  // A drag repeats `dragover` for as long as it lasts, and the overlay goes 220ms
  // after the last one, so these are captured mid-stream instead of after settling.
  const during = async (label: string, fire: () => Promise<void>) => {
    const timer = setInterval(() => void fire().catch(() => {}), 60);
    await rig.step(label);
    clearInterval(timer);
    await page.waitForTimeout(400);
  };
  const overWindow = (files: boolean) => () =>
    page.evaluate((files) => {
      const dt = new DataTransfer();
      if (files) dt.items.add(new File(["x"], "x.png", { type: "image/png" }));
      else dt.setData("text/uri-list", "file:///C:/x.ts");
      const target = document.querySelector("[data-transcript]")!;
      target.dispatchEvent(new DragEvent("dragover", { dataTransfer: dt, bubbles: true, cancelable: true }));
    }, files);
  await during("a file somewhere over the window", overWindow(true));
  await during("a path somewhere over the window", overWindow(false));
  await rig.step("the drag ends");
  await rig.step("a file over the box itself: armed", () =>
    rig.drag("dragover", ".ProseMirror", { files: [image("x.png")] }),
  );
  await rig.step("and dropped", () => rig.drag("drop", ".ProseMirror", { files: [image("x.png")] }));
});

/* ----------------------------------------------------------- slash commands */

scenario("slash", "the slash menu", {}, async (rig) => {
  const { page } = rig;
  const type = (t: string) => page.keyboard.type(t);
  const press = (k: string) => page.keyboard.press(k);
  await rig.step("type a slash", () => type("/"));
  await rig.step("filter", () => type("re"));
  await rig.step("down, down, up", async () => {
    await press("ArrowDown");
    await press("ArrowDown");
    await press("ArrowUp");
  });
  await rig.step("Enter picks", () => press("Enter"));
  await rig.step("arguments do not reopen it", () => type("42"));
  await rig.step("the pick was saved: away and back, then type", async () => {
    await press("Control+A");
    await press("Backspace");
    await type("/comp");
    await expect(page.getByRole("option", { name: /compact/ })).toBeVisible();
    await press("Tab");
    await rig.openChat(BRAVO);
    await rig.openChat(ALPHA);
    // The caret lands a frame or two after the chat opens. On a busy machine the key came first.
    await expect(rig.editor).toBeFocused();
    await type("x");
  });
  await rig.step("send it", () => press("Control+Enter"));
  await rig.step("Escape closes it and keeps the text", async () => {
    await type("/rev");
    await press("Escape");
  });
  await rig.step("no match: Ctrl+Enter still sends", async () => {
    await type("zzz");
    await press("Control+Enter");
  });
  await rig.step("pick with the mouse", async () => {
    await type("/");
    await page.getByRole("option", { name: /release/ }).click();
  });
  await rig.step("mid-message it stays shut", () => type("and /review too"));
});

/* ----------------------------------------------------------- the controls */

scenario("controls", "mode, effort, model, account, agent and persona", {}, async (rig) => {
  const mode = () => rig.tool(/^Mode — /).click();
  const effort = () => rig.tool(/^effort /).click();
  const brain = () => rig.tool(/^(Model|Agent)$/).click();
  await rig.step("mode menu", mode);
  await rig.step("pick Plan", () => rig.item(/^Plan/).click());
  await rig.step("pick a posture", async () => {
    await mode();
    await rig.item(/^Bypass/).click();
  });
  await rig.step("back to inheriting", async () => {
    await mode();
    await rig.item(/^Use default/).click();
  });
  await rig.step("effort menu", effort);
  await rig.step("pick Low", () => rig.item(/^Low/).click());
  await rig.step("inherit effort", async () => {
    await effort();
    await rig.item(/^Use default/).click();
  });
  await rig.step("model menu", brain);
  await rig.step("pick Haiku", () => rig.item(/^Haiku/).click());
  await rig.step("the pick outlives a chat switch", async () => {
    await rig.openChat(BRAVO);
    await rig.openChat(ALPHA);
  });
  await rig.step("then the model is changed from another window", () =>
    rig.emit({
      type: "chat-update",
      chat: { ...fx.CHATS[0], modeId: undefined, effort: undefined, model: "opus[1m]" },
    }),
  );
  await rig.step("inherit the model", async () => {
    await brain();
    await rig.item(/^Use default/).click();
  });
  await rig.step("Claude's accounts", async () => {
    await brain();
    await rig.item(/^claude/i).click();
  });
  await rig.step("back, then in again and pick Work", async () => {
    await rig.item("Back").click();
    await rig.item(/^claude/i).click();
    await rig.item(/^Work/).click();
  });
  await rig.step("switch provider", async () => {
    await brain();
    await rig.item(/^codex/i).click();
  });
  await rig.step("its models", brain);
  await rig.step("and back to a Claude account", async () => {
    await rig.item(/^claude/i).click();
    await rig.item(/^Personal/).click();
  });
  await rig.step("persona menu", () => rig.tool("Persona — off").click());
  await rig.step("pick a persona", () => rig.item(/^Sceptic/).click());
  await rig.step("take it off", async () => {
    await rig.tool(/^Persona/).click();
    await rig.item(/^Off/).click();
  });
  await rig.step("configure personas", async () => {
    await rig.tool("Persona — off").click();
    await rig.item(/^Configure a persona/).click();
  });
  await rig.step("close that dialog", () => rig.page.keyboard.press("Escape"));
  await rig.step("context panel", () => rig.tool("Context window").click());
  await rig.step("close it", () => rig.page.keyboard.press("Escape"));
  await rig.step("a chat that runs as an agent", () => rig.openChat(DELTA));
  await rig.step("its effort menu says what ran", effort);
  await rig.step("close that", () => rig.page.keyboard.press("Escape"));
  await rig.step("its model menu", brain);
  await rig.step("picking a model drops the agent", () => rig.item(/^Opus/).click());
  await rig.step("an unpinned chat inherits all three", () => rig.openChat(BRAVO));
  await rig.step("its mode menu", mode);
});

scenario("options-menu", "the options menu and what it can hide", {}, async (rig) => {
  const { page } = rig;
  const open = () => rig.tool(/^Composer options/).click();
  const back = () => rig.item("Back").click();
  await rig.step("root", open);
  for (const [row, title] of [
    [/^Attach/, "attach"],
    [/^Mode & posture/, "mode"],
    [/^Effort/, "effort"],
    [/^Model/, "model"],
    [/^Persona/, "persona"],
    [/^Context/, "context"],
    [/^Composer controls/, "customize"],
  ] as const) {
    await rig.step(`into ${title}`, () => rig.item(row).click());
    if (title === "model") {
      await rig.step("into its accounts", () => rig.item(/^claude/i).click());
      // Two of them: the account page's own, then the options menu's.
      await rig.step("out of the accounts", () => rig.menu.getByRole("button", { name: "Back" }).last().click());
    }
    await rig.step(`out of ${title}`, back);
  }
  await rig.step("speak replies", () => rig.item(/^Speak replies/).click());
  await rig.step("hide Effort and Persona", async () => {
    await rig.item(/^Composer controls/).click();
    await rig.item(/^Effort/).click();
    await rig.item(/^Persona/).click();
  });
  await rig.step("reopen: starts at the root, says two are hidden", async () => {
    await page.keyboard.press("Escape");
    await open();
  });
  await rig.step("pick an effort from in here", async () => {
    await rig.item(/^Effort/).click();
    await rig.item(/^Max/).click();
  });
  await rig.step("hidden across a reload", () => rig.reload());
  await rig.step("show all", async () => {
    await open();
    await rig.item(/^Composer controls/).click();
    await rig.item(/^Show all/).click();
  });
  await rig.step("a plugin adds two controls", async () => {
    await page.keyboard.press("Escape");
    await page.evaluate(async (path) => {
      const prefs = (await import(/* @vite-ignore */ path)) as { registerComposerControl: (d: unknown) => () => void };
      const w = window as unknown as { __unregister: () => void };
      const add = (d: Record<string, unknown>) =>
        prefs.registerComposerControl({ hint: "from a plugin", owner: "demo", priority: 1, icon: "*", ...d });
      add({ id: "demo.menu", label: "Demo menu", render: () => "[menu]", menu: "The plugin's own menu." });
      w.__unregister = add({
        id: "demo.action",
        label: "Demo action",
        render: () => "[action]",
        onSelect: () => document.body.setAttribute("data-demo", "ran"),
      });
    }, PREFS);
  });
  await rig.step("both are rows in the menu", open);
  await rig.step("one drills in", () => rig.item(/Demo menu/).click());
  await rig.step("the other runs and closes", async () => {
    await back();
    await rig.item(/Demo action/).click();
  });
  rig.note("the plugin's action", await page.evaluate(() => document.body.dataset.demo));
  await rig.step("it goes away again", () =>
    page.evaluate(() => (window as unknown as { __unregister: () => void }).__unregister()),
  );
});

/* ------------------------------------------------------------------ fitting */

/** Narrow all the way down, then back up: growing is the half with the hysteresis in it. */
async function walkWidths(rig: Rig): Promise<void> {
  const widths = [1280, 1180, 1100, 1024, 900, 767, 700, 620, 560, 500, 460, 430, 390, 360, 330];
  for (const w of widths) await rig.step(`down to ${w}`, () => rig.resize(w));
  for (const w of [...widths.slice(0, -1).reverse(), 1440]) await rig.step(`up to ${w}`, () => rig.resize(w));
}

scenario("fit-idle", "which controls fit at which width", {}, walkWidths, `-${process.platform}`);

scenario(
  "fit-busy",
  "which controls fit with a turn running and long names",
  {},
  async (rig) => {
    await rig.step("a turn starts, a long mode is picked, a persona is set", () =>
      rig.emit({
        type: "chat-update",
        chat: { ...fx.CHATS[0], modeId: "careful", model: "opus[1m]", personaId: "product-owner", status: "running" },
      }),
    );
    await walkWidths(rig);
  },
  `-${process.platform}`,
);

scenario("narrowed", "Tab past Send, before and after the window narrows", {}, async (rig) => {
  const pastSend = async () => {
    await rig.tool("Send").focus();
    await rig.page.keyboard.press("Tab");
  };
  await rig.step("wide: on into the side panel, which is a column here", pastSend);
  // Below 1280 that panel is a drawer, parked shut off the edge of the window.
  await rig.step("narrowed: past the shut drawer", async () => {
    await rig.resize(1100);
    await pastSend();
  });
  await rig.step("opened at that width: the same", async () => {
    await rig.reload();
    await pastSend();
  });
  // Back to a column. Coming from a phone, React turns the drawer's own element into it.
  await rig.step("down to a phone and wide again: into the side panel", async () => {
    await rig.resize(600);
    await rig.settle();
    await rig.resize(1440);
    await rig.settle();
    await pastSend();
  });
  await rig.step("opened as a phone, then widened: the same", async () => {
    await rig.resize(600);
    await rig.reload();
    await rig.openChat(ALPHA); // a phone starts on the list, with no chat open
    await rig.settle();
    await rig.resize(1440);
    await rig.settle();
    await pastSend();
  });
});

/* ---------------------------------------------------- standing down for a question */

scenario("question", "stepping aside while a question is open", { chat: ECHO }, async (rig) => {
  const { page } = rig;
  const stub = () => rig.tool(/^Answer the question above/);
  const card = (chat: string) => page.locator(`#attn-card-perm_${chat}`);
  await rig.step("the box is a stub, the controls are live");
  await rig.step("the controls still work", async () => {
    await rig.tool(/^effort /).click();
    await rig.item(/^Low/).click();
  });
  await rig.step("one click points at the card", async () => {
    await stub().click();
    await expect(card(ECHO)).toHaveClass(/ring-2/);
  });
  // Wait out the double-click window, so the next click is a first one again.
  await page.waitForTimeout(600);
  await rig.step("one tap here and one on the next chat are not a double tap", async () => {
    await page.evaluate(async (title) => {
      const find = (part: string) =>
        [...document.querySelectorAll("button")].find((b) => (b.ariaLabel ?? b.textContent)?.includes(part))!;
      const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      find("Answer the question above").click();
      find(title).click();
      await frame();
      find("Answer the question above").click();
    }, fx.TITLE[FOXTROT]!);
  });
  await rig.step("back to Echo", () => rig.openChat(ECHO));
  await rig.step("a double click hands the box back, focused", () => stub().dblclick());
  await rig.step("type", () => page.keyboard.type("about that"));
  await rig.step("clear it: still handed back, for this question", async () => {
    await page.keyboard.press("Control+A");
    await page.keyboard.press("Backspace");
  });
  await rig.step("a second question arrives behind the first", () =>
    rig.emit({ type: "attention-add", item: fx.askItem(ECHO, 2) }),
  );
  await rig.step("the first is answered: the second stands it down again", () =>
    rig.emit({ type: "attention-resolve", id: fx.askItem(ECHO).id, chatId: ECHO }),
  );
  await rig.step("an attachment brings the box back", () =>
    rig.drag("drop", "input[type=file]", { files: [text("evidence.md")] }),
  );
  await rig.step("away and back: a draft is never hidden", async () => {
    await rig.openChat(ALPHA);
    await rig.openChat(ECHO);
  });
  await rig.step("remove it: stub again", () =>
    rig.composer.getByRole("button", { name: "remove attachment" }).click({ force: true }),
  );
  await rig.step("answered", () =>
    rig.emit({ type: "attention-resolve", id: fx.askItem(ECHO, 2).id, chatId: ECHO }),
  );
});

/* ---------------------------------------------------------- provider trouble */

scenario(
  "provider-unavailable",
  "a chat whose provider cannot run",
  { harnesses: fx.HARNESSES_WITHOUT_CLAUDE },
  async (rig) => {
    const { page } = rig;
    await rig.step("the banner");
    await rig.step("nothing sends and the draft stays", async () => {
      await page.keyboard.type("keep me");
      await page.keyboard.press("Control+Enter");
      // Only looks disabled: it stays clickable, and `submit` is what refuses.
      await rig.tool("Send").click({ force: true });
    });
    await rig.step("the model menu lists the missing provider", () => rig.tool("Model").click());
    await rig.step("close it", () => page.keyboard.press("Escape"));
    await rig.step("the provider comes back", () => {
      rig.harnesses = fx.HARNESSES;
      rig.emit({ type: "providers-changed" });
    });
    await rig.step("and the draft sends", async () => {
      await rig.editor.click();
      await page.keyboard.press("Control+Enter");
    });
    await rig.step("it goes again", () => {
      rig.harnesses = fx.HARNESSES_WITHOUT_CLAUDE;
      rig.emit({ type: "providers-changed" });
    });
    await rig.step("switch from the banner", () => rig.tool("Switch to Codex").click());
    await rig.step("a chat with no provider at all", () =>
      rig.emit({ type: "chat-update", chat: { ...fx.CHATS[0], harness: undefined, model: undefined } }),
    );
    await rig.step("nothing else is available either", () => {
      rig.harnesses = [];
      rig.emit({ type: "providers-changed" });
    });
  },
);

/* -------------------------------------------------------------------- voice */

/** Stands in for the browser's recogniser. The test plays the microphone through `__mic`. */
function fakeMicrophone(): void {
  type Handler = ((e: unknown) => void) | null;
  const mic = { calls: [] as string[], current: null as null | Fake };
  class Fake {
    onresult: Handler = null;
    onerror: Handler = null;
    onend: Handler = null;
    onstart: Handler = null;
    start() {
      mic.calls.push("start");
      mic.current = this;
      this.onstart?.({});
    }
    stop() {
      mic.calls.push("stop");
      setTimeout(() => this.onend?.({}), 0);
    }
    abort() {}
  }
  const w = window as unknown as Record<string, unknown>;
  w.SpeechRecognition = Fake;
  w.webkitSpeechRecognition = Fake;
  w.__mic = {
    say: (transcript: string, isFinal: boolean) =>
      mic.current?.onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript }], { isFinal })] }),
    fail: (error: string) => mic.current?.onerror?.({ error }),
    calls: () => mic.calls.splice(0).join(" "),
  };
}

scenario("voice", "dictation, from the recogniser onwards", { init: fakeMicrophone }, async (rig) => {
  const { page } = rig;
  const say = (words: string, final = true) =>
    page.evaluate(
      ([w, f]) => (window as unknown as { __mic: { say: (w: string, f: boolean) => void } }).__mic.say(w as string, f as boolean),
      [words, final] as const,
    );
  const calls = async (label: string) =>
    rig.note(label, `mic: ${await page.evaluate(() => (window as unknown as { __mic: { calls: () => string } }).__mic.calls()) || "(untouched)"}`);
  const mic = () => rig.tool(/^(Dictate|Stop dictating)/);

  await rig.step("tap: it stays on", () => mic().click());
  await rig.step("a guess, still in flight", () => say("hello wor", false));
  await rig.step("it settles", () => say("hello world"));
  await rig.step("another phrase, spaced", () => say("and more"));
  await rig.step("typed text first, then speech", async () => {
    await page.keyboard.type("typed");
    await say("spoken");
  });
  await rig.step("tap again: off", () => mic().click());
  await calls("so far");
  await rig.step("hold the button, then let go", async () => {
    await mic().hover();
    await page.mouse.down();
    await say("while held");
    await page.waitForTimeout(500);
    await page.mouse.up();
  });
  await calls("held");
  await rig.step("hold F9", async () => {
    await page.keyboard.down("F9");
    await say("push to talk");
  });
  await rig.step("let go", () => page.keyboard.up("F9"));
  await calls("F9");
  await rig.step("sending closes the mic", async () => {
    await mic().click();
    await rig.editor.click();
    await page.keyboard.press("Control+Enter");
  });
  await calls("sent");
  await rig.step("so does leaving the chat", async () => {
    await mic().click();
    await rig.openChat(BRAVO);
  });
  await calls("left");
  await rig.step("from the options menu", async () => {
    await rig.tool(/^Composer options/).click();
    await rig.item(/^Dictate/).click();
  });
  await rig.step("the mic is refused", () =>
    page.evaluate(() => (window as unknown as { __mic: { fail: (e: string) => void } }).__mic.fail("not-allowed")),
  );
  await rig.step("dismiss", () => rig.tool("Dismiss").click());
  await rig.step("a plugin brings its own engine", async () => {
    await page.evaluate(async (path) => {
      const engines = (await import(/* @vite-ignore */ path)) as {
        useEngines: { getState: () => { registerDictation: (d: unknown) => void } };
      };
      const add = engines.useEngines.getState().registerDictation;
      const create = () => ({ start() {}, stop() {} });
      add({ id: "demo-asr", label: "Demo recogniser", create });
      add({ id: "demo-broken", label: "Broken recogniser", create, unavailable: () => "no model installed" });
    }, ENGINES);
    await rig.tool(/^Composer options/).click();
  });
  await rig.step("voice engines", () => rig.item(/^Voice engines/).click());
  await rig.step("pick it", () => rig.item(/^Demo recogniser/).click());
});

scenario(
  "voice-unsupported",
  "a browser with no speech recognition",
  {
    init: () => {
      const w = window as unknown as Record<string, unknown>;
      w.SpeechRecognition = undefined;
      w.webkitSpeechRecognition = undefined;
    },
  },
  async (rig) => {
    await rig.step("the mic says why");
    await rig.step("so does the menu", () => rig.tool(/^Composer options/).click());
  },
);

/* -------------------------------------------------------------------- phone */

scenario("phone", "on a phone", { touch: true, width: 390, height: 844 }, async (rig) => {
  const { page } = rig;
  const sheet = page.getByRole("dialog", { name: "Composer options" });
  const row = (name: string | RegExp) => sheet.getByRole("button", { name });
  await rig.step("opened: the keyboard is left alone");
  await rig.step("tap and type", async () => {
    await rig.editor.tap();
    await page.keyboard.type("from the bus");
  });
  // With no on-screen keyboard (a tablet with a hardware one) nothing holds the bottom nav
  // away once the box loses focus. It has to wait for the press to finish: coming back
  // sooner moves Send 53px between the press and the release, and no click is made.
  await rig.step("tap Send with no on-screen keyboard", () => rig.tool("Send").tap());
  await rig.step("the same with a trackpad, whose press and release are apart", async () => {
    await rig.editor.tap();
    await page.keyboard.type("from the train");
    await rig.tool("Send").hover();
    await page.mouse.down();
    await page.waitForTimeout(150);
    await page.mouse.up();
  });
  await rig.step("the options sheet", () => rig.tool("Composer options").tap());
  for (const [name, title] of [
    [/^Attach/, "attach"],
    [/^Mode & posture/, "mode"],
    [/^Effort/, "effort"],
    [/^Model/, "model"],
    [/^Persona/, "persona"],
    [/^Context/, "context"],
    [/^Composer controls/, "customize"],
  ] as const) {
    await rig.step(`into ${title}`, () => row(name).tap());
    await rig.step(`out of ${title}`, () => row("Back").first().tap());
  }
  await rig.step("pick a model in the sheet: it closes", async () => {
    await row(/^Model/).tap();
    await row(/^Haiku/).tap();
  });
  await rig.step("a running chat", async () => {
    rig.emit({ type: "chat-status", chatId: ALPHA, status: "running", queued: 0, pending: 0 });
  });
  await rig.step("a question arrives", () =>
    rig.emit({ type: "attention-add", item: { ...fx.askItem(ECHO, 3), chatId: ALPHA } }),
  );
  await rig.step("the on-screen keyboard comes up: the bar gives up its height", () =>
    page.evaluate(() => document.documentElement.style.setProperty("--dp-kb", "60px")),
  );
  rig.note(
    "bar height with a 60px keyboard",
    await rig.composer.evaluate((el) => {
      const box = el.parentElement!;
      return `${box.offsetHeight - box.parentElement!.offsetHeight}px less than its content`;
    }),
  );
  await page.evaluate(() => document.documentElement.style.setProperty("--dp-kb", "0px"));
  await rig.step("double tap hands the box back", async () => {
    const stub = rig.tool(/^Answer the question above/);
    await stub.tap();
    await stub.tap();
  });
});

/* ------------------------------------------------------------------- looks */

/**
 * The states worth a picture, at the widths worth one. Everything above also
 * compares exact DOM; this is for what DOM cannot say — that a class still means
 * what it meant once it hangs off a different parent.
 */
for (const theme of ["dark", "light"] as const) {
  scenario(`look-${theme}`, `how it looks, ${theme}`, { theme }, async (rig) => {
    const { page } = rig;
    const sizes = [
      ["wide", 1440],
      ["laptop", 1100],
      ["tablet", 800],
      ["narrow", 390],
    ] as const;
    const every = async (state: string) => {
      for (const [name, width] of sizes) {
        await rig.resize(width);
        await rig.shot(`${state}-${name}`);
      }
      await rig.resize(1440);
    };
    await every("empty");
    await rig.editor.click();
    await page.keyboard.type("A first line that says something.");
    await page.keyboard.press("Enter");
    await page.keyboard.type("And a second one, longer, so that at a phone's width it has to wrap at least once.");
    rig.onUpload = async (n) => (n === 3 ? { status: 413, json: { error: "too big for the fixture" } } : null);
    await rig.paste({ files: [image("a-picture.png"), text("some-notes.md"), image("too-big.png")] });
    await every("written");
    await rig.openChat(CHARLIE);
    rig.emit({ type: "chat-status", chatId: CHARLIE, status: "running", queued: 1, pending: 2 });
    await every("running");
    await rig.openChat(DELTA);
    await every("agent");
    await rig.openChat(ECHO);
    await every("question");
    await rig.openChat(BRAVO);
    rig.harnesses = fx.HARNESSES_WITHOUT_CLAUDE;
    rig.emit({ type: "providers-changed" });
    await every("unavailable");
    await rig.step("done");
  });

  scenario(`menus-${theme}`, `how its menus look, ${theme}`, { theme }, async (rig) => {
    const { page } = rig;
    for (const [name, open] of [
      ["attach", () => rig.tool("Attach").click()],
      ["mode", () => rig.tool(/^Mode — /).click()],
      ["effort", () => rig.tool(/^effort /).click()],
      ["model", () => rig.tool("Model").click()],
      ["persona", () => rig.tool("Persona — off").click()],
      ["options", () => rig.tool(/^Composer options/).click()],
      [
        "slash",
        async () => {
          // Escape leaves the keyboard on the control whose menu it closed.
          await rig.editor.click();
          await page.keyboard.type("/");
        },
      ],
    ] as const) {
      await open();
      await rig.shot(`menu-${name}`);
      // Or a picture of no menu passes, and keeps passing. After the shot, which waits
      // for the last menu to finish closing.
      await expect(page.locator("[role=menu], [role=listbox]").first()).toBeVisible();
      await page.keyboard.press("Escape");
    }
    await rig.step("done");
  });
}

scenario("look-phone", "how it looks, phone", { touch: true, width: 390, height: 844 }, async (rig) => {
  await rig.shot("empty");
  await rig.tool("Composer options").tap();
  await rig.shot("sheet");
  await rig.page.getByRole("dialog").getByRole("button", { name: /^Model/ }).tap();
  await rig.shot("sheet-model");
  await rig.step("done");
});
