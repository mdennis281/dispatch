/**
 * Drives the REAL client — the whole app, not a mounted `<Composer>` — with the
 * server replaced at the wire: Vite serves the source, Playwright answers every
 * `/api` request from ./fixture and stands in for `/ws`.
 *
 * At the wire rather than inside the stores because this exists to be run before
 * and after the composer is taken apart. A rig that reached into a store or a
 * hook would have to change with the thing it is measuring; frames, requests,
 * DOM and pixels do not.
 *
 * What a step records, and where each half goes:
 *
 *   - `recordings/<scenario>.txt`, COMMITTED: frames sent, requests made, the
 *     editor's content, the saved draft, and the accessible tree. Text a person
 *     can read in a diff.
 *   - `.verify-shots/composer/`, gitignored and per machine: the composer's exact
 *     DOM at every step, and the screenshots. Too brittle to commit (one class
 *     name changes them, and pixels depend on the machine's fonts) and exactly
 *     what a refactor that claims to change nothing has to match.
 */
import { chromium, expect, type BrowserContext, type Page, type TestInfo, type WebSocketRoute } from "@playwright/test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as fx from "./fixture.js";
import { localBaseline } from "./paths.js";

/* ------------------------------------------------------------- the server */

type Json = Record<string, unknown>;

/** Frames that are plumbing, not something the composer decided to send. */
const PLUMBING = new Set(["ping", "subscribe", "unsubscribe"]);

const SHELL_DRAWERS = new Set(["Chats and projects", "Ship and run", "More"]);

/** GETs worth recording: the ones the composer itself makes, not the shell's polling. */
const OWN_READS = [/\/commands$/, /\/api\/models\?/, /\/api\/subscriptions$/, /\/personas$/, /\/api\/fs\/list/];

export interface RigOptions {
  chat?: string;
  width?: number;
  height?: number;
  theme?: "dark" | "light";
  /** A phone: touch, coarse pointer. Width alone does not make one. */
  touch?: boolean;
  /** What `/api/harnesses` answers at boot. */
  harnesses?: unknown[];
  /** Runs before the app's first script: fake a microphone, seed storage. */
  init?: () => void;
}

export class Rig {
  readonly events: string[] = [];
  /** How the server answers a send. `hold` never does, so the ghost stays "sending". */
  ack: "ok" | "refuse" | "hold" = "ok";
  harnesses: unknown[];
  chats = structuredClone(fx.CHATS);
  /** Replaces the upload route: hold it, fail it. */
  onUpload: ((n: number) => Promise<{ status: number; json: Json } | null>) | null = null;
  /** `PUT /api/settings/send-mode` answers this status. */
  sendModeStatus = 200;
  private socket: WebSocketRoute | null = null;
  private uploads = 0;
  private clientIds = new Map<string, string>();
  private log: string[] = [];
  private dom: string[] = [];
  private last: Record<string, string> = {};

  private constructor(
    readonly page: Page,
    readonly context: BrowserContext,
    private readonly info: TestInfo,
    private readonly scenario: string,
    harnesses: unknown[],
  ) {
    this.harnesses = harnesses;
  }

  static async open(info: TestInfo, scenario: string, opts: RigOptions = {}): Promise<Rig> {
    const browser = await chromium.connect(process.env.COMPOSER_E2E_BROWSER!);
    const context = await browser.newContext({
      viewport: { width: opts.width ?? 1440, height: opts.height ?? 900 },
      hasTouch: opts.touch,
      isMobile: opts.touch,
      // No splash to sit through (its minimum is 0 with motion reduced) and no
      // transition for a capture to land in the middle of.
      reducedMotion: "reduce",
      colorScheme: opts.theme ?? "dark",
      timezoneId: "UTC",
      locale: "en-US",
      permissions: ["clipboard-read", "clipboard-write"],
    });
    // Short, so a locator that no longer matches says so instead of eating the test.
    context.setDefaultTimeout(15_000);
    const page = await context.newPage();
    const rig = new Rig(page, context, info, scenario, opts.harnesses ?? fx.HARNESSES);
    await page.addInitScript((theme) => localStorage.setItem("dispatch:theme", theme), opts.theme ?? "dark");
    if (opts.init) await page.addInitScript(opts.init);
    await rig.serve();
    await page.goto(process.env.COMPOSER_E2E_URL!, { timeout: 60_000 });
    await rig.ready();
    if (opts.touch) await rig.openChat(opts.chat ?? fx.ALPHA);
    else if ((opts.chat ?? fx.ALPHA) !== fx.ALPHA) await rig.openChat(opts.chat!);
    await rig.settle();
    rig.events.length = 0;
    return rig;
  }

