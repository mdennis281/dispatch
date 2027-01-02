import { describe, expect, it } from "vitest";
import { MAX_STRETCHES, addStretch, clip, decodeStretches, encodeStretches, type Stretch } from "./stretches.js";

const SWEEP = 10_000;
const BASE = 1_798_000_000_000;

function stretch(i: number, over: Partial<Stretch> = {}): Stretch {
  const from = BASE + i * SWEEP;
  return {
    from, to: from + SWEEP, coreMs: 5_000, parkedCoreMs: 0, memBytes: 1024 * 1024, peakMemBytes: 1024 * 1024,
    peakMemAt: from, peakCores: 0.5, peakCoresAt: from, ...over,
  };
}

const sum = (list: Stretch[]): number => list.reduce((n, s) => n + s.coreMs, 0);

describe("addStretch", () => {
  it("keeps one stretch for a process that sits idle", () => {
    const list: Stretch[] = [];
    for (let i = 0; i < 1_000; i++) addStretch(list, stretch(i, { coreMs: 0, peakCores: 0 }));
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ from: BASE, to: BASE + 1_000 * SWEEP });
  });

  it("holds a day of a busy process in a bounded list, with nothing lost and the latest still fine", () => {
    const list: Stretch[] = [];
    const n = 8_640;
    for (let i = 0; i < n; i++) addStretch(list, stretch(i, i === 1_234 ? { peakCores: 9 } : {}));
    expect(list.length).toBeLessThanOrEqual(MAX_STRETCHES);
    expect(sum(list)).toBe(n * 5_000);
    expect(list[0]!.from).toBe(BASE);
    for (let i = 1; i < list.length; i++) expect(list[i]!.from).toBe(list[i - 1]!.to);
    expect(list.slice(-60).every((s) => s.to - s.from === SWEEP)).toBe(true);
    expect(Math.max(...list.map((s) => s.peakCores))).toBe(9);
    expect(list.find((s) => s.peakCores === 9)!.peakCoresAt).toBe(BASE + 1_234 * SWEEP);
  });

  it("never joins across time that was not recorded", () => {
    const list: Stretch[] = [];
    for (let i = 0; i < 400; i++) addStretch(list, stretch(i < 200 ? i : i + 1_000));
    const covered = list.reduce((n, s) => n + (s.to - s.from), 0);
    expect(covered).toBe(400 * SWEEP);
  });
});

describe("clip", () => {
  it("takes the share of the CPU that falls inside, and only a peak that happened there", () => {
    const s = stretch(0, { coreMs: 10_000, peakCores: 3, peakCoresAt: BASE + 1_000 });
    expect(clip(s, BASE + 5_000, BASE + 60_000)).toMatchObject({ from: BASE + 5_000, coreMs: 5_000, peakCores: 1 });
    expect(clip(s, BASE, BASE + 5_000)).toMatchObject({ coreMs: 5_000, peakCores: 3 });
    expect(clip(s, BASE + SWEEP, BASE + 2 * SWEEP)).toBeUndefined();
  });
});

describe("encoding", () => {
  it("survives the round trip", () => {
    const list = [stretch(0), stretch(1, { coreMs: 12_340, parkedCoreMs: 12_340, peakCores: 1.234 })];
    const bytes = encodeStretches(list, BASE - 86_400_000);
    expect(bytes.byteLength).toBe(72);
    expect(decodeStretches(bytes, BASE - 86_400_000)).toEqual(list);
  });
});
