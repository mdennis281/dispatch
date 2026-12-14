import { describe, expect, it } from "vitest";
import type { BrowserPreviewStatus } from "@dispatch/shared";
import {
  ClickCounter,
  browserWindowName,
  browserWindowUrl,
  fitFrame,
  keyMessage,
  modifiersOf,
  mouseButton,
  mouseButtons,
  pageAddress,
  pageSize,
  parseBrowserWindowParams,
  pasteMessages,
  resolveSelection,
  targetLabel,
  toPagePoint,
  viewerStrip,
  wheelDeltaPx,
} from "./browserPreview.js";

const header = { deviceWidth: 1280, deviceHeight: 800, offsetTop: 0 };
const noMods = { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false };
const key = (k: string, code: string, extra: Partial<typeof noMods & { keyCode: number; isComposing: boolean }> = {}) => ({
  ...noMods,
  key: k,
  code,
  ...extra,
});

describe("fitFrame", () => {
  it("scales down to fit, keeping the page's aspect", () => {
    expect(fitFrame(640, 1000, 1280, 800)).toEqual({ width: 640, height: 400 });
    expect(fitFrame(2000, 400, 1280, 800)).toEqual({ width: 640, height: 400 });
  });

  it("never scales past 1:1 — the agent's resolution is the ceiling", () => {
    expect(fitFrame(3000, 3000, 1280, 800)).toEqual({ width: 1280, height: 800 });
  });

  it("is empty with nothing to fit", () => {
    expect(fitFrame(0, 500, 1280, 800)).toEqual({ width: 0, height: 0 });
    expect(fitFrame(500, 500, 0, 0)).toEqual({ width: 0, height: 0 });
  });
});

describe("pageSize", () => {
  it("takes the width from the header and the height from the JPEG's aspect", () => {
    // A DPR-2 page: the JPEG is twice the CSS size, the aspect the same.
    expect(pageSize({ deviceWidth: 1280, deviceHeight: 800 }, { width: 2560, height: 1600 })).toEqual({
      width: 1280,
      height: 800,
    });
  });

  it("falls back to the header before any image has decoded", () => {
    expect(pageSize({ deviceWidth: 390, deviceHeight: 844 }, null)).toEqual({ width: 390, height: 844 });
  });
});

describe("toPagePoint", () => {
  it("maps the shown size to CSS px in the page, not to the JPEG's pixels", () => {
    // Shown at half size: a click at (320, 200) is (640, 400) in the page.
    expect(toPagePoint(320, 200, 640, header)).toEqual({ x: 640, y: 400 });
    // Same frame shown at 1:1.
    expect(toPagePoint(100, 50, 1280, header)).toEqual({ x: 100, y: 50 });
  });

  it("scales up from a small phone-width frame", () => {
    expect(toPagePoint(195, 100, 390, header)).toEqual({ x: 640, y: 328.21 });
  });

  it("clamps a point dragged past the edge into the page", () => {
    expect(toPagePoint(-20, 9999, 640, header)).toEqual({ x: 0, y: 799 });
  });

  it("subtracts the offsetTop strip of a mobile-emulated page", () => {
    expect(toPagePoint(0, 60, 1280, { ...header, offsetTop: 40 })).toEqual({ x: 0, y: 20 });
    expect(toPagePoint(0, 10, 1280, { ...header, offsetTop: 40 })).toEqual({ x: 0, y: 0 });
  });

  it("has no answer before the frame has a size", () => {
    expect(toPagePoint(10, 10, 0, header)).toBeNull();
  });
});