  private async serve(): Promise<void> {
    await this.page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
      this.socket = ws;
      ws.onMessage((raw) => this.onFrame(JSON.parse(String(raw)) as Json));
      ws.send(JSON.stringify({ type: "hello", serverTime: Date.now(), version: "2026.01.05.00000" }));
    });
    // By the start of the path, not `**/api/**`: Vite serves the client's own `src/lib/api/`,
    // and answering those modules with a 404 leaves the app on its splash screen.
    await this.page.route((url) => url.pathname.startsWith("/api/"), async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      const path = url.pathname + url.search;
      const method = req.method();
      const body = req.postData() ? (JSON.parse(req.postData()!) as Json) : undefined;
      const answer = await this.answer(method, url, body);
      if (method !== "GET" || OWN_READS.some((re) => re.test(path))) {
        this.events.push(`${method} ${path}${body ? ` ${JSON.stringify(abbreviate(body))}` : ""} -> ${answer.status}`);
      }
      // A page that navigated away mid-request has nobody to answer.
      await route
        .fulfill(answer.png ? { status: 200, contentType: "image/png", body: fx.PNG } : { status: answer.status, json: answer.json })
        .catch(() => {});
    });
  }

  private async answer(
    method: string,
    url: URL,
    body: Json | undefined,
  ): Promise<{ status: number; json?: unknown; png?: boolean }> {
    const path = url.pathname;
    const ok = (json: unknown) => ({ status: 200, json });
    const chatId = /^\/api\/chats\/([^/]+)/.exec(path)?.[1];

    if (method === "POST" && path.endsWith("/assets")) {
      const n = ++this.uploads;
      const special = await this.onUpload?.(n);
      if (special) return special;
      const name = String(body?.filename ?? "image.png");
      // Like the server: a caller that sends no type (the annotator) still named one in the data URL.
      const mimeType = String(body?.mimeType ?? /^data:([^;,]+)/.exec(String(body?.data))?.[1] ?? "application/octet-stream");
      const image = mimeType.startsWith("image/");
      return ok({ id: `asset_${n}`, path: `assets/${n}-${name}`, mimeType, alt: name, ...(image ? { width: 24, height: 16 } : {}) });
    }
    if (method === "PUT" && path === "/api/settings/send-mode") {
      return this.sendModeStatus === 200
        ? ok({ ...fx.SETTINGS, defaultSendMode: body?.mode })
        : { status: this.sendModeStatus, json: { error: "settings are read-only today" } };
    }
    if (method === "PUT" && path.endsWith("/persona")) {
      const chat = this.chats.find((c) => c.id === chatId)!;
      chat.personaId = (body?.personaId as string | null) ?? undefined;
      return ok(chat);
    }
    if (method !== "GET") return ok({});
    if (chatId) {
      if (path.includes("/assets/")) return { status: 200, png: true };
      if (path.endsWith("/messages")) return ok(fx.MESSAGES[chatId] ?? []);
      if (path.endsWith("/commands")) return ok(fx.COMMANDS);
      if (path.endsWith("/context-usage")) return ok({ usage: null });
      if (path.endsWith("/exemptions") || path.endsWith("/checkpoints") || path.endsWith("/artifacts")) return ok([]);
    }
    switch (path) {
      case "/api/auth/status":
        return ok({ enabled: false, configured: false, firstRunDismissed: true, user: null });
      case "/api/setup":
        return ok({ completed: true });
      case "/api/projects":
        return ok(fx.PROJECTS);
      case "/api/agents":
        return ok(fx.AGENTS);
      case "/api/modes":
        return ok(fx.MODES);
      case "/api/chats":
        return ok(this.chats);
      case "/api/chats/totals":
        return ok({ totals: { [fx.PROJECT_ID]: this.chats.length }, limit: 100 });
      case "/api/attention":
        return ok(fx.ATTENTION);
      case "/api/attention/permissions":
        return ok(fx.PERMISSIONS);
      case "/api/harnesses":
        return ok(this.harnesses);
      case "/api/models":
        return ok(fx.MODELS[url.searchParams.get("harness") ?? ""] ?? []);
      case "/api/subscriptions":
        return ok(fx.ACCOUNTS);
      case "/api/settings":
        return ok(fx.SETTINGS);
      case `/api/projects/${fx.PROJECT_ID}/personas`:
        return ok(fx.PERSONAS);
      case "/api/fs/roots":
        return ok(fx.FS_ROOTS);
      case "/api/fs/list":
        return ok(fx.fsListing(url.searchParams.get("path") || fx.FS_ROOTS.home));
      case "/api/runners":
      case "/api/terminals":
      case "/api/prs/listed":
      case "/api/worktrees":
      case "/api/plugins":
        return ok([]);
      default:
        // An honest "no" beats Vite's index.html with a 200, which a caller
        // would try to parse, and beats `{}`, which some callers would render.
        return { status: 404, json: { error: "not part of the composer fixture" } };
    }
  }

  private onFrame(frame: Json): void {
    if (frame.type === "ping") {
      this.emit({ type: "pong", nonce: frame.nonce });
      return;
    }
    if (PLUMBING.has(String(frame.type))) return;
    const clientId = frame.clientId as string | undefined;
    if (clientId) {
      if (!this.clientIds.has(clientId)) this.clientIds.set(clientId, `send-${this.clientIds.size + 1}`);
      this.events.push(`ws ${JSON.stringify({ ...frame, clientId: this.clientIds.get(clientId) })}`);
      if (this.ack !== "hold") {
        this.emit({
          type: "send-ack",
          chatId: frame.chatId,
          clientId,
          ...(this.ack === "refuse" ? { error: "the fixture refused this send" } : {}),
        });
      }
      return;
    }
    this.events.push(`ws ${JSON.stringify(frame)}`);
  }

  /** Push a server event down the socket. */
  emit(event: Json): void {
    if (!this.socket) throw new Error("the client has not connected yet");
    this.socket.send(JSON.stringify(event));
  }

  /* --------------------------------------------------------------- locators */

  get composer() {
    return this.page.locator('[data-shell-piece="composer"]');
  }
  get editor() {
    return this.composer.locator(".ProseMirror");
  }
  get menu() {
    return this.page.getByRole("menu");
  }
  /** A toolbar button by its accessible name. */
  tool(name: string | RegExp) {
    return this.composer.getByRole("button", { name, exact: typeof name === "string" });
  }
  /** A row of whichever menu is open. */
  item(name: string | RegExp) {
    return this.menu.getByRole("button", { name });
  }

  /* ---------------------------------------------------------------- actions */

  /** Resolves once the shell is up with a chat (or, on a phone, the list) on screen. */
  async ready(): Promise<void> {
    await this.page.locator("#boot-splash").waitFor({ state: "hidden", timeout: 120_000 });
    await this.page
      .locator(".ProseMirror, [role=dialog][aria-label='Chats and projects']")
      .first()
      .waitFor({ timeout: 60_000 });
  }

  /** Open a chat the way a person does: its row in the sidebar. */
  async openChat(id: string): Promise<void> {
    const row = this.page.getByRole("button", { name: new RegExp(fx.TITLE[id]!) }).first();
    await row.click();
    await expect(this.page.getByText(`A reply in ${fx.TITLE[id]}.`)).toBeVisible();
    await this.park();
  }

  async reload(): Promise<void> {
    await this.page.reload();
    await this.ready();
    await this.settle();
  }

  /** Does not wait for the toolbar to re-fit: `step` and `shot` both do. */
  async resize(width: number, height = 900): Promise<void> {
    await this.page.setViewportSize({ width, height });
  }

  /** Mouse to a dead corner, so no capture depends on what was last hovered. */
  async park(): Promise<void> {
    await this.page.mouse.move(1, 1);
  }

  /** Paste files and/or text the way the browser delivers them: one ClipboardEvent. */
  async paste(data: { files?: FileSpec[]; html?: string; text?: string }): Promise<void> {
    await this.editor.evaluate(
      (el, { files, html, text }) => {
        const dt = new DataTransfer();
        for (const f of files ?? []) dt.items.add(new File([f.body], f.name, { type: f.type }));
        if (html) dt.setData("text/html", html);
        if (text) dt.setData("text/plain", text);
        el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
      },
      data,
    );
  }

  /**
   * One phase of a drag over (or drop on) an element inside the composer.
   * `folders` marks that many of the files as directories: only the entry API
   * can say so, and a synthetic DataTransfer has no entries, so it is stubbed.
   */
  async drag(
    phase: "dragover" | "drop",
    selector: string,
    data: { files?: FileSpec[]; uriList?: string; text?: string; folders?: number },
  ): Promise<void> {
    await this.composer.locator(selector).first().evaluate(
      (el, { phase, files, uriList, text, folders }) => {
        const dt = new DataTransfer();
        for (const f of files ?? []) dt.items.add(new File([f.body], f.name, { type: f.type }));
        if (uriList) dt.setData("text/uri-list", uriList);
        if (text) dt.setData("text/plain", text);
        const original = DataTransferItem.prototype.webkitGetAsEntry;
        let left = folders ?? 0;
        DataTransferItem.prototype.webkitGetAsEntry = function () {
          return left-- > 0 ? ({ isDirectory: true } as FileSystemEntry) : null;
        };
        const box = el.getBoundingClientRect();
        el.dispatchEvent(
          new DragEvent(phase, {
            dataTransfer: dt,
            bubbles: true,
            cancelable: true,
            clientX: box.x + box.width / 2,
            clientY: box.y + box.height / 2,
          }),
        );
        DataTransferItem.prototype.webkitGetAsEntry = original;
      },
      { phase, ...data },
    );
  }

  /* -------------------------------------------------------------- recording */

  /** The composer, plus whatever it has portalled to the body, as exact HTML. */
  private readDom(): Promise<string> {
    return this.page.evaluate(() => {
      const inner = document.querySelector('[data-shell-piece="composer"]');
      if (!inner) return "(no composer)";
      const parts = [inner.parentElement!.parentElement!.outerHTML];
      document
        .querySelectorAll("body > [role=menu], [data-popover-layer-root] > [role=menu]")
        .forEach((m) => parts.push(m.outerHTML));
      return parts.join("\n");
    });
  }

  /** Wait until the composer has stopped changing: every timer in it is under 300ms. */
  async settle(): Promise<void> {
    let prev = "";
    for (let i = 0; i < 40; i++) {
      await this.page.waitForTimeout(i === 0 ? 320 : 120);
      const cur = await this.readDom();
      if (cur === prev) return;
      prev = cur;
    }
    throw new Error("the composer never settled");
  }

  /**
   * Do one thing, wait for it to finish, write down everything it caused.
   * Unchanged state is left out, so a section reads as "this did that".
   */
  async step(label: string, action: () => unknown = () => {}): Promise<void> {
    const from = this.events.length;
    await action();
    await this.park();
    await this.settle();
    const state = await this.state();
    const lines = [`## ${label}`];
    // Frames, then requests. Playwright reports the two over separate channels, so when both
    // leave in the same few milliseconds the order they arrive here is not the client's.
    const events = this.events.slice(from);
    const isFrame = (e: string) => e.startsWith("ws ");
    for (const e of events.filter(isFrame)) lines.push(`  ${e}`);
    for (const e of events.filter((e) => !isFrame(e))) lines.push(`  ${e}`);
    for (const [key, value] of Object.entries(state)) {
      if (this.last[key] === value) continue;
      const was = this.last[key];
      const body = key === "screen" && was !== undefined ? delta(was, value) : value.split("\n");
      lines.push(`  ${key}:`, ...body.map((l) => `    ${l}`));
    }
    if (lines.length === 1) lines.push("  (nothing)");
    this.last = state;
    this.log.push(lines.join("\n"));
    this.dom.push(`## ${label}\n${normalise(await this.readDom())}`);
  }

  /** A line of the test's own, for a fact `state()` does not cover. */
  note(label: string, value: unknown): void {
    this.log.push(`## ${label}\n  ${typeof value === "string" ? value : JSON.stringify(value)}`);
  }

  private async state(): Promise<Record<string, string>> {
    const raw = await this.page.evaluate(() => {
      const root = document.querySelector('[data-shell-piece="composer"]');
      const ed = root?.querySelector<HTMLElement>(".ProseMirror");
      // Which control has the keyboard, not just whether the box does: a menu that swaps
      // its pages in place keeps or loses focus depending on which nodes React reuses.
      const focus = () => {
        const el = document.activeElement as HTMLElement | null;
        if (!el || el === document.body) return "nothing";
        if (el === ed) return "the box";
        const where = el.closest("[role=menu]") ? "menu" : el.closest("[role=dialog]") ? "dialog" : root?.contains(el) ? "composer" : "elsewhere";
        return `${where}: ${el.ariaLabel || el.textContent?.trim().slice(0, 60) || el.id || el.tagName}`;
      };
      const drafts: string[] = [];
      for (const key of Object.keys(localStorage).sort()) {
        if (!key.startsWith("dispatch:draft:")) continue;
        const { at: _at, ...draft } = JSON.parse(localStorage.getItem(key)!) as Record<string, unknown>;
        drafts.push(`${key.slice("dispatch:draft:".length)} ${JSON.stringify(draft)}`);
      }
      return {
        editor: ed ? ed.innerHTML : "(none)",
        focus: focus(),
        drafts: drafts.join("\n") || "(none)",
      };
    });
    const trees = [await this.composer.ariaSnapshot()];
    for (const m of await this.menu.all()) trees.push(await m.ariaSnapshot());
    // Dialogs too, but not the shell's drawers: they stay mounted while shut, and a new
    // row in the sidebar is not a change to the composer.
    for (const d of await this.page.getByRole("dialog").all()) {
      if (SHELL_DRAWERS.has((await d.getAttribute("aria-label")) ?? "")) continue;
      trees.push(await d.ariaSnapshot());
    }
    // Every control here has an icon, and "- img" under each says nothing.
    const screen = normalise(trees.join("\n"))
      .split("\n")
      .filter((l) => !/^\s*- img$/.test(l))
      .map((l) => (/^\s*- button .*:$/.test(l) ? l.slice(0, -1) : l))
      .join("\n");
    return { ...raw, screen };
  }

  /** Compare everything recorded so far. Call once, at the end of a scenario. */
  async finish(variant = ""): Promise<void> {
    const dom = this.dom.join("\n\n") + "\n";
    const file = join(localBaseline, "dom", `${this.scenario}.html`);
    const mode = this.info.config.updateSnapshots;
    if (mode === "all" || mode === "changed" || !existsSync(file)) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, dom);
    } else {
      // Only the first differing step: a whole-file diff of HTML is unreadable,
      // and everything after the first difference usually follows from it.
      const was = readFileSync(file, "utf8").split("\n\n## ");
      const is = dom.split("\n\n## ");
      const at = is.findIndex((section, i) => section !== was[i]);
      const actual = join(localBaseline, "dom-actual", `${this.scenario}.html`);
      if (at >= 0 || was.length !== is.length) {
        mkdirSync(dirname(actual), { recursive: true });
        writeFileSync(actual, dom);
      }
      expect.soft(is[at], `DOM differs from ${file}; this run is in ${actual}`).toBe(was[at]);
      expect.soft(is.length, "number of recorded steps").toBe(was.length);
    }
    expect.soft(this.log.join("\n\n") + "\n").toMatchSnapshot(`${this.scenario}${variant}.txt`);
    await this.context.browser()!.close();
  }

  /** The composer and any open menu, at the current size. Local baseline only. */
  async shot(name: string): Promise<void> {
    await this.park();
    await this.settle();
    const clip = await this.page.evaluate(() => {
      const inner = document.querySelector('[data-shell-piece="composer"]')!;
      // Not every dialog: the shell's drawers are always mounted, off-canvas, and
      // taking them in would put the sidebar's clocks in the picture.
      const open = '[role=menu], [role=listbox], [role=dialog][aria-label="Composer options"]:not([inert])';
      const boxes = [inner.parentElement!, ...document.querySelectorAll(open)]
        .map((el) => el.getBoundingClientRect())
        .filter((b) => b.width > 0 && b.height > 0);
      const x = Math.max(0, Math.floor(Math.min(...boxes.map((b) => b.left))));
      const y = Math.max(0, Math.floor(Math.min(...boxes.map((b) => b.top))));
      const right = Math.min(innerWidth, Math.ceil(Math.max(...boxes.map((b) => b.right))));
      const bottom = Math.min(innerHeight, Math.ceil(Math.max(...boxes.map((b) => b.bottom))));
      return { x, y, width: right - x, height: bottom - y };
    });
    await expect.soft(this.page).toHaveScreenshot([this.scenario, `${name}.png`], {
      clip,
      // The same code does not always draw the same pixels: one run in twenty or so,
      // five pixels in the edge of the paperclip come out up to seven levels of 255
      // apart. A few pixels are forgiven rather than a looser colour, because the
      // smallest real change, a tint or a border, is faint but never this small.
      maxDiffPixels: 8,
      threshold: 0.02,
    });
  }

}

