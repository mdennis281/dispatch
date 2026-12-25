/**
 * The plumbing of a recording run: it drives the REAL client, the whole app and not
 * a mounted component, with the server replaced at the wire. Vite serves the source,
 * Playwright answers every `/api` request and stands in for `/ws`.
 *
 * At the wire rather than inside the stores because a recording exists to be taken
 * before and after a component is taken apart. A rig that reached into a store or a
 * hook would have to change with the thing it is measuring; frames, requests, DOM
 * and pixels do not.
 *
 * What a step records, and where each half goes:
 *
 *   - `<suite>/recordings/<scenario>.txt`, COMMITTED: frames sent, requests made, and
 *     whatever the suite's `state()` reads off the screen. Text a person can read in
 *     a diff.
 *   - the local baseline (./paths.ts), gitignored and per machine: the exact DOM at
 *     every step, and the screenshots. Too brittle to commit (one class name changes
 *     them, and pixels depend on the machine's fonts) and exactly what a refactor
 *     that claims to change nothing has to match.
 *
 * A suite extends this with its own fixture and its own idea of what is on screen:
 * ../composer/rig.ts and ../sidebar/rig.ts.
 */
import { chromium, expect, type BrowserContext, type Page, type TestInfo, type WebSocketRoute } from "@playwright/test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type Json = Record<string, unknown>;

export interface Answer {
  status: number;
  json?: unknown;
  /** Answer with this picture instead. */
  png?: Buffer;
}

export interface PageOptions {
  width?: number;
  height?: number;
  theme?: "dark" | "light";
  /** A phone: touch, coarse pointer. Width alone does not make one. */
  touch?: boolean;
  /** Runs before the app's first script: fake a microphone, seed storage. */
  init?: () => void;
}

export interface Clip {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Where a scenario's files go. */
export interface Place {
  info: TestInfo;
  scenario: string;
  /** This suite's local baseline directory. */
  baseline: string;
}

/** A page of the shared browser, set up so that nothing on it depends on this machine. */
export async function openPage(opts: PageOptions): Promise<Page> {
  const browser = await chromium.connect(process.env.RECORDING_BROWSER!);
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
  await page.addInitScript((theme) => localStorage.setItem("dispatch:theme", theme), opts.theme ?? "dark");
  if (opts.init) await page.addInitScript(opts.init);
  return page;
}

export abstract class RecordingRig {
  readonly events: string[] = [];
  readonly context: BrowserContext;
  /** GETs worth recording: the ones the subject itself makes, not the shell's polling. */
  protected abstract readonly ownReads: RegExp[];
  /** Frames that are the connection's own business. A `ping` never gets this far. */
  protected readonly plumbing: ReadonlySet<string> = new Set(["subscribe", "unsubscribe"]);
  private socket: WebSocketRoute | null = null;
  private log: string[] = [];
  private dom: string[] = [];
  private last: Record<string, string> = {};

  protected constructor(
    readonly page: Page,
    private readonly place: Place,
  ) {
    this.context = page.context();
  }

  /** What the server says to one request. */
  protected abstract answer(method: string, url: URL, body: Json | undefined): Promise<Answer>;
  /** Resolves once the app is up and the subject is on screen. */
  abstract ready(): Promise<void>;
  /** The subject, plus whatever it has portalled to the body, as exact HTML. */
  protected abstract readDom(): Promise<string>;
  /** What the committed recording says about the screen: a name and a text for each. */
  protected abstract state(): Promise<Record<string, string>>;
  /** The part of the page a screenshot takes. */
  protected abstract clip(): Promise<Clip>;

  /** Put the fake server in place and load the app. */
  protected async load(): Promise<void> {
    await this.serve();
    await this.page.goto(process.env.RECORDING_URL!, { timeout: 60_000 });
    await this.ready();
  }

