/**
 * The recording rig (../recording/rig.ts) for the sidebar: which chats the server has,
 * what it answers about them, and what of the column gets written down.
 *
 * Two things here are about time. The page's clock is stopped, so the ages the rows
 * print are the same in every run, and intervals of twenty seconds or more do not fire
 * by themselves: the sidebar polls every 30 and 60, and a poll landing in whichever
 * step happened to be running would make every recording a coin toss. `beat` moves the
 * clock on and fires what is due.
 */
import { expect, type Locator, type Page, type TestInfo } from "@playwright/test";
import { readSidebarLayout, type Chat, type Project } from "@dispatch/shared";
import { localBaseline } from "../recording/paths.js";
import { clipAround, normalise, openPage, readable, RecordingRig, type Answer, type Json, type PageOptions } from "../recording/rig.js";
import * as fx from "./fixture.js";

export interface RigOptions extends PageOptions {
  /** `/api/auth/status`: the owner unless said otherwise. */
  auth?: unknown;
  /** Sidebar layouts as somebody saved them: the app's, and the fixture project's own. */
  layouts?: { app?: Json; project?: Json };
  /** A plugin called `demo`, whose client half does nothing but put its host on `window.demo`. */
  plugin?: boolean;
}

const RAIL = '[data-shell-piece="rail"]';
const ROWS = ["chat-row", "review-row", "spawn-row", "pending-chat-row"].map((id) => `[data-testid="${id}"]`).join(", ");
/** The transcript has a "Dismiss" of its own, on a notice that is not a toast. */
export const TOAST_CLOSE = '.pointer-events-auto > [aria-label="Dismiss"]';
/** Dialogs that are there whether or not anybody opened them, and none of the sidebar's doing. */
const STANDING = ["Chats and projects", "Ship and run", "More", "Composer options"].map((name) => `[aria-label="${name}"]`).join(", ");
/** What the sidebar puts outside its own box. */
const FLOATING = `[role=menu], [role=tooltip], [role=dialog]:not(${STANDING})`;

/** Holds back intervals of 20s and up until `__beat` says that much time has passed. */
function holdLongIntervals(): void {
  const held = new Map<number, { run: () => void; every: number; left: number }>();
  let id = 1_000_000;
  let real = window.setInterval.bind(window);
  let realClear = window.clearInterval.bind(window);
  const set = (fn: TimerHandler, every = 0, ...args: unknown[]) => {
    if (every < 20_000 || typeof fn !== "function") return real(fn, every, ...args);
    held.set(++id, { run: () => (fn as (...a: unknown[]) => void)(...args), every, left: every });
    return id;
  };
  // Through an accessor because Playwright's clock replaces the timers too, and which of
  // the two scripts runs first is not something to depend on. Both of the pair, or a
  // shorter interval set with one could never be cleared with the other.
  Object.defineProperty(window, "setInterval", { get: () => set, set: (fn: typeof real) => void (real = fn.bind(window)) });
  Object.defineProperty(window, "clearInterval", {
    get: () => (n: number) => void (held.delete(n) || realClear(n)),
    set: (fn: typeof realClear) => void (realClear = fn.bind(window)),
  });
  (window as unknown as { __beat: (ms: number) => void }).__beat = (ms) => {
    for (const timer of [...held.values()]) {
      timer.left -= ms;
      while (timer.left <= 0) {
        timer.left += timer.every;
        timer.run();
      }
    }
  };
}