describe("mouse helpers", () => {
  it("names DOM buttons as CDP does", () => {
    expect([0, 1, 2, 3, 4, -1].map(mouseButton)).toEqual(["left", "middle", "right", "back", "forward", "none"]);
  });

  it("passes the buttons bitmask through (the two masks are the same), clamped", () => {
    expect(mouseButtons(1 | 2)).toBe(3);
    expect(mouseButtons(64 | 1)).toBe(1);
  });

  it("counts double and triple clicks, and starts over on a slow, far or different press", () => {
    const c = new ClickCounter(500, 4);
    expect(c.press(0, 10, 10, "left")).toBe(1);
    expect(c.press(200, 11, 10, "left")).toBe(2);
    expect(c.press(400, 11, 11, "left")).toBe(3);
    expect(c.press(500, 11, 11, "left")).toBe(1); // a fourth cycles, as Chrome does
    expect(c.press(2000, 11, 11, "left")).toBe(1); // too slow
    expect(c.press(2100, 40, 11, "left")).toBe(1); // too far
    expect(c.press(2200, 40, 11, "right")).toBe(1); // another button
    expect(c.current).toBe(1);
  });

  it("converts line and page wheel deltas to px", () => {
    expect(wheelDeltaPx({ deltaX: 0, deltaY: 120, deltaMode: 0 }, 800)).toEqual({ deltaX: 0, deltaY: 120 });
    expect(wheelDeltaPx({ deltaX: 0, deltaY: 3, deltaMode: 1 }, 800)).toEqual({ deltaX: 0, deltaY: 120 });
    expect(wheelDeltaPx({ deltaX: 0, deltaY: 1, deltaMode: 2 }, 800)).toEqual({ deltaX: 0, deltaY: 800 });
  });
});

describe("keyMessage", () => {
  it("builds CDP's modifier mask", () => {
    expect(modifiersOf({ altKey: true, ctrlKey: true, metaKey: true, shiftKey: true })).toBe(15);
    expect(modifiersOf({ ...noMods, shiftKey: true })).toBe(8);
  });

  it("a printable key types itself on down and carries no text on up", () => {
    expect(keyMessage(key("a", "KeyA", { keyCode: 65 }), "down")).toEqual({
      type: "key",
      event: "down",
      key: "a",
      code: "KeyA",
      text: "a",
      keyCode: 65,
    });
    expect(keyMessage(key("a", "KeyA", { keyCode: 65 }), "up")).toEqual({
      type: "key",
      event: "up",
      key: "a",
      code: "KeyA",
      keyCode: 65,
    });
  });

  it("shifted characters type what the layout produced", () => {
    expect(keyMessage(key("A", "KeyA", { keyCode: 65, shiftKey: true }), "down")).toMatchObject({
      text: "A",
      modifiers: 8,
    });
  });

  it("Ctrl/⌘ makes a shortcut, not text", () => {
    const m = keyMessage(key("a", "KeyA", { keyCode: 65, ctrlKey: true }), "down");
    expect(m).toMatchObject({ key: "a", modifiers: 2 });
    expect(m).not.toHaveProperty("text");
    expect(keyMessage(key("c", "KeyC", { metaKey: true }), "down")).not.toHaveProperty("text");
  });

  it("AltGr (Ctrl+Alt on Windows) still types", () => {
    expect(keyMessage(key("@", "KeyQ", { ctrlKey: true, altKey: true, keyCode: 81 }), "down")).toMatchObject({
      text: "@",
      modifiers: 3,
    });
  });

  it("Enter carries \\r so Chrome raises the keypress that submits a form", () => {
    expect(keyMessage(key("Enter", "Enter", { keyCode: 13 }), "down")).toMatchObject({ text: "\r", keyCode: 13 });
    expect(keyMessage(key("Enter", "Enter", { keyCode: 13 }), "up")).not.toHaveProperty("text");
  });

  it("named keys carry no text, and get a keyCode even when the event lacked one", () => {
    for (const [k, code, vk] of [
      ["Backspace", "Backspace", 8],
      ["Tab", "Tab", 9],
      ["ArrowLeft", "ArrowLeft", 37],
      ["Delete", "Delete", 46],
      ["Escape", "Escape", 27],
    ] as const) {
      const m = keyMessage(key(k, code), "down");
      expect(m).toMatchObject({ key: k, code, keyCode: vk });
      expect(m).not.toHaveProperty("text");
    }
  });

  it("a space types a space", () => {
    expect(keyMessage(key(" ", "Space"), "down")).toMatchObject({ text: " ", keyCode: 32 });
  });

  it("a non-BMP character is one character", () => {
    expect(keyMessage(key("😀", ""), "down")).toMatchObject({ text: "😀" });
  });

  it("ignores IME composition and dead keys", () => {
    expect(keyMessage(key("Process", "KeyA", { keyCode: 229 }), "down")).toBeNull();
    expect(keyMessage(key("a", "KeyA", { isComposing: true }), "down")).toBeNull();
    expect(keyMessage(key("Dead", "Quote"), "down")).toBeNull();
  });

  it("does not trust keyCode 229 (an IME placeholder)", () => {
    expect(keyMessage(key("b", "KeyB", { keyCode: 229 }), "down")).toMatchObject({ keyCode: 66 });
  });
});

