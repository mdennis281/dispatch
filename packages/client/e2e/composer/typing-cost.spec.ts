/**
 * What one keystroke costs, in renders and in milliseconds. NOT RUN IN CI; run it
 * alone, before and after:
 *
 *   pnpm --filter @dispatch/client e2e:composer-cost
 *
 * It judges nothing. TipTap re-renders its host on every transaction, so the whole
 * composer renders per keystroke today, and that is why moving code between
 * components can make typing slower without anything else looking wrong.
 *
 * Read the COUNTS first: they are exact and the same on any machine. The times come
 * from React's own profiler in a development build under StrictMode (every component
 * runs twice), so they mean something against another run on this machine and
 * nothing on their own.
 */
import { test, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as fx from "./fixture.js";
import { localBaseline } from "../recording/paths.js";
import { Rig } from "./rig.js";

const ROUNDS = 7;
const KEYS = 60;

interface Counts {
  commits: number;
  /** Time React spent rendering the composer's subtree. */
  ms: number;
  /** Renders by component, inside the composer only. */
  renders: Record<string, number>;
}

/** React reports every commit to a devtools hook. This is the smallest one that counts. */
function installHook(): void {
  type Fiber = {
    child: Fiber | null;
    sibling: Fiber | null;
    alternate: Fiber | null;
    flags: number;
    actualDuration?: number;
    type: unknown;
  };
  const nameOf = (f: Fiber): string | null => {
    const t = f.type as { displayName?: string; name?: string; render?: { name?: string } } | string | null;
    if (!t || typeof t === "string") return null;
    return t.displayName ?? t.name ?? t.render?.name ?? null;
  };
  const counts = { commits: 0, ms: 0, renders: {} as Record<string, number> };
  const PERFORMED_WORK = 1;
  // Only below a parent whose children this commit replaced. A subtree React skipped
  // is still attached, still carrying the flags of whenever it last ran, and walking
  // into it counts that old render again on every commit anywhere on the page.
  const visit = (f: Fiber, inside: boolean): void => {
    const name = nameOf(f);
    const here = inside || name === "Composer";
    if (here && name && (f.flags & PERFORMED_WORK) !== 0) {
      counts.renders[name] = (counts.renders[name] ?? 0) + 1;
      if (name === "Composer") {
        counts.commits++;
        counts.ms += f.actualDuration ?? 0;
      }
    }
    if (f.alternate && f.child === f.alternate.child) return;
    for (let c = f.child; c; c = c.sibling) visit(c, here);
  };
  const w = window as unknown as Record<string, unknown>;
  w.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    renderers: new Map(),
    supportsFiber: true,
    inject: () => 1,
    onCommitFiberUnmount() {},
    onPostCommitFiberRoot() {},
    onCommitFiberRoot(_id: number, root: { current: Fiber }) {
      visit(root.current, false);
    },
  };
  w.__takeCounts = () => {
    const out = { ...counts, renders: { ...counts.renders } };
    counts.commits = 0;
    counts.ms = 0;
    counts.renders = {};
    return out;
  };
}

const take = (page: Page) =>
  page.evaluate(() => (window as unknown as { __takeCounts: () => Counts }).__takeCounts());
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

test("what a keystroke costs", async () => {
  const rig = await Rig.open(test.info(), "typing-cost", { init: installHook });
  const { page } = rig;
  await rig.paste({ files: [{ name: "a.png", type: "image/png", body: "x" }, { name: "b.md", type: "text/markdown", body: "x" }] });
  await rig.editor.click();
  await page.keyboard.type("Some words that were already here before the measured ones.");
  await rig.settle();

  const cdp = await rig.context.newCDPSession(page);
  await cdp.send("Performance.enable");
  const script = async () =>
    (await cdp.send("Performance.getMetrics")).metrics.find((m) => m.name === "ScriptDuration")!.value * 1000;

  const react: number[] = [];
  const total: number[] = [];
  let typing: Counts = { commits: 0, ms: 0, renders: {} };
  for (let i = 0; i < ROUNDS; i++) {
    await take(page);
    const before = await script();
    // One at a time with a gap, so React cannot batch two of them into one commit.
    await page.keyboard.type("x".repeat(KEYS), { delay: 12 });
    total.push(((await script()) - before) / KEYS);
    typing = await take(page);
    react.push(typing.ms / KEYS);
  }

  // The other half: what makes the composer render when nobody is typing in it.
  await rig.settle();
  await take(page);
  for (let i = 0; i < 40; i++) {
    rig.emit({ type: "message-chunk", chatId: fx.ALPHA, messageId: "stream", channel: "text", delta: "word " });
  }
  for (let i = 0; i < 10; i++) {
    rig.emit({ type: "chat-status", chatId: fx.CHARLIE, status: i % 2 ? "running" : "waiting" });
  }
  await page.waitForTimeout(500);
  const idle = await take(page);

  const perKey = (n: number) => Math.round((n / KEYS) * 100) / 100;
  const report = {
    "composer commits per keystroke": perKey(typing.commits),
    "component renders per keystroke": perKey(Object.values(typing.renders).reduce((a, b) => a + b, 0)),
    "react ms per keystroke (median of rounds)": Number(median(react).toFixed(2)),
    "react ms per keystroke (best round)": Number(Math.min(...react).toFixed(2)),
    "all script ms per keystroke (median)": Number(median(total).toFixed(2)),
    "all script ms per keystroke (best round)": Number(Math.min(...total).toFixed(2)),
    "composer commits while another reply streams": idle.commits,
    "renders per keystroke by component": Object.fromEntries(
      Object.entries(typing.renders).sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, perKey(v)]),
    ),
  };
  mkdirSync(localBaseline("composer"), { recursive: true });
  const file = join(localBaseline("composer"), `typing-cost-${Date.now()}.json`);
  writeFileSync(file, JSON.stringify(report, null, 2));
  console.log(`${JSON.stringify(report, null, 2)}\nsaved to ${file}`);
  await rig.context.browser()!.close();
});
