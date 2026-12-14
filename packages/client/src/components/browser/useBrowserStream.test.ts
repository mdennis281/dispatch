import { describe, expect, it } from "vitest";
import { reduceStreamMessage, type StreamState } from "./useBrowserStream.js";

const base: StreamState = { phase: "connecting", control: false };
const header = { seq: 1, deviceWidth: 1280, deviceHeight: 800, pageScaleFactor: 1, offsetTop: 0, scrollOffsetX: 0, scrollOffsetY: 0 };

describe("reduceStreamMessage", () => {
  it("ready attaches but is not live until a frame arrives", () => {
    const s = reduceStreamMessage(base, { type: "ready", server: "playwright", targetId: "P1", control: false });
    expect(s.phase).toBe("connecting");
  });

  it("takes control from the server's echo, never from the request", () => {
    expect(reduceStreamMessage(base, { type: "control", on: true }).control).toBe(true);
    expect(reduceStreamMessage({ ...base, control: true }, { type: "control", on: false }).control).toBe(false);
  });

  it("pauses with a reason, and resumes to live — or to connecting if no frame ever came", () => {
    const paused = reduceStreamMessage({ ...base, phase: "live", header }, { type: "paused", reason: "trace" });
    expect(paused).toMatchObject({ phase: "paused", pausedReason: "trace" });
    expect(reduceStreamMessage(paused, { type: "resumed" })).toMatchObject({ phase: "live", pausedReason: undefined });
    const joinedPaused = reduceStreamMessage(base, { type: "paused", reason: "trace" });
    expect(reduceStreamMessage(joinedPaused, { type: "resumed" }).phase).toBe("connecting");
  });

  it("closed ends the stream and drops control", () => {
    const s = reduceStreamMessage({ ...base, phase: "live", control: true }, { type: "closed", reason: "the page was closed" });
    expect(s).toMatchObject({ phase: "ended", control: false, endedReason: "the page was closed" });
  });

  it("keeps a refusal for the UI without changing phase", () => {
    const s = reduceStreamMessage({ ...base, phase: "live" }, { type: "error", message: "input ignored" });
    expect(s).toMatchObject({ phase: "live", lastError: "input ignored" });
  });
});