describe("pasteMessages", () => {
  it("chunks to the wire's limit", () => {
    const msgs = pasteMessages("x".repeat(25), 10);
    expect(msgs.map((m) => m.text.length)).toEqual([10, 10, 5]);
    expect(pasteMessages("")).toEqual([]);
  });
});

describe("resolveSelection", () => {
  const status = (servers: BrowserPreviewStatus["servers"]): BrowserPreviewStatus => ({ chatId: "c", servers });
  const pages = [
    { id: "P1", title: "One", url: "http://a/1" },
    { id: "P2", title: "Two", url: "http://a/2" },
  ];

  it("is unknown before the first probe and absent when nothing is there", () => {
    expect(resolveSelection(undefined, null, null).kind).toBe("unknown");
    expect(resolveSelection(status([]), null, null).kind).toBe("absent");
  });

  it("picks the live server and its first page by default", () => {
    const sel = resolveSelection(
      status([
        { server: "playwright", state: "no-browser", targets: [] },
        { server: "chrome-devtools", state: "live", targets: pages },
      ]),
      null,
      null,
    );
    expect(sel).toMatchObject({ kind: "live", server: "chrome-devtools", target: { id: "P1" } });
  });

  it("prefers a live server over a wanted one that isn't — unless strict", () => {
    const s = status([
      { server: "playwright", state: "no-browser", targets: [] },
      { server: "chrome-devtools", state: "live", targets: pages },
    ]);
    expect(resolveSelection(s, "playwright", null)).toMatchObject({ kind: "live", server: "chrome-devtools" });
    expect(resolveSelection(s, "playwright", null, { strictServer: true })).toMatchObject({
      kind: "no-browser",
      server: "playwright",
    });
  });

  it("keeps a picked page, and falls to the first when it has closed", () => {
    const s = status([{ server: "playwright", state: "live", targets: pages }]);
    expect(resolveSelection(s, "playwright", "P2")).toMatchObject({ target: { id: "P2" } });
    expect(resolveSelection(s, "playwright", "gone")).toMatchObject({ target: { id: "P1" } });
  });

  it("reports remote and no-page", () => {
    expect(resolveSelection(status([{ server: "playwright", state: "remote", targets: [] }]), null, null).kind).toBe(
      "remote",
    );
    expect(resolveSelection(status([{ server: "playwright", state: "live", targets: [] }]), null, null).kind).toBe(
      "no-page",
    );
  });
});

describe("pop-out URL", () => {
  it("round-trips, including ids that need escaping", () => {
    const url = browserWindowUrl({ chatId: "a/b c", server: "chrome-devtools" }, "http://x");
    expect(url).toBe("http://x/?browser=a%2Fb%20c/chrome-devtools");
    expect(parseBrowserWindowParams(new URL(url).search)).toEqual({ chatId: "a/b c", server: "chrome-devtools" });
  });

  it("refuses an unknown server or a malformed value", () => {
    expect(parseBrowserWindowParams("?browser=c1/firefox")).toBeNull();
    expect(parseBrowserWindowParams("?browser=c1")).toBeNull();
    expect(parseBrowserWindowParams("?logs=1")).toBeNull();
  });

  it("names one window per chat and server", () => {
    expect(browserWindowName({ chatId: "c:1", server: "playwright" })).toBe("dp-browser-c_1-playwright");
  });
});

