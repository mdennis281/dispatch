import { describe, expect, it } from "vitest";
import {
  IDLE_PARTIAL_CHARS,
  RUN_HEAD_CHARS,
  RUN_TAIL_CHARS,
  RunOutput,
  takeLines,
} from "./run-output.js";

const kept = (o: RunOutput): number => o.text().length;

describe("RunOutput — foreground", () => {
  it("returns an ordinary command's output untouched, blank lines and all", () => {
    const o = RunOutput.foreground();
    const lines = ["", "one", "  two  ", "", "three"];
    for (const l of lines) o.push(l);
    expect(o.text()).toBe(lines.join("\n"));
    expect(RunOutput.foreground().text()).toBe("");
  });

  it("returns output that only just fits word for word", () => {
    const o = RunOutput.foreground();
    const line = "x".repeat(1023);
    const n = (RUN_HEAD_CHARS + RUN_TAIL_CHARS) / 1024;
    for (let i = 0; i < n; i++) o.push(line);
    expect(o.text()).toBe(Array(n).fill(line).join("\n"));
  });

  it("past the cap keeps the start and the end, and says what is missing between them", () => {
    const o = RunOutput.foreground();
    const total = 200_000;
    for (let i = 0; i < total; i++) o.push(`line ${i} ${"y".repeat(40)}`);
    const text = o.text().split("\n");
    expect(text[0]).toMatch(/^line 0 /);
    expect(text.at(-1)).toMatch(new RegExp(`^line ${total - 1} `));
    expect(kept(o)).toBeLessThan(RUN_HEAD_CHARS + RUN_TAIL_CHARS + 1_000);

    const at = text.findIndex((l) => l.startsWith("[…"));
    const missing = Number(/\[… (\d+) lines/.exec(text[at]!)![1]);
    expect(text[at]).not.toContain("PARTWAY"); // short lines are kept or dropped whole
    // Nothing lost silently: what is there plus what is owned up to is everything.
    expect(text.length - 1 + missing).toBe(total);
    const before = Number(/^line (\d+)/.exec(text[at - 1]!)![1]);
    const after = Number(/^line (\d+)/.exec(text[at + 1]!)![1]);
    expect(after - before - 1).toBe(missing);
  });

  /** Feed `text` the way a pipe does: in 64K chunks, through the splitter. */
  function stream(text: string): RunOutput {
    const o = RunOutput.foreground();
    let rest = "";
    for (let i = 0; i < text.length; i += 65_536) {
      const r = takeLines(rest + text.slice(i, i + 65_536), o.partialChars);
      for (const l of r.lines) o.push(l);
      if (r.cut !== undefined) o.push(r.cut, false);
      rest = r.rest;
    }
    if (rest) o.push(rest);
    return o;
  }
  /** One line with no newline and no repetition, so a lost or doubled piece shows. */
  const oneLine = (chars: number): string =>
    Array.from({ length: Math.ceil(chars / 8) }, (_, i) => String(i).padStart(8, "0")).join("").slice(0, chars);

  it.each([1_200_000, 1_300_000])(
    "gives back one %i-character line unbroken, though it was cut on the way in",
    (chars) => {
      const line = oneLine(chars);
      expect(stream(line).text()).toBe(line);
    },
  );

  it.each([1_400_000, 2_000_000, 5_000_000])(
    "keeps the start and the end of one %i-character line, and says it resumes mid-line",
    (chars) => {
      const line = oneLine(chars);
      const [start, gap, end, ...more] = stream(line).text().split("\n");
      expect(more).toEqual([]);
      expect(line.startsWith(start!)).toBe(true);
      expect(line.endsWith(end!)).toBe(true);
      expect(start!.length).toBeGreaterThan(RUN_HEAD_CHARS - 10);
      expect(end!.length).toBeGreaterThan(RUN_TAIL_CHARS - 10);
      expect(gap).toContain("PARTWAY THROUGH A LINE");
      const missing = Number(/\[… (\d+) characters/.exec(gap!)![1]);
      expect(start!.length + missing + end!.length).toBe(chars);
    },
  );
});

describe("RunOutput — background", () => {
  it("holds only the lines its ending is reported with, however long it runs", () => {
    const o = RunOutput.background(12);
    for (let i = 0; i < 50_000; i++) o.push(`tick ${i}`);
    expect(o.last(12)).toEqual(Array.from({ length: 12 }, (_, i) => `tick ${49_988 + i}`));
    expect(o.last(99)).toHaveLength(12);
  });

  it("reports a short one in full", () => {
    const o = RunOutput.background(12);
    o.push("a");
    o.push("b");
    expect(o.last(12)).toEqual(["a", "b"]);
  });
});

describe("RunOutput.last on a foreground run", () => {
  it("reaches back into the start when the end is shorter than asked", () => {
    const o = RunOutput.foreground();
    for (const l of ["a", "b", "c"]) o.push(l);
    expect(o.last(2)).toEqual(["b", "c"]);
    expect(o.last(9)).toEqual(["a", "b", "c"]);
  });
});

describe("takeLines", () => {
  it("splits whole lines, drops the CR, and holds back the unfinished one", () => {
    expect(takeLines("a\r\nb\n\nc", 100)).toEqual({ lines: ["a", "b", ""], rest: "c" });
    expect(takeLines("", 100)).toEqual({ lines: [], rest: "" });
  });

  it("bounds a stream that never sends a newline (a progress bar redrawing with CR)", () => {
    let rest = "";
    let pieces = 0;
    for (let i = 0; i < 40_000; i++) {
      const r = takeLines(`${rest}\r 42% [=====>      ] eta 3s`, IDLE_PARTIAL_CHARS);
      rest = r.rest;
      if (r.cut !== undefined) pieces += 1;
      expect(rest.length).toBeLessThanOrEqual(IDLE_PARTIAL_CHARS);
    }
    expect(pieces).toBeGreaterThan(0);
  });

  it("never cuts a sentinel in half, whichever chunk it is split across", () => {
    const marker = "CMTERM-abc123";
    for (let split = 1; split < marker.length; split++) {
      const first = takeLines("x".repeat(50) + marker.slice(0, split), 40, marker);
      const second = takeLines(`${first.rest}${marker.slice(split)}|0|True|/r\n`, 40, marker);
      expect(second.lines).toHaveLength(1);
      expect(second.lines[0]).toContain(`${marker}|0|True|/r`);
      expect((first.cut ?? "") + second.lines[0]).toBe(`${"x".repeat(50)}${marker}|0|True|/r`);
    }
    // Whole marker here, newline still to come: left alone.
    const held = "y".repeat(80) + marker;
    expect(takeLines(held, 40, marker)).toEqual({ lines: [], rest: held });
  });

  it("does not split a surrogate pair", () => {
    const { cut, rest } = takeLines("😀".repeat(30), 20, "m");
    expect(cut! + rest).toBe("😀".repeat(30));
    expect(cut!.length % 2).toBe(0);
  });
});
