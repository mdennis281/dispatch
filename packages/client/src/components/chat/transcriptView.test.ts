/**
 * Which body the transcript pane shows.
 *
 * The cases that matter are the ones the first version of this fix got wrong:
 * it gated every placeholder on `!running`, so a chat that was mid-turn when
 * its transcript load failed showed NOTHING — not the rows, not the failure —
 * and once live rows arrived the failure could never be reported again. Both
 * are the symptom the whole change exists to remove ("just the newest message
 * or two"), so both are pinned here.
 */
import { describe, it, expect } from "vitest";
import { transcriptView } from "./transcriptView.js";

/** An idle chat holding no rows — the baseline the placeholders are for. */
const bare = { rowCount: 0, running: false, load: "idle", loaded: false, graceOver: true } as const;

describe("transcriptView — an empty pane and a failed one are different news", () => {
  it("shows the empty state only for a chat that genuinely has no messages", () => {
    expect(transcriptView({ ...bare, load: "idle" })).toMatchObject({ view: "empty", banner: false });
    expect(transcriptView({ ...bare, load: "ready" })).toMatchObject({ view: "empty", banner: false });
  });

  it("shows the loading state while the request is in flight, never 'No messages yet'", () => {
    expect(transcriptView({ ...bare, load: "loading" })).toMatchObject({
      view: "loading",
      banner: false,
    });
  });

  it("shows the failure, with no banner doubling it up", () => {
    expect(transcriptView({ ...bare, load: "failed" })).toMatchObject({
      view: "failed",
      banner: false,
    });
  });

  it("falls back to a BANNER when the chat is running — the stream needs the pane", () => {
    // The reviewer's case. `running` covers `waiting` too, so this is also the
    // chat parked on a permission prompt with no stream at all: before the
    // banner it rendered a blank pane with no hint and no retry.
    expect(transcriptView({ rowCount: 0, running: true, load: "failed", loaded: false, graceOver: true })).toMatchObject({
      view: "rows",
      banner: true,
    });
  });

  it("keeps the banner once live rows arrive, so the failure can't be masked", () => {
    // The second half of the same bug. `rowCount > 0` puts the placeholder out
    // of reach forever, so without the banner the reader is left holding the
    // newest message or two and no way to ask for the rest.
    expect(transcriptView({ rowCount: 2, running: true, load: "failed", loaded: false, graceOver: true })).toMatchObject({
      view: "rows",
      banner: true,
    });
    // …and still after the turn ends, because the history is still missing.
    expect(transcriptView({ rowCount: 2, running: false, load: "failed", loaded: false, graceOver: true })).toMatchObject({
      view: "rows",
      banner: true,
    });
  });

  it("drops the banner once a load actually succeeds", () => {
    expect(transcriptView({ rowCount: 2, running: false, load: "ready", loaded: false, graceOver: true })).toMatchObject({
      view: "rows",
      banner: false,
    });
  });

  it("never reports the same failure twice on one screen", () => {
    // `view: "failed"` and `banner: true` are the same news told two ways, and
    // together they read as two separate problems.
    for (const running of [true, false]) {
      for (const rowCount of [0, 5]) {
        for (const load of ["idle", "loading", "ready", "failed"] as const) {
          const s = transcriptView({ rowCount, running, load, loaded: false, graceOver: true });
          expect(s.view === "failed" && s.banner).toBe(false);
        }
      }
    }
  });

  it("a running chat with rows renders them, whatever the load state", () => {
    // Nothing about a mid-turn chat should ever replace the pane: the rows and
    // the streaming tail are what the reader is there for.
    for (const load of ["idle", "loading", "ready"] as const) {
      expect(transcriptView({ rowCount: 3, running: true, load, loaded: false, graceOver: true })).toMatchObject({
        view: "rows",
        banner: false,
      });
    }
  });

  it("holds everything back during the grace, so a quick load lands in one go", () => {
    for (const rowCount of [0, 2]) {
      const s = { rowCount, running: false, load: "loading", loaded: false } as const;
      expect(transcriptView({ ...s, graceOver: false }).held).toBe(true);
      expect(transcriptView({ ...s, graceOver: true }).held).toBe(false);
    }
  });

  it("never holds back a chat that isn't loading", () => {
    for (const load of ["idle", "ready", "failed"] as const) {
      expect(transcriptView({ rowCount: 2, running: false, load, loaded: false, graceOver: false }).held).toBe(false);
    }
  });

  it("says the rest is still coming when only some rows are in", () => {
    const some = { rowCount: 2, running: false, loaded: false, graceOver: true } as const;
    expect(transcriptView({ ...some, load: "loading" })).toMatchObject({ view: "rows", partial: true });
    expect(transcriptView({ ...some, load: "ready" }).partial).toBe(false);
    // Nothing in yet is the full-pane version of the same skeleton, not both.
    expect(transcriptView({ ...some, rowCount: 0, load: "loading" })).toMatchObject({
      view: "loading",
      partial: false,
    });
  });

  it("re-reads a chat that already loaded without a word", () => {
    // Every dropped socket does this. Holding or a skeleton here would blank
    // rows that are being read.
    expect(
      transcriptView({ rowCount: 9, running: false, load: "loading", loaded: true, graceOver: false }),
    ).toEqual({ view: "rows", banner: false, partial: false, held: false });
  });
});