export interface FileSpec {
  name: string;
  type: string;
  body: string;
}

/** An upload's bytes say nothing a diff needs; its type and length do. */
function abbreviate(body: Json): Json {
  const data = body.data;
  if (typeof data !== "string" || !data.startsWith("data:")) return body;
  return { ...body, data: `${data.slice(0, data.indexOf(",") + 1)}(${data.length} chars)` };
}

/** The lines that left (-) and arrived (+), in order. Plain LCS: these trees are ~40 lines. */
function delta(before: string, after: string): string[] {
  const a = before.split("\n");
  const b = after.split("\n");
  const lcs = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      i++;
      j++;
    } else if (j >= b.length || (i < a.length && lcs[i + 1]![j]! >= lcs[i]![j + 1]!)) out.push(`- ${a[i++]}`);
    else out.push(`+ ${b[j++]}`);
  }
  return out;
}

/** Strip what differs between two runs of the same code: React ids, blob urls, the port. */
function normalise(text: string): string {
  const seen = new Map<string, string>();
  const nth = (kind: string) => (raw: string) => {
    if (!seen.has(raw)) seen.set(raw, `${kind}-${seen.size + 1}`);
    return seen.get(raw)!;
  };
  return text
    .replace(/blob:http:\/\/[^"')\s]+/g, nth("blob"))
    .replace(/:r[0-9a-z]+:/g, nth("id"))
    .replace(/http:\/\/127\.0\.0\.1:\d+/g, "http://app");
}