  private async serve(): Promise<void> {
    await this.page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
      this.socket = ws;
      ws.onMessage((raw) => {
        const frame = JSON.parse(String(raw)) as Json;
        if (frame.type === "ping") this.emit({ type: "pong", nonce: frame.nonce });
        else if (!this.plumbing.has(String(frame.type))) this.onFrame(frame);
      });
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
      if (this.worthRecording(method, path, body)) {
        this.events.push(`${method} ${path}${body ? ` ${JSON.stringify(this.legible(url.pathname, body))}` : ""} -> ${answer.status}`);
      }
      // A page that navigated away mid-request has nobody to answer.
      await route
        .fulfill(answer.png ? { status: 200, contentType: "image/png", body: answer.png } : { status: answer.status, json: answer.json })
        .catch(() => {});
    });
  }

  protected worthRecording(method: string, path: string, _body: Json | undefined): boolean {
    return method !== "GET" || this.ownReads.some((re) => re.test(path));
  }

  /** A request's body as the recording should show it. */
  protected legible(_path: string, body: Json): Json {
    return abbreviate(body);
  }

  /** A frame the client sent. A suite that answers some of them overrides this. */
  protected onFrame(frame: Json): void {
    this.events.push(`ws ${JSON.stringify(frame)}`);
  }

  /** Push a server event down the socket. */
  emit(event: Json): void {
    if (!this.socket) throw new Error("the client has not connected yet");
    this.socket.send(JSON.stringify(event));
  }

  async reload(): Promise<void> {
    await this.page.reload();
    await this.ready();
    await this.settle();
  }

  /** Does not wait for the page to re-fit: `step` and `shot` both do. */
  async resize(width: number, height = 900): Promise<void> {
    await this.page.setViewportSize({ width, height });
  }

  /** Mouse to a dead corner, so no capture depends on what was last hovered. */
  async park(): Promise<void> {
    await this.page.mouse.move(1, 1);
  }

  /** Wait until the subject has stopped changing: every timer in one is under 300ms. */
  async settle(): Promise<void> {
    let prev = "";
    for (let i = 0; i < 40; i++) {
      await this.page.waitForTimeout(i === 0 ? 320 : 120);
      const cur = await this.readDom();
      if (cur === prev) return;
      prev = cur;
    }
    throw new Error("the page never settled");
  }

  /**
   * Do one thing, wait for it to finish, write down everything it caused.
   * Unchanged state is left out, so a section reads as "this did that".
   * `stay` leaves the mouse where the action put it, for a step about hovering.
   */
  async step(label: string, action: () => unknown = () => {}, { stay = false } = {}): Promise<void> {
    const from = this.events.length;
    await action();
    if (!stay) await this.park();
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
      const body = this.asDelta.has(key) && was !== undefined ? delta(was, value) : value.split("\n");
      lines.push(`  ${key}:`, ...body.map((l) => `    ${l}`));
    }
    if (lines.length === 1) lines.push("  (nothing)");
    this.last = state;
    this.log.push(lines.join("\n"));
    this.dom.push(`## ${label}\n${normalise(await this.readDom())}`);
  }

  /** The parts of `state()` written as what changed since the step before. */
  protected readonly asDelta: ReadonlySet<string> = new Set(["screen"]);

  /** A line of the test's own, for a fact `state()` does not cover. */
  note(label: string, value: unknown): void {
    this.log.push(`## ${label}\n  ${typeof value === "string" ? value : JSON.stringify(value)}`);
  }

  /** Compare everything recorded so far. Call once, at the end of a scenario. */
  async finish(variant = ""): Promise<void> {
    const { info, scenario, baseline } = this.place;
    const dom = this.dom.join("\n\n") + "\n";
    const file = join(baseline, "dom", `${scenario}.html`);
    const mode = info.config.updateSnapshots;
    if (mode === "all" || mode === "changed" || !existsSync(file)) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, dom);
    } else {
      // Only the first differing step: a whole-file diff of HTML is unreadable,
      // and everything after the first difference usually follows from it.
      const was = readFileSync(file, "utf8").split("\n\n## ");
      const is = dom.split("\n\n## ");
      const at = is.findIndex((section, i) => section !== was[i]);
      const actual = join(baseline, "dom-actual", `${scenario}.html`);
      if (at >= 0 || was.length !== is.length) {
        mkdirSync(dirname(actual), { recursive: true });
        writeFileSync(actual, dom);
      }
      expect.soft(is[at], `DOM differs from ${file}; this run is in ${actual}`).toBe(was[at]);
      expect.soft(is.length, "number of recorded steps").toBe(was.length);
    }
    expect.soft(this.log.join("\n\n") + "\n").toMatchSnapshot(`${scenario}${variant}.txt`);
    await this.context.browser()!.close();
  }

  /** The subject and any open menu, at the current size. Local baseline only. */
  async shot(name: string): Promise<void> {
    await this.park();
    await this.settle();
    await expect.soft(this.page).toHaveScreenshot([this.place.scenario, `${name}.png`], {
      clip: await this.clip(),
      // The same code does not always draw the same pixels: one run in twenty or so,
      // five pixels in the edge of the paperclip come out up to seven levels of 255
      // apart. A few pixels are forgiven rather than a looser colour, because the
      // smallest real change, a tint or a border, is faint but never this small.
      maxDiffPixels: 8,
      threshold: 0.02,
    });
  }
}

/** The smallest box around everything visible that `selector` matches, inside the window. */
export function clipAround(page: Page, selector: string): Promise<Clip> {
  return page.evaluate((selector) => {
    const boxes = [...document.querySelectorAll(selector)]
      .map((el) => el.getBoundingClientRect())
      .filter((b) => b.width > 0 && b.height > 0);
    const x = Math.max(0, Math.floor(Math.min(...boxes.map((b) => b.left))));
    const y = Math.max(0, Math.floor(Math.min(...boxes.map((b) => b.top))));
    const right = Math.min(innerWidth, Math.ceil(Math.max(...boxes.map((b) => b.right))));
    const bottom = Math.min(innerHeight, Math.ceil(Math.max(...boxes.map((b) => b.bottom))));
    return { x, y, width: right - x, height: bottom - y };
  }, selector);
}

/** Accessible trees as lines: every control here has an icon, and "- img" under each says nothing. */
export function readable(trees: string[]): string {
  return normalise(trees.join("\n"))
    .split("\n")
    .filter((l) => !/^\s*- img$/.test(l))
    .map((l) => (/^\s*- button .*:$/.test(l) ? l.slice(0, -1) : l))
    .join("\n");
}

/** An upload's bytes say nothing a diff needs; its type and length do. */
function abbreviate(body: Json): Json {
  const data = body.data;
  if (typeof data !== "string" || !data.startsWith("data:")) return body;
  return { ...body, data: `${data.slice(0, data.indexOf(",") + 1)}(${data.length} chars)` };
}

/** The lines that left (-) and arrived (+), in order. Plain LCS: these trees are short. */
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
export function normalise(text: string): string {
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