describe("pageAddress", () => {
  it("splits an http(s) URL into host and a dimmer path", () => {
    expect(pageAddress("https://example.com:8443/login?next=%2Fhome#top")).toEqual({
      main: "example.com:8443",
      rest: "/login?next=%2Fhome#top",
      full: "https://example.com:8443/login?next=%2Fhome#top",
    });
    expect(pageAddress("http://localhost:5173/")).toEqual({ main: "localhost:5173", full: "http://localhost:5173/" });
    expect(pageAddress("https://x.test/caf%C3%A9").rest).toBe("/café");
  });

  it("names a data: page instead of printing it, and caps the tooltip", () => {
    const html = `data:text/html;charset=utf-8,<title>Test</title>${"<p>x</p>".repeat(100)}`;
    const a = pageAddress(html);
    expect(a.main).toBe("Inline page");
    expect(a.rest).toBeUndefined();
    expect(a.full.length).toBeLessThanOrEqual(301);
    expect(a.full.endsWith("…")).toBe(true);
    expect(pageAddress("data:image/png;base64,AAAA").main).toBe("Inline image");
    expect(pageAddress("data:,hello").main).toBe("Inline data");
    expect(pageAddress("DATA:TEXT/HTML,<p>").main).toBe("Inline page");
  });

  it("gives about:, blob: and file: pages short names", () => {
    expect(pageAddress("about:blank").main).toBe("Blank page");
    expect(pageAddress("about:srcdoc").main).toBe("about:srcdoc");
    expect(pageAddress("blob:https://app.test/5f2c-11").main).toBe("Generated page · app.test");
    expect(pageAddress("blob:null/5f2c").main).toBe("Generated page");
    expect(pageAddress("file:///C:/work/report%20v2.html?x=1").main).toBe("report v2.html");
  });

  it("passes anything else through", () => {
    expect(pageAddress("chrome://version").main).toBe("chrome://version");
    expect(pageAddress("").main).toBe("");
  });

  it("feeds targetLabel when a page has no title", () => {
    expect(targetLabel({ id: "t", title: " ", url: "data:text/html,<p>hi" } as never)).toBe("Inline page");
    expect(targetLabel({ id: "t", title: "", url: "https://a.test/b" } as never)).toBe("a.test/b");
    expect(targetLabel({ id: "t", title: "", url: "" } as never)).toBe("Untitled page");
    expect(targetLabel({ id: "t", title: "Sign in", url: "https://a.test/" } as never)).toBe("Sign in");
  });
});

describe("viewerStrip", () => {
  const request = { reason: "Log in for me", requestId: "q1" };

  it("shows nothing when there is nothing to say — control on alone is not news", () => {
    expect(viewerStrip({ controlOn: false })).toEqual({ kind: "none" });
    expect(viewerStrip({ controlOn: true, chatStatus: "idle" })).toEqual({ kind: "none" });
    expect(viewerStrip({ controlOn: true, chatStatus: "done" })).toEqual({ kind: "none" });
    // Queued has not started: nothing is acting on the page yet.
    expect(viewerStrip({ controlOn: true, chatStatus: "queued" })).toEqual({ kind: "none" });
  });

  it("warns only when the human has control and the agent is mid-turn", () => {
    expect(viewerStrip({ controlOn: true, chatStatus: "running" })).toEqual({ kind: "both-driving" });
    expect(viewerStrip({ controlOn: true, chatStatus: "waiting" })).toEqual({ kind: "both-driving" });
    expect(viewerStrip({ controlOn: false, chatStatus: "running" })).toEqual({ kind: "none" });
  });

  it("a pending request wins, with or without control: the turn is parked in that call", () => {
    for (const controlOn of [false, true]) {
      expect(viewerStrip({ controlOn, request, chatStatus: "waiting" })).toEqual({
        kind: "request",
        reason: "Log in for me",
        requestId: "q1",
      });
    }
    expect(viewerStrip({ controlOn: false, request: { reason: "r" } })).toEqual({ kind: "request", reason: "r" });
  });
});
