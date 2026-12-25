/**
 * The recording rig (../recording/rig.ts) for the composer: which chats, accounts and
 * models the fake server has, how to work the box, and what of it gets written down.
 */
import { expect, type Page, type TestInfo } from "@playwright/test";
import { localBaseline } from "../recording/paths.js";
import { clipAround, openPage, readable, RecordingRig, type Answer, type Json, type PageOptions } from "../recording/rig.js";
import * as fx from "./fixture.js";

const SHELL_DRAWERS = new Set(["Chats and projects", "Ship and run", "More"]);

export interface RigOptions extends PageOptions {
  chat?: string;
  /** What `/api/harnesses` answers at boot. */
  harnesses?: unknown[];
}

export class Rig extends RecordingRig {
  protected readonly ownReads = [/\/commands$/, /\/api\/models\?/, /\/api\/subscriptions$/, /\/personas$/, /\/api\/fs\/list/];
  /** How the server answers a send. `hold` never does, so the ghost stays "sending". */
  ack: "ok" | "refuse" | "hold" = "ok";
  harnesses: unknown[];
  chats = structuredClone(fx.CHATS);
  /** Replaces the upload route: hold it, fail it. */
  onUpload: ((n: number) => Promise<{ status: number; json: Json } | null>) | null = null;
  /** `PUT /api/settings/send-mode` answers this status. */
  sendModeStatus = 200;
  private uploads = 0;
  private clientIds = new Map<string, string>();

  private constructor(page: Page, info: TestInfo, scenario: string, harnesses: unknown[]) {
    super(page, { info, scenario, baseline: localBaseline("composer") });
    this.harnesses = harnesses;
  }

  static async open(info: TestInfo, scenario: string, opts: RigOptions = {}): Promise<Rig> {
    const rig = new Rig(await openPage(opts), info, scenario, opts.harnesses ?? fx.HARNESSES);
    await rig.load();
    if (opts.touch) await rig.openChat(opts.chat ?? fx.ALPHA);
    else if ((opts.chat ?? fx.ALPHA) !== fx.ALPHA) await rig.openChat(opts.chat!);
    await rig.settle();
    rig.events.length = 0;
    return rig;
  }

  protected async answer(method: string, url: URL, body: Json | undefined): Promise<Answer> {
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
      if (path.includes("/assets/")) return { status: 200, png: fx.PNG };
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

  protected override onFrame(frame: Json): void {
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
    super.onFrame(frame);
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
  protected readDom(): Promise<string> {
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

  protected async state(): Promise<Record<string, string>> {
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
    return { ...raw, screen: readable(trees) };
  }

  /** The composer and any open menu. */
  protected clip() {
    // Not every dialog: the shell's drawers are always mounted, off-canvas, and
    // taking them in would put the sidebar's clocks in the picture.
    return clipAround(
      this.page,
      ':has(> [data-shell-piece="composer"]), [role=menu], [role=listbox], [role=dialog][aria-label="Composer options"]:not([inert])',
    );
  }
}

export interface FileSpec {
  name: string;
  type: string;
  body: string;
}