/** Keeps every different set of group headers the page has shown, however briefly, once the splash was gone. */
function keepHeaders(): void {
  const seen: string[] = [];
  (window as unknown as { __headers: string[] }).__headers = seen;
  const look = () => {
    const splash = document.querySelector("#boot-splash");
    if (splash?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return;
    const now = [...document.querySelectorAll('[data-shell-piece="rail"] h2 button')]
      .map((b) => b.textContent!.replace(/\d+$/, "") + (b.getAttribute("aria-expanded") === "true" ? " (open)" : ""))
      .join(", ");
    if (now && now !== seen.at(-1)) seen.push(now);
  };
  // The splash goes by a class on it, so attributes as well as nodes.
  new MutationObserver(look).observe(document, { subtree: true, childList: true, attributes: true });
}

/** Keeps what this page copied: the clipboard itself is shared by every scenario running. */
function keepCopies(): void {
  const write = navigator.clipboard.writeText.bind(navigator.clipboard);
  navigator.clipboard.writeText = (text) => {
    (window as unknown as { __copied: string }).__copied = text;
    return write(text);
  };
}

export class SidebarRig extends RecordingRig {
  protected readonly ownReads = [
    /\/api\/chats\?/,
    /\/api\/chats\/processes$/,
    /\/api\/chats\/[^/]+\/messages/,
    /\/api\/metrics\/chat-runtime$/,
    /\/api\/git\/status/,
    /\/api\/branches/,
  ];
  protected override readonly asDelta = new Set(["screen", "rows", "apps"]);
  chats = structuredClone(fx.CHATS);
  processes = structuredClone(fx.PROCESSES);
  runtime = structuredClone(fx.RUNTIME);
  scheduler = structuredClone(fx.SCHEDULER);
  git = structuredClone(fx.GIT_STATUS);
  readonly projects: Project[];
  private readonly settings: Json;
  private readonly layouts: boolean;
  /** Requests answered with a 500, by `METHOD /path`. */
  readonly refused = new Set<string>();
  private readonly waiting = new Map<string, Promise<void>>();
  private readonly auth: unknown;
  private readonly plugin: boolean;
  private now = fx.NOW;

  private constructor(page: Page, info: TestInfo, scenario: string, opts: RigOptions) {
    super(page, { info, scenario, baseline: localBaseline("sidebar") });
    this.auth = opts.auth ?? fx.OWNER;
    this.plugin = !!opts.plugin;
    // Read as the server reads them, which is what completes one from before a group existed.
    const [app, project] = [opts.layouts?.app, opts.layouts?.project].map(readSidebarLayout);
    this.layouts = opts.layouts !== undefined;
    this.settings = app ? { sidebar: app } : {};
    this.projects = fx.PROJECTS.map((p) => (project && p.id === fx.PROJECT_ID ? ({ ...p, sidebar: project } as unknown as Project) : p));
  }

  static async open(info: TestInfo, scenario: string, opts: RigOptions = {}): Promise<SidebarRig> {
    // Tall enough to hold every row: where a menu opens depends on how far the list is
    // scrolled, and how far a click scrolls it depends on how long the click had to wait.
    const page = await openPage({ height: 1600, ...opts });
    await page.addInitScript(holdLongIntervals);
    await page.addInitScript(keepCopies);
    if (opts.layouts) await page.addInitScript(keepHeaders);
    await page.clock.setFixedTime(fx.NOW);
    const rig = new SidebarRig(page, info, scenario, opts);
    if (opts.plugin) {
      await page.route((url) => url.pathname === "/plugins/demo/index.js", (route) =>
        route.fulfill({ contentType: "text/javascript", body: "export const activate = (host) => void (window.demo = host);" }),
      );
    }
    await rig.load();
    // The count beside "Apps" and the project's memories are the last things to land.
    await expect(rig.header("Apps")).toHaveText("Apps4");
    await expect.poll(() => page.evaluate<number>('import("/src/stores/memory.ts").then((m) => Object.values(m.useMemory.getState().byProject).flat().length)')).toBe(2);
    await rig.settle();
    rig.events.length = 0;
    return rig;
  }

  /* ------------------------------------------------------------ the server */

  /** Keep the answer to this request back until the returned function is called. */
  hold(request: string): () => void {
    let release!: () => void;
    this.waiting.set(request, new Promise<void>((done) => (release = done)));
    return () => {
      this.waiting.delete(request);
      release();
    };
  }

  protected async answer(method: string, url: URL, body: Json | undefined): Promise<Answer> {
    const request = `${method} ${url.pathname}`;
    const held = this.waiting.get(request);
    if (held) {
      this.events.push(`${request} (sent, not answered yet)`);
      await held;
    }
    if (this.refused.has(request)) return { status: 500, json: { error: "the fixture refused this" } };
    // Longer than the splash takes to fade (BOOT_SPLASH_EXIT_MS): a client that did not wait
    // for this would otherwise draw the wrong groups behind it, unseen.
    if (request === "GET /api/settings" && this.settings.sidebar) await new Promise((done) => setTimeout(done, 2500));
    if (method === "GET") {
      const json = this.read(url);
      // An honest "no" beats Vite's index.html with a 200, which a caller would try to
      // parse, and beats `{}`, which some callers would render.
      return json === undefined ? { status: 404, json: { error: "not part of the sidebar fixture" } } : { status: 200, json };
    }
    const laidOut = /^\/api\/projects\/([^/]+)\/config\/sidebar$/.exec(url.pathname)?.[1];
    if (laidOut) {
      const at = this.projects.findIndex((p) => p.id === laidOut);
      this.projects[at] = { ...this.projects[at]!, sidebar: body ?? undefined } as Project;
      return { status: 200, json: { target: "manifest", project: this.projects[at] } };
    }
    if (request === "POST /api/chats/processes/kill") {
      const ids = body?.chatIds as string[];
      for (const id of ids) delete this.processes[id];
      return { status: 200, json: { chatIds: ids, freed: ids.length } };
    }
    const pause = /^\/api\/pause\/chats\/([^/]+)(\/resume)?$/.exec(url.pathname);
    if (pause?.[2]) delete this.scheduler.chatPauses[pause[1]!];
    else if (pause) this.scheduler.chatPauses[pause[1]!] = { since: fx.NOW, interrupted: [] };
    return { status: 200, json: {} };
  }

  /** Not what the metrics page asks for once the sidebar has opened it, nor what it makes of the answers. */
  protected override worthRecording(method: string, path: string, body: Json | undefined): boolean {
    if (method === "POST" && path.startsWith("/api/metrics/")) return false;
    if (path === "/api/client-errors" && body?.kind === "response") return false;
    return super.worthRecording(method, path, body);
  }

  /** An error the client reports carries a stack, which moves whenever a line of source does. */
  protected override legible(path: string, body: Json): Json {
    if (path === "/api/client-errors") return { kind: body.kind, name: body.name, message: body.message };
    return super.legible(path, body);
  }

  private read(url: URL): unknown {
    const chatId = /^\/api\/chats\/([^/]+)\/messages$/.exec(url.pathname)?.[1];
    if (chatId) return fx.messages(chatId);
    if (/^\/api\/chats\/[^/]+\/(exemptions|checkpoints|artifacts)$/.test(url.pathname)) return [];
    const project = /^\/api\/projects\/([^/]+)\/memory$/.exec(url.pathname)?.[1];
    if (project) return project === fx.PROJECT_ID ? fx.MEMORIES : [];
    const home = /^\/api\/projects\/([^/]+)\/pulse$/.exec(url.pathname)?.[1];
    if (home) return fx.pulse(home);
    if (/^\/api\/projects\/[^/]+\/activity$/.test(url.pathname)) return fx.ACTIVITY;
    // A config dir, for the scenarios that save to it.
    if (this.layouts && /^\/api\/projects\/[^/]+\/config$/.test(url.pathname)) return { sourceDir: `${fx.REPO}/.dispatch`, config: null, errors: [] };
    switch (url.pathname) {
      case "/api/auth/status":
        return this.auth;
      case "/api/setup":
        return { completed: true };
      case "/api/projects":
        return this.projects;
      case "/api/chats":
        return url.searchParams.get("all") ? [...this.chats, ...fx.OLDER] : this.chats;
      case "/api/chats/totals":
        return {
          totals: { [fx.PROJECT_ID]: this.chats.filter((c) => c.projectId === fx.PROJECT_ID).length + fx.OLDER.length, [fx.OTHER_ID]: 2 },
          limit: 200,
        };
      case "/api/chats/processes":
        return { byChat: this.processes, at: this.now };
      case "/api/metrics/chat-runtime":
        return { byChat: this.runtime, at: this.now };
      case "/api/attention":
        return fx.ATTENTION;
      case "/api/runners":
        return fx.RUNNERS;
      case "/api/prs/listed":
        return fx.PRS;
      case "/api/prs/rows":
        return fx.PRS.filter((pr) => url.searchParams.get("keys")!.split(",").includes(pr.key));
      case "/api/branches":
        return fx.BRANCHES[url.searchParams.get("projectId") ?? ""] ?? [];
      case "/api/git/status":
        return url.searchParams.get("repoPath") === fx.REPO ? this.git : { ...this.git, unstaged: [], untracked: [] };
      case "/api/scheduler":
        return this.scheduler;
      case "/api/settings":
        return this.settings;
      case "/api/agents":
      case "/api/modes":
      case "/api/attention/permissions":
      case "/api/harnesses":
      case "/api/models":
      case "/api/subscriptions":
      case "/api/terminals":
      case "/api/worktrees":
        return [];
      case "/api/plugins":
        return this.plugin ? [{ id: "demo", name: "Demo", status: "active", clientUrl: "/plugins/demo/index.js", settings: {} }] : [];
      default:
        return undefined;
    }
  }

  /** The server changed a chat. `null` deletes it. */
  update(id: string, change: Partial<Chat> | null): void {
    const at = this.chats.findIndex((c) => c.id === id);
    if (!change) {
      this.chats.splice(at, 1);
      this.emit({ type: "chat-deleted", chatId: id });
      return;
    }
    const chat = { ...(this.chats[at] ?? fx.chat(id, 0)), ...change } as Chat;
    if (at < 0) this.chats.push(chat);
    else this.chats[at] = chat;
    this.emit({ type: "chat-update", chat });
  }

  status(id: string, status: Chat["status"], more: Json = {}): void {
    this.chats.find((c) => c.id === id)!.status = status;
    this.emit({ type: "chat-status", chatId: id, status, ...more });
  }

  /* -------------------------------------------------------------- locators */

  get rail(): Locator {
    return this.page.locator(RAIL);
  }
  get menu(): Locator {
    return this.page.getByRole("menu");
  }
  /** A row of the list by its chat, whichever kind of row it is drawn as. */
  row(id: string): Locator {
    // A reviewer's row says which PR it read and not what the chat is called.
    const review = /#(\d+) (first|second) round|: #(\d+)$/.exec(fx.TITLE[id]!);
    if (!review) return this.rail.locator(ROWS).filter({ hasText: fx.TITLE[id]!.replaceAll("*", "") });
    const rows = this.rail.getByTestId("review-row").filter({ hasText: `#${review[1] ?? review[3]}` });
    // Newest first, so the second round is the first row.
    return review[2] === "first" ? rows.nth(1) : rows.first();
  }
  /** A button in the tray that slides over a chat's row. */
  tray(id: string, name: string | RegExp): Locator {
    return this.rail.locator(`[data-flip-id="${id}"] > div`).first().getByRole("button", { name, exact: typeof name === "string" });
  }
  /** The chevron of a folded row that has children of its own. */
  chevron(id: string): Locator {
    return this.row(id).locator("xpath=preceding-sibling::button");
  }
  /** A group's header: Controls, Apps, Chats, or one a layout added. */
  header(group: string): Locator {
    return this.rail.locator("h2").getByRole("button", { name: new RegExp(`^${group}`) });
  }
  nav(name: RegExp | string): Locator {
    return this.rail.getByRole("button", { name });
  }

  /* --------------------------------------------------------------- actions */

  async ready(): Promise<void> {
    await this.page.locator("#boot-splash").waitFor({ state: "hidden", timeout: 120_000 });
    // In the document, not in view: a layout can start on another group.
    await this.rail.locator(ROWS).first().waitFor({ state: "attached", timeout: 60_000 });
  }

  /**
   * Time passes: the clock moves on and every poll that is due by then goes out.
   *
   * The server is heard from in between. To the client (lib/ws.ts) an hour with
   * nothing on the socket is a laptop that slept: the first heartbeat after it would
   * replace the connection, and the recording be of a reconnect. No ping has this
   * nonce, so being heard is all the frame does.
   */
  async beat(ms: number): Promise<void> {
    this.now += ms;
    await this.page.clock.setFixedTime(this.now);
    this.emit({ type: "pong", nonce: "beat" });
    // A string, because the module is the page's: the same URL is the app's own instance.
    await expect.poll(() => this.page.evaluate<number>('import("/src/lib/ws.ts").then((m) => m.ws.heardAt)')).toBe(this.now);
    await this.page.evaluate((ms) => (window as unknown as { __beat: (ms: number) => void }).__beat(ms), ms);
  }

  /** The sets of headers shown since this was last asked. */
  async headersShown(): Promise<string> {
    return (await this.page.evaluate(() => (window as unknown as { __headers: string[] }).__headers.splice(0))).join("\n");
  }

  /** The last thing this page put on the clipboard. */
  copied(): Promise<string | undefined> {
    return this.page.evaluate(() => (window as unknown as { __copied?: string }).__copied);
  }

  /** Press one of the controls, opening their group first if it is not the open one. */
  async control(name: RegExp): Promise<void> {
    const header = this.header("Controls");
    if ((await header.getAttribute("aria-expanded")) !== "true") await header.click();
    await this.nav(name).click();
  }

  /** Point at a row, then press a button in the tray that brings out. */
  async useTray(id: string, name: string | RegExp): Promise<void> {
    await this.row(id).hover();
    await this.tray(id, name).click();
  }

  /** Open a row's menu and pick an item. */
  async choose(id: string, item: string | RegExp): Promise<void> {
    await this.useTray(id, "Chat options");
    await this.menu.getByRole("button", { name: item }).click();
  }

  async pickProject(name: string): Promise<void> {
    await this.rail.locator('button[aria-haspopup="menu"]').first().click();
    await this.menu.getByRole("option", { name: new RegExp(name) }).click();
    await expect(this.menu).toHaveCount(0);
  }

  /** A finger, down for `ms` on whatever `target` is. Playwright's own touch can only tap. */
  async press(target: Locator, ms: number): Promise<void> {
    await target.scrollIntoViewIfNeeded();
    const box = (await target.boundingBox())!;
    const cdp = await this.context.newCDPSession(this.page);
    const touchPoints = [{ x: box.x + box.width / 3, y: box.y + box.height / 2 }];
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints });
    await this.page.waitForTimeout(ms);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await cdp.detach();
  }

  /* ------------------------------------------------------------- recording */

  protected readDom(): Promise<string> {
    return this.page.evaluate(
      ([rail, floating]) => [...document.querySelectorAll(`${rail}, :is(${floating})`)].map((el) => el.outerHTML).join("\n"),
      [RAIL, FLOATING] as const,
    );
  }

  protected clip() {
    return clipAround(this.page, `${RAIL}, [role=menu]`);
  }

  protected async state(): Promise<Record<string, string>> {
    const seen = await this.page.evaluate(
      ([RAIL, ROWS, TOAST_CLOSE]) => {
        const rail = document.querySelector(RAIL);
        if (!rail) return null;
        const words = (el: Element | null | undefined) => el?.textContent?.replace(/\s+/g, " ").trim() ?? "";

        /** The colour an element is drawn in, as the palette names it. */
        const tone = (el: Element, stop: Element): string => {
          for (let e: Element | null = el; e; e = e.parentElement) {
            for (const c of e.classList) {
              const m = /^!?(?:text|bg)-(success|warn|danger|info|muted|faint|secondary|primary|accent(?:-2|-hi)?)$/.exec(c);
              if (m) return m[1]!;
            }
            if (e === stop) break;
          }
          return "inherited";
        };
        /** Pulsing or spinning, whether by a class of its own or one put on it from above. */
        const moving = (el: Element, stop: Element): boolean => {
          for (let e: Element | null = el; e; e = e.parentElement) {
            if (/animate-(pulse|spin)/.test(e.getAttribute("class") ?? "")) return true;
            if (e === stop) break;
          }
          return false;
        };
        /** Every word somebody can see under `root`, with its colour. */
        const texts = (root: Element): string[] => {
          const out: string[] = [];
          const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
          while (walk.nextNode()) {
            const text = walk.currentNode.textContent!.trim();
            const el = walk.currentNode.parentElement!;
            if (text && text !== "·" && !el.closest(".sr-only")) out.push(`${JSON.stringify(text)} ${tone(el, root)}`);
          }
          return out;
        };
        /** Each glyph and dot under `root`: what it is, its colour, and whether it is alive. */
        const marks = (root: Element): string[] =>
          [...root.querySelectorAll("svg, span.rounded-full.relative, .cm-anim-spin")].map((el) => {
            // ui/Spinner is a turning ring of its own, not an icon.
            if (el.classList.contains("cm-anim-spin")) return "spinner";
            const icon = [...el.classList].find((c) => c.startsWith("lucide-"))?.slice("lucide-".length);
            const live = icon ? moving(el, root) : !!el.parentElement!.querySelector(".cm-anim-pulse");
            const hollow = !icon && el.classList.contains("border-current");
            const turned = el.classList.contains("rotate-90") ? " open" : el.classList.contains("rotate-45") ? " half open" : "";
            return `${icon ?? (hollow ? "ring" : "dot")} ${tone(el, root)}${live ? " live" : ""}${turned}`;
          });

        // A closed Chats keeps its rows in the document. Nobody can see them.
        const rows = [...rail.querySelectorAll<HTMLElement>(ROWS)].filter((row) => row.checkVisibility()).map((row) => {
          const kind = row.dataset.testid!.replace("-row", "");
          const cell = row.closest(".group\\/row");
          const beside = cell ? (cell.querySelector(".group\\/rail") ?? cell) : row.previousElementSibling;
          const tray = cell?.querySelector(".translate-x-full");
          const right = row.getBoundingClientRect().right;
          const tips = [row, ...row.querySelectorAll("[title]")].map((el) => el.getAttribute("title")).filter(Boolean);
          const facts = [
            // How far in the row's content starts, which is how the list shows nesting.
            `${parseFloat(getComputedStyle(row).paddingLeft)}px`,
            marks(row).join(", "),
            // The dot at the right-hand end of a chat's row, or a folded row's chevron.
            ...(cell && beside
              ? [...beside.querySelectorAll(":scope > span.pointer-events-none")]
                  .filter((s) => getComputedStyle(s).display !== "none")
                  .map((s) => `at the end: ${marks(s).join(", ")}`)
              : beside?.tagName === "BUTTON"
                ? [`fold: ${marks(beside).join(", ")}`]
                : []),
            ...(tray && tray.getBoundingClientRect().left < right - 1 ? ["tray out"] : []),
            ...(tips.length ? [`titles: ${tips.map((t) => JSON.stringify(t)).join(", ")}`] : []),
          ];
          return `${kind} ${texts(row).join(", ")} | ${facts.join(" | ")}`;
        });
        const apps = [...rail.querySelectorAll("div.group.flex")].map((app) => `${texts(app).join(", ")} | ${marks(app).join(", ")}`);

        const el = document.activeElement as HTMLElement | null;
        const where = el?.closest("[role=menu]") ? "menu" : el?.closest("[role=dialog]:not([aria-label='Chats and projects'])") ? "dialog" : rail.contains(el) ? "sidebar" : "elsewhere";
        const drawer = document.querySelector('[role=dialog][aria-label="Chats and projects"]');
        const main = document.querySelector('[data-shell-piece="main"]');
        return {
          "in the main area": words(main?.querySelector("h1")) || "(no chat open)",
          drawer: !drawer || getComputedStyle(drawer).display === "contents" ? "" : drawer.hasAttribute("inert") ? "shut" : "open",
          selected: [...rail.querySelectorAll(".cm-rail-in")].filter((r) => r.checkVisibility()).map((r) => words(r.parentElement!.querySelector(".truncate") ?? r.parentElement!.querySelector(".flex-1"))).join("\n") || "(nothing)",
          focus: !el || el === document.body ? "nothing" : where === "elsewhere" ? where : `${where}: ${el.ariaLabel || words(el).slice(0, 60) || el.tagName}`,
          tooltip: words(document.querySelector("[role=tooltip]")),
          toasts: [...document.querySelectorAll(TOAST_CLOSE)].map((b) => words(b.parentElement)).join("\n"),
          apps: apps.join("\n") || "(none)",
          rows: rows.join("\n") || "(none)",
        };
      },
      [RAIL, ROWS, TOAST_CLOSE] as const,
    );
    if (!seen) return { screen: "(no sidebar)" };
    // Shut away on a phone, the column is out of the accessible tree, and says so by being empty.
    const trees = [await this.rail.ariaSnapshot()];
    for (const m of await this.menu.all()) trees.push(await m.ariaSnapshot());
    for (const d of await this.page.locator(FLOATING).and(this.page.getByRole("dialog")).all()) trees.push(await d.ariaSnapshot());
    const state: Record<string, string> = { ...seen, screen: withoutEchoes(readable(trees)) };
    for (const key of ["drawer", "tooltip", "toasts"]) if (!state[key]) state[key] = "(none)";
    return Object.fromEntries(Object.entries(state).map(([k, v]) => [k, normalise(v)]));
  }
}

/** A button is named by its text, and the tree then lists that text again under it. */
function withoutEchoes(tree: string): string {
  const out: string[] = [];
  for (const line of tree.split("\n")) {
    const under = out.at(-1);
    const isButton = under !== undefined && /^\s*- '?button /.test(under);
    if (isButton && /^\s*- text:/.test(line) && line.search(/\S/) > under.search(/\S/)) continue;
    out.push(line.replace(/^(\s*- 'button .*'):$/, "$1"));
  }
  return out.join("\n");
}
